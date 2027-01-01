import type { CanonicalClaimDispatchSourceOwner } from "../../inventory-planning/inventory-availability-dispatch.port.api";

type Client = Parameters<CanonicalClaimDispatchSourceOwner["lockDispatchSource"]>[0]["client"];
type ExactSource = {sourceShipmentItemId:number;orderItemId:number;productVariantId:number;physicalShipmentItemId:string;physicalShipmentId:string;quantity:number};
export type ReviewedPostRefundCarrier = {command_id:string;event_hash:string};
function need(condition:unknown, message:string): asserts condition {
  if(!condition) throw Object.assign(new Error(message), {code:"HISTORICAL_POST_REFUND_SOURCE_UNPROVEN"});
}

/**
 * A legacy refund cascade cancelled a shipment header after physical dispatch.
 * Require the exact historical source and full physical package, including its
 * separate, empty combined-order header. Neither header is rewritten. The
 * caller still proves the target's complete unaffected commercial/return line,
 * allocation, immutable picked custody and neutral publication on apply.
 */
export async function readHistoricalPostRefundSource(client:Client, ids:ExactSource, locked:boolean) {
  const matches=(await client.query(`SELECT h.id AS original_header_id,h.order_id,h.cancelled_at,h.shipstation_order_id,
      p.id::text AS physical_id,p.provider_physical_shipment_id,p.ship_date,p.shipping_engine_order_id::text AS engine_id,
      l.id::text AS label_id,shadow.id AS shadow_header_id
    FROM wms.outbound_shipment_items s
    JOIN wms.outbound_shipments h ON h.id=s.shipment_id
    JOIN wms.physical_shipments p ON p.id=$2::bigint
    JOIN wms.shipping_provider_labels l ON l.provider=p.provider AND l.provider_label_id=p.provider_physical_shipment_id
      AND l.tracking_number=p.tracking_number
    JOIN wms.shipping_provider_label_links original ON original.shipping_provider_label_id=l.id
      AND original.legacy_wms_shipment_id=h.id AND original.source='legacy_provider_order_key'
    JOIN wms.shipping_provider_label_links projection ON projection.shipping_provider_label_id=l.id
      AND projection.source='legacy_provider_physical_identity'
    JOIN wms.outbound_shipments shadow ON shadow.id=projection.legacy_wms_shipment_id
    WHERE s.id=$1 AND s.order_item_id=$3 AND s.product_variant_id=$4 AND s.qty=$5 AND s.from_location_id>0
      AND h.status='cancelled' AND h.cancelled_at IS NOT NULL AND h.shipped_at IS NULL
      AND NOT h.held AND NOT h.requires_review AND NOT h.address_changed_after_label
      AND h.voided_at IS NULL AND h.returned_at IS NULL AND h.lost_at IS NULL
      AND h.shipment_purpose='customer_fulfillment' AND h.replaces_shipment_id IS NULL
      AND h.shipping_engine='shipstation' AND h.shipstation_order_id>0 AND h.engine_order_ref=h.shipstation_order_id::text
      AND h.external_fulfillment_id IS NULL AND h.tracking_number IS NULL
      AND p.provider='shipstation' AND p.status='shipped' AND p.ship_date<h.cancelled_at AND p.shipping_engine_order_id IS NOT NULL
      AND p.shipment_request_id IS NULL AND l.label_status='active' AND l.voided_at IS NULL AND l.label_direction='outbound'
      AND l.provider_order_id=h.shipstation_order_id::text
      AND shadow.id<>h.id AND shadow.order_id=h.order_id AND shadow.status='queued'
      AND NOT shadow.held AND NOT shadow.requires_review AND NOT shadow.address_changed_after_label
      AND shadow.cancelled_at IS NULL AND shadow.voided_at IS NULL AND shadow.returned_at IS NULL AND shadow.lost_at IS NULL
      AND shadow.shipped_at IS NULL AND shadow.tracking_number IS NULL
      AND shadow.shipment_purpose='customer_fulfillment' AND shadow.replaces_shipment_id IS NULL
      AND shadow.shipping_engine='shipstation' AND shadow.shipstation_order_id=h.shipstation_order_id
      AND shadow.engine_order_ref=h.engine_order_ref
      AND shadow.engine_shipment_ref='echelon-wms-shp-'||h.id::text
      AND shadow.external_fulfillment_id='shipstation_combined:'||p.provider_physical_shipment_id||':order:'||h.order_id::text
      AND NOT EXISTS(SELECT 1 FROM wms.outbound_shipment_items empty WHERE empty.shipment_id=shadow.id)
    LIMIT 2${locked?" FOR UPDATE OF h,p,l,shadow":""}`,[ids.sourceShipmentItemId,ids.physicalShipmentId,ids.orderItemId,ids.productVariantId,ids.quantity])).rows;
  need(matches.length===1,"One cancelled original and exact empty combined physical projection required");
  const scope=matches[0];
  const members=(await client.query(`SELECT pi.id::text AS physical_item_id,pi.wms_order_item_id AS line_id,wi.order_id AS member_order_id,pi.product_variant_id,pi.quantity_shipped,
      s.id AS source_id,s.shipment_id,s.qty,s.order_item_id,s.product_variant_id AS source_variant_id,s.split_root_shipment_item_id,
      s.provider_membership_state,s.shipment_item_purpose AS source_purpose,s.replacement_for_order_item_id AS source_replacement,
      s.correction_for_shipment_item_id AS source_correction,pi.shipment_item_purpose,pi.replacement_for_order_item_id,
      pi.correction_for_physical_shipment_item_id::text,pi.label_replacement_source_item_id,
      EXISTS(SELECT 1 FROM wms.physical_shipment_item_quantity_adjustments a WHERE a.physical_shipment_item_id=pi.id) AS adjusted
    FROM wms.physical_shipment_items pi
    LEFT JOIN wms.package_allocation_entries e ON e.id=pi.package_allocation_entry_id
    LEFT JOIN wms.package_allocation_source_lines src ON src.id=e.package_allocation_source_line_id
    JOIN wms.outbound_shipment_items s ON s.id=COALESCE(pi.legacy_wms_shipment_item_id,src.source_wms_shipment_item_id)
    JOIN wms.order_items wi ON wi.id=pi.wms_order_item_id
    WHERE pi.physical_shipment_id=$1::bigint ORDER BY pi.id LIMIT 101${locked?" FOR UPDATE OF pi,s":""}`,[ids.physicalShipmentId])).rows;
  const counts=(await client.query(`SELECT
      (SELECT count(*)::int FROM wms.physical_shipment_items WHERE physical_shipment_id=$1) AS physical_count,
      (SELECT count(*)::int FROM wms.outbound_shipment_items WHERE shipment_id=$2) AS source_count,
      (SELECT count(*)::int FROM wms.outbound_shipments h WHERE h.order_id=$3 AND h.id<>$2 AND h.status='shipped'
        AND h.tracking_number=(SELECT tracking_number FROM wms.physical_shipments WHERE id=$1)) AS competing_header,
      (SELECT count(*)::int FROM wms.outbound_shipment_items s JOIN wms.outbound_shipments h ON h.id=s.shipment_id
        WHERE s.order_item_id=ANY($4::int[]) AND h.id<>$2 AND h.status NOT IN ('cancelled','voided')) AS competing_sources,
      (SELECT count(*)::int FROM wms.outbound_shipment_items s WHERE s.split_root_shipment_item_id=ANY($5::int[]) AND s.split_root_shipment_item_id<>s.id) AS split_children,
      (SELECT count(*)::int FROM wms.shipment_requests WHERE wms_order_id=$3 AND request_status NOT IN ('shipped','cancelled')) AS open_requests,
      (SELECT count(*)::int FROM wms.pick_corrections WHERE order_item_id=$6 AND state<>'resolved') AS open_corrections,
      (SELECT count(*)::int FROM oms.channel_fulfillment_pushes WHERE physical_shipment_id=$1 AND push_status NOT IN ('success','ignored')) AS open_pushes,
      (SELECT count(*)::int FROM oms.shopify_label_void_work WHERE physical_shipment_id=$1) AS void_work,
      (SELECT count(*)::int FROM oms.shipstation_label_recovery_work WHERE provider_label_id::text=$7 AND state<>'complete') AS recovery_work,
      (SELECT count(*)::int FROM wms.ebay_label_replacement_work WHERE shipping_provider_label_id=$8) AS replacement_work`,
    [ids.physicalShipmentId,scope.original_header_id,scope.order_id,members.map(m=>m.line_id),members.map(m=>m.source_id),ids.orderItemId,scope.provider_physical_shipment_id,scope.label_id])).rows[0];
  need(members.length>0&&members.length<=100&&counts.physical_count===members.length&&counts.source_count===members.length
    && new Set(members.map(m=>m.source_id)).size===members.length
    && ["competing_header","competing_sources","split_children","open_requests","open_corrections","open_pushes","void_work","recovery_work","replacement_work"].every(k=>counts[k]===0)
    && members.every(m=>m.shipment_id===scope.original_header_id&&m.member_order_id===scope.order_id&&m.order_item_id===m.line_id&&m.source_variant_id===m.product_variant_id
      && m.qty===m.quantity_shipped&&m.qty>0&&(m.split_root_shipment_item_id===null||m.split_root_shipment_item_id===m.source_id)
      && m.provider_membership_state==="authoritative"&&m.source_purpose==="customer_fulfillment"&&m.shipment_item_purpose==="customer_fulfillment"
      && m.source_replacement===null&&m.source_correction===null&&m.replacement_for_order_item_id===null
      && m.correction_for_physical_shipment_item_id===null&&m.label_replacement_source_item_id===null&&!m.adjusted)
    && members.some(m=>m.source_id===ids.sourceShipmentItemId&&m.physical_item_id===ids.physicalShipmentItemId),
    "Current whole physical package must map bijectively to the cancelled original without competing sources or corrections");
  const links=(await client.query(`SELECT link.id::text,link.source,link.legacy_wms_shipment_id,link.physical_shipment_id::text,
      link.shipping_engine_order_id::text,link.shipment_request_id::text,
      engine.provider,engine.provider_order_id,er.wms_order_id AS engine_order,
      direct.wms_order_id AS request_order,direct.legacy_wms_shipment_id AS request_header,direct.request_status,
      (SELECT count(*)::int FROM wms.shipment_request_items ri WHERE ri.shipment_request_id=link.shipment_request_id) AS request_count,
      (SELECT count(*)::int FROM wms.physical_shipment_items pi JOIN wms.shipment_request_items ri ON ri.id=pi.shipment_request_item_id
        WHERE pi.physical_shipment_id=$2 AND ri.shipment_request_id=link.shipment_request_id) AS package_request_count,
      (SELECT count(DISTINCT pi.shipment_request_item_id)::int FROM wms.physical_shipment_items pi JOIN wms.shipment_request_items ri ON ri.id=pi.shipment_request_item_id
        WHERE pi.physical_shipment_id=$2 AND ri.shipment_request_id=link.shipment_request_id) AS package_distinct_request_count
    FROM wms.shipping_provider_label_links link
    LEFT JOIN wms.shipping_engine_orders engine ON engine.id=link.shipping_engine_order_id
    LEFT JOIN wms.shipment_requests er ON er.id=engine.shipment_request_id
    LEFT JOIN wms.shipment_requests direct ON direct.id=link.shipment_request_id
    WHERE link.shipping_provider_label_id=$1 ORDER BY link.id LIMIT 6`,[scope.label_id,ids.physicalShipmentId])).rows;
  const legacy=(x:typeof links[number],h:number)=>x.legacy_wms_shipment_id===h&&x.physical_shipment_id===null&&x.shipping_engine_order_id===null&&x.shipment_request_id===null;
  const isPhysical=(x:typeof links[number])=>x.legacy_wms_shipment_id===null&&x.physical_shipment_id===ids.physicalShipmentId&&x.shipping_engine_order_id===null&&x.shipment_request_id===null;
  const isEngine=(x:typeof links[number])=>x.legacy_wms_shipment_id===null&&x.physical_shipment_id===null&&x.shipping_engine_order_id===scope.engine_id&&x.shipment_request_id===null&&x.provider==="shipstation"&&x.provider_order_id===String(scope.shipstation_order_id)&&x.engine_order===scope.order_id;
  const isRequest=(x:typeof links[number])=>x.legacy_wms_shipment_id===null&&x.physical_shipment_id===null&&x.shipping_engine_order_id===null&&x.shipment_request_id!==null&&x.request_order===scope.order_id&&x.request_header===scope.original_header_id&&x.request_status==="shipped"&&x.request_count===members.length&&x.package_request_count===members.length&&x.package_distinct_request_count===members.length;
  need((links.length===4||links.length===5)
    && links.filter(x=>x.source==="legacy_provider_order_key"&&legacy(x,scope.original_header_id)).length===1
    && links.filter(x=>x.source==="legacy_provider_physical_identity"&&legacy(x,scope.shadow_header_id)).length===1
    && links.filter(x=>x.source==="provider_physical_identity"&&isPhysical(x)).length===1
    && links.filter(x=>x.source==="provider_order_identity"&&isEngine(x)).length===1
    && links.filter(x=>x.source==="canonical_request_identity"&&isRequest(x)).length===links.length-4,
    "Every label link must resolve to the exact cancelled source, empty combined header or physical package");
  const carrier=(await client.query(`SELECT command.id::text AS command_id,event.id::text AS event_id,event.event_hash,matched.id::text AS match_id,
      event.event_occurred_at,event.event_time_source,event.received_at,command.dispatch_occurred_at
    FROM wms.shipping_provider_labels label
    JOIN wms.carrier_dispatch_commands command ON command.shipping_provider_label_id=label.id
    JOIN wms.carrier_tracking_events event ON event.id=command.carrier_tracking_event_id
    JOIN wms.carrier_tracking_event_matches matched ON matched.carrier_tracking_event_id=event.id AND matched.shipping_provider_label_id=label.id AND matched.match_status='matched'
    WHERE label.id=$1 AND command.status='review_required' AND command.source='carrier_tracking_reconciler'
      AND command.last_error_code='CARRIER_DISPATCH_PACKAGE_NOT_RESOLVED' AND command.lease_owner IS NULL AND command.lease_expires_at IS NULL
      AND event.dispatch_evidence='confirmed' AND event.event_hash ~ '^[a-f0-9]{64}$' AND event.normalized_tracking_number=label.normalized_tracking_number
      AND event.event_time_source='carrier_event' AND event.event_occurred_at IS NOT NULL AND event.event_occurred_at<=event.received_at
      AND command.dispatch_occurred_at=event.event_occurred_at
      AND matched.id=(SELECT latest.id FROM wms.carrier_tracking_event_matches latest WHERE latest.carrier_tracking_event_id=event.id ORDER BY latest.created_at DESC,latest.id DESC LIMIT 1)
    LIMIT 2${locked?" FOR UPDATE OF label,event,command":""}`,[scope.label_id])).rows;
  need(carrier.length===1,"The exact current matched carrier event with credible occurrence time must own a parked unresolved-package command");
  // A label's ship date is not carrier possession. Actual confirmed custody may
  // precede the refund OR the unaffected package may have been delivered later.
  // For the latter, require independently matched actual delivery, not only an
  // in-transit scan or a scheduled label date. Neither chronology changes the
  // caller's strict unaffected commercial line/return/refund proof.
  const beforeRefund=new Date(carrier[0].event_occurred_at).getTime()<new Date(scope.cancelled_at).getTime();
  let deliveredEvidence:Record<string,unknown>[]=[];
  if(!beforeRefund){
    deliveredEvidence=(await client.query(`SELECT event.id::text AS event_id,event.event_hash,matched.id::text AS match_id,
        event.event_occurred_at,event.event_time_source,event.actual_delivery_at,event.received_at
      FROM wms.shipping_provider_labels label
      JOIN wms.carrier_tracking_event_matches matched ON matched.shipping_provider_label_id=label.id AND matched.match_status='matched'
      JOIN wms.carrier_tracking_events event ON event.id=matched.carrier_tracking_event_id
      WHERE label.id=$1 AND label.label_status='active' AND label.voided_at IS NULL
        AND event.normalized_tracking_number=label.normalized_tracking_number AND event.event_hash ~ '^[a-f0-9]{64}$'
        AND event.canonical_status='delivered' AND event.dispatch_evidence='confirmed' AND event.event_time_source='carrier_event'
        AND event.event_occurred_at=event.actual_delivery_at AND event.event_occurred_at<=event.received_at
        AND matched.id=(SELECT latest.id FROM wms.carrier_tracking_event_matches latest WHERE latest.carrier_tracking_event_id=event.id ORDER BY latest.created_at DESC,latest.id DESC LIMIT 1)
      ORDER BY event.id LIMIT 21${locked?" FOR UPDATE OF event":""}`,[scope.label_id])).rows;
    need(deliveredEvidence.length>0&&deliveredEvidence.length<=20&&
      new Set(deliveredEvidence.map(e=>new Date(e.actual_delivery_at as Date).getTime())).size===1&&
      deliveredEvidence.every(e=>new Date(e.actual_delivery_at as Date).getTime()>=new Date(carrier[0].event_occurred_at).getTime()&&
        new Date(e.actual_delivery_at as Date).getTime()>=new Date(scope.cancelled_at).getTime()),
      "Carrier possession first confirmed at or after refund requires unambiguous exact actual delivery");
  }
  const chronology={kind:beforeRefund?"carrier_confirmed_before_refund":"carrier_confirmed_after_refund_and_delivered",deliveredEvidence};
  return {policy:"historical_post_refund_cancelled_source_v1" as const,scope,members,links,carrier:carrier[0] as ReviewedPostRefundCarrier,chronology};
}
