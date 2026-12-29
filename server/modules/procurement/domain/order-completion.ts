import {
  orderCompletionSchema, type OrderCompletion, type WorkspaceSnapshot,
} from "@shared/procurement/workspace";

type Stage = OrderCompletion["physical"];
type OwnerIssue = { code: string; message: string };

export type CompletionEvidence = {
  snapshot: WorkspaceSnapshot;
  mismatch?: boolean;
  ap?: { state: "complete" | "open" | "review_required"; issues: readonly OwnerIssue[] };
  valuation?: { complete: boolean; notApplicable: boolean; approvalId: number | null; sourceVersion: string | null; reason: string | null; detail?: string };
};

// The exceptions screen is owned by Purchasing, including alerts raised by
// AP and Costing. A disputed invoice must not suggest counting goods again.
function exceptionStage(issue: WorkspaceSnapshot["exceptions"][number]): "financial" | "physical" | "costing" {
  if (issue.owner === "ap") return "financial";
  if (issue.owner === "costing") return "costing";
  if (issue.owner === "purchasing") {
    const kind = issue.code.replace(/^PO_(OPEN|ACKNOWLEDGED)_/, "");
    if (["MATCH_MISMATCH", "INVOICE_DISPUTED", "CREDIT_MEMO_PENDING", "PAYMENT_FAILED",
      "OVERPAID", "PAST_DUE", "VENDOR_REISSUED_INVOICE"].includes(kind)) return "financial";
    if (["RECEIVE_COST_VARIANCE_SOFT", "RECEIVE_COST_VARIANCE_HARD"].includes(kind)) return "costing";
  }
  return "physical";
}

function physicalStage({ order, balances, sources, exceptions }: WorkspaceSnapshot): Stage {
  const discrepancy = exceptions.find(row => exceptionStage(row) === "physical");
  if (discrepancy || balances.openPieces === null || balances.assignedPieces === null ||
      balances.receivedPieces === null || balances.cancelledPieces === null || !order.lines.length) {
    return { state: "review_required", label: "Check quantities",
      detail: discrepancy?.message ?? "Reconcile the order lines and receipts.",
      actionId: discrepancy?.owner === "shipping" ? "shipments" : discrepancy?.owner === "inventory" ? "putaway"
        : discrepancy?.owner === "purchasing" ? "exceptions" : "review" };
  }
  if (sources.receipts.some(receipt => !["closed", "cancelled"].includes(receipt.status))) {
    return { state: "open", label: "Receiving", detail: "Finish or discard the open receipt.", actionId: "review" };
  }
  if (balances.openPieces || balances.assignedPieces) {
    return { state: "open", label: "Awaiting goods", detail: "Receive the outstanding pieces or review a short delivery.",
      actionId: "receive" };
  }
  if (!["received", "short_closed"].includes(order.physicalStatus)) {
    return { state: "review_required", label: "Check receipt", detail: "Verify the recorded receipt or short closure.", actionId: "review" };
  }
  // A dock receipt counts as received. A pending move to a shelf is a separate
  // warehouse task. An inconsistent movement record above still blocks close.
  return { state: "complete", label: order.physicalStatus === "short_closed" ? "Closed short" : "Received",
    detail: "All pieces are accounted for.", actionId: null };
}

export function isFinancialException(row: WorkspaceSnapshot["exceptions"][number]): boolean {
  return exceptionStage(row) === "financial";
}

function financialStage({ snapshot, ap, mismatch }: CompletionEvidence): Stage {
  const issue = snapshot.exceptions.find(isFinancialException);
  if (!ap || issue || mismatch || ap.state === "review_required" || (ap.state === "complete" && ap.issues.length > 0)) {
    return { state: "review_required", label: "Check bills",
      detail: issue?.message ?? ap?.issues[0]?.message ?? "Reconcile the supplier balance.", actionId: "invoices" };
  }
  if (ap.state !== "complete" || ap.issues.length || snapshot.balances.outstandingCents !== 0 ||
      snapshot.balances.unappliedAdvanceCents !== 0) {
    const payment = Boolean(snapshot.balances.outstandingCents || snapshot.balances.unappliedAdvanceCents);
    return { state: "open", label: payment ? "Payment pending" : "Bills pending",
      detail: ap.issues[0]?.message ?? "Review supplier invoices, payments and credits.", actionId: payment ? "payments" : "invoices" };
  }
  return { state: "complete", label: "Reconciled", detail: "Invoices, payments and credits agree.", actionId: null };
}

function costingStage({ snapshot, valuation }: CompletionEvidence): Stage {
  const issue = snapshot.exceptions.find(row => exceptionStage(row) === "costing");
  if (!valuation || issue || snapshot.costing.status === "review_required" || snapshot.costing.pendingCount === null) {
    return { state: "review_required", label: "Check costs",
      detail: issue?.message ?? "Review the receipt and cost evidence.", actionId: "costing" };
  }
  if (snapshot.costing.pendingCount > 0 || snapshot.costing.status === "pending") {
    return { state: "open", label: "Processing", detail: "Receipt costs are still being applied.", actionId: "costing" };
  }
  if (!valuation.complete) {
    return { state: "open", label: "Provisional", detail: valuation.detail ?? "Review charges and approve final costs.", actionId: "costing" };
  }
  const approved = Number.isSafeInteger(valuation.approvalId) && (valuation.approvalId ?? 0) > 0
    && /^[0-9a-f]{64}$/.test(valuation.sourceVersion ?? "");
  if (valuation.reason || (valuation.notApplicable ? valuation.approvalId !== null : !approved)) {
    return { state: "review_required", label: "Check approval", detail: "Verify the cost approval for this order.", actionId: "costing" };
  }
  return valuation.notApplicable
    ? { state: "not_applicable", label: "No costs", detail: "There are no goods or charges to value.", actionId: null }
    : { state: "complete", label: "Final", detail: "The approved costs are current.", actionId: null };
}

/** Operational status, physical completion and final settlement are distinct.
 * Neither a legacy closed header nor a previous approval constitutes proof. */
export function deriveOrderCompletion(input: CompletionEvidence): OrderCompletion {
  const { order } = input.snapshot;
  if (order.status === "cancelled" || order.physicalStatus === "cancelled") {
    const inactive: Stage = { state: "not_applicable", label: "Cancelled", detail: "This order was cancelled.", actionId: null };
    return orderCompletionSchema.parse({ state: "cancelled", label: "Cancelled", physical: inactive, financial: inactive, costing: inactive });
  }
  if (["draft", "pending_approval"].includes(order.status)) {
    const pending: Stage = { state: "open", label: "Not started", detail: "Complete order setup and supplier dispatch.", actionId: null };
    return orderCompletionSchema.parse({ state: "open", label: "Open", physical: pending, financial: pending, costing: pending });
  }
  const physical = physicalStage(input.snapshot);
  const financial = financialStage(input);
  const costing = costingStage(input);
  const states = [physical, financial, costing].map(stage => stage.state);
  const ready = states.every(state => state === "complete" || state === "not_applicable");
  const review = states.includes("review_required");
  return orderCompletionSchema.parse({
    state: ready ? "closed" : review ? "review_required" : "open",
    label: ready ? "Closed" : review ? "Needs review" : "Open", physical, financial, costing,
  });
}
