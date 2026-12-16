import { sql } from "drizzle-orm";
import { z } from "zod";
import {
  valuationApprovalInputSchema, valuationApprovalResultSchema, valuationOrderIdSchema, valuationPreviewSchema, valuationVersionSchema,
  type ValuationApprovalInput,
} from "@shared/procurement/valuation-approval";
import { createDrizzleFinancialCommandRepository } from "../../../platform/commands/command-results.repository";
import {
  FinancialCommandError, runTransactionalFinancialCommand, type FinancialCommandDescriptor,
} from "../../../platform/commands/transactional-command.service";
import { applyCostRevision, refreshReceiptProvisional, type CostRevisionApplicationResult } from "../../inventory/cost-application-public.api";
import { costFingerprint, CostEvidenceError } from "../../inventory/cost-evidence-values.api";
import { COGSService } from "../../inventory/cogs.service.api";
import { PoQuantityAmendmentError } from "../domain/po-quantity-amendment.policy";
import { valuationDeltas } from "../domain/valuation-approval";
import type { AmendmentDatabase, AmendmentTransaction } from "../infrastructure/po-quantity-amendment.repository";
import { insertValuationApproval, readValuationDependencies, recordValuationImpact } from "../infrastructure/valuation-approval.repository";
import { recordReceiptProvisionalAudit } from "../infrastructure/receipt-invoice-costs.repository";
import { readApprovedValuationLines } from "./cost-source-evidence-public";
import { prepareValuationSources } from "./valuation-sources";
import { readInvoiceCorrectionInventoryValues } from "./invoice-correction-cost-values";
import { buildCostDestinationImpact } from "./cost-change-impact";
import { projectPoAmendmentReturnedCosts } from "./po-amendment-return-impact";

export function valuationCommandScope(sourceVersion: string) {
  return { method: "POST", routeTemplate: "/api/cost-revisions/:id/finalizations",
    resourceKey: `valuation:${valuationVersionSchema.parse(sourceVersion)}`, commandName: "procurement.valuation.finalize" };
}

function stale(): never {
  throw new CostEvidenceError("VALUATION_PREVIEW_STALE", "Costs, receipts or sales changed. Review the latest impact before approving.");
}

type Approval = { sourceVersion: string; input: ValuationApprovalInput; commandKey: string };

function hasProvisionalReceipts(data: Awaited<ReturnType<typeof readValuationDependencies>>): boolean {
  const lines = new Set(data.evidence.map(row => row.id));
  const roots = new Set(data.evidence.flatMap(row => row.graph.origins)
    .filter(origin => lines.has(Number(origin.purchase_order_line_id))).map(origin => Number(origin.inventory_lot_id)));
  return data.evidence.some(row => row.graph.lots.some(lot => roots.has(Number(lot.id)) && lot.cost_provisional !== 0));
}

/** The approved set, exact Inventory writer and after-state proof share one
 * transaction. A preview stages the same approval inside a rolled-back savepoint.
 * Sequence IDs for newly written evidence never enter the preview fingerprint. */
async function execute(tx: AmendmentTransaction, orderId: number, actorId: string, at: Date, approval?: Approval) {
  if (!actorId.trim() || !Number.isFinite(at.getTime())) throw new CostEvidenceError("VALUATION_AUTHORITY_REQUIRED", "Sign in to approve costs.");
  const { before, revisions, sources, charges, sourceVersion, head, lineIds } =
    await prepareValuationSources(tx, orderId, actorId, at);
  const confirmation = charges.length ? "all_confirmed" : "no_charges";
  const finalized = head?.sourceVersion === sourceVersion && !hasProvisionalReceipts(before);
  if (approval && (approval.input.chargeConfirmation !== confirmation || finalized || approval.sourceVersion !== sourceVersion)) stale();
  const priorValues = await readInvoiceCorrectionInventoryValues(tx, before);
  const applications: CostRevisionApplicationResult[] = [];
  let approvalId = head?.evidence.id ?? null;
  if (!finalized) {
    approvalId = await insertValuationApproval(tx, {
      orderId, previousId: approvalId, sourceVersion, confirmation, actorId, at,
      previewVersion: approval?.input.previewVersion ?? "0".repeat(64), commandKey: approval?.commandKey ?? "preview",
      revisionIds: revisions.map(row => row.id),
    });
    if ((await readApprovedValuationLines(tx, lineIds)).length !== lineIds.length)
      throw new CostEvidenceError("VALUATION_INCOMPLETE", "Review the unresolved or superseded cost sources before finalizing.");
    const writer = new COGSService(tx);
    for (const revision of revisions) {
      const result = await applyCostRevision(tx, revision, writer, actorId, at);
      if (result.status !== "applied" || result.issues.length) throw new CostEvidenceError("VALUATION_APPLICATION_BLOCKED",
        result.issues[0]?.message ?? "Resolve inventory cost history before finalizing.");
      applications.push(result);
    }
    for (const lineId of lineIds) {
      const selected = revisions.filter(row => row.contract.scope.purchaseOrderLineId === lineId
        && row.contract.component !== "landed").map(row => row.contract);
      const changes = await refreshReceiptProvisional(tx, lineId, selected, true);
      await recordReceiptProvisionalAudit(tx, lineId, changes, true, actorId, at);
    }
  }
  const after = finalized ? before : await readValuationDependencies(tx, lineIds);
  if (hasProvisionalReceipts(after)) throw new CostEvidenceError("VALUATION_RECEIPT_UNCONFIRMED",
    "Verify supplier and shipment coverage for all received units before finalizing costs.");
  const afterValues = new Map((await readInvoiceCorrectionInventoryValues(tx, after)).map(row => [row.lotId, row]));
  if (afterValues.size !== priorValues.length) throw new Error("Valuation changed inventory membership.");
  const inventory = priorValues.map(row => {
    const next = afterValues.get(row.lotId);
    if (!next || next.onHandUnits !== row.onHandUnits) throw new Error("Valuation changed physical quantities.");
    if (row.onHandValueMills === null || next.onHandValueMills === null)
      throw new CostEvidenceError("VALUATION_STOCK_UNKNOWN", "Verify on-hand costs for " + row.lotNumber + " before approving.");
    return { lotId: row.lotId, lotNumber: row.lotNumber, onHandUnits: row.onHandUnits,
      beforeMills: row.onHandValueMills, afterMills: next.onHandValueMills };
  });
  const impact = buildCostDestinationImpact(before, after);
  const returnedCosts = applications.flatMap(result => projectPoAmendmentReturnedCosts(result).returnedCosts ?? []);
  const measured = { purchaseOrderId: orderId, sourceVersion, state: finalized ? "finalized" : "ready",
    previous: head?.evidence ?? null, charges, sources, inventory, impact, returnedCosts,
    deltaMills: valuationDeltas({ inventory, impact, returnedCosts }) };
  const preview = valuationPreviewSchema.parse({ ...measured, previewVersion: costFingerprint({ contract: 1, actorId, measured }) });
  if (approval && approval.input.previewVersion !== preview.previewVersion) stale();
  if (approvalId === null) throw new Error("Missing valuation approval.");
  if (!finalized) await recordValuationImpact(tx, approvalId, preview, actorId, at, applications.map(row => row.applicationId));
  return valuationApprovalResultSchema.parse({ approvalId, preview });
}

export function createValuationApprovalService(database: AmendmentDatabase, clock: () => Date) {
  const repository = createDrizzleFinancialCommandRepository(database);
  return {
    preview(orderId: number, actorId: string) {
      valuationOrderIdSchema.parse(orderId);
      return database.transaction(async tx => {
        await tx.execute(sql`SAVEPOINT valuation_preview`);
        try { return (await execute(tx, orderId, actorId, clock())).preview; }
        finally {
          await tx.execute(sql`ROLLBACK TO SAVEPOINT valuation_preview`);
          await tx.execute(sql`RELEASE SAVEPOINT valuation_preview`);
        }
      });
    },
    async approve(sourceVersion: string, body: unknown, actorId: string, descriptor: FinancialCommandDescriptor) {
      const input = valuationApprovalInputSchema.parse(body);
      const scope = valuationCommandScope(sourceVersion);
      if (descriptor.actorType !== "user" || descriptor.actorId !== actorId || descriptor.commandName !== scope.commandName ||
        descriptor.routeTemplate !== scope.routeTemplate || descriptor.method !== scope.method || descriptor.resourceKey !== scope.resourceKey)
        throw new FinancialCommandError("This valuation does not match the approval request.", 400, "VALUATION_SCOPE_INVALID");
      const result = await runTransactionalFinancialCommand({
        descriptor, repository,
        classifyFailure(error) {
          if (error instanceof CostEvidenceError || error instanceof PoQuantityAmendmentError) {
            return { kind: "rejected", httpStatus: error instanceof PoQuantityAmendmentError ? error.statusCode : 409,
              body: { code: error.code, error: error.message }, errorCode: error.code, errorMessage: error.message };
          }
          if (error instanceof z.ZodError) return { kind: "rejected", httpStatus: 422, errorCode: "VALUATION_EVIDENCE_INVALID",
            errorMessage: "Verify costs and receipt evidence.", body: { code: "VALUATION_EVIDENCE_INVALID", error: "Verify costs and receipt evidence." } };
          return { kind: "retryable", errorCode: "VALUATION_RETRY", errorMessage: "Cost approval could not be confirmed. Retry this approval." };
        },
        work: async tx => {
          const saved = await execute(tx, input.purchaseOrderId, actorId, clock(), { sourceVersion, input, commandKey: descriptor.idempotencyKey });
          return { httpStatus: 200, body: saved, resultId: saved.approvalId, resultType: "valuation_approval" };
        },
      });
      if (result.httpStatus === 200) {
        const verified = valuationApprovalResultSchema.safeParse(result.body);
        if (!verified.success || verified.data.preview.purchaseOrderId !== input.purchaseOrderId ||
          verified.data.preview.sourceVersion !== sourceVersion || verified.data.preview.previewVersion !== input.previewVersion)
          throw new FinancialCommandError("Saved costs could not be verified. Retry this approval.", 503, "VALUATION_RESULT_INVALID");
      }
      return result;
    },
  };
}
