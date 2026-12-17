import { z } from "zod";
import { paymentCalendarDateToUtc } from "@shared/procurement/ap-payment-contract";
import { paymentCorrectionPlanSchema, type PaymentCorrectionPlan } from "@shared/procurement/payment-correction";
import { readCommandAuthorityActor } from "../../identity/command-authority.api";
import { costFingerprint, lockInventoryCostGraph } from "../../inventory/cost-evidence.repository.api";
import { PaymentCorrectionError, reviewPaymentCorrection, type PaymentCorrectionReview } from "../domain/payment-correction";
import { hasConflictingCapture, readPaymentCorrectionEvidence } from "../infrastructure/payment-correction.repository";
import { assertInvoiceSettlementEvidence } from "../infrastructure/supplier-credit-settlement.repository";
import {
  executeApPaymentCommandInTransaction, runApPaymentCommandPostCommit, type ApLedgerCommandOutcome, type ApLedgerDbClient,
} from "./ap-ledger.service";
import { isAgentAccount } from "./workspace/authority/policy";

export { PaymentCorrectionError, type PaymentCorrectionReview };

const id = z.number().int().positive().max(2_147_483_647);
const requestSchema = z.object({
  invoiceId: id, actorId: z.string().min(1).max(100), plan: paymentCorrectionPlanSchema, at: z.date(),
}).strict();
const approvalSchema = z.object({ reason: z.string().trim().min(1).max(2_000), at: z.date() });

function changed(): never {
  throw new PaymentCorrectionError("AP_CORRECTION_PAYMENT_CHANGED", "Payment evidence changed. Reload this bill and review the correction again.");
}

function deny(): never {
  throw new PaymentCorrectionError("AP_CORRECTION_PERMISSION", "A human purchasing approver with edit access must review these payments.", 403);
}

async function authorizePaymentCorrection(tx: ApLedgerDbClient, actorId: string, lock = true): Promise<void> {
  if (!actorId || actorId !== actorId.trim() || actorId.length > 100 || isAgentAccount(actorId)) deny();
  if (lock) await lockInventoryCostGraph(tx);
  const actor = await readCommandAuthorityActor(tx, actorId, { lock });
  if (!actor.active || actor.userId !== actorId
    || !["purchasing:view", "purchasing:edit", "purchasing:approve"].every(grant => actor.permissions.includes(grant))) deny();
}

function approval(review: PaymentCorrectionReview, actorId: string, reason: string, at: Date) {
  if (review.actorId !== actorId) deny();
  const { version, ...evidence } = review;
  if (costFingerprint(evidence) !== version) changed();
  const parsed = approvalSchema.safeParse({ reason, at });
  if (!parsed.success) {
    throw new PaymentCorrectionError("AP_CORRECTION_APPROVAL_INVALID", "Check the payment correction reason and approval time.", 400);
  }
  return parsed.data;
}

/** Read and verify inside the invoice owner's transaction. The old bill can
 * have excess cash. Its revised amount is verified separately before posting. */
export async function planPaymentCorrection(
  tx: ApLedgerDbClient,
  input: { invoiceId: number; actorId: string; plan: PaymentCorrectionPlan; at: Date },
  lock = true,
): Promise<PaymentCorrectionReview> {
  const request = requestSchema.safeParse(input);
  if (!request.success) {
    throw new PaymentCorrectionError("AP_CORRECTION_INPUT_INVALID", "Check the bill, payment references, dates and amounts.", 400);
  }
  const { invoiceId, actorId, plan, at } = request.data;
  await authorizePaymentCorrection(tx, actorId, lock);
  const source = await readPaymentCorrectionEvidence(tx, invoiceId, lock);
  const review = reviewPaymentCorrection(source, plan, actorId, at);
  if (!lock && plan.payments.length) changed();
  for (const [index, capture] of plan.payments.entries()) {
    if (await hasConflictingCapture(tx, review.vendorId, capture, index === 0 ? plan.replacePaymentId : undefined)) {
      throw new PaymentCorrectionError("AP_CORRECTION_PAYMENT_DUPLICATE", "A payment may already record this capture. Review the original payment before continuing.");
    }
  }
  return review;
}

type PaymentCorrectionEffects = { affectedPurchaseOrderIds: Set<number> };

function collectEffects(
  outcome: ApLedgerCommandOutcome, command: "void_payment" | "record_payment", invoiceId: number,
  paymentId: number, effects?: PaymentCorrectionEffects,
): void {
  if (outcome.command !== command || outcome.entityType !== "payment" || outcome.entityId !== paymentId
    || outcome.affectedInvoiceIds.length !== 1 || outcome.affectedInvoiceIds[0] !== invoiceId
    || outcome.affectedPaymentIds.length !== 1 || outcome.affectedPaymentIds[0] !== paymentId
    || !z.array(id).safeParse(outcome.affectedPurchaseOrderIds).success) changed();
  for (const poId of outcome.affectedPurchaseOrderIds) effects?.affectedPurchaseOrderIds.add(poId);
}

/** Call once after a new transaction commits. Preview and replay have no effects. */
export async function runPaymentCorrectionHooks(ids: number[]): Promise<void> {
  await runApPaymentCommandPostCommit({ affectedPurchaseOrderIds: ids });
}

/** Run before any bill edits. Both the retirement and its successor use the
 * existing ledger writer, with no separate commit or external money movement. */
export async function voidPaymentForCorrection(
  tx: ApLedgerDbClient, review: PaymentCorrectionReview, actorId: string, reason: string, at: Date,
  effects?: PaymentCorrectionEffects,
): Promise<void> {
  const approved = approval(review, actorId, reason, at);
  const current = await planPaymentCorrection(tx, { invoiceId: review.invoiceId, actorId, plan: review.plan, at: approved.at });
  if (current.version !== review.version) changed();
  const paymentId = current.plan.replacePaymentId;
  if (paymentId === undefined) return;
  const result = await executeApPaymentCommandInTransaction("void_payment", {
    userId: actorId, paymentId, reason: approved.reason, now: approved.at,
  }, tx);
  if (!("status" in result) || result.status !== "voided") changed();
  collectEffects(result.apLedgerOutcome, "void_payment", current.invoiceId, paymentId, effects);
}

/** The invoice owner has now revised and rebalanced this same document.
 * Recheck retained cash before posting, then verify exact saved applications.
 * Only the enclosing correction command can commit and return the receipt. */
export async function recordCorrectedPayments(
  tx: ApLedgerDbClient, review: PaymentCorrectionReview, actorId: string, reason: string, at: Date,
  effects?: PaymentCorrectionEffects,
): Promise<number[]> {
  const approved = approval(review, actorId, reason, at);
  const { invoiceId, vendorId, projectedPaidCents } = review;
  const checked = paymentCorrectionPlanSchema.safeParse(review.plan);
  if (!checked.success) changed();
  const plan = checked.data;
  await authorizePaymentCorrection(tx, actorId);
  const source = await readPaymentCorrectionEvidence(tx, invoiceId);
  const retained = reviewPaymentCorrection(source, { payments: [] }, actorId, approved.at);
  if (retained.vendorId !== vendorId || retained.retainedVersion !== review.retainedVersion
    || retained.retainedPaidCents !== review.retainedPaidCents) changed();
  if (projectedPaidCents > source.invoice.invoicedAmountCents) {
    throw new PaymentCorrectionError("AP_CORRECTION_EXCEEDS_BILL", "The corrected payments exceed the revised invoice amount.");
  }
  await assertInvoiceSettlementEvidence(tx, source.invoice);
  const ids: number[] = [];
  for (const capture of plan.payments) {
    const result = await executeApPaymentCommandInTransaction("record_payment", {
      userId: actorId, now: approved.at,
      payment: {
        ...capture, vendorId, currency: "USD", createdBy: actorId, notes: approved.reason,
        paymentDate: paymentCalendarDateToUtc(capture.paymentDate), paymentCalendarDate: capture.paymentDate,
        allocations: [{ vendorInvoiceId: invoiceId, appliedAmountCents: capture.totalAmountCents }],
      },
    }, tx);
    const saved = z.object({ id, status: z.literal("completed") }).safeParse(result);
    if (!saved.success || ids.includes(saved.data.id)) changed();
    collectEffects(result.apLedgerOutcome, "record_payment", invoiceId, saved.data.id, effects);
    ids.push(saved.data.id);
  }

  const after = await readPaymentCorrectionEvidence(tx, invoiceId);
  const final = reviewPaymentCorrection(after, { payments: [] }, actorId, approved.at);
  const unchanged = final.before.filter(row => !ids.includes(row.paymentId));
  if (final.vendorId !== vendorId || final.projectedPaidCents !== projectedPaidCents
    || costFingerprint(unchanged) !== review.retainedVersion) changed();
  for (const [index, paymentId] of ids.entries()) {
    const saved = final.before.find(row => row.paymentId === paymentId);
    const expected = plan.payments[index];
    if (!saved?.canReplace || saved.paymentDateSource !== "recorded_calendar_date"
      || saved.paymentDate !== expected.paymentDate || saved.paymentMethod !== expected.paymentMethod
      || saved.referenceNumber !== expected.referenceNumber || saved.totalAmountCents !== expected.totalAmountCents) changed();
  }
  await assertInvoiceSettlementEvidence(tx, after.invoice);
  return ids;
}
