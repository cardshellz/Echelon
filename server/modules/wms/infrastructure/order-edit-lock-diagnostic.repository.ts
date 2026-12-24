import type { PoolClient } from "pg";
import { z } from "zod";
import { WMS_WAREHOUSE_STATUS_VALUES } from "@shared/enums/order-status";
const positive=z.number().int().positive();
const schema=z.object({wmsOrderId:positive,warehouseId:positive.nullable(),status:z.enum(WMS_WAREHOUSE_STATUS_VALUES),manualHold:z.boolean()}).strict();
const MAX_LOCKS=50;
/** Only current explicit lock ownership, not historical or inferred order-number matches. */
export async function readCurrentOrderEditLocks(client:PoolClient,operationId:string){
  const id=z.string().uuid().parse(operationId);
  const rows=await client.query(`SELECT id AS "wmsOrderId",warehouse_id AS "warehouseId",warehouse_status AS status,
    (on_hold<>0) AS "manualHold" FROM wms.orders WHERE order_edit_operation_id=$1::uuid ORDER BY id LIMIT ${MAX_LOCKS+1}`,[id]);
  return {currentWarehouseLocks:rows.rows.slice(0,MAX_LOCKS).map(row=>schema.parse(row)),locksTruncated:rows.rows.length>MAX_LOCKS};
}
