import { sql } from "drizzle-orm";
import { refreshReceiptCostProvisionalForLine } from "./purchase-cost-application.service";
import { recordReceiptProvisionalAudit } from "../infrastructure/receipt-invoice-costs.repository";
import { refreshReceiptProvisional } from "../../inventory/cost-application-public.api";
import { costInteger, type CostEvidenceTransaction } from "../../inventory/cost-evidence.repository.api";
import { applyCostRevision, type CostApplicationOptions, type CostComponentWriter } from "../../inventory/apply-cost-revision.api";
import { recordShipmentCostRevisions } from "./shipment-cost-revisions";
export { recordShipmentCostRevisions, prepareShipmentCostRevisions, prepareShipmentCostRevisionBatch } from "./shipment-cost-revisions";

/** A removed last charge or incomplete allocation cannot silently keep the
 * previous valuation final. Retain posted amounts until sources are reviewed. */
export async function holdShipmentValuation(tx: CostEvidenceTransaction, shipmentId: number, actorId: string, at: Date) {
  const { revisions, issues } = await recordShipmentCostRevisions(tx, shipmentId, actorId, at);
  const ids = new Set(revisions.map(row => row.contract.scope.purchaseOrderLineId));
  for (const lineId of ids) {
    const changes = await refreshReceiptProvisional(tx, lineId, [], false);
    await recordReceiptProvisionalAudit(tx, lineId, changes, false, actorId, at);
  }
  return [...issues, ...revisions.flatMap(row => row.contract.issue ? [row.contract.issue] : [])];
}

export async function applyShipmentCostRevisions(tx: CostEvidenceTransaction, shipmentId: number, writer: CostComponentWriter, actorId: string, now: Date, options: CostApplicationOptions = {}) {
  const { revisions, issues } = await recordShipmentCostRevisions(tx, shipmentId, actorId, now);
  const applications = [];
  for (const revision of revisions) applications.push(await applyCostRevision(tx, revision, writer, actorId, now, options));
  const ids = [...new Set(revisions.map(row => row.contract.scope.purchaseOrderLineId))];
  const receiptScoped = ids.length ? (await tx.execute(sql`SELECT id FROM procurement.purchase_order_lines
    WHERE id=ANY(${sql.param(ids)}::int[]) AND receipt_costing_enabled=1`)).rows : [];
  for (const row of receiptScoped) await refreshReceiptCostProvisionalForLine(tx, costInteger(row.id,"purchase line",1), actorId, now);
  return {
    updated: applications.filter((application) => !application.replayed).reduce((sum, application) => sum + application.lotsUpdated, 0),
    total: applications.reduce((sum, application) => sum + application.lotsUpdated, 0),
    status: issues.length > 0 || applications.some((application) => application.status === "review_required") ? "review_required" as const : "applied" as const,
    skipped: [...issues.map((issue) => ({ applicationId: null, reason: issue.code, message: issue.message })),
      ...applications.flatMap((application) => application.issues.map((issue) => ({ applicationId: application.applicationId, reason: issue.code, message: issue.message })))],
    costApplications: applications,
  };
}
