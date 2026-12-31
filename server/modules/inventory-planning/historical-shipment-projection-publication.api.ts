/** Inventory planning owns channel exposure; reviewed WMS projection invokes
 * this transaction-scoped read-only planner fence before committing a header. */
import type { PoolClient } from "pg";
import { prepareHistoricalCustodyPublicationFence } from "./infrastructure/inventory-availability-dispatch-publication";

export async function prepareHistoricalShipmentProjectionPublicationFence(client:PoolClient,variantIds:readonly number[]) {
  if(!variantIds.length||variantIds.some(v=>!Number.isSafeInteger(v)||v<=0)) throw Object.assign(new Error("Exact affected variants required"),{code:"HISTORICAL_PROJECTION_FENCE_REQUIRED"});
  const result=await client.query(`SELECT DISTINCT ON (product_id) id FROM catalog.product_variants
    WHERE product_id IN (SELECT product_id FROM catalog.product_variants WHERE id=ANY($1::int[]))
      AND id=ANY($1::int[]) ORDER BY product_id,id`,[variantIds]);
  const validated=(await client.query("SELECT count(*)::integer AS n FROM catalog.product_variants WHERE id=ANY($1::int[])",[variantIds])).rows[0]?.n;
  if(validated!==new Set(variantIds).size||!result.rows.length) throw Object.assign(new Error("Exact affected variants unavailable"),{code:"HISTORICAL_PROJECTION_FENCE_REQUIRED"});
  const checks:Array<()=>Promise<void>>=[];
  for(const row of result.rows) checks.push(await prepareHistoricalCustodyPublicationFence(client,row.id,undefined,"shipment_projection"));
  return async()=>{for(const check of checks) await check()};
}
