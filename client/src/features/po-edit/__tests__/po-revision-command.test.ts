import { afterEach, describe, expect, it, vi } from "vitest";
import { exactMoneyAsInput } from "@/lib/exact-money-input";
import { formatPurchaseCents, purchaseTotalCents } from "../../purchasing/purchase-workspace-format";
import { captureDraftVersion, draftLineMetadata, deliveryDateForSave, isCurrentDraftVersion, readPurchaseDraft } from "../draft-review";
import { draftLineCents, draftTotals } from "../draft-totals";
import { cancellationReview, cancelReviewedOrder, sameCancellation } from "../po-cancellation";
import { executeRevision, reviewSupplier, revisionStore } from "../po-revision-command";

const expectedUpdatedAt = "2026-12-14T09:15:00.123Z";
const updatedAt = "2026-12-14T09:15:10.456Z";
const previewVersion = "c".repeat(64);
const source = { id: 17, vendorId: 23, status: "approved", totalCents: 5500, updatedAt: expectedUpdatedAt, currency: "USD" };
const line = { id: 5, purchaseOrderId: 17, status: "open", orderQty: 11, vendorSku: "CS-7", notes: "Pack by lot", unitCostMills: 50000 };
const draft = { ...source, status: "draft", vendor: { id: 23, name: "Original" }, shippingCostCents: 0, lines: [line] };
const preview = {
  previewVersion, purchaseOrderId: 17, currentVendorId: 23, vendorId: 2, currency: "USD",
  expectedUpdatedAt, beforeTotalCents: 5500, afterTotalCents: 6123, requiresReapproval: true,
  lines: [{ lineId: 5, lineNumber: 1, name: "Sleeve", vendorSku: "S-5", orderQty: 11, oldTotalCents: 5500, newTotalCents: 6123 }],
};
const change = { vendorId: 2, reason: "Supplier confirmed a new distributor.", expectedUpdatedAt };
const key = () => "ec5165bf-cfab-4274-b7d8-8177e6fac3d4";
function storage() {
  const slots = new Map<string, string>();
  return { getItem: (name: string) => slots.get(name) ?? null, setItem: (name: string, value: string) => { slots.set(name, value); },
    removeItem: (name: string) => { slots.delete(name); } };
}
afterEach(() => vi.unstubAllGlobals());

describe("purchase draft read and save", () => {
  it("keeps exact cent inputs and signed totals up to the supported integer limit", () => {
    const maximum = Number.MAX_SAFE_INTEGER;
    expect(exactMoneyAsInput(maximum - 1, 2)).toBe("90071992547409.90");
    expect(formatPurchaseCents(maximum - 1)).toBe("$90,071,992,547,409.90");
    expect(formatPurchaseCents("9007199254740991")).toBe("$90,071,992,547,409.91");
    expect(formatPurchaseCents(-7)).toBe("-$0.07");
    expect(formatPurchaseCents(0)).toBe("$0.00");
    expect(formatPurchaseCents(null)).toBe("Not recorded");
    expect(purchaseTotalCents([maximum, 1])).toBeNull();
    expect(purchaseTotalCents([maximum, null])).toBeNull();
    expect(purchaseTotalCents([maximum, -1])).toBe(maximum - 1);
  });
  it("binds a draft or line edit to the version originally reviewed", () => {
    const review = captureDraftVersion(source, 17);
    expect(isCurrentDraftVersion(review, captureDraftVersion(source, 17))).toBe(true);
    expect(isCurrentDraftVersion(review, captureDraftVersion({ ...source, updatedAt }, 17))).toBe(false);
    expect(isCurrentDraftVersion(review, captureDraftVersion(source, 18))).toBe(false);
    expect(isCurrentDraftVersion(review, captureDraftVersion({ ...source, updatedAt: null }, 17))).toBe(false);
  });

  it("applies saved adjustments only to retained products and includes signed fees and shipping", () => {
    const goods = { ...line, lineType: "product" as const, productId: 1, savedProductId: 1, totalProductCostCents: 5500,
      packagingCostCents: 70, taxCents: 250, discountCents: 10 };
    expect(draftLineCents(goods)).toBe(5810);
    expect(draftLineCents({ ...goods, productId: 2 })).toBe(5570);
    const rebate = { productId: null, lineType: "rebate" as const, orderQty: 1, unitCostMills: -1250 };
    const fee = { productId: null, lineType: "fee" as const, orderQty: 3, unitCostMills: 250 };
    expect(draftTotals([goods, rebate, fee], { discountCents: 2, taxCents: 3, shippingCostCents: 15 })).toMatchObject({
      subtotalCents: 5805, totalCents: 5821, discountTotalCents: -13, feeTotalCents: 8,
    });
    expect(draftTotals([goods], { shippingCostCents: Number.MAX_SAFE_INTEGER })).toBeNull();
    expect(draftLineCents({ ...fee, unitCostMills: Number.MAX_SAFE_INTEGER })).toBeNull();
  });
  it("retains zero, maximum integer cents, order SKU, line notes and full date precision", () => {
    const loaded = readPurchaseDraft({ ...draft, taxCents: Number.MAX_SAFE_INTEGER }, 17);
    expect(loaded.shippingCostCents).toBe(0);
    expect(loaded.taxCents).toBe(Number.MAX_SAFE_INTEGER);
    expect(draftLineMetadata(line)).toEqual({ vendor_sku: "CS-7", notes: "Pack by lot" });
    expect(deliveryDateForSave("2026-12-14", expectedUpdatedAt)).toBe(expectedUpdatedAt);
    expect(deliveryDateForSave("2026-12-15", expectedUpdatedAt)).toBe("2026-12-15");
    expect(deliveryDateForSave("", expectedUpdatedAt)).toBeNull();
  });
  it.each([
    { updatedAt: null }, { id: 18 }, { vendorId: 22 }, { shippingCostCents: 0.1 }, { totalCents: Number.MAX_SAFE_INTEGER + 1 },
    { lines: [line, line] }, { lines: [{ ...line, purchaseOrderId: 19 }] }, { lines: [{ ...line, unitCostMills: 0.25 }] },
  ])("rejects an invalid draft before replacing lines %#", patch => {
    expect(() => readPurchaseDraft({ ...draft, ...patch }, 17)).toThrow(/verified/);
  });
});

describe("owner-bound supplier change and charge commands", () => {
  it.each([
    { purchaseOrderId: 19 }, { currentVendorId: 24 }, { vendorId: 3 }, { requiresReapproval: false },
    { expectedUpdatedAt: updatedAt }, { beforeTotalCents: 2500 }, { previewVersion: null },
    { lines: [preview.lines[0], preview.lines[0]] }, { afterTotalCents: Number.MAX_SAFE_INTEGER + 1 },
  ])("blocks mismatched supplier preview %#", async patch => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ ...preview, ...patch })));
    await expect(reviewSupplier(source, change)).rejects.toThrow("does not match");
  });
  it("blocks stale local requests without dispatching a preview", async () => {
    const send = vi.fn();
    vi.stubGlobal("fetch", send);
    await expect(reviewSupplier(source, { ...change, expectedUpdatedAt: updatedAt })).rejects.toThrow("current order version");
    expect(send).not.toHaveBeenCalled();
  });
  it("binds a saved supplier change to its operator, order, exact terms and key", async () => {
    const send = vi.fn().mockResolvedValueOnce(Response.json(preview))
      .mockResolvedValueOnce(Response.json({ error: "Access denied" }, { status: 403 }))
      .mockResolvedValueOnce(Response.json({ purchaseOrderId: 17, vendorId: 2, previewVersion, status: "draft", updatedAt, revisionNumber: 2 }));
    vi.stubGlobal("fetch", send);
    const data = storage();
    const store = revisionStore(() => data, "buyer", 17);
    const review = await reviewSupplier(source, change);
    const saved = store.acquire({ kind: "supplier", purchaseOrderId: 17, change: { ...review, vendorName: "Coastal" } }, key);
    await expect(executeRevision(store, saved)).rejects.toThrow("Access denied");
    expect(store.read()).toEqual(saved);
    expect(revisionStore(() => data, "other", 17).read()).toBeNull();
    expect(revisionStore(() => data, "buyer", 19).read()).toBeNull();
    await expect(executeRevision(store, { ...saved, userId: "other" })).rejects.toThrow("request changed");
    await expect(executeRevision(store, saved)).resolves.toMatchObject({ vendorId: 2, revisionNumber: 2 });
    expect(send).toHaveBeenCalledTimes(3);
    expect(send.mock.calls[1]).toEqual(send.mock.calls[2]);
    expect(store.read()).toBeNull();
  });
  it("keeps the exact charge through an unrelated receipt and clears on confirmed rejection", async () => {
    const send = vi.fn().mockResolvedValueOnce(Response.json({ ...draft, updatedAt, shippingCostCents: 42 }))
      .mockResolvedValueOnce(Response.json({ error: "Stale draft", details: { code: "PO_DRAFT_EDIT_STALE" } }, { status: 409 }));
    vi.stubGlobal("fetch", send);
    const data = storage();
    const store = revisionStore(() => data, "buyer", 17);
    const saved = store.acquire({ kind: "charges", purchaseOrderId: 17, expectedUpdatedAt, patch: { shippingCostCents: 1234 } }, key);
    await expect(executeRevision(store, saved)).rejects.toThrow("could not be verified");
    expect(store.read()).toEqual(saved);
    expect(() => store.acquire({ kind: "charges", purchaseOrderId: 17, expectedUpdatedAt, patch: { taxCents: 1234 } }, key)).toThrow("previous change");
    await expect(executeRevision(store, saved)).rejects.toThrow("Stale draft");
    expect(JSON.parse(send.mock.calls[0][1].body)).toEqual({ expectedUpdatedAt, shippingCostCents: 1234 });
    expect(send.mock.calls[0]).toEqual(send.mock.calls[1]);
    expect(store.read()).toBeNull();
  });
});

describe("reviewed cancellation", () => {
  it("invalidates the review on route, actor or version change", () => {
    const original = cancellationReview(source, 17, "buyer");
    expect(sameCancellation(original, cancellationReview(source, 17, "buyer"))).toBe(true);
    expect(sameCancellation(original, cancellationReview(source, 18, "buyer"))).toBe(false);
    expect(sameCancellation(original, cancellationReview(source, 17, "other"))).toBe(false);
    expect(sameCancellation(original, cancellationReview({ ...source, updatedAt }, 17, "buyer"))).toBe(false);
  });
  it.each([{ id: 18, updatedAt, status: "cancelled" }, { id: 17, updatedAt, status: "approved" }, { id: 17, status: "cancelled" }])(
    "treats unrelated cancellation response %# as unconfirmed", async result => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json(result)));
      await expect(cancelReviewedOrder({ purchaseOrderId: 17, expectedUpdatedAt, actor: "buyer" }, "Withdrawn")).rejects.toThrow("could not be confirmed");
    },
  );
});
