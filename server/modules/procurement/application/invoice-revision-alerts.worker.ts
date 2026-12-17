import { db } from "../../../db";
import { logger } from "../../../platform/observability/logger";
import { lockInventoryCostGraph } from "../../inventory/cost-evidence.repository.api";
import {
  completeInvoiceRevisionAlert, deferInvoiceRevisionAlert, listDueInvoiceRevisionAlerts, lockDueInvoiceRevisionAlert,
} from "../infrastructure/invoice-revision-alerts.repository";
import { synchronizePoFinancialExceptionsInTransaction } from "./po-financial-exceptions.service";

export async function processInvoiceRevisionAlertBatch(database: Pick<typeof db, "execute" | "transaction">, now: () => Date) {
  for (const key of await listDueInvoiceRevisionAlerts(database)) {
    try {
      await database.transaction(async tx => {
        // Keep the financial owner's graph -> PO -> alert locking order. Queue
        // deletion and detector writes either commit together or both roll back.
        await lockInventoryCostGraph(tx);
        if (!await lockDueInvoiceRevisionAlert(tx, key)) return;
        const complete = await synchronizePoFinancialExceptionsInTransaction(tx, key.purchase_order_id, { asOf: now() }, true);
        // Unknown evidence preserves those alerts and keeps the obligation due
        // for another pass. An absent PO or all evaluated kinds may be acked.
        if (complete) await completeInvoiceRevisionAlert(tx, key);
        else await deferInvoiceRevisionAlert(tx, key);
      });
    } catch (error) {
      logger.error("procurement.invoice_revision.alert_refresh_failed", {
        revisionId: key.revision_id, purchaseOrderId: key.purchase_order_id, errorType: error instanceof Error ? error.name : "unknown",
      });
      await deferInvoiceRevisionAlert(database, key);
    }
  }
}

let started = false;
export function startInvoiceRevisionAlertWorker() {
  if (started) return;
  started = true;
  let stopping = false;
  let timer: NodeJS.Timeout | undefined;
  const poll = async () => {
    try {
      await processInvoiceRevisionAlertBatch(db, () => new Date());
    } catch (error) {
      logger.error("procurement.invoice_revision.alert_worker_failed", { errorType: error instanceof Error ? error.name : "unknown" });
    } finally {
      if (!stopping) timer = setTimeout(() => void poll(), 30_000).unref();
    }
  };
  void poll();
  return { stop() { stopping = true; clearTimeout(timer); } };
}
