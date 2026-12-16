import { afterEach, describe, expect, it, vi } from "vitest";
import { countChange, matchScan, pendingCount, readCountDrafts, readDeliveryLink } from "../../dock-counts";
import { createDockRecoveryStore, DockRetryAvailable, loadDockDestinations, loadDockReview, sendDockCommand, type DockReview } from "../../dock-posting";
import { deliveryOptions, shipmentSource, startDelivery } from "../../delivery-source";

const line = { id: 7, receivingOrderId: 31, expectedQty: 100, receivedQty: 0, damagedQty: 0, unitVersion: "a".repeat(64),
  status: "pending", unitsPerVariantSnapshot: 5, productId: 2, productVariantId: 3 };
const key = "dock-key-1";
const review: DockReview = {
  receivingOrderId: 31, reviewVersion: "b".repeat(64), acceptedPieces: 500, heldPieces: 2, unconvertedHolds: [],
  defaultDock: { id: 5, code: "DOCK" },
  lines: [{ lineId: 7, purchaseOrderId: 17, purchaseOrderLineId: 9, inboundShipmentLineId: 12, sku: "S",
    expectedPieces: 400, acceptedPieces: 500, destinationId: 5, destinationCode: "DOCK", staged: true }],
  overLines: [{ lineId: 7, purchaseOrderLineId: 9, inboundShipmentLineId: 12, sku: "S", expectedQty: 400, receivedQty: 500 }],
};
const post = { kind: "post", review, confirmExtra: true } as const;
const result = { receivingOrderId: 31, commandKey: key, outcome: "succeeded", status: "closed", acceptedPieces: 500,
  heldPieces: 2, unconvertedHolds: [], linesProcessed: 1, dockStagedCount: 1 };
const rejected = { commandKey: key, outcome: "rejected", code: "RECEIVING_STALE", message: "Load this receipt again.",
  retryable: false, context: { refresh: "/api/v1/receiving/orders/31/review" }, correlationId: "test" };
const reply = (body: unknown, status = 200, headers?: HeadersInit) => new Response(JSON.stringify(body), { status, headers });
function setup() {
  const values = new Map<string, string>();
  const storage = () => ({
    getItem: (k: string) => values.get(k) ?? null, setItem: (k: string, value: string) => { values.set(k, value); },
    removeItem: (k: string) => { values.delete(k); },
  });
  const store = createDockRecoveryStore(storage, "test", 31);
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  return { storage, store, fetch };
}
afterEach(() => vi.unstubAllGlobals());

describe("counting a delivery", () => {
  it("never saves a blank as zero or reuses a stale draft after a unit change", () => {
    expect(pendingCount(line)).toBe(true);
    expect(() => countChange(line)).toThrow();
    const draft = readCountDrafts(JSON.stringify({ 7: { value: "0", unitVersion: line.unitVersion } }))[7];
    expect(countChange(line, draft)).toEqual({ receivedQty: 0, expectedUnitVersion: line.unitVersion });
    expect(pendingCount({ ...line, status: "counted_zero" })).toBe(false);
    expect(() => countChange({ ...line, unitVersion: "f".repeat(64) }, draft)).toThrow(/changed/);
    expect(() => readCountDrafts('{"7":{"value":"1","unitVersion":42}}')).toThrow();
  });

  it("keeps every matching source and prevents invalid or overflowing increments", () => {
    const items = [{ id: 1, sku: "ABC", barcode: "abc" }, { id: 2, sku: "abc" }, { id: 3, sku: null, barcode: "AbC" }];
    expect(matchScan(items, " abc ")).toEqual(items);
    expect(matchScan(items, "")).toEqual([]);
    expect(countChange(line, undefined, true).receivedQty).toBe(1);
    for (const value of ["", "-1", "1.2", "2147483647"]) {
      expect(() => countChange(line, { value, unitVersion: line.unitVersion }, true)).toThrow();
    }
  });

  it("accepts one canonical identity and rejects mixed or malformed delivery shortcuts", () => {
    expect(readDeliveryLink("purchaseOrderId=17&purchase=order%3A17")).toMatchObject({ invalid: false, purchaseOrderId: 17 });
    expect(readDeliveryLink("tab=putaway&receiptId=31")).toMatchObject({ invalid: false, receiptId: 31 });
    for (const search of ["shipmentId=4&open=31", "purchaseOrderId=0", "purchaseOrderId=17&shipmentId=4",
      "shipmentId=01", "shipmentId=2147483648", "receiptId=31", "purchaseOrderId=7&purchaseOrderId=7"]) {
      expect(readDeliveryLink(search).invalid).toBe(true);
    }
  });
});

describe("receipt review, posting and recovery", () => {
  it("requires owner evidence, matching identities, exact ETag and explicit extra confirmation", async () => {
    const { fetch, store } = setup();
    const signal = new AbortController().signal;
    fetch.mockResolvedValueOnce(reply(review)).mockResolvedValueOnce(reply(review, 200, { ETag: '"' + review.reviewVersion + '"' }))
      .mockResolvedValueOnce(reply({ receivingOrderId: 19, defaultDock: null, destinations: [] }));
    await expect(loadDockReview(31, signal)).rejects.toThrow(/could not be verified/);
    await expect(loadDockReview(31, signal)).resolves.toEqual(review);
    await expect(loadDockDestinations(31, signal)).rejects.toThrow();
    await expect(sendDockCommand({ ...post, confirmExtra: false }, store, () => key)).rejects.toThrow(/extra/);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(store.read()).toBeNull();
  });

  it("rejects empty posts and preserves hold-only quantities in the original units", async () => {
    const { store, fetch } = setup();
    const empty = { ...review, acceptedPieces: 0, heldPieces: 0, lines: [], overLines: [] };
    await expect(sendDockCommand({ kind: "post", review: empty, confirmExtra: false }, store, () => key)).rejects.toThrow(/held/);
    const holds = [{ observationId: 5, quantity: 3, unitLabel: "pallets" }];
    const receipt = { ...result, linesProcessed: 0, acceptedPieces: 0, heldPieces: 0, unconvertedHolds: holds, dockStagedCount: 0 };
    fetch.mockResolvedValueOnce(reply(receipt, 201));
    await expect(sendDockCommand({ kind: "post", review: { ...empty, unconvertedHolds: holds }, confirmExtra: false }, store, () => key)).resolves.toEqual(receipt);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("recovers lost results by read only and never shares recovery across receipts or operators", async () => {
    const { store, storage, fetch } = setup();
    fetch.mockRejectedValueOnce(new Error("network")).mockResolvedValueOnce(reply(result));
    await expect(sendDockCommand(post, store, () => key)).rejects.toThrow(/saved/);
    expect(createDockRecoveryStore(storage, "other", 31).read()).toBeNull();
    expect(createDockRecoveryStore(storage, "test", 32).read()).toBeNull();
    const reloaded = createDockRecoveryStore(storage, "test", 31);
    const saved = reloaded.read()!;
    await expect(sendDockCommand(post, reloaded, () => "new-key")).rejects.toThrow(/previous/);
    await expect(sendDockCommand({ kind: "check", saved }, reloaded, () => "")).resolves.toEqual(result);
    expect(fetch).toHaveBeenLastCalledWith("/api/v1/receiving/commands/" + key, expect.objectContaining({ method: "GET" }));
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(reloaded.read()).toBeNull();
  });

  it("requires authorization from a matching lookup to retry the same request", async () => {
    const { store, fetch } = setup();
    fetch.mockResolvedValueOnce(reply({ ...result, heldPieces: 8 }, 201))
      .mockResolvedValueOnce(reply({ ...rejected, context: {}, code: "RECEIVING_COMMAND_NOT_FOUND" }, 404))
      .mockResolvedValueOnce(reply(result, 201));
    await expect(sendDockCommand(post, store, () => key)).rejects.toThrow();
    const retry = await sendDockCommand({ kind: "check", saved: store.read()! }, store, () => "").catch(error => error);
    expect(retry).toBeInstanceOf(DockRetryAvailable);
    await expect(sendDockCommand({ kind: "retry", authorization: retry }, store, () => "")).resolves.toEqual(result);
    expect(fetch.mock.calls[0]).toEqual(fetch.mock.calls[2]);
    expect(fetch.mock.calls[0][1]).toMatchObject({ method: "POST", headers: {
      "If-Match": '"' + review.reviewVersion + '"', "Idempotency-Key": key,
    }, body: '{"allowOverReceipt":true}' });
  });

  it("retains ambiguous results, pending requests and generic denials until the owner confirms a rejection", async () => {
    const { store, fetch } = setup();
    fetch.mockResolvedValueOnce(reply(rejected, 412)).mockResolvedValueOnce(reply({ error: "missing" }, 404))
      .mockResolvedValueOnce(reply({ ...rejected, context: {}, code: "RECEIVING_COMMAND_PENDING", outcome: "pending", retryable: true }, 202))
      .mockResolvedValueOnce(reply({ ...rejected, context: {} }, 403)).mockResolvedValueOnce(reply(rejected, 412));
    await expect(sendDockCommand(post, store, () => key)).rejects.toThrow();
    const saved = store.read()!;
    for (const expected of [/verified/, /pending/, /access/]) {
      await expect(sendDockCommand({ kind: "check", saved }, store, () => "")).rejects.toThrow(expected);
      expect(store.read()).toEqual(saved);
    }
    await expect(sendDockCommand({ kind: "check", saved }, store, () => "")).rejects.toThrow(rejected.message);
    expect(store.read()).toBeNull();
  });
});

describe("starting a physical delivery", () => {
  it("normalizes selected orders and protects the original key through a mismatched success", async () => {
    const { storage, fetch } = setup();
    expect(() => shipmentSource(42, [5, 5])).toThrow();
    const request = shipmentSource(42, [7, 5]);
    const created = { id: 99, receiptNumber: "R99", purchaseOrderId: null, inboundShipmentId: 42 };
    fetch.mockResolvedValueOnce(reply({ ...created, inboundShipmentId: 43 }, 201)).mockResolvedValueOnce(reply(created, 201));
    await expect(startDelivery(request, "test", storage, () => key)).rejects.toThrow(/not confirmed/);
    await expect(startDelivery(request, "test", storage, () => "different")).resolves.toEqual(created);
    expect(fetch.mock.calls[0]).toEqual(fetch.mock.calls[1]);
    expect(fetch.mock.calls[0][1].body).toBe('{"purchaseOrderIds":[5,7]}');
  });

  it("rejects options that reference a different supplier order", async () => {
    const { fetch } = setup();
    fetch.mockResolvedValueOnce(reply({ purchaseOrderId: 99, poNumber: "PO-99", shipmentOptions: [],
      poDirect: { allowed: true, warning: "Eligible." } }));
    await expect(deliveryOptions("po", 17, new AbortController().signal)).rejects.toThrow(/match/);
  });
});
