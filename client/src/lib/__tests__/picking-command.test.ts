import { describe, expect, it, vi } from "vitest";
import {
  clearPendingPickingCommand,
  getPendingPickingCommand,
  reconcileLegacyPickingCommand,
  PendingPickingCommandConflictError,
  sendPickingCommand,
  PickingCommandRejectedError,
} from "../picking-command";
type PickingCommandSender = Parameters<typeof sendPickingCommand>[3];
const uuid = "123e4567-e89b-42d3-a456-426614174000";
function memoryStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() {
      return values.size;
    },
    clear: () => values.clear(),
    key: (index) => [...values.keys()][index] ?? null,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
    removeItem: (key) => {
      values.delete(key);
    },
  };
}
describe("retained warehouse command intent", () => {
  it("does not let a second picker replace or replay the first picker's unpick", async () => {
    const storage = memoryStorage();
    const a = vi.fn<PickingCommandSender>().mockRejectedValue(new Error("lost reply"));
    const b = vi.fn<PickingCommandSender>().mockResolvedValue({ pickedQuantity: 2 });
    const secondId = "123e4567-e89b-42d3-a456-426614174001";
    await expect(sendPickingCommand("unpick", 11, { qty: 1 }, a, storage, () => uuid, undefined, "picker-a"))
      .rejects.toThrow("lost reply");
    await sendPickingCommand("unpick", 11, { qty: 1 }, b, storage, () => secondId, undefined, "picker-b");
    expect(b).toHaveBeenCalledExactlyOnceWith({ commandId: secondId, payload: { qty: 1 } });
    expect(getPendingPickingCommand("unpick", 11, storage, "picker-a")?.commandId).toBe(uuid);
    expect(getPendingPickingCommand("unpick", 11, storage, "picker-b")).toBeNull();
  });

  it("keeps legacy undo evidence if ownership is unknown and adopts only exact owned intent", async () => {
    const storage = memoryStorage();
    const send = vi.fn<PickingCommandSender>().mockRejectedValue(new Error("lost reply"));
    await expect(sendPickingCommand("unpick", 11, { qty: 1 }, send, storage, () => uuid)).rejects.toThrow("lost reply");
    await expect(reconcileLegacyPickingCommand("unpick", 11, "picker-b", async () => "missing", storage))
      .rejects.toThrow("could not be verified");
    expect(getPendingPickingCommand("unpick", 11, storage)?.commandId).toBe(uuid);
    const owned = vi.fn(async (_id: string) => "uncommitted" as const);
    await expect(reconcileLegacyPickingCommand("unpick", 11, "picker-a", owned, storage)).resolves.toBe("ready");
    expect(owned).toHaveBeenCalledExactlyOnceWith(uuid);
    expect(getPendingPickingCommand("unpick", 11, storage)).toBeNull();
    expect(getPendingPickingCommand("unpick", 11, storage, "picker-a")).toEqual({ commandId: uuid, payload: { qty: 1 } });
  });

  it("distinguishes an already committed legacy unpick from permission to submit another", async () => {
    const storage = memoryStorage();
    const send = vi.fn<PickingCommandSender>().mockRejectedValue(new Error("lost reply"));
    await expect(sendPickingCommand("unpick", 11, { qty: 2 }, send, storage, () => uuid)).rejects.toThrow("lost reply");
    await expect(reconcileLegacyPickingCommand("unpick", 11, "picker-a", async () => "committed", storage)).resolves.toBe("confirmed");
    expect(getPendingPickingCommand("unpick", 11, storage, "picker-a")).toBeNull();
    expect(getPendingPickingCommand("unpick", 11, storage)).toBeNull();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("retries the exact retired No payload from an equivalent scan after reload", async () => {
    const storage = memoryStorage();
    const send = vi.fn<PickingCommandSender>()
      .mockRejectedValueOnce(new Error("original pick failed"))
      .mockResolvedValueOnce({ pickedQuantity: 1 });
    const scan = { pickedQuantity: 1, status: "completed", pickMethod: "scan",
      warehouseLocationId: 1134, confirmFoundOnShelf: false };
    await expect(sendPickingCommand("pick", 330247, { ...scan, confirmCaseBreak: false, replenSourceLocationId: 1287 },
      send, storage, () => uuid)).rejects.toThrow("original pick failed");
    await expect(sendPickingCommand("pick", 330247, { ...scan, pickedQuantity: 2 }, send, storage))
      .rejects.toBeInstanceOf(PendingPickingCommandConflictError);
    await expect(sendPickingCommand("pick", 330247, scan, send, storage)).resolves.toEqual({ pickedQuantity: 1 });
    expect(send.mock.calls[1][0]).toEqual(send.mock.calls[0][0]);
    expect(storage.length).toBe(0);
  });

  it("retains one UUID/body through response loss and page restart", async () => {
    const storage = memoryStorage();
    const send = vi
      .fn<PickingCommandSender>()
      .mockRejectedValueOnce(new Error("response lost"))
      .mockResolvedValueOnce({ pickedQuantity: 3 });
    await expect(
      sendPickingCommand("unpick", 11, { qty: 1 }, send, storage, () => uuid),
    ).rejects.toThrow("response lost");
    expect(storage.length).toBe(1);
    await sendPickingCommand("unpick", 11, { qty: 1 }, send, storage, () => {
      throw new Error("must reuse persisted UUID");
    });
    expect(send.mock.calls[0][0]).toEqual(send.mock.calls[1][0]);
    expect(storage.length).toBe(0);
  });
  it("retains the original task revision after refresh while forbidding different work", async () => {
    const storage = memoryStorage();
    await expect(
      sendPickingCommand(
        "replenishment_update",
        1,
        { status: "assigned", expectedStatus: "pending", expectedRevision: 0 },
        async () => {
          throw new Error("lost");
        },
        storage,
        () => uuid,
      ),
    ).rejects.toThrow("lost");
    const send = vi.fn<PickingCommandSender>(async () => ({ accepted: true }));
    await expect(
      sendPickingCommand(
        "replenishment_update",
        1,
        {
          status: "cancelled",
          expectedStatus: "assigned",
          expectedRevision: 1,
        },
        send,
        storage,
      ),
    ).rejects.toThrow("previous picking action");
    expect(send).not.toHaveBeenCalled();
    await sendPickingCommand(
      "replenishment_update",
      1,
      { status: "assigned", expectedStatus: "assigned", expectedRevision: 1 },
      send,
      storage,
    );
    expect(send.mock.calls[0][0]).toMatchObject({
      commandId: uuid,
      payload: {
        expectedStatus: "pending",
        expectedRevision: 0,
        status: "assigned",
      },
    });
  });
  it("releases a definitive rejection and keeps an uncertain server error", async () => {
    const storage = memoryStorage();
    await expect(
      sendPickingCommand(
        "pick",
        11,
        { status: "completed" },
        async () => {
          throw new PickingCommandRejectedError("bad input");
        },
        storage,
        () => uuid,
      ),
    ).rejects.toThrow("bad input");
    expect(storage.length).toBe(0);
    await expect(
      sendPickingCommand(
        "pick",
        11,
        { status: "completed" },
        async () => {
          throw new Error("server failure");
        },
        storage,
        () => uuid,
      ),
    ).rejects.toThrow("server failure");
    expect(storage.length).toBe(1);
  });
  it("does not let a late duplicate response clear a newer pending action", async () => {
    const storage = memoryStorage();
    let completeFirst!: (result: boolean) => void,
      completeDuplicate!: (result: boolean) => void;
    const first = sendPickingCommand(
      "unpick",
      11,
      { qty: 1 },
      () =>
        new Promise<boolean>((resolve) => {
          completeFirst = resolve;
        }),
      storage,
      () => uuid,
    );
    const duplicate = sendPickingCommand(
      "unpick",
      11,
      { qty: 1 },
      () =>
        new Promise<boolean>((resolve) => {
          completeDuplicate = resolve;
        }),
      storage,
    );
    completeFirst(true);
    await first;
    const newer = "123e4567-e89b-42d3-a456-426614174001";
    await expect(
      sendPickingCommand(
        "unpick",
        11,
        { qty: 2 },
        async () => {
          throw new Error("new response lost");
        },
        storage,
        () => newer,
      ),
    ).rejects.toThrow("new response lost");
    completeDuplicate(true);
    await duplicate;
    expect(storage.getItem(storage.key(0)!)).toContain(newer);
  });
  it("does not replace a newer pending action after a late receipt lookup", async () => {
    const storage = memoryStorage();
    await expect(sendPickingCommand("pick", 11, { pickedQuantity: 3 }, async () => {
      throw new Error("response lost");
    }, storage, () => uuid)).rejects.toThrow("response lost");
    let found!: (outcome: "release" | "retain") => void;
    const send = vi.fn<PickingCommandSender>();
    const pending = sendPickingCommand("pick", 11, { pickedQuantity: 4 }, send, storage, undefined,
      () => new Promise(resolve => { found = resolve; }));
    const newer = { commandId: "123e4567-e89b-42d3-a456-426614174001", payload: { pickedQuantity: 5 } };
    storage.setItem(storage.key(0)!, JSON.stringify(newer));
    found("release");
    await expect(pending).rejects.toMatchObject({ pendingCommand: newer });
    expect(send).not.toHaveBeenCalled();
    expect(getPendingPickingCommand("pick", 11, storage)).toEqual(newer);
  });

  it("recovers cleanly from corrupted localStorage entries and supports explicit conflict reset", async () => {
    const storage = memoryStorage();
    storage.setItem("echelon.picking.pending.v1:pick:55", "{not-valid-json");
    expect(getPendingPickingCommand("pick", 55, storage)).toBeNull();
    expect(storage.length).toBe(0);

    await expect(
      sendPickingCommand(
        "pick",
        55,
        { status: "in_progress", pickedQuantity: 1 },
        async () => {
          throw new Error("timeout");
        },
        storage,
        () => uuid,
      ),
    ).rejects.toThrow("timeout");
    expect(getPendingPickingCommand("pick", 55, storage)?.commandId).toBe(uuid);

    await expect(
      sendPickingCommand(
        "pick",
        55,
        { status: "completed", pickedQuantity: 2 },
        async () => ({ ok: true }),
        storage,
      ),
    ).rejects.toBeInstanceOf(PendingPickingCommandConflictError);

    clearPendingPickingCommand("pick", 55, storage);
    expect(getPendingPickingCommand("pick", 55, storage)).toBeNull();

    const result = await sendPickingCommand(
      "pick",
      55,
      { status: "completed", pickedQuantity: 2 },
      async () => ({ ok: true }),
      storage,
      () => "123e4567-e89b-42d3-a456-426614174999",
    );
    expect(result).toEqual({ ok: true });
    expect(storage.length).toBe(0);
  });

  it("automatically releases a stale uncommitted pending command when server reconciliation confirms zero physical commit", async () => {
    const storage = memoryStorage();
    const stuckPickAllId = "3dd24f69-8ec7-469b-89f7-3ff409ae935f";
    const freshScanId = "77777777-8888-4999-8aaa-bbbbbbbbbbbb";

    // Simulate a historical 500 on Pick All (pickedQuantity: 6) leaving pending intent in localStorage.
    await expect(
      sendPickingCommand(
        "pick",
        330730,
        { status: "completed", pickedQuantity: 6, pickMethod: "pick_all", warehouseLocationId: 1165 },
        async () => {
          throw new Error("Internal Server Error (500)");
        },
        storage,
        () => stuckPickAllId,
      ),
    ).rejects.toThrow("Internal Server Error (500)");
    expect(getPendingPickingCommand("pick", 330730, storage)?.commandId).toBe(stuckPickAllId);

    // If the server says the prior command actually committed (or network is unreachable), keep blocking.
    const committedReconciler = vi.fn(async () => "retain" as const);
    await expect(
      sendPickingCommand(
        "pick",
        330730,
        { status: "in_progress", pickedQuantity: 2, pickMethod: "scan", warehouseLocationId: 1165 },
        async () => ({ ok: true }),
        storage,
        () => freshScanId,
        committedReconciler,
      ),
    ).rejects.toBeInstanceOf(PendingPickingCommandConflictError);
    expect(committedReconciler).toHaveBeenCalledOnce();
    expect(getPendingPickingCommand("pick", 330730, storage)?.commandId).toBe(stuckPickAllId);

    // When the server confirms the stuck commandId never committed a physical receipt, release and execute the new scan!
    const uncommittedReconciler = vi.fn(async () => "release" as const);
    const sendScan = vi.fn(async (cmd) => ({ pickedQuantity: 2, usedCommandId: cmd.commandId }));
    const scanResult = await sendPickingCommand(
      "pick",
      330730,
      { status: "in_progress", pickedQuantity: 2, pickMethod: "scan", warehouseLocationId: 1165 },
      sendScan,
      storage,
      () => freshScanId,
      uncommittedReconciler,
    );
    expect(uncommittedReconciler).toHaveBeenCalledWith(expect.objectContaining({ commandId: stuckPickAllId }));
    expect(scanResult).toEqual({ pickedQuantity: 2, usedCommandId: freshScanId });
    expect(getPendingPickingCommand("pick", 330730, storage)).toBeNull();
  });
});
