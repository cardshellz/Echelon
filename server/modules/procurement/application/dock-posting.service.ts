import { z } from "zod";
import { dockCommandError, dockId, dockPost, dockReceipt, dockReview, type DockReview } from "@shared/procurement/dock-posting";
import { workspaceCommandKey, workspaceVersion } from "@shared/procurement/workspace";
import type { db as defaultDatabase } from "../../../db";
import { createDrizzleFinancialCommandRepository, readCommandOutcome } from "../../../platform/commands/command-results.repository";
import {
  FINANCIAL_COMMAND_CONTRACT_VERSION, FinancialCommandError, runTransactionalFinancialCommand,
  type FinancialCommandFailureDisposition,
} from "../../../platform/commands/transactional-command.service";
import { logger } from "../../../platform/observability/logger";
import { readCommandAuthorityActor } from "../../identity/command-authority.api";
import { lockInventoryCostGraph } from "../../inventory/cost-evidence.repository.api";
import { assertReceivingEntryAuthority, ReceivingEntryError } from "../domain/receiving-entry";
import { assertDockConfirmation, remainingHolds } from "../domain/dock-posting";
import { readReceiptLineOwners } from "../infrastructure/receiving-close-integrity.repository";
import { readDockDestinations, readDockEvidence, recordDockPosting } from "../infrastructure/dock-posting.repository";
import { commandDigest, commandIntent } from "./command-identity";
import { dockFailure } from "./dock-posting-errors";
import type { ReceivingService } from "./receiving.service";
import type { Transaction } from "./purchase-workspace-read";
import { workspaceIdentity, type WorkspaceIdentity } from "./workspace/authority";

type Database = Pick<typeof defaultDatabase, "transaction">;
type Close = Awaited<ReturnType<ReceivingService["closeInTransaction"]>>;
type OrderReview = Awaited<ReturnType<ReceivingService["reviewClose"]>>;
type Post = { identity: WorkspaceIdentity; id: number; version: string; key: string; body: z.infer<typeof dockPost> };
const readOnly = { accessMode: "read only", isolationLevel: "repeatable read" } as const;
const savedOutcome = z.object({
  actorBinding: workspaceVersion, requestHash: workspaceVersion, response: z.union([dockReceipt, dockCommandError]),
}).strict();

function scope(identity: WorkspaceIdentity, key: string) {
  return {
    intent: commandIntent(identity, key), actorType: "user", actorId: identity.principalId,
    idempotencyKey: workspaceCommandKey.parse(key), resourceKey: "organization:" + commandDigest(identity.organizationId),
    method: "POST", routeTemplate: "/api/v1/receiving/orders/:id/post",
    commandName: "procurement.receiving.post", contractVersion: FINANCIAL_COMMAND_CONTRACT_VERSION,
  } as const;
}

async function authorize(tx: Transaction, identity: WorkspaceIdentity, lock: boolean) {
  const current = workspaceIdentity(identity.actorId);
  if (current.actorType !== "user" || commandDigest(current) !== commandDigest(identity)) {
    throw new ReceivingEntryError("RECEIVING_ACCESS_DENIED", "A current staff receiving session is required.", 403);
  }
  const actor = await readCommandAuthorityActor(tx, current.actorId, { lock });
  assertReceivingEntryAuthority(actor);
  return commandDigest({ current, actor });
}

async function projectReview(tx: Transaction, id: number, authority: string, source: OrderReview, lock: boolean) {
  const selected = source.lines.flatMap(line => line.destinationId === null ? [] : [line.destinationId]);
  const { defaultDock, destinations, holds } = await readDockEvidence(tx, id, selected, lock);
  const owners = await readReceiptLineOwners(tx, source.lines.flatMap(line => line.purchaseOrderLineId ? [line.purchaseOrderLineId] : []));
  const lines = source.lines.map(line => {
    const owner = line.purchaseOrderLineId === null ? null : owners.get(line.purchaseOrderLineId);
    if (line.purchaseOrderLineId && (!owner || owner.purchaseOrderId !== line.purchaseOrderId)) {
      throw new ReceivingEntryError("RECEIVING_SOURCE_CHANGED", "Check the purchase line for this delivery.", 409);
    }
    const location = line.destinationId === null ? null : destinations.get(line.destinationId);
    return { ...line, poNumber: owner?.poNumber ?? null, orderLineNumber: owner?.lineNumber ?? null,
      destinationCode: location?.code ?? null, staged: line.acceptedPieces > 0 && location?.locationType === "receiving" };
  });
  const acceptedPieces = lines.reduce((total, row) => total + row.acceptedPieces, 0);
  const remaining = remainingHolds(holds);
  if (!acceptedPieces && !holds.length) {
    throw new ReceivingEntryError("EMPTY_RECEIPT_NOT_CLOSABLE", "Count or hold goods before posting.", 409);
  }
  const resolvedHoldIds = holds.filter(hold => hold.observedQty === hold.returnedQty + hold.receivedQty).map(hold => hold.id);
  const view = { receivingOrderId: id, defaultDock, lines, acceptedPieces, ...remaining, overLines: source.overLines,
    ...(resolvedHoldIds.length ? { resolvedHoldIds } : {}) };
  return dockReview.parse({ ...view, reviewVersion: commandDigest({ authority, source: source.reviewVersion, holds, view }) });
}

function missing(): never {
  throw new FinancialCommandError("No saved posting was found for this account.", 404, "RECEIVING_COMMAND_NOT_FOUND");
}

function checked(raw: unknown, identity: WorkspaceIdentity, key: string, requestHash: string, status: string, httpStatus: number | null) {
  const saved = savedOutcome.parse(raw);
  if (saved.actorBinding !== commandIntent(identity, key).operatorHash) return missing();
  const { response } = saved;
  if (saved.requestHash !== requestHash || response.commandKey !== key || response.outcome !== status ||
      !httpStatus || (response.outcome === "succeeded" ? httpStatus !== 201 :
        response.outcome !== "rejected" || httpStatus < 400 || httpStatus >= 500 || response.retryable)) {
    throw new Error("Inconsistent receiving command evidence");
  }
  return { status: httpStatus, body: response };
}

function classify(error: unknown, post: Post, requestHash: string): FinancialCommandFailureDisposition {
  const failure = dockFailure(error);
  if (!failure) return { kind: "retryable", errorCode: "RECEIVING_INTERRUPTED", errorMessage: "Check the saved posting before retrying." };
  const { status, code, message } = failure;
  const response = dockCommandError.parse({
    code, message, commandKey: post.key, outcome: "rejected", retryable: false, correlationId: requestHash,
    context: { refresh: "/api/v1/receiving/orders/" + post.id + "/review" },
  });
  logger.warn("procurement.receiving.rejected", { status, code, receivingOrderId: post.id, correlationId: requestHash });
  return { kind: "rejected", httpStatus: status, errorCode: code, errorMessage: message,
    body: { actorBinding: commandIntent(post.identity, post.key).operatorHash, requestHash, response } };
}

function posted(review: DockReview, key: string, result: Close["result"]) {
  if (result.order?.status !== "closed" || result.order.id !== review.receivingOrderId ||
      result.dockStagedCount !== review.lines.filter(line => line.staged).length) {
    throw new Error("Posted receipt does not match locked review");
  }
  const { receivingOrderId, acceptedPieces, heldPieces, unconvertedHolds } = review;
  return dockReceipt.parse({
    outcome: "succeeded", status: "closed", commandKey: key, receivingOrderId, acceptedPieces, heldPieces,
    unconvertedHolds, ...(review.resolvedHoldIds ? { resolvedHoldIds: review.resolvedHoldIds } : {}),
    linesProcessed: result.linesProcessed, dockStagedCount: result.dockStagedCount,
  });
}

export function createDockPostingService(database: Database, receiving: Pick<ReceivingService, "reviewClose" | "closeInTransaction">) {
  const repository = createDrizzleFinancialCommandRepository(database);

  async function review(identity: WorkspaceIdentity, orderId: number) {
    const id = dockId.parse(orderId);
    return database.transaction(async tx => {
      const authority = await authorize(tx, identity, false);
      const source = await receiving.reviewClose(tx, id, identity.actorId);
      return projectReview(tx, id, authority, source, false);
    }, readOnly);
  }

  async function destinations(identity: WorkspaceIdentity, orderId: number) {
    return database.transaction(async tx => {
      await authorize(tx, identity, false);
      return readDockDestinations(tx, dockId.parse(orderId));
    }, readOnly);
  }

  async function recover(identity: WorkspaceIdentity, key: string) {
    return database.transaction(async tx => {
      await authorize(tx, identity, false);
      const row = await readCommandOutcome(tx, scope(identity, key));
      if (!row) return missing();
      if (row.status === "dead") throw new FinancialCommandError("Receiving requires operator review.", 409, "FINANCIAL_COMMAND_DEAD");
      if (row.status === "claimed" || row.status === "retryable") {
        return { status: 202, body: dockCommandError.parse({
          code: "RECEIVING_COMMAND_PENDING", message: "A posting result is not available yet.", commandKey: key,
          outcome: row.status === "claimed" ? "pending" : "retryable", retryable: true, context: {}, correlationId: row.requestHash,
        }) };
      }
      const result = checked(row.responseBody, identity, key, row.requestHash, row.status, row.httpStatus);
      if (result.body.outcome !== "succeeded") return result;
      if (String(result.body.receivingOrderId) !== row.resultId || row.resultType !== "receiving_order") {
        throw new Error("Inconsistent saved receipt target");
      }
      return { status: 200, body: result.body };
    }, readOnly);
  }

  async function execute(post: Post, onPosted: (result: Close["result"]) => void) {
    const { identity, key } = post;
    const id = dockId.parse(post.id);
    const body = dockPost.parse(post.body);
    const version = workspaceVersion.parse(post.version);
    const command = scope(identity, key);
    const actorBinding = command.intent.operatorHash;
    const requestHash = commandDigest({ ...command, id, body, version });
    await database.transaction(tx => authorize(tx, identity, false), readOnly);
    let afterCommit: (() => Promise<void>) | undefined;
    const result = await runTransactionalFinancialCommand({
      repository, descriptor: { ...command, requestHash }, classifyFailure: error => classify(error, post, requestHash),
      work: async tx => {
        await lockInventoryCostGraph(tx);
        const authority = await authorize(tx, identity, true);
        let verified: DockReview | undefined;
        const close = await receiving.closeInTransaction(tx, id, identity.actorId, {
          allowOverReceipt: body.allowOverReceipt,
          verifyLockedReview: async source => {
            verified = await projectReview(tx, id, authority, source, true);
            assertDockConfirmation(verified, version, body.allowOverReceipt);
            return source.reviewVersion;
          },
        });
        if (!verified) throw new Error("Receiving skipped locked review");
        const response = posted(verified, key, close.result);
        await recordDockPosting(tx, { actor: identity.actorId, at: close.result.order.closedDate,
          status: close.review.status, review: verified, receipt: response, requestHash });
        afterCommit = async () => {
          try { await close.afterCommit(); }
          catch (error) { logger.error("procurement.receiving.follow_up_failed", { receivingOrderId: id, requestHash, error }); }
          try { onPosted(close.result); }
          catch (error) { logger.error("procurement.receiving.notification_failed", { receivingOrderId: id, requestHash, error }); }
        };
        return { httpStatus: 201, resultType: "receiving_order", resultId: String(id), body: { response, actorBinding, requestHash } };
      },
    });
    if (result.replayed) {
      const replay = await recover(identity, key);
      return { ...replay, status: replay.body.outcome === "succeeded" ? 201 : replay.status, replayed: true };
    }
    const current = checked(result.body, identity, key, requestHash, result.terminalState, result.httpStatus);
    if (current.body.outcome === "succeeded") await afterCommit?.();
    return { ...current, replayed: false };
  }

  return { review, destinations, execute, recover };
}
