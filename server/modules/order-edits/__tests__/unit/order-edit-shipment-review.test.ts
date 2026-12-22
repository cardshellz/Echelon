import { describe, expect, it, vi } from "vitest";
import { OrderEditService } from "../../application/order-edit.service";
import type { OrderEditRecord } from "../../application/order-edit-store";
import { settledRefundEditFixture } from "../fixtures/settled-refund-edit.fixture";
import { OP, START, serviceHarness } from "../fixtures/order-edit-service.fixture";

async function reviewHarness(refunded = true) {
  const h = serviceHarness();
  const original = settledRefundEditFixture(OP, new Date(START));
  const blocked: OrderEditRecord = {
    ...original, status: "review_required", error: { code: "ORDER_EDIT_SHIPMENT_NOT_EDITABLE", message: "Held" },
  };
  if (!refunded) {
    const baseline = { ...original.baseline, netPaidCents: 900, totalCents: 900, subtotalCents: 900,
      transactions: original.baseline.transactions.map(tx => ({ ...tx, amountCents: 900 })) };
    blocked.baseline = baseline;
    blocked.quote = { ...original.quote!, baseline, deltaCents: 0, outstandingCents: 0 };
    blocked.refundStartedAt = null;
    blocked.refundIntent = null;
    blocked.lastSnapshot = { ...original.lastSnapshot!, transactions: baseline.transactions, refunds: [] };
  }
  h.setCurrent(blocked.lastSnapshot!);
  await h.store.create(blocked);
  const proof = { fingerprint: "d".repeat(64), reviewedShipments: [{ shipmentId: 1, providerOrderId: 2, retryId: 3 }] };
  const verifyShipmentReview = vi.fn(async () => proof);
  const service = new OrderEditService(h.store, h.provider, { ...h.warehouse, verifyShipmentReview },
    () => new Date(START + 60000), () => OP, h.report);
  const resume = (actor: string | null = "staff") => service.reconcile(OP, actor, { canResolveShipmentReview: true });
  return { ...h, service, blocked, proof, resume, verifyShipmentReview };
}

describe("order edit shipment review recovery", () => {
  it("never opts in through a sweep, a customer, or staff without shipment authority", async () => {
    const f = await reviewHarness();
    await f.service.sweep();
    await f.resume("customer:36:8");
    await f.service.reconcile(OP, "staff", { canResolveShipmentReview: false });
    expect(f.record()).toEqual(f.blocked);
    expect(f.verifyShipmentReview).not.toHaveBeenCalled();
    expect(f.provider.observeRefund).not.toHaveBeenCalled();
    expect(f.provider.refund).not.toHaveBeenCalled();
    expect(f.warehouse.reconcileAndRelease).not.toHaveBeenCalled();
  });

  it.each([true, false])("finishes once using the normal release owner, refunded=%s", async refunded => {
    const f = await reviewHarness(refunded);
    const save = vi.spyOn(f.store, "save");
    await expect(f.resume()).resolves.toMatchObject({ status: "completed" });
    await expect(f.resume()).resolves.toMatchObject({ status: "completed" });
    expect(save).toHaveBeenNthCalledWith(1, expect.objectContaining({ status: "synchronizing", error: null }),
      0, "staff", "shipment_review_reconciled", undefined, f.proof);
    expect(f.warehouse.reconcileAndRelease).toHaveBeenCalledExactlyOnceWith(20, OP, f.snapshot());
    expect(f.verifyShipmentReview).toHaveBeenCalledOnce();
    expect(f.provider.observeRefund).toHaveBeenCalledTimes(refunded ? 1 : 0);
    expect(f.provider.refund).not.toHaveBeenCalled();
    expect(f.provider.prepareRefund).not.toHaveBeenCalled();
    expect(f.provider.commit).not.toHaveBeenCalled();
  });

  it.each(["absent", "pending", "wrong-refund", "content", "fulfilled", "unpaid", "unrelated-refund"])(
    "preserves the original review for %s evidence without issuing any financial command", async failure => {
      const f = await reviewHarness();
      const current = f.snapshot();
      const refund = current.refunds[0];
      if (failure === "absent") f.provider.observeRefund.mockResolvedValueOnce(null);
      if (failure === "pending") f.provider.observeRefund.mockResolvedValueOnce({
        status: "pending", refundId: refund.id, evidence: refund,
      });
      if (failure === "wrong-refund") f.provider.observeRefund.mockResolvedValueOnce({
        status: "succeeded", refundId: "gid://shopify/Refund/99", evidence: refund,
      });
      if (failure === "content") f.setCurrent({ contentFingerprint: "1".repeat(64) });
      if (failure === "fulfilled") f.setCurrent({ lines: current.lines.map(line => ({ ...line, unfulfilledQuantity: 0 })) });
      if (failure === "unpaid") f.setCurrent({ outstandingCents: 1 });
      if (failure === "unrelated-refund") f.setCurrent({
        refunds: [...current.refunds, { ...refund, id: "gid://shopify/Refund/99", note: "Other" }],
      });
      await expect(f.resume()).rejects.toThrow();
      expect(f.record()).toEqual(f.blocked);
      expect(f.provider.refund).not.toHaveBeenCalled();
      expect(f.provider.prepareRefund).not.toHaveBeenCalled();
      expect(f.provider.commit).not.toHaveBeenCalled();
      expect(f.warehouse.reconcileAndRelease).not.toHaveBeenCalled();
    },
  );
});
