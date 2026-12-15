import { afterEach, describe, expect, it, vi } from "vitest";
import { createPurchaseApprovalClient, createPurchaseApprovalRecoveryStore, PurchaseApprovalRetryAvailable } from "../../purchase-approval-command";
const legacy = { purchaseOrderId: 31, expectedUpdatedAt: "2026-10-23T12:00:00.000Z", expectedTotalCents: 10000, expectedLinesFingerprint: "a".repeat(64) };
const body = { ...legacy, workspaceVersion: "b".repeat(64) };
const legacyResult = { id: 31, status: "approved", approvedBy: "operator-a", totalCents: 10000, updatedAt: "2026-10-23T12:01:00.000Z", reviewedUpdatedAt: body.expectedUpdatedAt, reviewedLinesFingerprint: body.expectedLinesFingerprint, approvalCommand: { name: "procurement.purchase_order.approve", idempotencyKey: "approval-key-1" } };
const result = { orderId: "31", status: "approved", outcome: "succeeded", approvedBy: "operator-a", totalCents: 10000,
  approvedAt: "2026-10-23T12:01:00.000Z", commandKey: "approval-key-1", currency: "USD" };
const rejection = { outcome: "rejected", message: "Review again.", code: "WORKSPACE_REVIEW_CHANGED", commandKey: result.commandKey,
  retryable: false, context: { refresh: "/api/v1/procurement/orders/31" }, correlationId: "test" };
const reply = (value: unknown, status = 200, headers?: HeadersInit) => new Response(JSON.stringify(value), { status, headers });
function setup() {
  const values = new Map<string, string>();
  const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); } };
  const store = createPurchaseApprovalRecoveryStore(() => storage, "operator-a");
  const client = createPurchaseApprovalClient(() => "approval-key-1", store);
  return { values, storage, store, client };
}
afterEach(() => vi.unstubAllGlobals());
describe("review-bound durable purchase approval", () => {
  it("persists the exact reviewed terms before dispatch and validates the matching result", async () => {
    const { store, client } = setup();
    const fetch = vi.fn(async (url, init) => {
      expect(url).toBe("/api/v1/procurement/orders/31/approve");
      expect(init.method).toBe("POST");
      expect(init.headers["If-Match"]).toBe('"' + body.workspaceVersion + '"');
      expect(store.read()?.body).toEqual(body);
      expect(JSON.parse(init.body)).toEqual({ expectedUpdatedAt: body.expectedUpdatedAt, expectedTotalCents: 10000, expectedLinesFingerprint: body.expectedLinesFingerprint });
      expect(init.headers["Idempotency-Key"]).toBe(store.read()?.key);
      return reply(result);
    });
    vi.stubGlobal("fetch", fetch);
    expect(await client.execute(body)).toEqual(result);
    expect(store.read()).toBeNull();
  });
  it("recovers the same key and original review after response loss and a reload", async () => {
    const { storage, store, client } = setup();
    const fetch = vi.fn().mockRejectedValueOnce(new Error("lost response")).mockResolvedValueOnce(reply(result));
    vi.stubGlobal("fetch", fetch);
    await expect(client.execute(body)).rejects.toThrow();
    const saved = store.read()!;
    const reloaded = createPurchaseApprovalRecoveryStore(() => storage, "operator-a");
    await createPurchaseApprovalClient(() => "must-not-rotate", reloaded).execute(saved.body, saved);
    expect(fetch.mock.calls[1]).toEqual(["/api/v1/procurement/commands/approval-key-1", expect.objectContaining({ method: "GET" })]);
    expect(fetch.mock.calls[1][1]).not.toHaveProperty("body");
    expect(reloaded.read()).toBeNull();
  });
  it.each([401, 403, 404, 409, 422, 429, 500, 503])("retains unknown HTTP %i outcome and refuses a changed PO or review", async status => {
    const { store, client } = setup();
    const fetch = vi.fn().mockResolvedValue(reply({ error: "unconfirmed" }, status));
    vi.stubGlobal("fetch", fetch);
    await expect(client.execute(body)).rejects.toThrow();
    await expect(client.execute({ ...body, purchaseOrderId: 32 })).rejects.toThrow(/unresolved/);
    await expect(client.execute({ ...body, expectedTotalCents: 100000 })).rejects.toThrow(/unresolved/);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(store.read()?.body).toEqual(body);
  });
  it("clears only a durable rejection for the original key", async () => {
    const { store, client } = setup();
    const fetch = vi.fn()
      .mockResolvedValueOnce(reply({ ...rejection, commandKey: "different-key" }, 412, { "Idempotency-Replayed": "false" }))
      .mockResolvedValueOnce(reply({ ...rejection, context: {} }, 403))
      .mockResolvedValueOnce(reply(rejection, 412));
    vi.stubGlobal("fetch", fetch);
    await expect(client.execute(body)).rejects.toThrow(/could not be verified/);
    const saved = store.read()!;
    await expect(client.execute(body, saved)).rejects.toThrow(/Restore approval access/);
    expect(store.read()).toEqual(saved);
    await expect(client.execute(body, saved)).rejects.toThrow(/rejected/);
    expect(store.read()).toBeNull();
  });
  it.each([{}, { ...result, orderId: "99" }, { ...result, approvedBy: "other" }, { ...result, totalCents: 100000 },
    { ...result, approvedAt: "not a timestamp" }, { ...result, currency: "CAD" }, { ...result, status: "pending_approval" },
    { ...result, commandKey: "different-key" }])("keeps malformed or mismatched success recoverable: %j", async response => {
    const { store, client } = setup();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(reply(response)));
    await expect(client.execute(body)).rejects.toThrow(/could not be verified/);
    expect(store.read()?.body).toEqual(body);
  });
  it("refuses invalid totals and unavailable storage before any network write", async () => {
    const { storage, client } = setup();
    const fetch = vi.fn(); vi.stubGlobal("fetch", fetch);
    await expect(client.execute({ ...body, expectedTotalCents: 1.5 })).rejects.toThrow();
    storage.setItem = () => { throw new Error("full"); };
    await expect(client.execute(body)).rejects.toThrow(/not sent/);
    expect(fetch).not.toHaveBeenCalled();
  });
  it("retains corrupt storage and rejects a different actor's pinned recovery", async () => {
    const { values, store, client } = setup();
    const fetch = vi.fn(); vi.stubGlobal("fetch", fetch);
    const saved = store.acquire(body, () => "original-key");
    await expect(client.execute(body, { ...saved, userId: "other" })).rejects.toThrow(/does not match/);
    values.set("echelon:purchase-approval:v1:operator-a", "broken");
    await expect(client.execute(body)).rejects.toThrow(/cannot be verified/);
    expect(values.get("echelon:purchase-approval:v1:operator-a")).toBe("broken");
    expect(fetch).not.toHaveBeenCalled();
  });
  it("retains recovery if confirmed success cannot clear storage", async () => {
    const { storage, store, client } = setup();
    storage.removeItem = () => { throw new Error("blocked"); };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(reply(result)));
    await expect(client.execute(body)).rejects.toThrow(/could not be cleared/);
    expect(store.read()?.key).toBe("approval-key-1");
  });
  it("isolates actors and prevents a late result from clearing a newer saved command", () => {
    const { storage, store } = setup();
    store.acquire(body, () => "original-key");
    expect(createPurchaseApprovalRecoveryStore(() => storage, "operator-b").read()).toBeNull();
    store.complete("original-key");
    store.acquire({ ...body, purchaseOrderId: 32 }, () => "newer-key");
    store.complete("original-key");
    expect(store.read()?.key).toBe("newer-key");
  });

  it("can only send legacy terms when the exact request was already saved", async () => {
    const { store, client } = setup();
    const fetch = vi.fn().mockResolvedValue(reply(legacyResult));
    vi.stubGlobal("fetch", fetch);
    await expect(client.execute(legacy)).rejects.toThrow(/version/);
    expect(fetch).not.toHaveBeenCalled();
    const saved = store.acquire(legacy, () => result.commandKey);
    await expect(client.execute(legacy, saved)).resolves.toEqual(legacyResult);
    expect(fetch.mock.calls[0][0]).toBe("/api/purchase-orders/31/approve");
    expect(fetch.mock.calls[0][1].headers["Idempotency-Key"]).toBe(result.commandKey);
    expect(store.read()).toBeNull();
    await expect(client.execute(legacy, saved)).rejects.toThrow(/does not match/);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([
    [202, { ...rejection, context: {}, outcome: "retryable", retryable: true, code: "WORKSPACE_COMMAND_PENDING" }],
    [404, { ...rejection, context: {}, code: "WORKSPACE_COMMAND_NOT_FOUND" }],
  ] as const)("offers deliberate same-key retry only after lookup HTTP %i", async (status, response) => {
    const { store, client } = setup();
    const fetch = vi.fn().mockRejectedValueOnce(new Error("lost")).mockResolvedValueOnce(reply(response, status)).mockResolvedValueOnce(reply(result));
    vi.stubGlobal("fetch", fetch);
    await expect(client.execute(body)).rejects.toThrow(/could not be verified/);
    const saved = store.read()!;
    const retry = await client.execute(body, saved).catch((error: unknown) => error);
    if (!(retry instanceof PurchaseApprovalRetryAvailable)) throw new Error("Expected a retryable lookup.");
    expect(fetch).toHaveBeenCalledTimes(2);
    await expect(client.execute({ ...body, workspaceVersion: "c".repeat(64) }, saved, retry)).rejects.toThrow(/does not match/);
    await expect(client.execute(body, saved, retry)).resolves.toEqual(result);
    expect(fetch.mock.calls[2]).toEqual(fetch.mock.calls[0]);
    expect(store.read()).toBeNull();
  });

  it.each([
    [202, { ...rejection, context: {}, outcome: "pending", retryable: true, code: "WORKSPACE_COMMAND_PENDING" }],
    [409, { ...rejection, context: {}, code: "FINANCIAL_COMMAND_IDEMPOTENCY_KEY_REUSED" }],
    [404, { ...rejection, context: {}, commandKey: "other-key", code: "WORKSPACE_COMMAND_NOT_FOUND" }],
    [503, { ...rejection, context: {}, outcome: "unknown", retryable: true, code: "WORKSPACE_UNAVAILABLE" }],
  ] as const)("does not clear or invite retry for an ambiguous %i lookup", async (status, response) => {
    const { store, client } = setup();
    const fetch = vi.fn().mockResolvedValue(reply(response, status));
    vi.stubGlobal("fetch", fetch);
    const saved = store.acquire(body, () => result.commandKey);
    await expect(client.execute(body, saved)).rejects.not.toBeInstanceOf(PurchaseApprovalRetryAvailable);
    expect(store.read()).toEqual(saved);
    expect(fetch.mock.calls.map(([, request]) => request.method)).toEqual(["GET"]);
  });
});
