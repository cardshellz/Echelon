import { z } from "zod";
import type { InvoiceSettlement } from "@shared/procurement/ap-invoice-settlement";
import { poFinancialEvidenceIdSchema } from "@shared/procurement/po-financial-evidence";
import type { WorkspaceLineBilling, WorkspaceSnapshot } from "@shared/procurement/workspace";
import { CostEvidenceError } from "../../inventory/cost-evidence-values.api";
import { assessApCompletionWithProgress, unresolvedApCompletion, type ApProgressEvidence } from "../domain/ap-completion";
import { sortedIds, type ApCompletion, type ApCompletionEvidence } from "../domain/ap-completion-evidence";
import { buildWorkspaceLineBilling, classifyWorkspaceBilling, type BillingOrderLine } from "../domain/workspace-line-billing";
import type { InspectedAlerts, MatchAlert } from "../domain/workspace-receipt-alerts";
import { readCompletionEvidence } from "../infrastructure/ap-completion.repository";
import { inspectPurchaseOrderInvoiceMatches } from "../infrastructure/purchase-order-invoice-match.repository";
import { PoFinancialEvidenceSourceError } from "../infrastructure/po-financial-evidence.repository";
import { SupplierCreditEvidenceError } from "../infrastructure/supplier-credit-settlement.repository";
import type { ApLedgerDbClient } from "./ap-ledger.service";

export type { ApCompletion } from "../domain/ap-completion-evidence";

interface AssessedOrder {
  source: ApCompletionEvidence["source"] | null;
  completion: ApCompletion;
  progress: ApProgressEvidence;
  invoices: ApCompletionEvidence["invoices"];
}

export interface WorkspaceApEvidence {
  source: ApCompletionEvidence["source"] | null;
  completion: ApCompletion;
  progress: ApProgressEvidence;
  invoiceMatches: ReadonlyMap<number, InvoiceSettlement>;
}

export async function readWorkspaceApEvidence(tx: ApLedgerDbClient, id: number): Promise<WorkspaceApEvidence> {
  const result = (await readApEvidence(tx, [id])).get(id);
  if (!result) throw new PoFinancialEvidenceSourceError();
  // Reuse AP's matched extensions from this snapshot. Only the workspace
  // needs this index, and no invoice detail enters the completion contract.
  return {
    source: result.source, completion: result.completion, progress: result.progress,
    invoiceMatches: new Map(result.invoices.map(invoice => [invoice.id, invoice.match])),
  };
}

export function projectWorkspaceBilling(
  orderId: number, evidence: WorkspaceApEvidence | undefined, orderLines: readonly BillingOrderLine[],
): Map<number, WorkspaceLineBilling> {
  if (!evidence?.source) return new Map();
  return buildWorkspaceLineBilling(orderId, evidence.source, evidence.completion, evidence.invoiceMatches, orderLines);
}

export function projectWorkspaceProgress(
  snapshot: WorkspaceSnapshot, evidence: WorkspaceApEvidence, orderLines: readonly BillingOrderLine[],
  inspection?: InspectedAlerts,
) {
  const billing = projectWorkspaceBilling(Number(snapshot.order.id), evidence, orderLines);
  return classifyWorkspaceBilling(snapshot, evidence.completion, evidence.progress, billing, inspection);
}

export async function readWorkspaceProgress(
  tx: ApLedgerDbClient, snapshot: WorkspaceSnapshot, evidence: WorkspaceApEvidence,
  orderLines: readonly BillingOrderLine[], alerts: readonly MatchAlert[],
) {
  // No second inspection for normal orders. Persisted match alerts must be
  // verified in the same snapshot by the read-only three-way match owner.
  const inspection = alerts.length && !evidence.progress.review && evidence.progress.holds.size
    ? { alerts, match: await inspectPurchaseOrderInvoiceMatches(Number(snapshot.order.id), tx) }
    : undefined;
  return projectWorkspaceProgress(snapshot, evidence, orderLines, inspection);
}

export async function readApCompletion(tx: ApLedgerDbClient, purchaseOrderIds: readonly number[]): Promise<Map<number, ApCompletion>> {
  const rows = await readApEvidence(tx, purchaseOrderIds);
  return new Map([...rows].map(([id, row]) => [id, row.completion]));
}

/** Read only. The caller owns a consistent transaction snapshot. One malformed
 * legacy document must not hide healthy orders. Isolate data errors only;
 * database failures abort the caller's transaction rather than inventing state. */
async function readApEvidence(tx: ApLedgerDbClient, purchaseOrderIds: readonly number[]): Promise<Map<number, AssessedOrder>> {
  const ids = sortedIds(poFinancialEvidenceIdSchema.array().parse(purchaseOrderIds));
  if (!ids.length) return new Map();
  try {
    const evidence = await readCompletionEvidence(tx, ids);
    return new Map(evidence.map(input => [input.source.purchaseOrderId, {
      source: input.source, ...assessApCompletionWithProgress(input), invoices: input.invoices,
    }]));
  } catch (error) {
    if (!(error instanceof CostEvidenceError || error instanceof PoFinancialEvidenceSourceError
      || error instanceof SupplierCreditEvidenceError || error instanceof z.ZodError)) throw error;
    if (ids.length === 1) {
      const code = error instanceof z.ZodError ? "AP_COMPLETION_EVIDENCE_INVALID"
        : error instanceof SupplierCreditEvidenceError ? error.details.code : error.code;
      const completion = unresolvedApCompletion(ids[0], code);
      const progress: ApProgressEvidence = { holds: new Map(), review: { code, message: completion.issues[0].message } };
      return new Map([[ids[0], { source: null, completion, progress, invoices: [] }]]);
    }
    const mid = Math.floor(ids.length / 2);
    const left = await readApEvidence(tx, ids.slice(0, mid));
    const right = await readApEvidence(tx, ids.slice(mid));
    return new Map([...left, ...right]);
  }
}
