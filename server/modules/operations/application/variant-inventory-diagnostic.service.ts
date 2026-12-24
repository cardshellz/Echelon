import type { Pool } from "pg";
import type { VariantInventoryDiagnostic } from "@shared/types/variant-inventory-diagnostic";
import { positiveWorkflowId } from "@shared/types/workflow-observability";
import { workflowObserverBuild } from "../../../platform/observability/workflow-events";
import { readVariantInventoryEvidence } from "../../inventory/variant-inventory-diagnostic.api";
import { readVariantClaimEvidence } from "../../inventory-planning/variant-claim-diagnostic.api";

/** One read-only snapshot across both existing owners; no allocation or repair. */
export async function readVariantInventoryDiagnostic(pool:Pick<Pool,"connect">,variantId:number,warehouseId:number) {
  positiveWorkflowId.parse(variantId);positiveWorkflowId.parse(warehouseId);
  const client=await pool.connect();
  let discard=false;
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await client.query("SET LOCAL statement_timeout = '2000ms'");
    const observedAt=new Date((await client.query("SELECT transaction_timestamp() AS snapshot")).rows[0].snapshot).toISOString();
    const stock=await readVariantInventoryEvidence(client,variantId,warehouseId);
    const claims=await readVariantClaimEvidence(client,variantId,warehouseId);
    const result:VariantInventoryDiagnostic={
      schemaVersion:1,observedAt,observerBuild:workflowObserverBuild(),variantId,warehouseId,authority:claims.authority,
      levels:stock.levels,lots:stock.lots,outstandingClaimResources:claims.outstandingClaimResources,
      lotAllocations:claims.lotAllocations,recentMovements:stock.recentMovements,
      coverage:{levels:stock.levelsTruncated?"partial":"bounded_snapshot",lots:stock.lotsTruncated?"partial":"bounded_snapshot",
        outstandingClaimResources:claims.resourcesTruncated?"partial":"bounded_snapshot",lotAllocations:claims.allocationsTruncated?"partial":"bounded_snapshot",
        recentMovements:"latest_50_only",catalogIdentity:"not_covered",currentATP:"not_covered",providerQuantity:"not_covered",
        valuationAmounts:"not_covered",immutableQuantityJournal:"not_covered"},
    };
    await client.query("COMMIT");return result;
  }catch(error){
    try{await client.query("ROLLBACK");}catch{discard=true;}
    throw error;
  }finally{client.release(discard);}
}
