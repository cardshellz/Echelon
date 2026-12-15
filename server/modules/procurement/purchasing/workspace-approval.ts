import { z } from "zod";
import { approvalDigest as digest, approvalIntent } from "./approval-intent";
import { purchaseApprovalInputSchema, type PurchaseApprovalInput } from "@shared/procurement/purchase-approval-command";
import {
  workspaceApprovalReceipt, workspaceCommandError, workspaceCommandKey, workspaceId, workspaceVersion,
} from "@shared/procurement/workspace";
import type { db as defaultDatabase } from "../../../db";
import { createDrizzleFinancialCommandRepository, readCommandOutcome } from "../../../platform/commands/command-results.repository";
import {
  FINANCIAL_COMMAND_CONTRACT_VERSION, FinancialCommandError, runTransactionalFinancialCommand,
  type FinancialCommandFailureDisposition,
} from "../../../platform/commands/transactional-command.service";
import type { Transaction } from "../application/purchase-workspace-read";
import {
  authorizeWorkspaceRead, WorkspaceAuthorityError, type WorkspaceIdentity,
} from "../application/workspace/authority";
import { PurchasingError } from "./purchasing.types";

type Database = Pick<typeof defaultDatabase, "transaction">;
export type ApprovalContext = { identity: WorkspaceIdentity; version: string; key: string };
export type WorkspaceApproval = ApprovalContext & { orderId: string; review: PurchaseApprovalInput };
type Approve = (tx: Transaction, orderId: number, userId: string, review: PurchaseApprovalInput, context: ApprovalContext) => Promise<unknown>;
const savedOutcome = z.object({
  actorBinding: workspaceVersion, requestHash: workspaceVersion,
  response: z.union([workspaceApprovalReceipt, workspaceCommandError]),
}).strict();

function scope(identity: WorkspaceIdentity, key: string) {
  // The platform unique index includes resourceKey. Scope it to the organization,
  // then put the target and actor in the request hash so re-targeting cannot post.
  return {
    intent: approvalIntent(identity, key),
    actorType: "user", actorId: identity.principalId, idempotencyKey: workspaceCommandKey.parse(key),
    resourceKey: "organization:" + digest(identity.organizationId),
    method: "POST", routeTemplate: "/api/v1/procurement/orders/:id/approve",
    commandName: "procurement.workspace.approve", contractVersion: FINANCIAL_COMMAND_CONTRACT_VERSION,
  } as const;
}

function missing(): never {
  throw new FinancialCommandError("No saved command was found for this account.", 404, "WORKSPACE_COMMAND_NOT_FOUND");
}

function readResult(raw: unknown, actor: WorkspaceIdentity, key: string, requestHash: string, status: string, httpStatus: number | null) {
  const saved = savedOutcome.parse(raw);
  if (saved.actorBinding !== approvalIntent(actor, key).operatorHash) return missing();
  const { response } = saved;
  if (!httpStatus || saved.requestHash !== requestHash || response.commandKey !== key || response.outcome !== status ||
      (response.outcome === "succeeded" && (response.approvedBy !== actor.actorId || httpStatus !== 200)) ||
      (response.outcome === "rejected" && (!httpStatus || httpStatus < 400 || httpStatus >= 500))) {
    throw new Error("Inconsistent saved approval evidence");
  }
  return { status: httpStatus, body: response };
}

async function requireApprovalAccess(tx: Transaction, identity: WorkspaceIdentity) {
  const current = await authorizeWorkspaceRead(tx, identity);
  if (!current.canApprove) throw new WorkspaceAuthorityError(403, "WORKSPACE_APPROVAL_DENIED", "Current approval access is required.");
  return current;
}

function classify(error: unknown, input: WorkspaceApproval, requestHash: string): FinancialCommandFailureDisposition {
  if ((error instanceof PurchasingError || error instanceof WorkspaceAuthorityError)
      && error.statusCode >= 400 && error.statusCode < 500) {
    const reason = z.string().regex(/^[A-Z][A-Z0-9_]{0,99}$/).safeParse(error.details?.code);
    const code = reason.success ? reason.data : "PO_APPROVAL_DENIED";
    const stale = error.statusCode === 412 || [
      "PO_APPROVAL_REVIEW_STALE", "PO_APPROVAL_LINES_REVIEW_STALE", "PO_APPROVAL_STATUS_CHANGED",
      "PO_APPROVAL_TIER_CHANGED", "PO_APPROVAL_ECONOMICS_REVIEW_REQUIRED",
    ].includes(code);
    const denied = error.statusCode === 403;
    const response = workspaceCommandError.parse({
      code: stale ? "WORKSPACE_REVIEW_CHANGED" : denied ? "WORKSPACE_APPROVAL_DENIED" : code,
      message: stale ? "The order or your authority changed. Review the current order before approving."
        : denied ? "You do not have permission for this action." : error.message,
      commandKey: input.key, outcome: "rejected", retryable: false,
      correlationId: requestHash, context: {
        refresh: "/api/v1/procurement/orders/" + input.orderId,
        ...(stale ? { fields: ["version"] } : {}),
      },
    });
    return { kind: "rejected", httpStatus: stale ? 412 : error.statusCode,
      body: { actorBinding: approvalIntent(input.identity, input.key).operatorHash, requestHash, response },
      errorCode: response.code, errorMessage: response.message };
  }
  return { kind: "retryable", errorCode: "WORKSPACE_APPROVAL_INTERRUPTED", errorMessage: "Recover the saved approval before retrying." };
}

export function createWorkspaceApproval(database: Database, approve: Approve) {
  const repository = createDrizzleFinancialCommandRepository(database);
  const readOnly = { accessMode: "read only", isolationLevel: "repeatable read" } as const;
  async function recover(identity: WorkspaceIdentity, key: string) {
    return database.transaction(async tx => {
      const access = await requireApprovalAccess(tx, identity);
      const row = await readCommandOutcome(tx, scope(identity, key));
      if (!row) return missing();
      if (row.status === "dead") throw new FinancialCommandError("Approval requires operator review.", 409, "FINANCIAL_COMMAND_DEAD");
      if (row.status === "claimed" || row.status === "retryable") {
        return { status: 202, body: workspaceCommandError.parse({
          code: "WORKSPACE_COMMAND_PENDING", message: "An approval result is not available yet.",
          outcome: row.status === "claimed" ? "pending" : "retryable", retryable: true,
          commandKey: key, context: {}, correlationId: row.requestHash,
        }) };
      }
      const result = readResult(row.responseBody, identity, key, row.requestHash, row.status, row.httpStatus);
      if (result.body.outcome === "succeeded") {
        if (result.body.orderId !== row.resultId || row.resultType !== "purchase_order") throw new Error("Inconsistent approval target");
        if (access.approvedLimitCents !== null && result.body.totalCents > access.approvedLimitCents) return missing();
      }
      return result;
    }, readOnly);
  }

  async function execute(input: WorkspaceApproval) {
    const { identity, key } = input;
    const review = purchaseApprovalInputSchema.parse(input.review);
    const orderId = workspaceId.parse(input.orderId);
    const version = workspaceVersion.parse(input.version);
    const command = scope(identity, key);
    const actorBinding = command.intent.operatorHash;
    const requestHash = digest({ ...command, orderId, version, review });
    const current = await database.transaction(tx => requireApprovalAccess(tx, identity), readOnly);
    if (current.approvedLimitCents !== null && review.expectedTotalCents > current.approvedLimitCents) {
      throw new WorkspaceAuthorityError(403, "WORKSPACE_LIMIT_EXCEEDED", "This order exceeds your approval limit.");
    }
    const result = await runTransactionalFinancialCommand({
      repository, descriptor: { ...command, requestHash }, classifyFailure: error => classify(error, input, requestHash),
      work: async tx => {
        const updated = await approve(tx, Number(orderId), identity.actorId, review, { identity, version, key });
        const po = z.object({
          id: z.literal(Number(orderId)), approvedBy: z.literal(identity.actorId), approvedAt: z.date(),
          status: z.literal("approved"), totalCents: z.literal(review.expectedTotalCents), currency: z.literal("USD"),
        }).parse(updated);
        const response = workspaceApprovalReceipt.parse({
          outcome: "succeeded", commandKey: key, orderId, approvedBy: po.approvedBy, approvedAt: po.approvedAt.toISOString(),
          status: po.status, totalCents: po.totalCents, currency: po.currency,
        });
        return { httpStatus: 200, resultType: "purchase_order", resultId: orderId, body: { response, actorBinding, requestHash } };
      },
    });
    // A duplicate may have waited on the original command lock. Recheck access
    // against a fresh snapshot before returning any saved result.
    if (result.replayed) return { ...await recover(identity, key), replayed: true };
    const checked = readResult(result.body, identity, key, requestHash, result.terminalState, result.httpStatus);
    if (checked.body.outcome === "succeeded" &&
        (checked.body.orderId !== orderId || checked.body.totalCents !== review.expectedTotalCents)) throw new Error("Inconsistent approval receipt");
    return { ...checked, replayed: result.replayed };
  }
  return { execute, recover };
}
