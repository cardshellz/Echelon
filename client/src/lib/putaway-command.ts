import { z } from "zod";
import { putawayCommand, putawayCommandPath, putawayConflict, putawayQueue, putawayResult, type PutawayResult } from "@shared/procurement/putaway-command";
import { createPersistentFinancialIntentStore } from "./persistent-financial-intent";
import { financialCommandFetchJson, FinancialCommandRequestError } from "./financial-command";

export function putawayQueueQuery(warehouse = "all") {
  return {
    queryKey: ["/api/receiving/putaway-queue", warehouse],
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      const qs = warehouse === "all" ? "" : `?warehouseId=${encodeURIComponent(warehouse)}`;
      const res = await fetch(`/api/receiving/putaway-queue${qs}`, { signal });
      if (!res.ok) throw new Error("Could not load current dock stock.");
      const queue = putawayQueue.safeParse(await res.json());
      if (!queue.success) throw new Error("Could not verify the putaway queue. Reload the current tasks.");
      return queue.data;
    },
  };
}

const pendingBody = putawayCommand.omit({ commandKey: true }).extend({
  remainingBefore: z.number().int().positive().max(2_147_483_647),
}).refine(body => body.qty <= body.remainingBefore);
const attempt = z.object({
  version: z.literal(1), userId: z.string().min(1), key: putawayCommand.shape.commandKey, body: pendingBody,
}).strict();
export type PutawayAttempt = z.infer<typeof attempt>;
type RecoveryStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export function putawayRecoveryStore(userId: string, storage: () => RecoveryStorage = () => sessionStorage) {
  return createPersistentFinancialIntentStore<PutawayAttempt["body"], PutawayAttempt>({
    userId, storage, storageKey: "receiving:putaway:v1",
    parse: raw => attempt.parse(raw),
    messages: {
      read: "Enable session storage to recover transfers before moving stock.",
      corrupt: "A saved transfer could not be verified. Sign in as the original operator and check the transfer history.",
      unresolved: "Confirm the saved transfer before starting another move.",
      save: "Stock was not moved. The browser could not save this request for recovery.",
      clear: "The confirmed result could not be cleared. Retry the saved request to recover it.",
    },
  });
}

export function readPutawayRecovery(store: ReturnType<typeof putawayRecoveryStore>) {
  try { return { pending: store.read(), error: null }; }
  catch (error) { return { pending: null, error: error instanceof Error ? error.message : "Review the saved transfer." }; }
}

export async function sendPutaway(
  store: ReturnType<typeof putawayRecoveryStore>,
  pending: PutawayAttempt,
): Promise<PutawayResult> {
  const saved = store.read();
  if (!saved || saved.key !== pending.key) throw new Error("Review the saved transfer before retrying.");
  const { receivingLineId, remainingBefore, ...body } = saved.body;
  let raw: unknown;
  try {
    raw = await financialCommandFetchJson<unknown>(putawayCommandPath(receivingLineId), {
      redirect: "error",
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": saved.key },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    // A legacy server, sign-in challenge or malformed response cannot rule out
    // an earlier commit. Only release the exact command rejected by this writer.
    if (error instanceof FinancialCommandRequestError && error.status === 409) {
      const conflict = putawayConflict.safeParse(error.responseBody);
      if (conflict.success && conflict.data.commandKey === saved.key && conflict.data.taskVersion === body.taskVersion) {
        store.complete(saved.key);
      }
    }
    throw error;
  }
  const result = putawayResult.safeParse(raw);
  if (!result.success || result.data.commandKey !== saved.key || result.data.taskVersion !== body.taskVersion ||
      result.data.receivingLineId !== receivingLineId || result.data.fromLocationId !== body.fromLocationId ||
      result.data.toLocationId !== body.toLocationId || result.data.movedQty !== body.qty ||
      result.data.remainingQty !== remainingBefore - body.qty) {
    throw new Error("The transfer receipt did not match. Retry the saved request to confirm the outcome.");
  }
  store.complete(saved.key);
  return result.data;
}

export function putawayQuantity(task: { remainingQty: number; availableOnDockQty: number }, override?: string) {
  const maximum = Math.min(task.remainingQty, task.availableOnDockQty);
  const value = override ?? String(maximum);
  const parsed = /^[1-9]\d*$/.test(value) ? Number(value) : 0;
  return { maximum, value, qty: Number.isSafeInteger(parsed) && parsed > 0 && parsed <= maximum ? parsed : null };
}

type ScannableTask = { taskVersion: string; sku: string | null; barcode: string | null };
type Destination = { id: number; code: string };
export function resolvePutawayScan<T extends ScannableTask>(
  raw: string, tasks: readonly T[], selectedVersion: string | null, destinations: (task: T) => readonly Destination[],
) {
  const token = raw.trim().toUpperCase();
  const products = tasks.filter(task => task.barcode?.toUpperCase() === token || task.sku?.toUpperCase() === token);
  const selected = tasks.find(task => task.taskVersion === selectedVersion);
  const bins = selected ? destinations(selected).filter(bin => bin.code.toUpperCase() === token) : [];
  if (products.length + bins.length > 1) return { kind: "ambiguous" } as const;
  if (products.length === 1) return { kind: "selected", task: products[0] } as const;
  if (selected && bins.length === 1) return { kind: "move", task: selected, bin: bins[0] } as const;
  return { kind: "unmatched" } as const;
}
