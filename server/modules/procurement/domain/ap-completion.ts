import { isPoLineType } from "@shared/procurement/po-line-type";
import { costFingerprint } from "../../inventory/cost-evidence-values.api";
import { attributedPoFinancialEvidence } from "./po-reviewed-financial-evidence";
import { buildPoFinancialWorkflow } from "./po-financial-workflow";
import { apCompletionSchema, sortedIds, type ApCompletion, type ApCompletionEvidence, type Report } from "./ap-completion-evidence";
import { assessCompletionCredits, type ReturnedCredit } from "./ap-completion-credits";
import { assessSettlement } from "./ap-completion-settlement";

export type ApReceiptHold = { heldPieces: bigint; creditedPieces: bigint };

export interface ApProgressEvidence {
  /** Gross held pieces by PO line and the portion with AP-verified return
   * credits. Null means the hold needs a separate reconciliation. */
  holds: ReadonlyMap<number, ApReceiptHold | null>;
  review: { code: string; message: string } | null;
}

function assessCoverage(input: ApCompletionEvidence, returned: Map<number, ReturnedCredit>, report: Report) {
  const covered = new Map<number, bigint>();
  const holds = new Map<number, ApReceiptHold | null>();
  const invoiced = new Set<number>();
  const activeIds = new Set(input.source.invoices.filter(row => row.status !== "voided").map(row => row.id));
  for (const invoice of input.invoices) {
    if (!activeIds.has(invoice.id)) continue;
    for (const line of invoice.match.lines) {
      if (line.purchaseOrderId !== input.source.purchaseOrderId || line.purchaseOrderLineId === null) continue;
      const id = line.purchaseOrderLineId;
      invoiced.add(id);
      covered.set(id, (covered.get(id) ?? BigInt(0)) + BigInt(line.matchedQty));
      const credit = returned.get(line.invoiceLineId);
      // A paid invoice can still have held units after an override or receipt
      // correction. The open cash balance is capped at zero in both cases.
      const heldPieces = BigInt(line.heldQty);
      const creditedPieces = credit?.pieces ?? BigInt(0);
      const unmatched = heldPieces !== creditedPieces || BigInt(line.heldCents) !== (credit?.cents ?? BigInt(0));
      if (unmatched) {
        report("review_required", "AP_UNMATCHED_INVOICE", "Reconcile unmatched invoice quantities or held amounts.", invoice.id);
      }
      if (!unmatched && !line.heldQty) continue;
      const previous = holds.get(id);
      // Do not use an unrelated delivery or a second invoice to explain
      // a partial credit, a non-product hold or a money-only hold.
      if (previous === null || (credit && unmatched) || line.basis !== "accepted" || !line.heldQty) {
        holds.set(id, null);
        continue;
      }
      holds.set(id, {
        heldPieces: (previous?.heldPieces ?? BigInt(0)) + heldPieces,
        creditedPieces: (previous?.creditedPieces ?? BigInt(0)) + creditedPieces,
      });
    }
  }
  if (!input.lines.length) report("review_required", "AP_ORDER_LINES_MISSING", "Verify the purchase order lines.");
  for (const line of input.lines) {
    const cancelled = line.cancelledQty ?? 0;
    const received = line.receivedQty ?? 0;
    if (![received, line.orderQty, cancelled].every(value => Number.isSafeInteger(value) && value >= 0)
      || !isPoLineType(line.lineType) || cancelled > line.orderQty) {
      report("review_required", "AP_ORDER_LINE_INVALID", "Verify the purchase line quantities and type.");
      continue;
    }
    if (line.lineType !== "product") {
      if (!Number.isSafeInteger(line.lineTotalCents)) {
        report("review_required", "AP_COMMERCIAL_AMOUNT_UNKNOWN", "Verify the signed amount of the purchase adjustment.");
      } else if (line.lineTotalCents !== 0 && !invoiced.has(line.id) && line.status !== "cancelled") {
        report("open", "AP_COMMERCIAL_UNBILLED", "Reconcile every commercial line on the purchase order.");
      }
      continue;
    }
    const billed = covered.get(line.id) ?? BigInt(0);
    if (billed > BigInt(received)) report("review_required", "AP_EXCESS_COVERAGE", "Reconcile duplicate invoice coverage.");
    if (billed < BigInt(received)) report("open", "AP_UNBILLED_GOODS", "Match a supplier invoice to all accepted goods.");
    if (received === 0 && !invoiced.has(line.id) && line.orderQty > cancelled && line.status !== "cancelled"
      && !(line.status === "closed" && line.closeShortReason?.trim())) {
      report("open", "AP_AWAITING_INVOICE", "Verify the supplier invoice or close the unreceived quantity.");
    }
  }
  return holds;
}

export function assessApCompletion(input: ApCompletionEvidence): ApCompletion {
  return assessApCompletionWithProgress(input).completion;
}

/** Keep display-only context separate from the versioned AP decision. A
 * routine open invoice can precede a real problem in the close checklist. */
export function assessApCompletionWithProgress(input: ApCompletionEvidence): {
  completion: ApCompletion; progress: ApProgressEvidence;
} {
  const purchaseOrderId = input.source.purchaseOrderId;
  const matches = new Map(input.invoices.map(invoice => [invoice.id, invoice.match]));
  const workflow = buildPoFinancialWorkflow(attributedPoFinancialEvidence(input.source, matches));
  const issues = new Map<string, ApCompletion["issues"][number]>();
  let review = false;
  let independentReview: ApProgressEvidence["review"] = null;
  const report: Report = (state, code, message, invoiceId = null) => {
    if (state === "review_required") {
      review = true;
      // Prefer the specific settlement reason (e.g. AP_DISPUTED) over
      // the workflow's generic closeout warning when both are available.
      if (code !== "AP_UNMATCHED_INVOICE" && (!independentReview || independentReview.code === "AP_INVOICE_CLOSEOUT")) {
        independentReview = { code, message };
      }
    }
    issues.set(`${code}:${invoiceId}`, { code, message, invoiceId });
  };
  for (const issue of workflow.evidence.reviewReasons) report("review_required", issue.code, issue.message, issue.invoiceId);
  if (workflow.state === "review_required" && !issues.size) {
    report("review_required", "AP_INVOICE_CLOSEOUT", "Review invoice closeout and dispute evidence.");
  }
  assessSettlement(input, report);
  const returned = assessCompletionCredits(input, report);
  const holds = assessCoverage(input, returned, report);
  const assessment = {
    purchaseOrderId, state: review ? "review_required" : issues.size ? "open" : "complete",
    issues: [...issues.values()], workflow,
    invoiceIds: sortedIds(input.invoices.map(row => row.id)),
    paymentIds: sortedIds(input.payments.map(row => row.id)),
    creditIds: sortedIds(input.credits.map(row => row.id)),
  };
  const completion = apCompletionSchema.parse({ ...assessment, version: costFingerprint({ contract: 1, input, assessment }) });
  return { completion, progress: { holds, review: independentReview } };
}

export function unresolvedApCompletion(purchaseOrderId: number, code: string): ApCompletion {
  const issues = [{ code, message: "Verify the original AP evidence before closing this order.", invoiceId: null }];
  const assessment = {
    purchaseOrderId, state: "review_required", issues, invoiceIds: [], paymentIds: [], creditIds: [],
    workflow: { purchaseOrderId, state: "review_required", evidence: {
      purchaseOrderId, state: "review_required", currency: "", invoiceCount: 0, reviewReasons: issues,
      invoicedAmountCents: null, paidAmountCents: null, creditedAmountCents: null, settledAmountCents: null, outstandingAmountCents: null,
    } },
  };
  return apCompletionSchema.parse({ ...assessment, version: costFingerprint({ contract: 1, assessment }) });
}
