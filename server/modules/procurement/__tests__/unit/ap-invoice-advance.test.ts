import { describe, expect, it } from "vitest";
import { invoiceAdvancePlanSchema } from "@shared/procurement/ap-invoice-advance";
import { planInvoiceAdvances } from "../../domain/ap-invoice-advance";

const payment = (paymentId: number, purchaseOrderId: number, availableCents: number) => ({
  paymentId, paymentNumber: "PAY-" + paymentId, purchaseOrderId, poNumber: "PO-" + purchaseOrderId,
  availableCents, balanceVersion: "a".repeat(64),
});

describe("invoice advance plan", () => {
  const input = {
    candidates: [payment(1, 10, 3000), payment(2, 20, 3200), payment(3, 10, 6500)],
    capacity: new Map([[10, 5400], [20, 2000]]),
    payableCents: 7400,
    invoiceBalanceCents: 9100,
  };

  it("caps each order independently across repeated advances and leaves held debt outstanding", () => {
    expect(planInvoiceAdvances(input)).toMatchObject({
      appliedCents: 7400, remainingCents: 0, invoiceBalanceCents: 1700,
      choices: [
        { paymentId: 1, appliedCents: 3000 },
        { paymentId: 2, appliedCents: 2000 },
        { paymentId: 3, appliedCents: 2400 },
      ],
    });
    expect([...input.capacity.values()]).toEqual([5400, 2000]);
  });

  it("can explicitly approve without spending any advance", () => {
    const result = planInvoiceAdvances({ ...input, choice: "skip" });
    expect(result).toMatchObject({ appliedCents: 0, remainingCents: 7400, invoiceBalanceCents: 9100 });
    expect(result?.choices.map(row => row.appliedCents)).toEqual([0, 0, 0]);
  });

  it("returns no suggestion when no order has a payable share", () => {
    expect(planInvoiceAdvances({ ...input, payableCents: 0, capacity: new Map([[10, 0], [20, 0]]) })).toBeUndefined();
  });

  it("conserves a single cent at the maximum supported amount", () => {
    const max = Number.MAX_SAFE_INTEGER;
    const result = planInvoiceAdvances({
      candidates: [payment(1, 10, max - 1), payment(2, 10, max)],
      capacity: new Map([[10, max]]), payableCents: max, invoiceBalanceCents: max,
    });
    expect(result).toMatchObject({ appliedCents: max, remainingCents: 0,
      choices: [{ appliedCents: max - 1 }, { appliedCents: 1 }] });
  });

  it("rejects inconsistent balances, incomplete order evidence and duplicated payment identities", () => {
    expect(() => planInvoiceAdvances({ ...input, invoiceBalanceCents: 7399 })).toThrow();
    expect(() => planInvoiceAdvances({ ...input, capacity: new Map() })).toThrow();
    const plan = planInvoiceAdvances(input)!;
    expect(invoiceAdvancePlanSchema.safeParse({ ...plan, choices: [plan.choices[0], plan.choices[0]], appliedCents: 6000 }).success).toBe(false);
    expect(invoiceAdvancePlanSchema.safeParse({ ...plan, appliedCents: 7399 }).success).toBe(false);
  });
});
