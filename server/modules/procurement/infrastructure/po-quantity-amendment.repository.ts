import { createHash } from "node:crypto";
import { readAp } from "./workspace/ap";
import { computePayloadHash } from "../application/po-exceptions.service";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import {
  poApprovalTiers, poEvents, poExceptions, poReceipts, poRevisions, poStatusHistory, receivingOrders,
  purchaseOrders, purchaseOrderLines, purchasingRecommendationPoHandoffs,
  vendorInvoiceLines, vendorInvoicePoLinks, vendorInvoices,
} from "@shared/schema/procurement.schema";
import { canonicalJson } from "@shared/utils/canonical-json";
import { warehouseSettings } from "@shared/schema/inventory.schema";
import { readProcurementSettings } from "./procurement-settings.repository";
import type { PurchaseApprovalSnapshot } from "../domain/purchase-order-approval.policy";
import { readPurchaseApprovalActor } from "../../identity/purchase-approval-authority.api";
import { lockInventoryCostGraph } from "../../inventory/cost-evidence.repository.api";
import { recomputePurchaseOrderInvoiceMatchesInTransaction } from "../application/ap-ledger.service";
import { replacePurchaseOrderMatchExceptions } from "./purchase-order-match-exceptions.repository";
import { PoQuantityAmendmentError, type AmendmentPlan } from "../domain/po-quantity-amendment.policy";
import type { db } from "../../../db";
import { readPoAmendmentDependencies } from "./po-amendment-dependencies.repository";
import { replacePurchaseOrderQuantityExceptions } from "./purchase-order-quantity-exceptions.repository";
import { poAmendmentHistorySchema } from "@shared/procurement/po-quantity-amendment";
import { costInteger } from "../../inventory/cost-evidence-values.api";
import { readPoLineProductChangeBlocks, readPoLineRemovalBlocks } from "./po-line-composition.repository";

// Changes to reviewed behavior invalidate uncommitted previews; committed receipts still replay.
const PO_LINE_REVIEW_VERSION = 6;
/** Same event type the catalog product merge writes, so one query returns every
 * product-identity correction on a PO, whichever owner made it. */
const PRODUCT_IDENTITY_EVENT = "product_identity_corrected";

export type AmendmentDatabase = Pick<typeof db, "transaction">;
export type AmendmentTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Anything beyond a quantity correction is a PO edit for audit naming. */
function isLineEdit(plan: AmendmentPlan): boolean {
  return !!(plan.additions?.length || plan.removals?.length || plan.productChanges?.length)
    || plan.preview.lines.some(line => ["edit_line", "edit_charge"].includes(line.priceTreatment));
}

export async function readPoAmendmentHistory(tx: AmendmentTransaction, purchaseOrderId: number, beforeId: number | null) {
  const result = await tx.execute(sql`SELECT event.id,event.actor_id,event.created_at,event.payload_json,
      COALESCE(actor.username,event.actor_id) AS actor_name
    FROM procurement.po_events event LEFT JOIN identity.users actor ON actor.id=event.actor_id
    WHERE event.po_id=${purchaseOrderId} AND event.event_type IN ('line_amendment_approved','quantity_amendment_approved')
      AND (${beforeId}::bigint IS NULL OR event.id < ${beforeId}::bigint)
    ORDER BY event.id DESC LIMIT 21`);
  return poAmendmentHistorySchema.parse({ entries: result.rows.slice(0,20).map(row => {
    const payload = row.payload_json as { revisionNumber?: unknown; preview?: unknown; approvedAt?: unknown };
    return { id: costInteger(row.id, "approval event id", 1), actorId: row.actor_id, actorName: row.actor_name, approvedAt: payload.approvedAt,
      revisionNumber: payload.revisionNumber, preview: payload.preview };
  }), nextCursor: result.rows.length > 20 ? costInteger(result.rows[19].id, "approval event cursor", 1) : null });
}

/** Cost owners acquire this graph lock first; header/line locks serialize the
 * amendment with receipts, lifecycle transitions and competing amendments. */
export async function readQuantityAmendmentSource(tx: AmendmentTransaction, purchaseOrderId: number, actorId: string) {
  await lockInventoryCostGraph(tx);
  const [header] = await tx.select().from(purchaseOrders).where(eq(purchaseOrders.id, purchaseOrderId)).for("update");
  if (!header) throw new PoQuantityAmendmentError("Purchase order not found.", "PO_AMENDMENT_NOT_FOUND", 404);
  const actor = await readPurchaseApprovalActor(tx, actorId);
  const lines = await tx.select().from(purchaseOrderLines).where(eq(purchaseOrderLines.purchaseOrderId, purchaseOrderId)).orderBy(asc(purchaseOrderLines.id)).for("update");
  const handoffs = await tx.select().from(purchasingRecommendationPoHandoffs).where(eq(purchasingRecommendationPoHandoffs.purchaseOrderId, purchaseOrderId)).for("share");
  const links = await tx.select().from(vendorInvoicePoLinks).where(eq(vendorInvoicePoLinks.purchaseOrderId, purchaseOrderId)).orderBy(asc(vendorInvoicePoLinks.id)).for("share");
  const invoiceIds = [...new Set(links.map((link) => link.vendorInvoiceId))].sort((a, b) => a - b);
  const invoices = invoiceIds.length ? await tx.select().from(vendorInvoices).where(inArray(vendorInvoices.id, invoiceIds)).orderBy(asc(vendorInvoices.id)).for("update") : [];
  const activeIds = invoices.filter((invoice) => invoice.status !== "voided").map((invoice) => invoice.id);
  const allInvoiceLines = activeIds.length ? await tx.select().from(vendorInvoiceLines).where(inArray(vendorInvoiceLines.vendorInvoiceId, activeIds)).orderBy(asc(vendorInvoiceLines.id)).for("update") : [];
  const lineIds = new Set(lines.map((line) => line.id));
  const invoiceLines = allInvoiceLines.filter((line) => line.purchaseOrderLineId === null || lineIds.has(line.purchaseOrderLineId));
  const receipts = await tx.select({ posting: poReceipts, receiptNumber: receivingOrders.receiptNumber, status: receivingOrders.status })
    .from(poReceipts).leftJoin(receivingOrders, eq(receivingOrders.id, poReceipts.receivingOrderId))
    .where(eq(poReceipts.purchaseOrderId, purchaseOrderId)).orderBy(asc(poReceipts.id));
  const receiptImpact = receipts.map(({ posting, receiptNumber, status }) => {
    if (!receiptNumber || !status || !lineIds.has(posting.purchaseOrderLineId)) {
      throw new PoQuantityAmendmentError("Review missing receipt ownership before amending this order.", "PO_AMENDMENT_RECEIPT_INVALID");
    }
    return { receiptId: posting.receivingOrderId, receiptNumber, status,
      lineId: posting.purchaseOrderLineId, acceptedPieces: posting.qtyReceived };
  });
  const ap = await readAp(tx, { orderId: purchaseOrderId, vendorId: header.vendorId,
    currency: header.currency, lineIds: [...lineIds] });
  const exceptions = await tx.select().from(poExceptions).where(and(eq(poExceptions.poId, purchaseOrderId), inArray(poExceptions.kind, ["match_mismatch", "qty_short", "qty_over"]))).orderBy(asc(poExceptions.id)).for("update");
  const dependencies = await readPoAmendmentDependencies(tx, lines.filter(line => line.lineType === "product").map(line => line.id));
  // Row locks do not cover newly inserted tiers or a new DEFAULT settings row.
  // Freeze policy creation as well as edits until this short command finishes.
  await tx.execute(sql`LOCK TABLE ${warehouseSettings}, ${poApprovalTiers} IN SHARE MODE`);
  const policy = (await readProcurementSettings(tx, "share")).settings;
  const requireApproval = policy.requireApproval;
  const approvalTiers = await tx.select().from(poApprovalTiers).where(eq(poApprovalTiers.active, 1)).orderBy(asc(poApprovalTiers.id)).for("share");
  const removalBlocks = await readPoLineRemovalBlocks(tx, lines.map(line => line.id));
  const productChangeBlocks = await readPoLineProductChangeBlocks(tx, lines.filter(line => line.lineType === "product").map(line => line.id));
  const facts = { header, lines, invoices, invoiceLines, recommendationOwned: handoffs.length > 0, removalBlocks, productChangeBlocks };
  // Full row versions cover price metadata, counters, invoice void/payment changes,
  // receipt evidence and variance approvals. No client amount is authoritative.
  const sourceVersion = createHash("sha256").update(canonicalJson({ reviewVersion: PO_LINE_REVIEW_VERSION, facts, actor, links, handoffs, receipts, ap: ap.evidence, exceptions, dependencies, requireApproval, procurementPolicyRevision: policy.revision, approvalTiers })).digest("hex");
  return { facts, actor, sourceVersion, exceptions, dependencies, requireApproval, approvalTiers, ap, receiptImpact };
}

export async function persistQuantityAmendment(
  tx: AmendmentTransaction,
  source: Awaited<ReturnType<typeof readQuantityAmendmentSource>>,
  plan: AmendmentPlan,
  actorId: string,
  approvedAt: Date,
  approvalEvidence: PurchaseApprovalSnapshot,
) {
  const { header, lines } = source.facts;
  const lineEdit = isLineEdit(plan);
  const actionName = lineEdit ? "PO edit" : "quantity correction";
  const revisionNumber = (header.revisionNumber ?? 0) + 1;
  if (!Number.isSafeInteger(revisionNumber) || revisionNumber > 2_147_483_647) throw new PoQuantityAmendmentError("The revision limit has been reached.", "PO_AMENDMENT_REVISION_LIMIT");
  for (const addition of plan.additions ?? []) {
    const [line] = await tx.insert(purchaseOrderLines).values({ ...addition.values, receiptCostingEnabled: 1, createdAt: approvedAt, updatedAt: approvedAt }).returning();
    if (!line) throw new PoQuantityAmendmentError("The new PO line could not be saved.", "PO_AMENDMENT_UPDATE_FAILED");
    await tx.insert(poRevisions).values({ purchaseOrderId: header.id, revisionNumber, changedBy: actorId,
      changeType: "line_added", fieldChanged: "line", oldValue: null, newValue: JSON.stringify(line), lineId: line.id, notes: plan.preview.reason, createdAt: approvedAt });
  }
  for (const id of plan.removals ?? []) {
    const before = lines.find(line => line.id === id)!;
    const [line] = await tx.update(purchaseOrderLines).set({ status: "cancelled", cancelledQty: before.orderQty, updatedAt: approvedAt })
      .where(and(eq(purchaseOrderLines.id, id), eq(purchaseOrderLines.purchaseOrderId, header.id))).returning();
    if (!line) throw new PoQuantityAmendmentError("The removed PO line could not be recorded.", "PO_AMENDMENT_UPDATE_FAILED");
    await tx.insert(poRevisions).values({ purchaseOrderId: header.id, revisionNumber, changedBy: actorId,
      changeType: "line_removed", fieldChanged: "status", oldValue: before.status, newValue: "cancelled", lineId: id, notes: plan.preview.reason, createdAt: approvedAt });
  }
  for (const change of plan.patches) {
    const before = lines.find((line) => line.id === change.id)!;
    const [updated] = await tx.update(purchaseOrderLines).set({
      ...change.patch,
      fullyReceivedDate: plan.preview.closedPurchaseOrder ? before.fullyReceivedDate : change.patch.status === "received" ? before.fullyReceivedDate ?? approvedAt : null,
      // Keep the original quote reference/dates as document provenance. The
      // event records both quote shapes and the admin's explicit price treatment.
      updatedAt: sql`GREATEST(${approvedAt}::timestamp, ${before.updatedAt}::timestamp + interval '1 millisecond')`,
    }).where(and(eq(purchaseOrderLines.id, change.id), eq(purchaseOrderLines.purchaseOrderId, header.id))).returning({ id: purchaseOrderLines.id });
    if (!updated) throw new PoQuantityAmendmentError("The locked PO line could not be updated.", "PO_AMENDMENT_UPDATE_FAILED");
    const changedFields = Object.keys(change.patch) as (keyof typeof change.patch)[];
    for (const field of changedFields) {
      const newValue = change.patch[field];
      if (newValue === undefined || before[field] === newValue) continue;
      await tx.insert(poRevisions).values({
        purchaseOrderId: header.id, revisionNumber, changedBy: actorId,
        changeType: field === "orderQty" ? "qty_changed" : field === "status" ? "status_changed" : "price_changed", fieldChanged: field,
        oldValue: before[field] === null ? null : String(before[field]), newValue: newValue === null ? null : String(newValue),
        lineId: change.id, notes: plan.preview.reason, createdAt: approvedAt,
      });
    }
  }
  for (const change of plan.productChanges ?? []) {
    const before = lines.find((line) => line.id === change.id)!;
    // The product guard makes the identity write conditional on the locked
    // source row, so a concurrent identity change can never be overwritten.
    const [updated] = await tx.update(purchaseOrderLines).set({
      ...change.patch,
      updatedAt: sql`GREATEST(${approvedAt}::timestamp, ${before.updatedAt}::timestamp + interval '1 millisecond')`,
    }).where(and(eq(purchaseOrderLines.id, change.id), eq(purchaseOrderLines.purchaseOrderId, header.id), eq(purchaseOrderLines.productId, before.productId!)))
      .returning({ id: purchaseOrderLines.id });
    if (!updated) throw new PoQuantityAmendmentError("The locked PO line could not be updated.", "PO_AMENDMENT_UPDATE_FAILED");
    const fields = Object.keys(change.patch) as (keyof typeof change.patch)[];
    const identityBefore: Record<string, unknown> = {}, identityAfter: Record<string, unknown> = {};
    for (const field of fields) {
      const oldValue = before[field], newValue = change.patch[field];
      identityBefore[field] = oldValue ?? null; identityAfter[field] = newValue ?? null;
      if (newValue === undefined || oldValue === newValue) continue;
      await tx.insert(poRevisions).values({ purchaseOrderId: header.id, revisionNumber, changedBy: actorId, changeType: "product_changed", fieldChanged: field,
        oldValue: oldValue === null ? null : String(oldValue), newValue: newValue === null ? null : String(newValue), lineId: change.id, notes: plan.preview.reason, createdAt: approvedAt });
    }
    await tx.insert(poEvents).values({ poId: header.id, eventType: PRODUCT_IDENTITY_EVENT, actorType: "user", actorId, createdAt: approvedAt,
      payloadJson: { contractVersion: 1, source: "po_amendment", revisionNumber, lineId: change.id, reason: plan.preview.reason, before: identityBefore, after: identityAfter } });
  }
  const statusChanged = header.status !== plan.preview.afterStatus;
  const [afterHeader] = await tx.update(purchaseOrders).set({
    subtotalCents: plan.subtotalCents, totalCents: plan.preview.afterTotalCents, revisionNumber,
    approvalTierId: approvalEvidence.tier?.id ?? null, approvedBy: actorId, approvedAt, approvalNotes: plan.preview.reason,
    receivedLineCount: plan.receivedLineCount,
    ...(plan.lineCount !== undefined ? { lineCount: plan.lineCount } : {}),
    status: plan.preview.afterStatus,
    physicalStatus: plan.preview.closedPurchaseOrder ? header.physicalStatus : plan.preview.afterStatus === "received" ? "received" : plan.preview.afterStatus === "partially_received" ? "receiving" : header.physicalStatus,
    updatedBy: actorId, updatedAt: sql`GREATEST(${approvedAt}::timestamp, ${header.updatedAt}::timestamp + interval '1 millisecond')`,
  }).where(eq(purchaseOrders.id, header.id)).returning();
  if (!afterHeader) throw new PoQuantityAmendmentError("The locked PO could not be updated.", "PO_AMENDMENT_UPDATE_FAILED");
  await tx.insert(poStatusHistory).values({
    purchaseOrderId: header.id, fromStatus: header.status, toStatus: plan.preview.afterStatus,
    changedBy: actorId, changedAt: approvedAt, revisionNumber,
    notes: `Admin approved ${actionName} (revision ${revisionNumber})${statusChanged ? "; receiving status recalculated" : ""}: ${plan.preview.reason}`,
  });
  const match = await recomputePurchaseOrderInvoiceMatchesInTransaction(header.id, tx, actorId, approvedAt);
  const superseded = await replacePurchaseOrderMatchExceptions({ tx, purchaseOrderId: header.id, exceptions: source.exceptions.filter(row => row.kind === "match_mismatch"), match,
    actorId, at: approvedAt, supersessionNote: `Superseded by admin-approved ${actionName}, revision ${revisionNumber}.`,
    messagePrefix: `PO revision ${revisionNumber}`, revisionNumber });
  const afterLines = await tx.select().from(purchaseOrderLines).where(eq(purchaseOrderLines.purchaseOrderId, header.id)).orderBy(asc(purchaseOrderLines.id));
  const quantityExceptions = await replacePurchaseOrderQuantityExceptions(tx, source.exceptions, plan, actorId, approvedAt, afterLines);
  return { revisionNumber, afterHeader, afterLines, superseded, quantityExceptions, resultingMatchSourceFingerprint: match.sourceFingerprint };
}

/** Record the reviewed downstream outcome only after every owner succeeds. */
export async function recordQuantityAmendmentResult(tx: AmendmentTransaction,
  source: Awaited<ReturnType<typeof readQuantityAmendmentSource>>, plan: AmendmentPlan,
  saved: Awaited<ReturnType<typeof persistQuantityAmendment>>, actorId: string, commandKey: string,
  approvedAt: Date, approvalEvidence: PurchaseApprovalSnapshot,
  decision: ReturnType<typeof import("../application/workspace/approval-decision").legacyApprovalDecision>) {
  const { header, lines } = source.facts;
  const { revisionNumber, afterHeader, afterLines } = saved;
  const settlement = plan.preview.impact?.settlement;
  if (settlement?.overpaymentCents && settlement.overpaymentCents > 0) {
    // Record a review, never a supplier credit, refund or cash mutation.
    const kind = "credit_memo_pending";
    const payload = { source: "po_amendment", revisionNumber, settlement, totalCents: plan.preview.afterTotalCents };
    await tx.insert(poExceptions).values({
      poId: header.id, kind, severity: "warn", status: "open", payload,
      payloadHash: computePayloadHash(header.id, kind, payload), title: "Review supplier credit or refund",
      message: "The revised order is below the recorded payment. Check AP before applying a credit or refund.",
      detectedAt: approvedAt, detectedBy: "system", updatedAt: approvedAt,
    });
  }
  const lineEdit = isLineEdit(plan);
  const [event] = await tx.insert(poEvents).values({
    poId: header.id, eventType: lineEdit ? "line_amendment_approved" : "quantity_amendment_approved", actorType: "user", actorId, createdAt: approvedAt,
    payloadJson: {
      contractVersion: 1, commandKey, revisionNumber, reason: plan.preview.reason, approvedAt: approvedAt.toISOString(),
      approvalEvidence: source.actor, approval_authority: approvalEvidence, decision, reviewedSourceVersion: source.sourceVersion,
      closedPurchaseOrderConfirmed: plan.preview.closedPurchaseOrder === true,
      preview: plan.preview, before: { header, lines }, after: { header: afterHeader, lines: afterLines },
      supersededMatchExceptions: saved.superseded, quantityExceptions: saved.quantityExceptions, resultingMatchSourceFingerprint: saved.resultingMatchSourceFingerprint,
    },
  }).returning({ id: poEvents.id });
  return { purchaseOrderId: header.id, revisionNumber, auditEventId: event.id, preview: plan.preview };
}
