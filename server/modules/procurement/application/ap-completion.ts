import { z } from "zod";
import { poFinancialEvidenceIdSchema } from "@shared/procurement/po-financial-evidence";
import { CostEvidenceError } from "../../inventory/cost-evidence-values.api";
import { assessApCompletion, unresolvedApCompletion } from "../domain/ap-completion";
import { sortedIds, type ApCompletion, type ApCompletionEvidence } from "../domain/ap-completion-evidence";
import { readCompletionEvidence } from "../infrastructure/ap-completion.repository";
import { PoFinancialEvidenceSourceError } from "../infrastructure/po-financial-evidence.repository";
import { SupplierCreditEvidenceError } from "../infrastructure/supplier-credit-settlement.repository";
import type { ApLedgerDbClient } from "./ap-ledger.service";

export type { ApCompletion } from "../domain/ap-completion-evidence";

export interface WorkspaceApEvidence {
  source: ApCompletionEvidence["source"] | null;
  completion: ApCompletion;
}

export async function readWorkspaceApEvidence(tx: ApLedgerDbClient, id: number): Promise<WorkspaceApEvidence> {
  const result = (await readApEvidence(tx, [id])).get(id);
  if (!result) throw new PoFinancialEvidenceSourceError();
  return result;
}

export async function readApCompletion(tx: ApLedgerDbClient, purchaseOrderIds: readonly number[]): Promise<Map<number, ApCompletion>> {
  const rows = await readApEvidence(tx, purchaseOrderIds);
  return new Map([...rows].map(([id, row]) => [id, row.completion]));
}

/** Read only. The caller owns a consistent transaction snapshot. One malformed
 * legacy document must not hide healthy orders. Isolate data errors only;
 * database failures abort the caller's transaction rather than inventing state. */
async function readApEvidence(tx: ApLedgerDbClient, purchaseOrderIds: readonly number[]): Promise<Map<number, WorkspaceApEvidence>> {
  const ids = sortedIds(poFinancialEvidenceIdSchema.array().parse(purchaseOrderIds));
  if (!ids.length) return new Map();
  try {
    const evidence = await readCompletionEvidence(tx, ids);
    return new Map(evidence.map(input => [input.source.purchaseOrderId, { source: input.source, completion: assessApCompletion(input) }]));
  } catch (error) {
    if (!(error instanceof CostEvidenceError || error instanceof PoFinancialEvidenceSourceError
      || error instanceof SupplierCreditEvidenceError || error instanceof z.ZodError)) throw error;
    if (ids.length === 1) {
      const code = error instanceof z.ZodError ? "AP_COMPLETION_EVIDENCE_INVALID"
        : error instanceof SupplierCreditEvidenceError ? error.details.code : error.code;
      return new Map([[ids[0], { source: null, completion: unresolvedApCompletion(ids[0], code) }]]);
    }
    const mid = Math.floor(ids.length / 2);
    const left = await readApEvidence(tx, ids.slice(0, mid));
    const right = await readApEvidence(tx, ids.slice(mid));
    return new Map([...left, ...right]);
  }
}
