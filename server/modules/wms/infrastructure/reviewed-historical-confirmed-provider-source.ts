import { createHash } from "node:crypto";
import { reviewedShipStationConfirmedSourceSchema, type ReviewedShipStationConfirmedSource } from "@shared/types/reviewed-shipstation-confirmed-source";
import type { CanonicalClaimDispatchSourceOwner } from "../../inventory-planning/inventory-availability-dispatch.port.api";

type Client=Parameters<CanonicalClaimDispatchSourceOwner["lockDispatchSource"]>[0]["client"];
type ExactSource={sourceShipmentItemId:number;orderItemId:number;productVariantId:number;physicalShipmentItemId:string;physicalShipmentId:string;quantity:number};
export type ReviewedConfirmedProviderCarrier={command_id:string;event_hash:string;last_error_code:"CARRIER_DISPATCH_PROVIDER_LOOKUP_FAILED"|"CARRIER_DISPATCH_APPLICATION_FAILED"|"CARRIER_DISPATCH_PACKAGE_NOT_RESOLVED"};

function need(condition:unknown,message:string):asserts condition {
  if(!condition)throw Object.assign(new Error(message),{code:"HISTORICAL_CONFIRMED_PROVIDER_SOURCE_UNPROVEN"});
}

/**
 * Obtain the provider GET scope from one exact original, unsplit source and
 * active physical label. This does not approve any ordinary dispatch, or infer
 * carrier possession from an operationally closed provider order.
 */
export async function readHistoricalConfirmedProviderScope(client:Client,sourceId:number,locked:boolean,cancelledProjection=false) {
  const matches=(await client.query(`SELECT s.id AS source_id,s.shipment_id,s.order_item_id,s.product_variant_id,s.qty,s.from_location_id,
    w.id AS order_id,w.order_number,i.sku,pi.id::text AS physical_item_id,p.id::text AS physical_id,
    p.provider_physical_shipment_id,l.id::text AS label_id,l.provider_order_id,l.provider_label_id,l.tracking_number,
    cmd.id::text AS command_id,cmd.last_error_code,e.id::text AS event_id,e.event_hash
    FROM wms.outbound_shipment_items s JOIN wms.outbound_shipments h ON h.id=s.shipment_id
    JOIN wms.orders w ON w.id=h.order_id JOIN wms.order_items i ON i.id=s.order_item_id AND i.order_id=w.id
    JOIN wms.physical_shipment_items pi ON pi.wms_order_item_id=i.id AND pi.product_variant_id=s.product_variant_id AND pi.quantity_shipped=s.qty
    LEFT JOIN wms.package_allocation_entries entry ON entry.id=pi.package_allocation_entry_id
    LEFT JOIN wms.package_allocation_source_lines src ON src.id=entry.package_allocation_source_line_id
    JOIN wms.physical_shipments p ON p.id=pi.physical_shipment_id
    JOIN wms.shipping_provider_labels l ON l.provider=p.provider AND l.provider_label_id=p.provider_physical_shipment_id AND l.tracking_number=p.tracking_number
    JOIN wms.carrier_dispatch_commands cmd ON cmd.shipping_provider_label_id=l.id
    JOIN wms.carrier_tracking_events e ON e.id=cmd.carrier_tracking_event_id
    JOIN wms.carrier_tracking_event_matches m ON m.carrier_tracking_event_id=e.id AND m.shipping_provider_label_id=l.id AND m.match_status='matched'
    WHERE s.id=$1 AND s.qty>0 AND s.from_location_id>0 AND w.warehouse_status IN ('shipped','completed')
      AND w.on_hold=0 AND w.order_edit_operation_id IS NULL AND w.cancelled_at IS NULL
      AND i.status='completed' AND NOT i.on_hold AND i.requires_shipping=1
      AND ${cancelledProjection?"h.status='cancelled' AND h.cancelled_at IS NOT NULL AND NOT h.requires_review":"h.status='shipped' AND h.cancelled_at IS NULL"}
      AND ${cancelledProjection?"(NOT h.held OR (h.held_at IS NOT NULL AND (h.held_at AT TIME ZONE 'UTC')<p.ship_date AND BTRIM(COALESCE(h.on_hold_reason,''))<>''))":"NOT h.held"}
      AND h.voided_at IS NULL AND h.shipment_purpose='customer_fulfillment'
      AND s.shipment_item_purpose='customer_fulfillment' AND s.provider_membership_state='authoritative'
      AND s.replacement_for_order_item_id IS NULL AND s.correction_for_shipment_item_id IS NULL
      AND (s.split_root_shipment_item_id IS NULL OR s.split_root_shipment_item_id=s.id)
      AND NOT EXISTS(SELECT 1 FROM wms.outbound_shipment_items child WHERE child.split_root_shipment_item_id=s.id AND child.id<>s.id)
      AND ((pi.legacy_wms_shipment_item_id=s.id AND pi.package_allocation_entry_id IS NULL)
        OR (pi.legacy_wms_shipment_item_id IS NULL AND src.source_wms_shipment_item_id=s.id))
      AND pi.shipment_item_purpose='customer_fulfillment' AND pi.replacement_for_order_item_id IS NULL
      AND pi.correction_for_physical_shipment_item_id IS NULL AND pi.label_replacement_source_item_id IS NULL
      AND p.provider='shipstation' AND p.status='shipped' AND l.label_status='active' AND l.voided_at IS NULL AND l.label_direction='outbound'
      AND l.provider_order_id ~ '^[1-9][0-9]*$' AND p.provider_physical_shipment_id ~ '^[1-9][0-9]*$'
      AND cmd.status='review_required' AND cmd.source='carrier_tracking_reconciler'
      AND ${cancelledProjection?"cmd.last_error_code IN ('CARRIER_DISPATCH_APPLICATION_FAILED','CARRIER_DISPATCH_PACKAGE_NOT_RESOLVED')":"cmd.last_error_code IN ('CARRIER_DISPATCH_PROVIDER_LOOKUP_FAILED','CARRIER_DISPATCH_APPLICATION_FAILED')"}
      AND cmd.lease_owner IS NULL AND cmd.lease_expires_at IS NULL AND cmd.next_attempt_at IS NULL AND cmd.succeeded_at IS NULL
      AND e.dispatch_evidence='confirmed' AND e.event_hash ~ '^[a-f0-9]{64}$' AND e.normalized_tracking_number=l.normalized_tracking_number
      AND m.id=(SELECT latest.id FROM wms.carrier_tracking_event_matches latest WHERE latest.carrier_tracking_event_id=e.id ORDER BY latest.created_at DESC,latest.id DESC LIMIT 1)
      AND NOT EXISTS(SELECT 1 FROM wms.physical_shipment_item_quantity_adjustments a WHERE a.physical_shipment_item_id=pi.id)
      AND NOT EXISTS(SELECT 1 FROM wms.pick_corrections c WHERE c.order_item_id=i.id AND c.state<>'resolved')
    LIMIT 2${locked?" FOR UPDATE OF s,h,w,i,pi,p,l,cmd,e":""}`,[sourceId])).rows;
  need(matches.length===1,"Exact whole physical source, original bin, latest confirmed carrier event and parked command required");
  const {tracking_number,...scope}=matches[0];
  const orderId=Number(scope.provider_order_id),shipmentId=Number(scope.provider_physical_shipment_id);
  need(Number.isSafeInteger(orderId)&&orderId>0&&Number.isSafeInteger(shipmentId)&&shipmentId>0&&typeof tracking_number==="string"&&tracking_number.length>0,
    "Exact provider order, shipment and tracking identity required");
  return {...scope,trackingHash:createHash("sha256").update(tracking_number).digest("hex"),orderId,shipmentId};
}

export async function readHistoricalConfirmedProviderSource(client:Client,ids:ExactSource,provided:ReviewedShipStationConfirmedSource,locked:boolean,cancelledProjection=false) {
  const parsed=reviewedShipStationConfirmedSourceSchema.safeParse(provided);
  need(parsed.success,"Malformed exact current provider source proof");
  const provider=parsed.data;
  const scope=await readHistoricalConfirmedProviderScope(client,ids.sourceShipmentItemId,locked,cancelledProjection);
  need(scope.source_id===ids.sourceShipmentItemId&&scope.order_item_id===ids.orderItemId&&scope.product_variant_id===ids.productVariantId&&scope.qty===ids.quantity
    &&scope.physical_item_id===ids.physicalShipmentItemId&&scope.physical_id===ids.physicalShipmentId
    &&provider.sourceId===scope.source_id&&provider.order.orderId===scope.orderId&&provider.order.orderNumber===scope.order_number
    &&provider.shipmentId===scope.shipmentId&&provider.trackingHash===scope.trackingHash
    &&provider.items.some(i=>i.sourceId===scope.source_id&&i.sku===scope.sku&&i.quantity===scope.qty),
    "Provider source, shipment, tracking, order, line and package do not match exact current ownership");
  const members=(await client.query(`SELECT pi.id::text AS physical_item_id,s.id AS source_id,s.qty,i.sku,i.order_id,
      pi.quantity_shipped,pi.product_variant_id,s.product_variant_id AS source_variant,pi.shipment_item_purpose,
      pi.replacement_for_order_item_id,pi.correction_for_physical_shipment_item_id::text,pi.label_replacement_source_item_id,
      EXISTS(SELECT 1 FROM wms.physical_shipment_item_quantity_adjustments a WHERE a.physical_shipment_item_id=pi.id) AS adjusted
    FROM wms.physical_shipment_items pi
    LEFT JOIN wms.package_allocation_entries entry ON entry.id=pi.package_allocation_entry_id
    LEFT JOIN wms.package_allocation_source_lines src ON src.id=entry.package_allocation_source_line_id
    JOIN wms.outbound_shipment_items s ON s.id=COALESCE(pi.legacy_wms_shipment_item_id,src.source_wms_shipment_item_id)
    JOIN wms.order_items i ON i.id=pi.wms_order_item_id AND i.id=s.order_item_id
    WHERE pi.physical_shipment_id=$1::bigint ORDER BY s.id LIMIT 101${locked?" FOR UPDATE OF pi,s,i":""}`,[scope.physical_id])).rows;
  const count=(await client.query("SELECT COUNT(*)::int AS count FROM wms.physical_shipment_items WHERE physical_shipment_id=$1::bigint",[scope.physical_id])).rows[0]?.count;
  need(members.length===provider.items.length&&members.length===count&&members.length<=100&&
    new Set(members.map(m=>m.source_id)).size===members.length&&members.every(m=>m.order_id===scope.order_id&&m.qty===m.quantity_shipped&&
      m.source_variant===m.product_variant_id&&m.shipment_item_purpose==="customer_fulfillment"&&m.replacement_for_order_item_id===null&&
      m.correction_for_physical_shipment_item_id===null&&m.label_replacement_source_item_id===null&&!m.adjusted&&
      provider.items.some(i=>i.sourceId===m.source_id&&i.sku===m.sku&&i.quantity===m.qty)),
    "The complete provider package does not map bijectively to the exact physical WMS package");
  const cancelled = cancelledProjection
    ? await readCancelledProviderLineProjection(client,ids,scope,provider,locked)
    : null;
  const carrier:ReviewedConfirmedProviderCarrier={command_id:scope.command_id,event_hash:scope.event_hash,last_error_code:scope.last_error_code};
  return {policy:"historical_shipstation_confirmed_physical_source_v1" as const,authority:"provider_closed_and_matched_carrier_possession" as const,scope,provider,carrier,members,cancelledProjection:cancelled};
}

/** Legacy line-identity projection cancelled the original header after label creation.
 * Exact shipped request and all three label links prove the original source, while
 * the later matched carrier event and current nonvoid provider shipment establish
 * dispatch. Keep both headers and the parked command unchanged. Never admit refunds. */
async function readCancelledProviderLineProjection(client:Client,ids:ExactSource,
  scope:Awaited<ReturnType<typeof readHistoricalConfirmedProviderScope>>,provider:ReviewedShipStationConfirmedSource,locked:boolean){
  const matches=(await client.query(`SELECT h.id AS cancelled_header,h.cancelled_at AT TIME ZONE 'UTC' AS cancelled_at,h.held,
      h.held_at AT TIME ZONE 'UTC' AS held_at,h.on_hold_reason,p.ship_date,cmd.dispatch_occurred_at,event.event_occurred_at,
      root.id AS original_order_key_header,root.shipstation_order_key,root.status AS root_status,
      ri.id::text AS request_item_id,r.id::text AS request_id,engine.id::text AS engine_id,engine.provider_order_id AS engine_provider_order_id,
      original.id::text AS provider_line_link,orderKey.id::text AS provider_order_key_link,
      physicalLink.id::text AS physical_link,requestLink.id::text AS request_link,engineLink.id::text AS engine_link
    FROM wms.outbound_shipment_items s JOIN wms.outbound_shipments h ON h.id=s.shipment_id
    JOIN wms.physical_shipment_items pi ON pi.id=$2::bigint
    LEFT JOIN wms.package_allocation_entries entry ON entry.id=pi.package_allocation_entry_id
    LEFT JOIN wms.package_allocation_source_lines src ON src.id=entry.package_allocation_source_line_id
    JOIN wms.physical_shipments p ON p.id=pi.physical_shipment_id AND p.id=$3::bigint
    JOIN wms.shipping_provider_labels label ON label.id=$4::bigint
    JOIN wms.carrier_dispatch_commands cmd ON cmd.id=$5::bigint
    JOIN wms.carrier_tracking_events event ON event.id=cmd.carrier_tracking_event_id AND event.event_occurred_at=cmd.dispatch_occurred_at
    JOIN wms.shipping_provider_label_links original ON original.shipping_provider_label_id=label.id
      AND original.legacy_wms_shipment_id=h.id AND original.source='provider_line_item_identity'
    JOIN wms.shipping_provider_label_links orderKey ON orderKey.shipping_provider_label_id=label.id
      AND orderKey.source='legacy_provider_order_key'
    JOIN wms.outbound_shipments root ON root.id=orderKey.legacy_wms_shipment_id AND root.order_id=h.order_id AND root.id<>h.id
    JOIN wms.shipping_provider_label_links physicalLink ON physicalLink.shipping_provider_label_id=label.id
      AND physicalLink.physical_shipment_id=p.id AND physicalLink.source='provider_physical_identity'
    JOIN wms.shipment_request_items ri ON ri.id=pi.shipment_request_item_id AND ri.wms_order_item_id=s.order_item_id
    JOIN wms.shipment_requests r ON r.id=ri.shipment_request_id AND r.legacy_wms_shipment_id=h.id AND r.wms_order_id=h.order_id
    JOIN wms.shipping_engine_orders engine ON engine.id=p.shipping_engine_order_id AND engine.provider='shipstation'
      AND engine.provider_order_id=ANY($7::text[]) AND (engine.provider_order_id=label.provider_order_id OR engine.provider_order_id=root.shipstation_order_id::text)
    JOIN wms.shipping_provider_label_links requestLink ON requestLink.shipping_provider_label_id=label.id
      AND requestLink.shipment_request_id=r.id AND requestLink.source='canonical_request_identity'
    JOIN wms.shipping_provider_label_links engineLink ON engineLink.shipping_provider_label_id=label.id
      AND engineLink.shipping_engine_order_id=engine.id AND engineLink.source='provider_order_identity'
    WHERE s.id=$1 AND ((pi.legacy_wms_shipment_item_id=s.id AND pi.package_allocation_entry_id IS NULL)
      OR (pi.legacy_wms_shipment_item_id IS NULL AND src.source_wms_shipment_item_id=s.id))
      AND h.status='cancelled' AND h.cancelled_at IS NOT NULL AND p.ship_date<(h.cancelled_at AT TIME ZONE 'UTC')
      AND cmd.dispatch_occurred_at>=(h.cancelled_at AT TIME ZONE 'UTC') AND h.shipped_at IS NULL AND h.tracking_number IS NULL
      AND h.external_fulfillment_id IS NULL AND h.voided_at IS NULL AND h.returned_at IS NULL AND h.lost_at IS NULL
      AND (NOT h.held OR (h.held_at IS NOT NULL AND (h.held_at AT TIME ZONE 'UTC')<p.ship_date AND BTRIM(COALESCE(h.on_hold_reason,''))<>''))
      AND NOT h.requires_review AND NOT h.address_changed_after_label AND h.replaces_shipment_id IS NULL
      AND root.shipstation_order_key=$6 AND root.status IN ('queued','shipped') AND root.cancelled_at IS NULL AND root.voided_at IS NULL
      AND NOT root.held AND NOT root.requires_review AND root.replaces_shipment_id IS NULL
      AND label.label_status='active' AND label.voided_at IS NULL AND r.request_status='shipped'
      AND ri.quantity_requested=s.qty AND ri.quantity_cancelled=0
      AND (SELECT count(*) FROM wms.outbound_shipment_items s2 WHERE s2.order_item_id=s.order_item_id)=1
      AND (SELECT count(*) FROM wms.shipment_request_items ri2 WHERE ri2.wms_order_item_id=s.order_item_id)=1
    LIMIT 2${locked?" FOR UPDATE OF h,root,original,orderKey,physicalLink,requestLink,engineLink,r,ri,engine":""}`,
    [ids.sourceShipmentItemId,ids.physicalShipmentItemId,ids.physicalShipmentId,scope.label_id,scope.command_id,provider.order.orderKey,provider.closedOrders.map(o=>String(o.orderId))])).rows;
  need(matches.length===1,"Cancelled original requires exact historical provider-line, order-key, physical label, shipped request and later carrier evidence");
  const {on_hold_reason,...projection}=matches[0];
  return {...projection,holdReasonHash:typeof on_hold_reason==="string"?createHash("sha256").update(on_hold_reason).digest("hex"):null};
}
