import { describe, expect, it } from "vitest";
import type { InvoiceRevisionInput, InvoiceRevisionPreview } from "@shared/procurement/invoice-revision";
import { costInputs, newCost, paymentInputs, savedCost } from "../../invoice-revisions/draft";
import { approvalRequest, revisionRecovery } from "../../invoice-revisions/commands";

const capture = { referenceNumber: "BANK-104", paymentMethod: "wire", amount: "51.99", paymentDate: "2026-01-21" };
const paymentPlan = paymentInputs({ replacement: { paymentId: 5, capture }, additions: [] });
const input: InvoiceRevisionInput = {
  sourceVersion: "a".repeat(64), charges: null, paymentPlan, evidenceReference: "Statement", reason: "Correct wire",
};
const preview: InvoiceRevisionPreview = {
  invoiceId: 1, invoiceNumber: "TEST-1", vendorName: "Supplier", previewVersion: "b".repeat(64), impact: null,
  before: { amountCents: 6000, paidCents: 6000, balanceCents: 0, overpaidCents: 0, status: "paid" },
  after: { amountCents: 6000, paidCents: 5199, balanceCents: 801, overpaidCents: 0, status: "partially_paid" },
  changes: ["Replace the existing payment record."],
};
const request = approvalRequest(input, preview);
const key = "04d832ed-788f-4f19-abe2-f993bd2cd86e";

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (name: string) => values.get(name) ?? null,
    setItem: (name: string, value: string) => { values.set(name, value); },
    removeItem: (name: string) => { values.delete(name); },
  };
}

describe("invoice revision drafts", () => {
  it("preserves sign and exact cents on existing credits and new reductions", () => {
    const option = {
      chargeId: 7, invoiceLineId: 8, description: "Volume credit", costType: "dimensions_adjustment" as const,
      amountCents: -15351, allocationMethod: "by_volume" as const, invoiceDate: null, performedByName: "Broker",
      vendorId: 20, vendorName: "Carrier", linked: true,
    };
    const line = { invoiceLineId: 8, chargeId: 7, description: option.description, amountCents: option.amountCents };
    const saved = savedCost(option);
    expect(saved.amount).toBe("153.51");
    expect(saved.reduction).toBe(true);
    const credit = { ...newCost(), description: "Discount", amount: "90071992547409.91", reduction: true };
    const [first, second] = costInputs({ lines: [line] }, [saved, credit]);
    expect(first).toMatchObject({ amountCents: -15351, chargeId: 7, invoiceLineId: 8, performedByName: "Broker" });
    expect(first).not.toHaveProperty("vendorId");
    expect(second).toMatchObject({ chargeId: null, invoiceLineId: null, amountCents: -Number.MAX_SAFE_INTEGER });
  });

  it.each(["", "0", "0.00", "1.009", "-1", "1e2", "90071992547409.92"])("rejects an invalid magnitude %j on costs and payments", amount => {
    expect(() => costInputs({ lines: [] }, [{ ...newCost(), description: "Fee", amount }])).toThrow();
    expect(() => paymentInputs({ additions: [{ ...capture, amount }], replacement: null })).toThrow();
  });

  it("never assigns a legacy AP line using matching amounts", () => {
    const line = { invoiceLineId: 81, chargeId: null, description: "Insurance", amountCents: 1250 };
    const row = { ...newCost(), chargeId: 7, description: "Insurance", amount: "12.50" };
    expect(() => costInputs({ lines: [line] }, [row])).toThrow("Match each original");
    const assigned = { ...row, invoiceLineId: 81 };
    expect(() => costInputs({ lines: [line] }, [assigned, { ...assigned, chargeId: 8 }])).toThrow("Match each original");
  });

  it("identifies the payment that needs a reference after parsing a grouped amount", () => {
    const wire = { ...capture, amount: "66,007.25", referenceNumber: " " };
    expect(() => paymentInputs({ replacement: { paymentId: 5, capture: wire }, additions: [] }))
      .toThrow("payment reference for the replacement payment");
    expect(() => paymentInputs({ replacement: { paymentId: 5, capture }, additions: [wire] }))
      .toThrow("payment reference for missing payment 1");
    expect(() => paymentInputs({ replacement: null, additions: [capture, wire] }))
      .toThrow("payment reference for missing payment 2");
  });

  it("keeps existing cash by default, with one designated replacement first and distinct additional references", () => {
    expect(paymentInputs({ replacement: null, additions: [] })).toEqual({ payments: [] });
    const replacement = { paymentId: 5, capture };
    const card = { ...capture, paymentMethod: "credit_card", amount: "27.15", referenceNumber: "CARD-75" };
    const plan = paymentInputs({ replacement, additions: [card] });
    expect(plan.payments.map(payment => payment.totalAmountCents)).toEqual([5199, 2715]);
    expect(plan.replacePaymentId).toBe(5);
    expect(() => paymentInputs({ replacement, additions: [{ ...card, referenceNumber: "bank-104" }] })).toThrow("distinct references");
    expect(() => paymentInputs({ replacement, additions: [card, capture] })).toThrow();
  });
});

describe("invoice revision approval recovery", () => {
  it("pins the request to one operator, invoice and review, then clears only a matching receipt", () => {
    const storage = memoryStorage();
    const store = () => revisionRecovery("operator", 1, () => storage);
    const intent = store().acquire(request, () => key);
    expect(store().acquire(request, () => { throw new Error("Unexpected key rotation"); })).toEqual(intent);
    expect(revisionRecovery("operator", 2, () => storage).read()).toBeNull();
    expect(revisionRecovery("another", 1, () => storage).read()).toBeNull();
    const changed = approvalRequest({ ...input, reason: "Updated" }, preview);
    expect(() => store().acquire(changed, () => key)).toThrow("previous approval");
    store().complete("different");
    expect(store().read()).toEqual(intent);
    store().complete(key);
    expect(store().read()).toBeNull();
  });

  it("fails closed on an unavailable store, corrupt evidence or a mismatched document", () => {
    const full = { ...memoryStorage(), setItem: () => { throw new Error("Session storage is full."); } };
    expect(() => revisionRecovery("staff", 1, () => full).acquire(request, () => key)).toThrow("not sent");
    const bad = { ...memoryStorage(), getItem: () => "bad json" };
    expect(() => revisionRecovery("staff", 1, () => bad).read()).toThrow("could not be verified");
    expect(() => revisionRecovery("staff", 2, memoryStorage).acquire(request, () => key)).toThrow("Wrong invoice");
  });
});
