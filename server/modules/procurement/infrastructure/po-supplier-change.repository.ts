import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { purchaseOrders, purchaseOrderLines, vendors, vendorProducts, products, productVariants,
  purchasingRecommendationPoHandoffs, poRevisions, poEvents, poStatusHistory } from "@shared/schema";
import { canonicalJson } from "@shared/utils/canonical-json";
import { readPoCommitments } from "./po-commitment-history.repository";
import type { AmendmentTransaction as Tx } from "./po-quantity-amendment.repository";
import { PurchasingError } from "../purchasing/purchasing.types";

export async function readRevisionSource(tx: Tx, poId: number) {
  const [header] = await tx.select().from(purchaseOrders).where(eq(purchaseOrders.id, poId)).for("update");
  if (!header) throw new PurchasingError("Purchase order not found.", 404, { code: "PO_NOT_FOUND" });
  const lines = await tx.select().from(purchaseOrderLines).where(eq(purchaseOrderLines.purchaseOrderId, poId))
    .orderBy(asc(purchaseOrderLines.id)).for("update");
  const history = await readPoCommitments(tx, poId);
  const handoffs = await tx.select({ id: purchasingRecommendationPoHandoffs.id }).from(purchasingRecommendationPoHandoffs)
    .where(eq(purchasingRecommendationPoHandoffs.purchaseOrderId, poId)).limit(1);
  // Placing an existing order commits its supplier without dispatching a
  // document. A later status change cannot erase that commitment.
  const commitment = await tx.execute(sql`SELECT 1 FROM procurement.po_events
    WHERE po_id=${poId} AND event_type IN ('sent','sent_to_vendor','acknowledged','vendor_acknowledged','supplier_send_skipped')
    UNION ALL SELECT 1 FROM procurement.po_email_outbox WHERE purchase_order_id=${poId} AND status IN ('sent','partially_sent')
    UNION ALL SELECT 1 FROM procurement.po_dispatch_actions WHERE purchase_order_id=${poId} AND kind IN ('external','resolve_sent','skip_sending')
    LIMIT 1`);
  return { header, lines, history, supplierCommitted: commitment.rows.length > 0, recommendation: handoffs.length > 0 };
}

export async function readSupplierSource(tx: Tx, poId: number, vendorId: number) {
  const source = await readRevisionSource(tx, poId);
  const { lines } = source;
  const [vendor] = await tx.select().from(vendors).where(eq(vendors.id, vendorId)).for("share");
  const ids = [...new Set(lines.flatMap(line => line.productId === null ? [] : [line.productId]))];
  const units = [...new Set(lines.flatMap(line => {
    const id = line.expectedReceiveVariantId ?? line.productVariantId;
    return id === null ? [] : [id];
  }))];
  const items = await tx.select({ id: products.id, active: products.isActive, status: products.status })
    .from(products).where(inArray(products.id, ids)).orderBy(products.id).for("share");
  const variants = await tx.select({ id: productVariants.id, productId: productVariants.productId,
    active: productVariants.isActive, units: productVariants.unitsPerVariant })
    .from(productVariants).where(inArray(productVariants.id, units)).orderBy(productVariants.id).for("share");
  const catalog = await tx.select().from(vendorProducts).where(and(eq(vendorProducts.vendorId, vendorId),
    inArray(vendorProducts.productId, ids), eq(vendorProducts.isActive, 1))).orderBy(vendorProducts.id).for("share");
  return { ...source, vendor, items, variants, catalog };
}

export type SupplierSource = Awaited<ReturnType<typeof readSupplierSource>>;
type Header = typeof purchaseOrders.$inferSelect;
type Line = typeof purchaseOrderLines.$inferSelect;

export async function writeSupplierRevision(tx: Tx, source: SupplierSource, change: {
  lines: { id: number; patch: Partial<Line> }[];
  header: Partial<Header> & { revisionNumber: number; updatedAt: Date; vendorId: number };
  actorId: string; reason: string; previewVersion: string;
}) {
  const { header, actorId, reason, previewVersion } = change;
  const purchaseOrderId = source.header.id;
  const { updatedAt, revisionNumber } = header;
  const afterLines: Line[] = [];
  for (const { id, patch } of change.lines) {
    const [row] = await tx.update(purchaseOrderLines).set({ ...patch, updatedAt }).where(and(
      eq(purchaseOrderLines.purchaseOrderId, purchaseOrderId), eq(purchaseOrderLines.id, id), eq(purchaseOrderLines.status, "open"),
    )).returning();
    if (!row) throw new PurchasingError("A PO line changed. Review the order again.", 409, { code: "PO_SUPPLIER_STALE" });
    afterLines.push(row);
  }
  const [after] = await tx.update(purchaseOrders).set(header).where(eq(purchaseOrders.id, purchaseOrderId)).returning();
  if (!after) throw new PurchasingError("Purchase order changed.", 409, { code: "PO_SUPPLIER_STALE" });
  await tx.insert(poRevisions).values({ purchaseOrderId, revisionNumber, changedBy: actorId, changeType: "supplier_change",
    fieldChanged: "vendor_id", oldValue: String(source.header.vendorId), newValue: String(after.vendorId), notes: reason, createdAt: updatedAt });
  await tx.insert(poStatusHistory).values({ purchaseOrderId, revisionNumber, changedBy: actorId, changedAt: updatedAt,
    fromStatus: source.header.status, toStatus: after.status, notes: reason });
  // Retain the complete approved terms and all superseded line mappings in the immutable event.
  const changed = new Map(afterLines.map(line => [line.id, line]));
  const retained = source.lines.map(line => changed.get(line.id) ?? line);
  const [event] = await tx.insert(poEvents).values({ poId: purchaseOrderId, eventType: "supplier_changed", actorType: "user",
    actorId, createdAt: updatedAt, payloadJson: JSON.parse(canonicalJson({ contractVersion: 1, revisionNumber, reason, previewVersion,
      before: { header: source.header, lines: source.lines }, after: { header: after, lines: retained } })) }).returning({ id: poEvents.id });
  if (!event) throw new PurchasingError("The supplier revision could not be recorded.", 500, { code: "PO_SUPPLIER_AUDIT_FAILED" });
  return { eventId: event.id, order: after };
}
