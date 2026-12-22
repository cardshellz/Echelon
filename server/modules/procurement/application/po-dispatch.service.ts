import type { PurchaseOrderEntryTransaction as Tx } from "../infrastructure/purchase-order-entry.repository";
import { supplierDispatchCommand, supplierDispatchKey, supplierDispatchReview, type SupplierDispatchCommand } from "@shared/procurement/po-dispatch";
import { z } from "zod";
import { canPrepareSupplierDispatch, canSkipSupplierDispatch, dispatchFingerprint, hasPriorSupplierDispatch, requiredDispatchIntent,
  sameApprovedTerms } from "../domain/po-dispatch";
import { appendDispatchAction, hasPendingDispatch, lockPlacementLines, readDispatchAction, readDispatchDocument, readDispatchedHtml,
  readDispatchHeader, readDispatchHistory, readEmailDispatchBinding, storeDispatchDocument } from "../infrastructure/po-dispatch.repository";
import { loadSupplierPoDocumentSource } from "../infrastructure/supplier-po-document.repository";
import { PurchasingError, type PurchasingBaseContext } from "../purchasing/purchasing.types";
import { buildSupplierPoDocument, supplierPoDocumentSchema, SupplierPoDocumentError, type SupplierPoDocument } from "./supplier-po-document";
import { renderPoHtml } from "./po-document";
import { poEmailDocumentHash } from "./po-email-document-contract";
import { queueApprovedSupplierEmail } from "./po-email-outbox.service";
import { composeApprovedEmail } from "./po-email-builder";

const orderId = z.number().int().positive().max(2_147_483_647);
type Header = NonNullable<Awaited<ReturnType<typeof readDispatchHeader>>>;
type AuthorizedHeader = Header & { canCreate: boolean };
type Transition = (tx: Tx, id: number, actorId: string, updatedAt: Date, actionId: number, sourceRevision: string) => Promise<void>;
type SkipSending = (tx: Tx, id: number, actorId: string, updatedAt: Date, actionId: number) => Promise<void>;
function conflict(message: string, code = "PO_DISPATCH_REVIEW_STALE"): never {
  throw new PurchasingError(message, 409, { code });
}

export async function assertNoPendingSupplierDispatch(tx: Pick<Tx, "execute">, poId: number) {
  if (await hasPendingDispatch(tx, orderId.parse(poId))) {
    conflict("An email is queued or awaiting confirmation. Resolve delivery before changing this order or sending again.", "PO_DISPATCH_PENDING");
  }
}

async function supplierCopy(tx: Tx, poId: number) {
  let document: SupplierPoDocument;
  try {
    document = buildSupplierPoDocument(await loadSupplierPoDocumentSource(tx, poId));
  } catch (error) {
    if (error instanceof SupplierPoDocumentError) {
      throw new PurchasingError(error.message, error.statusCode, { code: error.code });
    }
    throw error;
  }
  if (document.purpose !== "current_copy") conflict("Approve this order before preparing a supplier dispatch.", "PO_EMAIL_APPROVAL_REQUIRED");
  return document;
}

async function pinCopy(tx: Tx, document: SupplierPoDocument, actorId: string) {
  if (!actorId?.trim()) throw new PurchasingError("A document approver is required.", 403, { code: "PO_APPROVAL_ACTOR_REQUIRED" });
  return storeDispatchDocument(tx, document, renderPoHtml(document), actorId);
}

/** Called in the approval or amendment transaction, after the immutable event. */
export async function pinApprovedSupplierDocument(tx: Tx, poId: number, actorId: string) {
  return pinCopy(tx, await supplierCopy(tx, poId), actorId);
}

async function currentApproval(tx: Tx, current: SupplierPoDocument, sent: boolean, header?: Header) {
  const saved = await readDispatchDocument(tx, current.purchaseOrderId);
  if (!saved) return null;
  const document = supplierPoDocumentSchema.parse(saved.document);
  const { sourceRevision, ...content } = document;
  if (sourceRevision !== dispatchFingerprint(content) || poEmailDocumentHash(saved.html) !== saved.hash) {
    conflict("The saved supplier document could not be verified.", "PO_DISPATCH_DOCUMENT_INVALID");
  }
  // Only a real dispatch stamps a missing order date. Placement keeps the
  // original date, even if subsequent receipts have advanced the PO status.
  let allowDispatchDate = false;
  if (sent && document.orderDate === null && current.orderDate !== null) {
    const lifecycle = header ?? await readDispatchHeader(tx, current.purchaseOrderId, false);
    allowDispatchDate = !!lifecycle && !lifecycle.sendingSkipped && hasPriorSupplierDispatch(lifecycle);
  }
  if (!sameApprovedTerms(document, current, allowDispatchDate)) {
    conflict("Supplier terms have changed since approval. Review and approve the revised order.", "PO_EMAIL_REVISION_CHANGED");
  }
  return { ...saved, document };
}

export async function requireApprovedSupplierCopy(tx: Tx, poId: number, previouslySent: boolean) {
  const saved = await currentApproval(tx, await supplierCopy(tx, poId), previouslySent);
  if (!saved) conflict("Open supplier dispatch history and approve the existing copy before changing its date.", "PO_DISPATCH_COPY_REQUIRED");
  return saved.id;
}

/** Draft previews are disposable. Print the exact stored HTML for approved
 * orders, including after sending changes orderDate or the renderer changes. */
export async function printableSupplierDocument(db: Pick<Tx, "transaction">, poId: number) {
  return db.transaction(async tx => {
    const source = await loadSupplierPoDocumentSource(tx, poId);
    const current = buildSupplierPoDocument(source);
    if (current.purpose === "draft_preview") {
      return { html: renderPoHtml(current), purpose: current.purpose, sourceRevision: current.sourceRevision };
    }
    const saved = await currentApproval(tx, current, source.po.status !== "approved");
    if (!saved) conflict("Open supplier dispatch history to review and approve this copy before printing.", "PO_DISPATCH_COPY_REQUIRED");
    return { html: saved.html, purpose: saved.document.purpose, sourceRevision: saved.document.sourceRevision };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

export async function assertEmailMatchesApproval(tx: Tx, input: {
  poId: number; emailId: number; actorId: string; sourceRevision: string; previouslySent: boolean;
}) {
  const binding = await readEmailDispatchBinding(tx, input.poId, input.emailId);
  const saved = await currentApproval(tx, await supplierCopy(tx, input.poId), input.previouslySent);
  if (!saved || binding?.documentId !== saved.id || binding.actor !== input.actorId
      || saved.document.sourceRevision !== input.sourceRevision) {
    conflict("The email does not match a verified supplier dispatch.", "PO_EMAIL_EVIDENCE_REQUIRED");
  }
}

/** The legacy attestation has no repeat-send intent. Accept initial dispatch
 * only, against a pinned approval in the same transaction as the status write. */
export async function recordInitialExternalDispatch(tx: Tx, poId: number, actorId: string) {
  await assertNoPendingSupplierDispatch(tx, poId);
  const current = await supplierCopy(tx, poId);
  const saved = await currentApproval(tx, current, false);
  if (!saved) conflict("Review and approve the supplier document first.", "PO_DISPATCH_COPY_REQUIRED");
  const { entries } = await readDispatchHistory(tx, poId);
  const header = await readDispatchHeader(tx, poId, false);
  if (!header || header.sendingSkipped || requiredDispatchIntent(entries, saved.id, header.sent) !== "initial") {
    conflict("Review the earlier supplier dispatch and confirm a repeat send.", "PO_DISPATCH_INTENT_REQUIRED");
  }
  const action = await appendDispatchAction(tx, {
    poId, actorId, kind: "external", documentId: saved.id, intent: "initial",
    key: `legacy-external-${saved.id}`, hash: dispatchFingerprint({ poId, actorId, documentId: saved.id }),
    reference: "Operator confirmed external dispatch of the reviewed order.",
  });
  return { actionId: action.id, sourceRevision: saved.document.sourceRevision };
}

async function reviewInTransaction(tx: Tx, poId: number, header: AuthorizedHeader) {
  const { entries, attempts } = await readDispatchHistory(tx, poId);
  const previouslySent = hasPriorSupplierDispatch(header);
  let current: SupplierPoDocument | null = null;
  let saved: Awaited<ReturnType<typeof currentApproval>> = null;
  let issue: string | null = null;
  // A later commercial change cannot hide the history or strand an uncertain
  // transport. Invalid current terms block new dispatch and copy approval.
  if (canPrepareSupplierDispatch(header.status)) {
    try {
      current = await supplierCopy(tx, poId);
      saved = await currentApproval(tx, current, previouslySent, header);
    } catch (error) {
      if (!(error instanceof PurchasingError && error.statusCode === 409)) throw error;
      current = null;
      issue = error.message;
    }
  }
  const document = saved?.document ?? current;
  const intent = requiredDispatchIntent(entries, saved?.id ?? null, previouslySent);
  const pending = entries.some(row => row.state === "unknown" || row.state === "queued");
  const blocked = pending ? "Resolve the queued or uncertain email before sending again."
    : !current ? issue ?? "Complete purchase approval before dispatch." : null;
  const canSkipSending = header.canCreate && !blocked && canSkipSupplierDispatch(header, attempts);
  const reviewVersion = dispatchFingerprint({ poId, status: header.status, updatedAt: header.updatedAt.toISOString(),
    physicalStatus: header.physicalStatus, sent: header.sent, supplierAcknowledged: header.supplierAcknowledged,
    sendingSkipped: header.sendingSkipped,
    sourceRevision: current?.sourceRevision ?? null, documentId: saved?.id ?? null, attempts, intent });
  const review = supplierDispatchReview.parse({ purchaseOrderId: poId, reviewVersion, entries, intent, blocked,
    canSkipSending, sendingSkipped: header.sendingSkipped,
    document: document && { id: saved?.id ?? null, sourceRevision: document.sourceRevision, revisionNumber: document.revisionNumber,
      approvedBy: saved?.actor ?? null, html: saved?.html ?? renderPoHtml(document) },
  });
  return { review, current, saved };
}

function permission(command: SupplierDispatchCommand) {
  if (command.kind === "external" || command.kind === "skip_sending") return "purchasing:create";
  if (command.kind === "email") return "purchasing:edit";
  return "purchasing:approve";
}

export function createSupplierDispatch(ctx: PurchasingBaseContext, transition: Transition, skipSending: SkipSending) {
  const db: Pick<Tx, "transaction"> = ctx.db;
  async function start(tx: Tx, poId: number, actorId: string, command?: SupplierDispatchCommand) {
    orderId.parse(poId);
    if (command) await ctx.lockInventoryCostGraph(tx);
    const actor = await ctx.readCommandActor(tx, actorId);
    if (!actor.active || !actor.permissions.includes("purchasing:view") || (command && !actor.permissions.includes(permission(command)))) {
      throw new PurchasingError("Current purchasing permission is required for this action.", 403, { code: "PO_DISPATCH_FORBIDDEN" });
    }
    const header = await readDispatchHeader(tx, poId, !!command);
    if (!header) throw new PurchasingError("Purchase order not found.", 404, { code: "PURCHASE_ORDER_NOT_FOUND" });
    return { ...header, canCreate: actor.permissions.includes("purchasing:create") };
  }
  async function history(poId: number, actorId: string) {
    return db.transaction(async tx => {
      const header = await start(tx, poId, actorId);
      const { entries } = await readDispatchHistory(tx, poId);
      return { purchaseOrderId: poId, entries, sendingSkipped: header.sendingSkipped };
    }, { isolationLevel: "repeatable read" });
  }
  async function review(poId: number, actorId: string) {
    return db.transaction(async tx => {
      const header = await start(tx, poId, actorId);
      return (await reviewInTransaction(tx, poId, header)).review;
    }, { isolationLevel: "repeatable read" });
  }
  async function document(poId: number, actorId: string, channel: "email" | "external", id: number) {
    return db.transaction(async tx => {
      await start(tx, poId, actorId);
      const result = await readDispatchedHtml(tx, poId, channel, orderId.parse(id));
      if (!result || poEmailDocumentHash(result.html) !== result.hash) {
        conflict("This supplier copy is unavailable or unverifiable.", "PO_DISPATCH_DOCUMENT_INVALID");
      }
      return result;
    });
  }
  async function execute(poId: number, actorId: string, key: string, body: unknown) {
    const command = supplierDispatchCommand.parse(body);
    supplierDispatchKey.parse(key);
    const hash = dispatchFingerprint({ actorId, poId, command });
    return db.transaction(async tx => {
      const header = await start(tx, poId, actorId, command);
      const existing = await readDispatchAction(tx, poId, key);
      if (existing) {
        if (existing.hash !== hash || existing.actor !== actorId) {
          conflict("The dispatch key belongs to another request.", "PO_DISPATCH_KEY_REUSED");
        }
        return { receipt: existing.receipt, replayed: true };
      }
      if (command.kind === "skip_sending") await lockPlacementLines(tx, poId);
      const { review, current, saved } = await reviewInTransaction(tx, poId, header);
      if (review.reviewVersion !== command.reviewVersion) conflict("The order or dispatch history changed. Review it again.");
      const action = { poId, actorId, key, hash, kind: command.kind };
      if ("dispatchId" in command) {
        const previous = review.entries.find(row => row.channel === command.channel && row.id === command.dispatchId);
        if (!previous || previous.state !== (command.kind === "delivered" ? "sent" : "unknown")) {
          conflict("The outcome no longer needs this confirmation.");
        }
        if (command.kind === "resolve_failed" && previous.reason === "LOCAL_FINALIZE_FAILED_AFTER_SMTP_ACCEPT") {
          conflict("Provider acceptance is already recorded. Do not retry this dispatch.");
        }
        const receipt = await appendDispatchAction(tx, { ...action, reference: command.evidenceReference,
          ...(command.channel === "email" ? { emailId: previous.id } : { externalId: previous.id }) });
        // A resolution on an older or unbound transport must not advance a new order.
        if (command.kind === "resolve_sent" && header.status === "approved" && saved && previous.documentId === saved.id) {
          await transition(tx, poId, actorId, header.updatedAt, receipt.id, saved.document.sourceRevision);
        }
        return { receipt, replayed: false };
      }
      if (review.blocked || !current) conflict(review.blocked ?? "This document is unavailable.", "PO_DISPATCH_PENDING");
      if (command.kind === "skip_sending") {
        if (!review.canSkipSending) {
          conflict("Only an approved order with no sent or unresolved dispatch can skip sending.", "PO_DISPATCH_SKIP_UNAVAILABLE");
        }
        await assertNoPendingSupplierDispatch(tx, poId);
        const receipt = await appendDispatchAction(tx, { ...action, documentId: saved?.id });
        await skipSending(tx, poId, actorId, header.updatedAt, receipt.id);
        return { receipt, replayed: false };
      }
      if (command.kind === "approve_copy") {
        if (saved) conflict("The supplier document has already been approved.");
        const documentId = await pinCopy(tx, current, actorId);
        return { receipt: await appendDispatchAction(tx, { ...action, documentId }), replayed: false };
      }
      if (!saved || command.documentId !== saved.id || command.intent !== review.intent) {
        conflict("Confirm the approved document and intended dispatch.", "PO_DISPATCH_INTENT_REQUIRED");
      }
      const intent = { ...action, documentId: saved.id, intent: command.intent };
      if (command.kind === "email") {
        const emailId = await queueApprovedSupplierEmail(tx, {
          purchaseOrderId: poId, createdBy: actorId, idempotencyKey: key,
          toEmail: command.toEmail, ccEmail: command.ccEmail,
        }, composeApprovedEmail(saved.document, saved.html, command.message), hash);
        return { receipt: await appendDispatchAction(tx, { ...intent, emailId }), replayed: false };
      }
      const receipt = await appendDispatchAction(tx, { ...intent, reference: command.evidenceReference });
      if (header.status === "approved") await transition(tx, poId, actorId, header.updatedAt, receipt.id, saved.document.sourceRevision);
      return { receipt, replayed: false };
    });
  }
  return { review, history, document, execute };
}
