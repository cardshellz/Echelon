import type { Pool,PoolClient } from "pg";
import type { ReceivingDiagnosticEvidence } from "@shared/types/receiving-diagnostic";
import { positiveWorkflowId } from "@shared/types/workflow-observability";
import { workflowObserverBuild } from "../../../platform/observability/workflow-events";
import { readReceivingReceiptEvidence } from "../../procurement/receiving-diagnostic.api";
import { readReceivingMovementEvidence } from "../../inventory/receiving-diagnostic.api";

/** Exact receiving snapshot across the two owners, with explicit bounds.
 * Read only; never retry cost, post stock, resolve custody or modify a receipt. */
export async function readReceivingDiagnostic(pool:Pick<Pool,"connect">,receiptId:number) {
  positiveWorkflowId.parse(receiptId);
  const client:PoolClient=await pool.connect();
  let discard=false;
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await client.query("SET LOCAL statement_timeout = '2000ms'");
    const observedAt=new Date((await client.query("SELECT transaction_timestamp() AS snapshot")).rows[0].snapshot).toISOString();
    const receipt=await readReceivingReceiptEvidence(client,receiptId);
    if(!receipt){await client.query("COMMIT");return null;}
    const stock=await readReceivingMovementEvidence(client,receiptId,receipt.lines.map(row=>row.lineId),receipt.linesTruncated);
    const result:ReceivingDiagnosticEvidence={schemaVersion:1,workflow:"procurement.receiving",observedAt,observerBuild:workflowObserverBuild(),
      receipt:receipt.receipt,lines:receipt.lines,costRequests:receipt.costRequests,movements:stock.movements,
      unlinkedMovementObserved:stock.unlinkedMovementObserved,inconsistentMovementLinkObserved:stock.inconsistentMovementLinkObserved,
      coverage:{receiptLines:receipt.linesTruncated?"partial":"bounded_snapshot",
        exactLinkedMovements:receipt.linesTruncated||stock.truncated||stock.inconsistentMovementLinkObserved?"partial":"bounded_snapshot",
        costRequests:receipt.costRequestsTruncated?"partial":"bounded_snapshot",
        legacyUnlinkedMovements:"not_covered",supplierCostValuation:"not_covered",
        currentCustodyDispositions:"not_covered",externalProviderAcceptance:"not_covered"}};
    await client.query("COMMIT");return result;
  }catch(error){
    try{await client.query("ROLLBACK");}catch{discard=true;}
    throw error;
  }finally{client.release(discard);}
}
