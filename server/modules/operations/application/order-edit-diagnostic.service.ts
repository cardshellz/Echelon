import type { Pool } from "pg";
import { z } from "zod";
import type { OrderEditDiagnosticEvidence } from "@shared/types/order-edit-diagnostic";
import { workflowObserverBuild } from "../../../platform/observability/workflow-events";
import { readOrderEditOperationEvidence } from "../../order-edits/order-edit-diagnostic.api";
import { readCurrentOrderEditLocks } from "../../wms/order-edit-lock-diagnostic.api";

/** One bounded read-only snapshot. No provider calls, repair, hold release or payment. */
export async function readOrderEditDiagnostic(pool:Pick<Pool,"connect">,operationId:string){
  const id=z.string().uuid().parse(operationId);
  const client=await pool.connect();let discard=false;
  try{
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await client.query("SET LOCAL statement_timeout = '2000ms'");
    const observedAt=new Date((await client.query("SELECT transaction_timestamp() AS snapshot")).rows[0].snapshot).toISOString();
    const record=await readOrderEditOperationEvidence(client,id);
    if(!record){await client.query("COMMIT");return null;}
    const locks=await readCurrentOrderEditLocks(client,id);
    const result:OrderEditDiagnosticEvidence={schemaVersion:1,observedAt,observerBuild:workflowObserverBuild(),operation:record.operation,
      providerHoldReceipts:record.providerHoldReceipts,currentWarehouseLocks:locks.currentWarehouseLocks,
      coverage:{currentWarehouseLocks:locks.locksTruncated?"partial":"bounded_snapshot",providerHoldReceipts:record.holdsTruncated?"partial":"bounded_snapshot",
        eventHistory:"not_covered",externalProviderAcceptance:"not_covered",currentCommercialContents:"not_covered",financialSettlement:"not_covered"}};
    await client.query("COMMIT");return result;
  }catch(error){try{await client.query("ROLLBACK");}catch{discard=true;}throw error;}finally{client.release(discard);}
}
