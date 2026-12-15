import { z } from "zod";
import { dockCommandError, dockDestinations, dockId, dockReceipt, dockReview, type DockReview, type DockReceipt, type DockDestinations } from "@shared/procurement/dock-posting";
import { workspaceCommandKey } from "@shared/procurement/workspace";
import { canonicalJson } from "@shared/utils/canonical-json";
import { createPersistentFinancialIntentStore } from "./persistent-financial-intent";

export type { DockReview, DockReceipt, DockDestinations };

const recoverySchema = z.object({
  version: z.literal(1),
  userId: z.string().min(1),
  key: workspaceCommandKey,
  body: z.object({
    receivingOrderId: dockId, reviewVersion: z.string().regex(/^[0-9a-f]{64}$/),
    acceptedPieces: z.number().int().nonnegative().safe(),
    heldPieces: dockReceipt.innerType().shape.heldPieces,
    unconvertedHolds: dockReceipt.innerType().shape.unconvertedHolds,
    resolvedHoldIds: dockReceipt.innerType().shape.resolvedHoldIds,
    allowOverReceipt: z.boolean(),
  }).strict(),
}).strict();
export type DockRecovery = z.infer<typeof recoverySchema>;

function receiptPath(receivingOrderId: number) {
  return "/api/v1/receiving/orders/" + dockId.parse(receivingOrderId);
}

async function readEvidence(path: string, signal: AbortSignal) {
  const response = await fetch(path, { signal, credentials: "include", cache: "no-store", redirect: "error" });
  const body: unknown = await response.json().catch(() => null);
  if (response.status !== 200) {
    const error = dockCommandError.safeParse(body);
    throw new Error(error.success ? error.data.message : "Receiving details are unavailable. Reload and check your access.");
  }
  return { body, version: response.headers.get("ETag") };
}

export async function loadDockReview(receivingOrderId: number, signal: AbortSignal): Promise<DockReview> {
  const { body, version } = await readEvidence(receiptPath(receivingOrderId) + "/review", signal);
  const parsed = dockReview.safeParse(body);
  if (!parsed.success || parsed.data.receivingOrderId !== receivingOrderId || version !== '"' + parsed.data.reviewVersion + '"') {
    throw new Error("This receipt review could not be verified. Reload the receipt before posting.");
  }
  return parsed.data;
}

export async function loadDockDestinations(receivingOrderId: number, signal: AbortSignal): Promise<DockDestinations> {
  const { body } = await readEvidence(receiptPath(receivingOrderId) + "/destinations", signal);
  const parsed = dockDestinations.safeParse(body);
  if (!parsed.success || parsed.data.receivingOrderId !== receivingOrderId) {
    throw new Error("The receiving warehouse and destinations could not be verified.");
  }
  return parsed.data;
}

export function createDockRecoveryStore(storage: () => Pick<Storage, "getItem" | "setItem" | "removeItem">, userId: string, receiptId: number) {
  if (!userId.trim() || !dockId.safeParse(receiptId).success) throw new Error("Sign in and select a receipt before posting.");
  return createPersistentFinancialIntentStore<DockRecovery["body"], DockRecovery>({
    storage, userId, storageKey: `echelon:dock-posting:v1:${encodeURIComponent(userId)}:${receiptId}`,
    parse: raw => recoverySchema.refine(record => record.body.receivingOrderId === receiptId).parse(raw),
    messages: {
      read: "Restore browser session storage to check for an unresolved posting.",
      corrupt: "The saved posting could not be verified. Restore the original saved request before continuing.",
      unresolved: "A posting is unresolved. Check the saved request before posting again.",
      save: "The receipt was not sent. Restore browser session storage to save the posting request.",
      clear: "The result was confirmed but recovery could not be cleared. Check the saved request again.",
    },
  });
}

// Only a lookup of the exact saved request can authorize a deliberate retry.
// A network failure, a stale permission or a generic 404 cannot do so.
export class DockRetryAvailable extends Error {
  constructor(readonly record: DockRecovery) {
    super("The posting has no confirmed result. Check it again or retry the same request.");
  }
}

export type DockCommand =
  | { kind: "post"; review: DockReview; confirmExtra: boolean }
  | { kind: "check"; saved: DockRecovery }
  | { kind: "retry"; authorization: DockRetryAvailable };

type Store = ReturnType<typeof createDockRecoveryStore>;

function prepare(command: DockCommand, store: Store, generateKey: () => string): DockRecovery {
  const saved = store.read();
  if (command.kind === "post") {
    if (saved) throw new Error("Check the previous posting before posting again.");
    const review = dockReview.parse(command.review);
    if ((review.overLines.length > 0) !== command.confirmExtra) throw new Error("Confirm the extra pieces shown in this review.");
    if (review.acceptedPieces === 0 && review.heldPieces === 0 && review.unconvertedHolds.length === 0 && !review.resolvedHoldIds) throw new Error("There are no accepted or held pieces to post.");
    const { receivingOrderId, reviewVersion, acceptedPieces, heldPieces, unconvertedHolds } = review;
    return store.acquire({ receivingOrderId, reviewVersion, acceptedPieces, heldPieces, unconvertedHolds,
      ...(review.resolvedHoldIds ? { resolvedHoldIds: review.resolvedHoldIds } : {}), allowOverReceipt: command.confirmExtra }, generateKey);
  }
  if (command.kind === "retry" && !(command.authorization instanceof DockRetryAvailable)) {
    throw new Error("Check the previous posting before retrying.");
  }
  const expected = command.kind === "retry" ? command.authorization.record : command.saved;
  if (!saved || canonicalJson(expected) !== canonicalJson(saved)) {
    throw new Error("The saved request has changed. Check the current receipt before continuing.");
  }
  return saved;
}

export async function sendDockCommand(command: DockCommand, store: Store, generateKey: () => string): Promise<DockReceipt> {
  const record = prepare(command, store, generateKey);
  const { receivingOrderId, reviewVersion, allowOverReceipt, acceptedPieces, heldPieces } = record.body;
  const lookup = command.kind === "check";
  const path = receiptPath(receivingOrderId);
  const endpoint = lookup ? "/api/v1/receiving/commands/" + encodeURIComponent(record.key) : path + "/post";
  const unresolved = "The posting result could not be verified. Check the saved request before making another change.";
  let response: Response;
  let raw: unknown;
  try {
    response = await fetch(endpoint, {
      credentials: "include", redirect: "error", cache: "no-store",
      ...(lookup ? { method: "GET" } : {
        method: "POST", body: JSON.stringify({ allowOverReceipt }),
        headers: { "Content-Type": "application/json", "Idempotency-Key": record.key, "If-Match": '"' + reviewVersion + '"' },
      }),
    });
    raw = await response.json();
  } catch (cause) { throw new Error(unresolved, { cause }); }

  if (response.status === (lookup ? 200 : 201)) {
    const result = dockReceipt.safeParse(raw);
    if (!result.success || result.data.receivingOrderId !== receivingOrderId || result.data.commandKey !== record.key ||
        result.data.acceptedPieces !== acceptedPieces || result.data.heldPieces !== heldPieces ||
        canonicalJson(result.data.resolvedHoldIds ?? []) !== canonicalJson(record.body.resolvedHoldIds ?? []) ||
        canonicalJson(result.data.unconvertedHolds) !== canonicalJson(record.body.unconvertedHolds)) throw new Error(unresolved);
    store.complete(record.key);
    return result.data;
  }

  const error = dockCommandError.safeParse(raw);
  if (!error.success || error.data.commandKey !== record.key) throw new Error(unresolved);
  const { outcome, retryable, code, context, message } = error.data;
  if (lookup && (
    (response.status === 404 && code === "RECEIVING_COMMAND_NOT_FOUND" && outcome === "rejected" && !retryable) ||
    (response.status === 202 && code === "RECEIVING_COMMAND_PENDING" && outcome === "retryable" && retryable)
  )) throw new DockRetryAvailable(record);
  if (response.status >= 400 && response.status < 500 && outcome === "rejected" && !retryable &&
      context.refresh === path + "/review" && (lookup || ["true", "false"].includes(response.headers.get("Idempotency-Replayed") ?? ""))) {
    store.complete(record.key);
    throw new Error(message);
  }
  if (response.status === 202) throw new Error("Posting is still pending. Check the saved request again shortly.");
  if (response.status === 401 || response.status === 403) throw new Error("Restore receiving access and check the saved request again.");
  throw new Error(unresolved);
}
