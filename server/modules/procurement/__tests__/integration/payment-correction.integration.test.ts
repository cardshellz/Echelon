import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PaymentCorrectionPlan } from "@shared/procurement/payment-correction";
import type { PaymentCorrectionReview } from "../../application/payment-correction.service";
import { PaymentAcceptanceFixture, PAYMENT_ACTORS, PAYMENT_FLOW, flowPayment } from "./payment-controlled-acceptance.fixture";

const url = process.env.ECHELON_TEST_DATABASE_URL;
const run = url && process.env.ECHELON_TEST_DATABASE_DISPOSABLE === "true" ? describe : describe.skip;
const at = new Date("2026-09-30T11:00:00Z");
const reason = "Matched the retained wire advice and card statement";
const actorId = PAYMENT_ACTORS.owner;
const invoiceId = PAYMENT_FLOW.invoiceA;
const wire = { paymentDate: "2026-09-08", paymentMethod: "wire", referenceNumber: "SYNTHETIC-UAT-WIRE", totalAmountCents: 90_000 } as const;
const card = { paymentDate: "2026-09-16", paymentMethod: "credit_card", referenceNumber: "CARD-100", totalAmountCents: 10_000 } as const;

run.sequential("AP corrections preserve payment history and reproject linked purchase orders", () => {
  const fixture = new PaymentAcceptanceFixture();
  let db: typeof import("../../../../db").db;
  let owner: typeof import("../../application/payment-correction.service");
  beforeAll(async () => {
    await fixture.start(url!);
    ({ db } = await import("../../../../db"));
    owner = await import("../../application/payment-correction.service");
  });
  afterAll(() => fixture.stop());
  beforeEach(() => fixture.reset());

  function review(plan: PaymentCorrectionPlan, actor: string = actorId) {
    return db.transaction(tx => owner.planPaymentCorrection(tx, { invoiceId, actorId: actor, plan, at }));
  }

  function submit(approved: PaymentCorrectionReview, actor: string = actorId) {
    return db.transaction(async tx => {
      await owner.voidPaymentForCorrection(tx, approved, actor, reason, at);
      return owner.recordCorrectedPayments(tx, approved, actor, reason, at);
    });
  }

  async function record(amount = 100_000, reference: string = wire.referenceNumber, id: number = invoiceId) {
    const response = await fixture.request("/api/ap-payments", {
      key: "payment-correction-test-" + reference, body: { ...flowPayment(amount, id), referenceNumber: reference },
    });
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    return response.body.id!;
  }

  async function checkProjection(paid: number, balance: number) {
    const status = balance ? "partially_paid" : "paid";
    const snapshot = await fixture.graph();
    expect(snapshot.purchaseOrders[0]).toMatchObject({ id: PAYMENT_FLOW.poA, paid_total_cents: String(paid),
      outstanding_cents: String(balance), financial_status: status, status: "received", physical_status: "received" });
    expect(snapshot.invoices[0]).toMatchObject({ id: invoiceId, paid_amount_cents: String(paid), balance_cents: String(balance), status });
    const { createPoFinancialEvidenceService } = await import("../../application/po-financial-evidence.service");
    expect(await createPoFinancialEvidenceService(db).readWorkflow(PAYMENT_FLOW.poA)).toMatchObject({
      state: balance ? "payment_due" : "settled", evidence: { state: "complete",
        paidAmountCents: paid, outstandingAmountCents: balance, reviewReasons: [] },
    });
    return snapshot;
  }

  it("replaces a posted wire in place on the same bill and captures an existing card payment without changing stock", async () => {
    const previousId = await record();
    const retainedId = await record(110_000, "RETAINED");
    const before = await fixture.graph();
    const correction = await review({ replacePaymentId: previousId, payments: [wire] });
    expect(correction).toMatchObject({
      projectedPaidCents: 200_000, retainedPaidCents: 110_000,
      before: [{ paymentId: previousId, paymentDate: "2026-09-10", paymentDateSource: "legacy_timestamp", canReplace: true }, { paymentId: retainedId }],
    });
    expect(await fixture.graph()).toEqual(before);
    const [newId] = await submit(correction);
    const after = await checkProjection(200_000, 10_000);
    expect(after.payments).toHaveLength(3);
    expect(after.payments[0]).toMatchObject({
      id: previousId, status: "voided", reference_number: wire.referenceNumber,
      total_amount_cents: "100000", void_reason: reason, voided_by: actorId,
    });
    expect(after.payments[1]).toEqual(before.payments[1]);
    expect(after.payments[2]).toMatchObject({ id: newId, total_amount_cents: "90000" });
    expect((await fixture.pool.query("SELECT payment_calendar_date::text AS day FROM procurement.ap_payments WHERE id=$1", [newId])).rows)
      .toEqual([{ day: wire.paymentDate }]);
    expect(after.allocations.slice(0, 2)).toEqual(before.allocations);
    const paymentHistory = await review({ payments: [] });
    expect(paymentHistory.applications).toEqual(after.allocations.map(row => ({
      allocationId: row.id, paymentId: row.ap_payment_id, invoiceId: row.vendor_invoice_id, appliedAmountCents: Number(row.applied_amount_cents),
    })));
    expect(paymentHistory.before).toMatchObject([
      { paymentId: retainedId, paymentDateSource: "legacy_timestamp" },
      { paymentId: newId, paymentDate: wire.paymentDate, paymentDateSource: "recorded_calendar_date" },
    ]);
    expect(paymentHistory.sourceVersion).not.toBe(correction.sourceVersion);
    expect(after.audits.slice(before.audits.length).map(row => row.action)).toEqual(
      expect.arrayContaining(["ap_ledger.void_payment", "ap_ledger.record_payment"]));
    const [cardId] = await submit(await review({ payments: [card] }));
    const paid = await checkProjection(210_000, 0);
    expect(paid.payments[3]).toMatchObject({ id: cardId, reference_number: card.referenceNumber, payment_method: "credit_card" });
    expect(paid.inventory).toEqual(before.inventory);
    expect(paid.invoiceLines).toEqual(before.invoiceLines);
  });

  it("collects each linked order from both AP writes and runs its detection hook once after commit", async () => {
    const previousId = await record();
    const reviewed = await review({ replacePaymentId: previousId, payments: [wire, card] });
    const detector = vi.spyOn(await import("../../application/po-exceptions.service"), "detectFinancialExceptions");
    try {
      const retired = { affectedPurchaseOrderIds: new Set<number>() };
      const posted = { affectedPurchaseOrderIds: new Set<number>() };
      await db.transaction(async tx => {
        await owner.voidPaymentForCorrection(tx, reviewed, actorId, reason, at, retired);
        await owner.recordCorrectedPayments(tx, reviewed, actorId, reason, at, posted);
        expect(detector).not.toHaveBeenCalled();
      });
      expect([...retired.affectedPurchaseOrderIds]).toEqual([PAYMENT_FLOW.poA]);
      expect([...posted.affectedPurchaseOrderIds]).toEqual([PAYMENT_FLOW.poA]);
      await owner.runPaymentCorrectionHooks([]);
      expect(detector).not.toHaveBeenCalled();
      await owner.runPaymentCorrectionHooks([...retired.affectedPurchaseOrderIds, ...posted.affectedPurchaseOrderIds]);
      expect(detector.mock.calls).toEqual([[PAYMENT_FLOW.poA]]);
    } finally {
      detector.mockRestore();
    }
  });

  it("saves the successor and missing capture in reviewed order and blocks concurrent replay outside the command receipt", async () => {
    const previousId = await record();
    const reviewed = await review({ replacePaymentId: previousId, payments: [wire, card] });
    const attempts = await Promise.allSettled([submit(reviewed), submit(reviewed)]);
    const stored = attempts.filter(result => result.status === "fulfilled");
    expect(stored).toHaveLength(1);
    const after = await checkProjection(100_000, 110_000);
    expect(stored[0]).toMatchObject({ value: after.payments.slice(1).map(row => row.id) });
    expect(after.payments.map(row => row.status)).toEqual(["voided", "completed", "completed"]);
    expect(after.payments.slice(1).map(row => row.payment_method)).toEqual(["wire", "credit_card"]);
  });

  it("rolls back the retirement and all projections when the revised payments exceed the bill or accepted amount", async () => {
    const previousId = await record();
    const before = await fixture.graph();
    const over = await review({ replacePaymentId: previousId, payments: [{ ...wire, totalAmountCents: 210_001 }] });
    await expect(submit(over)).rejects.toMatchObject({ code: "AP_CORRECTION_EXCEEDS_BILL" });
    expect(await fixture.graph()).toEqual(before);

    await fixture.pool.query("UPDATE procurement.purchase_order_lines SET received_qty=450 WHERE id=51");
    const retained = await fixture.graph();
    const held = await review({ replacePaymentId: previousId, payments: [wire, card] });
    await expect(submit(held)).rejects.toMatchObject({ details: { code: "AP_PAYMENT_DISPUTED_AMOUNT" } });
    expect(await fixture.graph()).toEqual(retained);
  });

  it("blocks another bill's payment, duplicate references across bills, and stale or unauthorized corrections", async () => {
    const previousId = await record();
    const otherId = await record(15_000, "OTHER-BILL", PAYMENT_FLOW.invoiceB);
    const original = await fixture.graph();
    const plan = { replacePaymentId: previousId, payments: [wire] };
    await expect(review({ ...plan, replacePaymentId: otherId })).rejects.toMatchObject({ code: "AP_CORRECTION_PAYMENT_UNAVAILABLE" });
    await expect(review({ payments: [{ ...card, referenceNumber: " other-bill " }] })).rejects.toMatchObject({ code: "AP_CORRECTION_PAYMENT_DUPLICATE" });
    await expect(review(plan, PAYMENT_ACTORS.viewer)).rejects.toMatchObject({ statusCode: 403 });
    await expect(review(plan, "agent:corrections")).rejects.toMatchObject({ statusCode: 403 });
    const approved = await review(plan);
    await expect(submit(approved, PAYMENT_ACTORS.delegate)).rejects.toMatchObject({ statusCode: 403 });
    await expect(submit({ ...approved, projectedPaidCents: 1 })).rejects.toMatchObject({ code: "AP_CORRECTION_PAYMENT_CHANGED" });
    expect(await fixture.graph()).toEqual(original);
    await record(7_000, "CHANGED");
    const changed = await fixture.graph();
    await expect(submit(approved)).rejects.toMatchObject({ code: "AP_CORRECTION_PAYMENT_CHANGED" });
    expect(await fixture.graph()).toEqual(changed);
  });
});
