import { afterEach, describe, expect, it, vi } from "vitest";
import { putawayQuantity, putawayQueueQuery, putawayRecoveryStore, readPutawayRecovery, resolvePutawayScan, sendPutaway } from "../../putaway-command";
import { putawayCommand } from "@shared/procurement/putaway-command";

const body = {
  taskVersion: "a".repeat(64), receivingLineId: 51, fromLocationId: 106, toLocationId: 108,
  qty: 2, remainingBefore: 4, method: "scan" as const,
};
const key = "putaway-test-key";
const result = {
  commandKey: key, taskVersion: body.taskVersion, alreadyComplete: false, receivingLineId: 51,
  receivingOrderId: 50, transferReceiptId: 4, putawayComplete: 0, movedQty: 2, remainingQty: 2,
  fromLocationId: 106, toLocationId: 108, toLocationCode: "PICK-A",
};

function setup() {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
  const store = putawayRecoveryStore("operator", () => storage);
  const pending = store.acquire(body, () => key);
  return { store, storage, pending };
}

afterEach(() => vi.unstubAllGlobals());
describe("directed putaway scanner", () => {
  it("moves the displayed unreserved quantity, rejects blank edits and bounds the command to PostgreSQL integers", () => {
    const task = { remainingQty: 4, availableOnDockQty: 2 };
    expect(putawayQuantity(task)).toEqual({ value: "2", qty: 2, maximum: 2 });
    expect(putawayQuantity(task, "1").qty).toBe(1);
    expect(putawayQuantity({ ...task, availableOnDockQty: 0 }).qty).toBeNull();
    for (const input of ["", " ", "-1", "0", "1.5", "1e1", "3", "999999999999999999999"]) {
      expect(putawayQuantity(task, input).qty).toBeNull();
    }
    const { remainingBefore: _, ...payload } = body;
    const maximum = { ...payload, qty: 2_147_483_647, commandKey: key };
    expect(putawayCommand.parse(maximum)).toEqual(maximum);
    expect(putawayCommand.safeParse({ ...maximum, qty: maximum.qty + 1 }).success).toBe(false);
  });

  it("never treats a destination as a command until one unambiguous current line is selected", () => {
    const task = { sku: "PACK-5", barcode: "10005", taskVersion: body.taskVersion };
    const other = { ...task, taskVersion: "b".repeat(64) };
    const bin = { code: "PICK-A", id: 108 };
    const resolve = (input: string, selected: string | null, rows = [task]) =>
      resolvePutawayScan(input, rows, selected, () => [bin]);
    expect(resolve("pack-5", null).kind).toBe("selected");
    expect(resolve("10005", null, [task, other]).kind).toBe("ambiguous");
    expect(resolve("pick-a", null).kind).toBe("unmatched");
    expect(resolve("pick-a", other.taskVersion).kind).toBe("unmatched");
    expect(resolve("pick-a", task.taskVersion)).toEqual({ kind: "move", task, bin });
    expect(resolve("pick-a", task.taskVersion, [{ ...task, sku: bin.code }]).kind).toBe("ambiguous");
  });

  it("saves the exact intent before transport and recovers it after reload and a lost response", async () => {
    const { store, storage, pending } = setup();
    const network = vi.fn().mockRejectedValueOnce(new Error("lost")).mockResolvedValueOnce(Response.json(result));
    vi.stubGlobal("fetch", network);
    await expect(sendPutaway(store, pending)).rejects.toThrow(/Retry/);
    expect(() => store.acquire({ ...body, qty: 1 }, () => "new-command")).toThrow(/saved transfer/);
    expect(readPutawayRecovery(putawayRecoveryStore("someone-else", () => storage)).error).toMatch(/original operator/);
    const reloaded = putawayRecoveryStore("operator", () => storage);
    expect(reloaded.read()).toEqual(pending);
    await expect(sendPutaway(reloaded, pending)).resolves.toEqual(result);
    expect(reloaded.read()).toBeNull();
    for (const [path, init] of network.mock.calls) {
      expect(path).toBe("/api/receiving/v1/lines/51/putaway");
      expect(init.redirect).toBe("error");
      expect(init.headers["Idempotency-Key"]).toBe(key);
      expect(JSON.parse(init.body)).toEqual({
        fromLocationId: 106, toLocationId: 108, qty: 2, method: "scan", taskVersion: body.taskVersion,
      });
    }
  });

  it("retains unknown and mismatched outcomes, clearing only a verified result or definite command rejection", async () => {
    const { store, pending } = setup();
    const conflict = { error: "Task changed", code: "PUTAWAY_VERSION_CONFLICT", commandKey: key, taskVersion: body.taskVersion };
    for (const response of [
      new Response("Cannot POST", { status: 404 }),
      Response.json({ ...conflict, taskVersion: "b".repeat(64) }, { status: 409 }),
      Response.json({ ...conflict, commandKey: "other-command" }, { status: 409 }),
      Response.json({ ...conflict, code: "PUTAWAY_UNCONFIRMED" }, { status: 409 }),
      new Response("<html>Old app</html>", { status: 200 }),
      Response.json({ movedQty: 2, receivingLineId: 51, transferReceiptId: 4 }),
      Response.json({ error: "Old API", code: "PUTAWAY_VERSION_CONFLICT" }, { status: 409 }),
      Response.json({ code: "PUTAWAY_VERSION_CONFLICT", commandKey: key }, { status: 409 }),
      Response.json({ error: "Invalid", code: "INVALID_PUTAWAY_COMMAND" }, { status: 400 }),
      new Response("unavailable", { status: 503 }), new Response("sign in", { status: 401 }),
      Response.json({ ...result, commandKey: "unrelated-key" }), Response.json({ ...result, remainingQty: 1 }),
      Response.json({ ...result, transferReceiptId: null }), Response.json({ ...result, movedQty: 4 }),
    ]) {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));
      await expect(sendPutaway(store, pending)).rejects.toThrow();
      expect(store.read()).toEqual(pending);
    }
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(conflict, { status: 409 })));
    await expect(sendPutaway(store, pending)).rejects.toThrow("Task changed");
    expect(store.read()).toBeNull();
  });

  it("fails closed on unavailable storage and invalid or failed queue responses", async () => {
    const { storage } = setup();
    const blocked = putawayRecoveryStore("operator", () => ({ ...storage, getItem: () => { throw new Error("denied"); } }));
    expect(() => blocked.acquire(body, () => key)).toThrow(/session storage/);
    const query = putawayQueueQuery();
    const signal = new AbortController().signal;
    for (const response of [Response.json([{ receivingLineId: 51 }]), new Response("failed", { status: 500 })]) {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));
      await expect(query.queryFn({ signal })).rejects.toThrow();
    }
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json([])));
    expect(await query.queryFn({ signal })).toEqual([]);
  });
});
