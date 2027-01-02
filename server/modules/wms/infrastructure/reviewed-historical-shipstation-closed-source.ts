import { reviewedShipStationClosedOrderSchema, type ReviewedShipStationClosedOrder } from "@shared/types/reviewed-shipstation-closed-order";
import type { CanonicalClaimDispatchSourceOwner } from "../../inventory-planning/inventory-availability-dispatch.port.api";

type Client = Parameters<CanonicalClaimDispatchSourceOwner["lockDispatchSource"]>[0]["client"];
type Scope = { orderId: number; outboundShipmentId: number; sourceShipmentItemId: number; orderItemId: number; productVariantId: number; quantity: string };
function need(condition: unknown, message: string): asserts condition {
  if (!condition) throw Object.assign(new Error(message), {code:"HISTORICAL_SHIPSTATION_CLOSED_SOURCE_UNPROVEN"});
}

/**
 * Explicit operational closure proof, not carrier custody or a fabricated
 * physical package. Only an exact legacy completed order with its sole
 * untouched queued header, provider-confirmed terminal order and complete
 * unchanged source line membership may settle already-debited picked stock.
 * Guard every member; provider labels/requests/splits require their own proof.
 */
export async function readHistoricalShipStationClosedSource(client: Client, ids: Scope, supplied: ReviewedShipStationClosedOrder, locked: boolean) {
  const parsed=reviewedShipStationClosedOrderSchema.safeParse(supplied);
  need(parsed.success,"A bounded exact terminal provider observation is required");
  const provider=parsed.data;
  const rows=(await client.query(`SELECT h.id AS header_id,h.order_id,h.shipstation_order_id,h.shipstation_order_key,
    w.order_number,w.warehouse_status,s.id AS source_id,s.order_item_id,s.product_variant_id,s.qty,s.from_location_id
    FROM wms.outbound_shipment_items s JOIN wms.outbound_shipments h ON h.id=s.shipment_id
    JOIN wms.orders w ON w.id=h.order_id
    WHERE s.id=$1 AND h.id=$2 AND w.id=$3 AND s.order_item_id=$4 AND s.product_variant_id=$5 AND s.qty=$6
      AND w.warehouse_status='completed' AND w.on_hold=0 AND w.order_edit_operation_id IS NULL
      AND w.cancelled_at IS NULL AND w.combined_group_id IS NULL
      AND h.status='queued' AND NOT h.held AND NOT h.requires_review AND NOT h.address_changed_after_label
      AND h.cancelled_at IS NULL AND h.voided_at IS NULL AND h.returned_at IS NULL AND h.lost_at IS NULL
      AND h.shipped_at IS NULL AND h.tracking_number IS NULL AND h.external_fulfillment_id IS NULL
      AND h.shipment_purpose='customer_fulfillment' AND h.replaces_shipment_id IS NULL
      AND h.shipping_engine='shipstation' AND h.shipstation_order_id=$7 AND h.shipstation_order_key=$8
      AND h.engine_order_ref=h.shipstation_order_id::text AND h.engine_shipment_ref=h.shipstation_order_key
      AND s.from_location_id>0 AND s.qty>0 AND s.shipment_item_purpose='customer_fulfillment'
      AND s.provider_membership_state='authoritative' AND s.replacement_for_order_item_id IS NULL
      AND s.correction_for_shipment_item_id IS NULL AND (s.split_root_shipment_item_id IS NULL OR s.split_root_shipment_item_id=s.id)
    LIMIT 2${locked?" FOR UPDATE OF w,h,s":""}`,
    [ids.sourceShipmentItemId,ids.outboundShipmentId,ids.orderId,ids.orderItemId,ids.productVariantId,ids.quantity,provider.orderId,provider.orderKey])).rows;
  need(rows.length===1,"Exact completed legacy WMS order and queued source must match the shipped ShipStation order");
  const scope=rows[0];
  need(provider.orderKey===`echelon-wms-shp-${scope.header_id}` && provider.orderNumber===scope.order_number,
    "Provider identity must bind the exact original WMS header and displayed order");
  const members=(await client.query(`SELECT s.id AS source_id,s.order_item_id,s.qty,s.product_variant_id,s.from_location_id,
      s.provider_membership_state,s.shipment_item_purpose,s.split_root_shipment_item_id,
      s.replacement_for_order_item_id,s.correction_for_shipment_item_id,i.order_id,i.sku,i.quantity,
      i.picked_quantity,i.fulfilled_quantity,i.requires_shipping,i.on_hold,i.status
    FROM wms.outbound_shipment_items s JOIN wms.order_items i ON i.id=s.order_item_id
    WHERE s.shipment_id=$1 ORDER BY s.id LIMIT 101${locked?" FOR UPDATE OF s,i":""}`,[scope.header_id])).rows;
  need(members.length>0&&members.length<=100&&members.length===provider.items.length
    &&new Set(members.map(m=>m.order_item_id)).size===members.length
    &&members.every(m=>m.order_id===ids.orderId&&m.qty>0&&m.quantity===m.qty
      &&m.provider_membership_state==="authoritative"&&m.shipment_item_purpose==="customer_fulfillment"
      &&m.replacement_for_order_item_id===null&&m.correction_for_shipment_item_id===null
      &&(m.split_root_shipment_item_id===null||m.split_root_shipment_item_id===m.source_id)
      &&provider.items.some(p=>p.sourceId===m.source_id&&p.quantity===m.qty&&p.sku===m.sku)),
    "The complete provider order contents must map bijectively to unchanged WMS source rows");
  const target=members.find(m=>m.source_id===ids.sourceShipmentItemId);
  need(target&&target.order_item_id===ids.orderItemId&&target.requires_shipping===1&&!target.on_hold
    &&target.status==="completed"&&target.picked_quantity===target.qty&&target.fulfilled_quantity===0,
    "The exact completed and picked legacy line must retain zero projected fulfillment, not a current or held pick");
  const counts=(await client.query(`SELECT
      (SELECT count(*)::int FROM wms.outbound_shipments WHERE order_id=$1) AS headers,
      (SELECT count(*)::int FROM wms.outbound_shipment_items WHERE shipment_id=$2) AS members,
      (SELECT count(*)::int FROM wms.shipment_requests WHERE wms_order_id=$1) AS requests,
      (SELECT count(*)::int FROM wms.physical_shipment_items pi JOIN wms.order_items i ON i.id=pi.wms_order_item_id WHERE i.order_id=$1) AS physical_items,
      (SELECT count(*)::int FROM wms.shipping_provider_label_links l WHERE l.legacy_wms_shipment_id=$2) AS labels,
      (SELECT count(*)::int FROM wms.shipping_provider_labels l WHERE l.provider='shipstation' AND l.provider_order_id=$3) AS provider_labels,
      (SELECT count(*)::int FROM wms.outbound_shipment_items s WHERE s.split_root_shipment_item_id=ANY($4::int[]) AND s.split_root_shipment_item_id<>s.id) AS children,
      (SELECT count(*)::int FROM wms.pick_corrections pc WHERE pc.order_item_id=ANY($5::int[]) AND pc.state<>'resolved') AS corrections,
      (SELECT count(*)::int FROM wms.outbound_shipments h WHERE h.shipstation_order_id=$6 AND h.id<>$2) AS competing_provider_headers`,
    [ids.orderId,scope.header_id,String(provider.orderId),members.map(m=>m.source_id),members.map(m=>m.order_item_id),provider.orderId])).rows[0];
  need(counts.headers===1&&counts.members===members.length
    &&["requests","physical_items","labels","provider_labels","children","corrections","competing_provider_headers"].every(k=>counts[k]===0),
    "Physical packages, label records, requests, other headers, splits or unresolved pick corrections require another owner proof");
  return {policy:"historical_shipstation_closed_order_custody_v1" as const,
    authority:"provider_order_closed_not_carrier_possession" as const,scope,members,provider};
}
