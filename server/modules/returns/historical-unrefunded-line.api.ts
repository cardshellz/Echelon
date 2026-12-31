/** Returns owner read-only evidence for a reviewed historical, unrefunded line.
 * Caller owns a SERIALIZABLE preview/apply transaction and locked warehouse
 * order and line. Any return reservation, legacy item, journal or ambiguous
 * order-level attribution blocks the historical custody exception. */
import type { PoolClient } from "pg";

export async function readHistoricalUnaffectedLineReturnProof(
  client:PoolClient, input:{wmsOrderId:number;wmsOrderItemId:number;omsOrderId:string;omsOrderLineId:string},
) {
  const result=await client.query(`SELECT
    COALESCE((SELECT claimed_quantity::text FROM returns.customer_return_claimed_quantities WHERE wms_order_item_id=$2),'0') AS claimed,
    (SELECT count(*)::int FROM wms.return_items WHERE order_item_id=$2 OR oms_order_line_id=$4::bigint) AS warehouse_return_items,
    (SELECT count(*)::int FROM returns.return_case_items WHERE oms_order_line_id=$4::bigint OR wms_order_item_id=$2) AS commercial_return_items,
    (SELECT count(*)::int FROM inventory.inventory_transactions t
      LEFT JOIN wms.order_items wi ON wi.id=t.order_item_id
      WHERE t.transaction_type='return' AND (t.order_item_id=$2 OR
        (t.order_id=$1 AND (wi.id IS NULL OR wi.order_id<>$1)))) AS physical_return_or_ambiguous_journals,
    (SELECT count(*)::int FROM wms.returns ret WHERE ret.order_id=$1 AND
      NOT EXISTS(SELECT 1 FROM wms.return_items ri WHERE ri.return_id=ret.id)) AS unallocated_warehouse_return_headers,
    (SELECT count(*)::int FROM wms.returns ret JOIN wms.return_items ri ON ri.return_id=ret.id
      WHERE ret.order_id=$1 AND NOT EXISTS(SELECT 1 FROM wms.order_items wi
        JOIN oms.oms_order_lines ol ON ol.id=wi.oms_order_line_id AND ol.order_id=$3::bigint
        WHERE wi.order_id=$1 AND (ri.order_item_id IS NOT NULL OR ri.oms_order_line_id IS NOT NULL)
          AND (ri.order_item_id IS NULL OR ri.order_item_id=wi.id)
          AND (ri.oms_order_line_id IS NULL OR ri.oms_order_line_id=ol.id))) AS unallocated_warehouse_return_items,
    (SELECT count(*)::int FROM returns.return_cases rc WHERE rc.oms_order_id=$3::bigint AND
      NOT EXISTS(SELECT 1 FROM returns.return_case_items ci WHERE ci.return_case_id=rc.id)) AS unallocated_commercial_return_cases,
    (SELECT count(*)::int FROM returns.return_cases rc JOIN returns.return_case_items ci ON ci.return_case_id=rc.id
      WHERE rc.oms_order_id=$3::bigint AND NOT EXISTS(SELECT 1 FROM wms.order_items wi
        JOIN oms.oms_order_lines ol ON ol.id=wi.oms_order_line_id AND ol.order_id=$3::bigint
        WHERE wi.order_id=$1 AND (ci.wms_order_item_id IS NOT NULL OR ci.oms_order_line_id IS NOT NULL)
          AND (ci.wms_order_item_id IS NULL OR ci.wms_order_item_id=wi.id)
          AND (ci.oms_order_line_id IS NULL OR ci.oms_order_line_id=ol.id))) AS unallocated_commercial_return_items`,
    [input.wmsOrderId,input.wmsOrderItemId,input.omsOrderId,input.omsOrderLineId]);
  const row=result.rows[0];
  if(result.rows.length!==1||row.claimed!=="0"||row.warehouse_return_items!==0||row.commercial_return_items!==0||
    row.physical_return_or_ambiguous_journals!==0||row.unallocated_warehouse_return_headers!==0||
    row.unallocated_warehouse_return_items!==0||row.unallocated_commercial_return_cases!==0||row.unallocated_commercial_return_items!==0){
    throw Object.assign(new Error("Historical unrefunded source has actual or ambiguous return evidence"),{code:"HISTORICAL_DISPATCH_RETURN_EVIDENCE_CONFLICT"});
  }
  return {policy:"historical_unrefunded_line_no_return_v1" as const,...input,evidence:row};
}
