import { and, eq } from "drizzle-orm";
import { purchaseOrders, poLandedCosts, poEvents, poRevisions, poStatusHistory } from "@shared/schema";
import { canonicalJson } from "@shared/utils/canonical-json";
import type { AmendmentTransaction as Tx } from "./po-quantity-amendment.repository";
import { readRevisionSource } from "./po-supplier-change.repository";
import { readDispatchHistory } from "./po-dispatch.repository";
import { PurchasingError } from "../purchasing/purchasing.types";

export async function readReopenSource(tx: Tx, poId: number) {
  const source = await readRevisionSource(tx, poId);
  const costs = await tx.select({ id: poLandedCosts.id }).from(poLandedCosts)
    .where(eq(poLandedCosts.purchaseOrderId, poId)).limit(1);
  const { attempts } = await readDispatchHistory(tx, poId);
  return { ...source, hasCosts: costs.length > 0, attempts };
}
export type ReopenSource = Awaited<ReturnType<typeof readReopenSource>>;

export async function writeReopening(tx: Tx, source: ReopenSource, change: {
  actorId: string; updatedAt: Date; reason: string; previewVersion: string; revisionNumber: number;
}) {
  const { actorId, reason, revisionNumber, updatedAt, previewVersion } = change;
  const purchaseOrderId = source.header.id;
  // readReopenSource has locked the approved header and every line in this transaction.
  const [order] = await tx.update(purchaseOrders).set({
    status: "draft", approvedBy: null, approvedAt: null, approvalNotes: null, approvalTierId: null,
    revisionNumber, updatedAt, updatedBy: actorId,
  }).where(and(eq(purchaseOrders.id, purchaseOrderId), eq(purchaseOrders.status, "approved"))).returning();
  if (!order) throw new PurchasingError("Reload this order and review it again.", 409, { code: "PO_REOPEN_STALE" });
  await tx.insert(poRevisions).values({ purchaseOrderId, revisionNumber, changedBy: actorId, changeType: "header_changed",
    fieldChanged: "status", oldValue: source.header.status, newValue: order.status, notes: reason, createdAt: updatedAt });
  await tx.insert(poStatusHistory).values({ purchaseOrderId, revisionNumber, changedBy: actorId, changedAt: updatedAt,
    fromStatus: source.header.status, toStatus: order.status, notes: reason });
  const [event] = await tx.insert(poEvents).values({
    poId: purchaseOrderId, eventType: "returned_to_draft", actorType: "user", actorId, createdAt: updatedAt,
    payloadJson: JSON.parse(canonicalJson({ contractVersion: 1, revisionNumber, reason, previewVersion,
      before: { header: source.header, lines: source.lines }, after: { header: order, lines: source.lines } })),
  }).returning({ id: poEvents.id });
  if (!event) throw new PurchasingError("The revision could not be recorded.", 500, { code: "PO_REOPEN_AUDIT_FAILED" });
  return { order, eventId: event.id };
}
