import { z } from "zod";
import { canonicalJson } from "@shared/utils/canonical-json";
import { purchaseApprovalInputSchema, purchaseApprovalResultSchema, type PurchaseApprovalResult } from "@shared/procurement/purchase-approval-command";
import { workspaceApprovalReceipt, workspaceCommandError, workspaceVersion, type WorkspaceApprovalReceipt } from "@shared/procurement/workspace";
import { FinancialCommandRequestError, financialCommandFetchJson } from "./financial-command";
import { createPersistentFinancialIntentStore } from "./persistent-financial-intent";

// Preserve the original storage key so an unresolved legacy request still
// blocks a new approval. Only pre-migration saved bodies lack a version.
const intentSchema = purchaseApprovalInputSchema.extend({
  purchaseOrderId: z.number().int().positive().max(2_147_483_647),
  workspaceVersion: workspaceVersion.optional(),
});
export type PurchaseApprovalIntent = z.infer<typeof intentSchema>;
const recoverySchema = z.object({ version: z.literal(1), userId: z.string().min(1), key: z.string().regex(/^[A-Za-z0-9:_-]{8,128}$/), body: intentSchema }).strict();
export type PurchaseApprovalRecovery = z.infer<typeof recoverySchema>;

export function createPurchaseApprovalRecoveryStore(storage: () => Pick<Storage, "getItem" | "setItem" | "removeItem">, userId: string) {
  if (!userId.trim()) throw new Error("Sign in before approving a purchase order.");
  return createPersistentFinancialIntentStore<PurchaseApprovalIntent, PurchaseApprovalRecovery>({
    storage, userId, storageKey: `echelon:purchase-approval:v1:${encodeURIComponent(userId)}`,
    parse: (raw) => recoverySchema.parse(raw),
    messages: {
      read: "Purchase approval recovery cannot be read. Restore browser session storage before approving.",
      corrupt: "Saved purchase approval cannot be verified. Restore the original saved request before approving another purchase.",
      unresolved: "A purchase approval is unresolved. Recover its saved request before approving another purchase.",
      save: "Purchase approval was not sent because its recovery request could not be saved. Restore browser session storage and retry.",
      clear: "Purchase approval was confirmed, but recovery could not be cleared. Recover the saved request again.",
    },
  });
}

type Store = ReturnType<typeof createPurchaseApprovalRecoveryStore>;

// Existing saved approvals belong to the old command namespace. Never rotate
// the key or move an unresolved approval to a different owner.
async function recoverLegacy(record: PurchaseApprovalRecovery, store: Store): Promise<PurchaseApprovalResult> {
  const { purchaseOrderId, ...body } = record.body;
  try {
    const raw = await financialCommandFetchJson<unknown>(`/api/purchase-orders/${purchaseOrderId}/approve`, {
      method: "POST", credentials: "include", headers: { "Content-Type": "application/json", "Idempotency-Key": record.key }, body: JSON.stringify(body),
    });
    const parsed = purchaseApprovalResultSchema.safeParse(raw);
    if (!parsed.success || parsed.data.id !== purchaseOrderId || parsed.data.approvedBy !== store.userId
      || parsed.data.totalCents !== body.expectedTotalCents || parsed.data.reviewedUpdatedAt !== body.expectedUpdatedAt
      || parsed.data.reviewedLinesFingerprint !== body.expectedLinesFingerprint
      || parsed.data.approvalCommand.idempotencyKey !== record.key) {
      throw new FinancialCommandRequestError("Purchase approval may have completed, but its result could not be verified. Recover the saved request.", {
        status: 200, code: "PO_APPROVAL_RESPONSE_INVALID", retryable: true, ambiguous: true,
      });
    }
    store.complete(record.key);
    return parsed.data;
  } catch (error) {
    if (error instanceof FinancialCommandRequestError && !error.ambiguous
      && error.details?.purchaseApprovalOutcome === "rejected" && error.details.idempotencyKey === record.key) store.complete(record.key);
    throw error;
  }
}

export class PurchaseApprovalRetryAvailable extends Error {
  constructor(readonly record: PurchaseApprovalRecovery) {
    super("The saved request has no confirmed result. Check it again or explicitly retry the same approval.");
  }
}

function unresolved(message = "The approval result could not be verified. Check the saved request before continuing.") {
  return new Error(message);
}

async function workspaceApproval(
  record: PurchaseApprovalRecovery,
  store: Store,
  checkOnly: boolean,
): Promise<WorkspaceApprovalReceipt> {
  const { purchaseOrderId, workspaceVersion: version, ...review } = record.body;
  const orderPath = "/api/v1/procurement/orders/" + purchaseOrderId;
  const endpoint = checkOnly ? "/api/v1/procurement/commands/" + encodeURIComponent(record.key) : orderPath + "/approve";
  let response: Response;
  let raw: unknown;
  try {
    response = await fetch(endpoint, {
      cache: "no-store", credentials: "include", redirect: "error",
      ...(checkOnly ? { method: "GET" } : {
        method: "POST", body: JSON.stringify(review),
        headers: { "Content-Type": "application/json", "Idempotency-Key": record.key, "If-Match": '"' + version + '"' },
      }),
    });
    raw = await response.json();
  } catch {
    throw unresolved();
  }

  if (response.status === 200) {
    const receipt = workspaceApprovalReceipt.safeParse(raw);
    if (!receipt.success || receipt.data.orderId !== String(purchaseOrderId) || receipt.data.commandKey !== record.key
        || receipt.data.approvedBy !== store.userId || receipt.data.totalCents !== review.expectedTotalCents) {
      throw unresolved();
    }
    store.complete(record.key);
    return receipt.data;
  }
  const result = workspaceCommandError.safeParse(raw);
  if (!result.success || result.data.commandKey !== record.key) throw unresolved();
  const { code, outcome, context, retryable } = result.data;
  // Only the purchase owner emits this order-bound rejection. A permissions
  // error or missing lookup can hide a previously committed result.
  if (response.status >= 400 && response.status < 500 && outcome === "rejected" && !retryable
      && context.refresh === orderPath && (checkOnly || ["true", "false"].includes(response.headers.get("Idempotency-Replayed") ?? ""))) {
    store.complete(record.key);
    throw new Error("Approval was rejected. Review the current order and your approval access before trying again.");
  }
  if (checkOnly && (
    (response.status === 404 && code === "WORKSPACE_COMMAND_NOT_FOUND" && outcome === "rejected" && !retryable) ||
    (response.status === 202 && code === "WORKSPACE_COMMAND_PENDING" && outcome === "retryable" && retryable)
  )) throw new PurchaseApprovalRetryAvailable(record);
  if (response.status === 202) throw unresolved("Approval is still pending. Check the saved request again shortly.");
  if (response.status === 401 || response.status === 403) {
    throw unresolved("Restore approval access and check the saved request again.");
  }
  throw unresolved();
}

export function createPurchaseApprovalClient(generateKey: () => string, store: Store) {
  return {
    async execute(input: PurchaseApprovalIntent, pinned?: PurchaseApprovalRecovery, retry?: PurchaseApprovalRetryAvailable) {
      const parsed = intentSchema.safeParse(input);
      if (!parsed.success) throw new Error("Reload the purchase order and review its current amount and lines before approving.");
      const intent = parsed.data;
      const saved = store.read();
      if (pinned) {
        if (!saved || canonicalJson(pinned) !== canonicalJson(saved) || canonicalJson(saved.body) !== canonicalJson(intent)) {
          throw new Error("The saved approval does not match this operator and reviewed purchase.");
        }
        if (!saved.body.workspaceVersion) return recoverLegacy(saved, store);
        if (retry && (!(retry instanceof PurchaseApprovalRetryAvailable) || canonicalJson(retry.record) !== canonicalJson(saved))) {
          throw new Error("The saved approval changed. Check the original request again.");
        }
        return workspaceApproval(saved, store, !retry);
      }
      if (saved) throw new Error("A purchase approval is unresolved. Check the saved request before approving another purchase.");
      if (!intent.workspaceVersion || retry) throw new Error("Reload the order and review the current version before approving.");
      const record = store.acquire(intent, generateKey);
      return workspaceApproval(record, store, false);
    },
  };
}
