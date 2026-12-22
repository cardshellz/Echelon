import { afterEach, describe, expect, it, vi } from "vitest";
import { buildInvoiceSchedulePresetNote } from "@/features/purchasing/po-linear-workspace-helpers";
import { invoiceBody, invoiceSource, poInvoiceRecovery, sendPoInvoice } from "../../po-invoice-command";

const order = { id: 17, poNumber: "TEST-17", vendorId: 4, currency: "USD" as const, totalCents: 33_333 };
const form = { invoiceNumber: " INV-17 ", invoiceDate: "2026-12-12", dueDate: "", notes: "" };
const body = invoiceBody(order, form);
const result = { id: 21, invoiceNumber: "INV-17", vendorId: 4, currency: "USD" };
const key = () => "po-invoice-test-case";
function setup() {
  const values = new Map<string, string>();
  const storage = {
    getItem: (name: string) => values.get(name) ?? null,
    setItem: (name: string, value: string) => { values.set(name, value); },
    removeItem: (name: string) => { values.delete(name); },
  };
  const store = poInvoiceRecovery(() => storage, "actor", 17);
  const intent = store.acquire(body, key);
  const request = vi.fn();
  vi.stubGlobal("fetch", request);
  return { store, intent, storage, values, request };
}
afterEach(() => vi.unstubAllGlobals());

describe("creating a supplier bill from the purchase order", () => {
  it("preserves a single validated source and leaves line amounts to AP", () => {
    expect(invoiceSource(order, 17)).toEqual(order);
    expect(invoiceSource(order, 18)).toBeNull();
    expect(invoiceSource({ ...order, currency: "CAD" }, 17)).toBeNull();
    expect(invoiceSource({ ...order, totalCents: -1 }, 17)).toBeNull();
    expect(body).toEqual({ vendorId: 4, invoiceNumber: "INV-17", poIds: [17], currency: "USD",
      invoiceDate: "2026-12-12", internalNotes: "Auto-created from TEST-17" });
    expect(() => invoiceBody(order, { ...form, invoiceDate: "2026-02-30" })).toThrow("Check");
    expect(() => invoiceBody(order, { ...form, invoiceNumber: " " })).toThrow("Check");
  });

  it("rounds deposits once in integer cents, including odd cents and the largest safe amount", () => {
    for (const total of [0, 1, 5, 13, 33_333, Number.MAX_SAFE_INTEGER]) {
      const deposit = buildInvoiceSchedulePresetNote("deposit_30", "PO", total);
      const balance = buildInvoiceSchedulePresetNote("balance_70", "PO", total);
      expect(deposit.targetCents + balance.targetCents).toBe(total);
    }
    expect(buildInvoiceSchedulePresetNote("deposit_30", "PO", 5).targetCents).toBe(2);
    expect(buildInvoiceSchedulePresetNote("deposit_50", "PO", Number.MAX_SAFE_INTEGER).targetCents).toBe(4_503_599_627_370_496);
    expect(() => buildInvoiceSchedulePresetNote("full", "PO", null)).toThrow();
  });

  it("replays only the operator's saved PO request after uncertain failures", async () => {
    const { intent, storage, request, store } = setup();
    request.mockRejectedValueOnce(new TypeError("offline"))
      .mockResolvedValueOnce(Response.json({ error: "in progress" }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ ...result, vendorId: 5 }))
      .mockResolvedValueOnce(Response.json(result, { status: 201 }));
    for (let i = 0; i < 3; i++) {
      await expect(sendPoInvoice(intent, store)).rejects.toThrow();
      expect(store.read()).toEqual(intent);
    }
    const reloaded = poInvoiceRecovery(() => storage, "actor", 17);
    expect(() => reloaded.acquire({ ...body, invoiceNumber: "OTHER" }, key)).toThrow("unresolved");
    await expect(sendPoInvoice(reloaded.read()!, reloaded)).resolves.toEqual(result);
    expect(store.read()).toBeNull();
    for (const call of request.mock.calls) expect(call).toEqual(request.mock.calls[0]);
  });

  it("rejects altered requests and scoped storage mismatches before dispatch", async () => {
    const { intent, storage, request, store } = setup();
    await expect(sendPoInvoice({ ...intent, body: { ...body, vendorId: 8 } }, store)).rejects.toThrow();
    await expect(sendPoInvoice(intent, poInvoiceRecovery(() => storage, "other", 17))).rejects.toThrow();
    await expect(sendPoInvoice(intent, poInvoiceRecovery(() => storage, "actor", 18))).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
  });

  it("releases a rejected reference only after AP confirms the duplicate", async () => {
    const { intent, request, store } = setup();
    request.mockResolvedValue(Response.json({ error: "Already exists", details: { code: "AP_INVOICE_DUPLICATE" } }, { status: 409 }));
    await expect(sendPoInvoice(intent, store)).rejects.toThrow("Already exists");
    expect(store.read()).toBeNull();
  });
});
