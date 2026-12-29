import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import {
  PO_FINANCIAL_STATUSES, PO_PHYSICAL_STATUSES, poExceptions, poLineStatusEnum,
  poStatusEnum, purchaseOrderLines, purchaseOrders, purchasingRecommendationPoHandoffs, vendors,
} from "@shared/schema";
import { PO_LINE_TYPES } from "@shared/procurement/po-line-type";
import { isImmutableRecommendationPurchaseOrder, resolveCurrentPhysicalStatus } from "@shared/procurement/purchase-order-status";
import type { WorkspaceException, WorkspaceSnapshot } from "@shared/procurement/workspace";
import { purchaseApprovalLinesFingerprint } from "../../application/purchase-approval-review";
import { PURCHASE_WORKSPACE_LINE_LIMIT, PURCHASE_WORKSPACE_RECORD_LIMIT } from "../../application/purchase-workspace-read";
import { purchaseReceiptCapacity, type ReceiptAssignment } from "../../domain/receipt-admission";
import { databaseId, groupById, issue, label, quantity, type OrderScope, type WorkspaceReader } from "./read";

const header = z.object({
  id: databaseId, vendorId: databaseId, vendorName: z.string().nullable(), poNumber: label,
  status: z.enum(poStatusEnum), physicalStatus: z.enum(PO_PHYSICAL_STATUSES), financialStatus: z.enum(PO_FINANCIAL_STATUSES),
  currency: z.literal("USD"), totalCents: z.number().int().safe().nonnegative().nullable(),
  createdBy: label.refine(value => value.trim() === value).nullable(), updatedAt: z.date(),
});
const productLine = z.object({
  id: databaseId, productId: databaseId.nullable(), sku: z.string().nullable(), productName: z.string().nullable(),
  orderQty: quantity, receivedQty: quantity.nullable(), cancelledQty: quantity.nullable(),
  status: z.enum(poLineStatusEnum), closeShortReason: z.string().nullable(),
});
type ProductLine = z.infer<typeof productLine>;

export async function readPurchasing(reader: WorkspaceReader, orderId: number, includeProgress = false) {
  databaseId.parse(orderId);
  const [record] = await reader.select({
    id: purchaseOrders.id, vendorId: purchaseOrders.vendorId, vendorName: vendors.name,
    poNumber: purchaseOrders.poNumber, status: purchaseOrders.status, physicalStatus: purchaseOrders.physicalStatus,
    financialStatus: purchaseOrders.financialStatus, currency: purchaseOrders.currency, totalCents: purchaseOrders.totalCents,
    createdBy: purchaseOrders.createdBy, updatedAt: purchaseOrders.updatedAt, metadata: purchaseOrders.metadata,
    discountCents: purchaseOrders.discountCents, taxCents: purchaseOrders.taxCents, shippingCostCents: purchaseOrders.shippingCostCents,
  }).from(purchaseOrders).leftJoin(vendors, eq(vendors.id, purchaseOrders.vendorId)).where(eq(purchaseOrders.id, orderId));
  if (!record) return null;
  const po = header.parse(record);
  // Header markers are useful for legacy drafts. A missing marker must never
  // advertise edits that the purchasing writer rejects for a persisted handoff.
  const handoffs = po.status === "draft" ? await reader.select({ id: purchasingRecommendationPoHandoffs.id })
    .from(purchasingRecommendationPoHandoffs)
    .where(eq(purchasingRecommendationPoHandoffs.purchaseOrderId, orderId)).limit(1) : [];
  const recommendationOwned = handoffs.length > 0 || isImmutableRecommendationPurchaseOrder(record);
  const persisted = await reader.select().from(purchaseOrderLines).where(eq(purchaseOrderLines.purchaseOrderId, orderId))
    .orderBy(purchaseOrderLines.lineNumber, purchaseOrderLines.id).limit(PURCHASE_WORKSPACE_LINE_LIMIT + 1);
  // Drizzle maps int8 to JS numbers for these columns. Reject unsafe input
  // before fingerprinting so adjacent high-value terms cannot share a review.
  z.array(z.object({ lineType: z.enum(PO_LINE_TYPES) })).max(PURCHASE_WORKSPACE_LINE_LIMIT).parse(persisted);
  if (persisted.some(line => Object.values(line).some(value => typeof value === "number" && !Number.isSafeInteger(value)))) {
    throw new RangeError("Unrepresentable purchase terms");
  }
  const fingerprint = purchaseApprovalLinesFingerprint(persisted);
  const products = persisted.filter(line => line.lineType === "product").map(line => productLine.parse(line));
  const scope: OrderScope = { orderId, vendorId: po.vendorId, currency: po.currency, lineIds: products.map(line => line.id) };
  const alerts = await reader.select({
    id: sql<string>`${poExceptions.id}::text`, kind: poExceptions.kind, status: poExceptions.status, title: poExceptions.title,
    updatedAt: poExceptions.updatedAt, payloadHash: poExceptions.payloadHash,
    ...(includeProgress ? { payload: poExceptions.payload, severity: poExceptions.severity, detectedBy: poExceptions.detectedBy } : {}),
  }).from(poExceptions).where(and(eq(poExceptions.poId, orderId), inArray(poExceptions.status, ["open", "acknowledged"])))
    .orderBy(poExceptions.id).limit(PURCHASE_WORKSPACE_RECORD_LIMIT + 1);
  // Keep the existing version input and public exceptions intact. Extra
  // system alert evidence stays internal to the staff progress projection.
  const active = alerts.map(({ payload, severity, detectedBy, ...row }) => row);
  const matchExceptions = alerts.flatMap((row, index) =>
    row.kind === "match_mismatch" && row.detectedBy === "system" && row.severity === "warn"
      ? [{ id: row.id, index, payload: row.payload }] : []);
  const exceptions = z.array(z.object({ title: label, kind: label, status: label })).max(PURCHASE_WORKSPACE_RECORD_LIMIT)
    .parse(active).map(row => issue("purchasing", `PO_${row.status}_${row.kind}`.toUpperCase(), row.title, orderId));
  if (!po.vendorName || po.totalCents === null) {
    exceptions.push(issue("purchasing", "ORDER_HEADER_REVIEW", "Check the supplier and order total.", orderId));
  }
  const { updatedAt, ...fields } = po;
  const order = { ...fields, recommendationOwned, id: String(po.id), vendorId: String(po.vendorId), physicalStatus: resolveCurrentPhysicalStatus(po) };
  const activeProducts = products.filter(line => line.status !== "cancelled");
  const approvable = ["draft", "pending_approval"].includes(po.status) && order.physicalStatus === "draft"
    && activeProducts.length > 0 && activeProducts.every(line =>
      line.productId !== null && line.orderQty > 0 && line.receivedQty === 0 && line.cancelledQty === 0 && line.status === "open");
  const approvalReview = approvable && po.totalCents !== null && po.vendorName
    ? { expectedUpdatedAt: updatedAt.toISOString(), expectedTotalCents: po.totalCents, expectedLinesFingerprint: fingerprint }
    : null;
  // Preserve the complete order for Costing, including non-product charges.
  // Only product rows participate in the goods counts and line comparisons.
  const costHeader = {
    totalCents: po.totalCents, currency: po.currency, discountCents: record.discountCents,
    taxCents: record.taxCents, shippingCostCents: record.shippingCostCents,
  };
  const costLines = persisted.map(({ id, orderQty, lineTotalCents, unitCostMills, unitCostCents, lineType, status,
    totalProductCostCents, packagingCostCents, discountCents, taxCents }) =>
    ({ id, orderQty, lineTotalCents, unitCostMills, unitCostCents, lineType, status,
      totalProductCostCents, packagingCostCents, discountCents, taxCents }));
  return { scope, products, order, costHeader, costLines, approvalReview, exceptions, matchExceptions, evidence: { po, fingerprint, active } };
}

type QuantityLine = WorkspaceSnapshot["order"]["lines"][number] & { unassignedPieces: number | null };

export function projectObligations(
  products: readonly ProductLine[], credits: ReadonlyMap<number, number> | null,
  assignments: readonly ReceiptAssignment[] | null,
) {
  const exceptions: WorkspaceException[] = [];
  const byLine = groupById(assignments ?? [], assignment => assignment.purchaseOrderLineId);
  const rows: QuantityLine[] = products.map(line => {
    const { id, orderQty, cancelledQty, receivedQty, sku, productName } = line;
    const identity = { id: String(id), sku, productName, orderedPieces: orderQty, cancelledPieces: cancelledQty };
    const missing = { assignedPieces: null, unassignedPieces: null };
    if (!credits) return { ...identity, receivedPieces: null, openPieces: null, ...missing };
    if (!line.productId || !orderQty || cancelledQty === null || cancelledQty > orderQty || receivedQty !== (credits.get(id) ?? 0)
        || (line.status === "cancelled" && (cancelledQty !== orderQty || receivedQty !== 0))
        || (line.status === "received" && receivedQty < orderQty - cancelledQty)
        || (line.status === "closed" && receivedQty < orderQty - cancelledQty && !line.closeShortReason?.trim())) {
      exceptions.push(issue("purchasing", "RECEIPT_BALANCE_REVIEW", "Reconcile this line’s order and receipt quantities.", id));
      return { ...identity, receivedPieces: null, openPieces: null, ...missing };
    }
    const closed = line.status === "closed" || line.status === "cancelled";
    const openPieces = closed ? 0 : Math.max(0, orderQty - cancelledQty - receivedQty);
    const quantities = { ...identity, receivedPieces: receivedQty, openPieces };
    if (!assignments) return { ...quantities, ...missing };
    const capacity = purchaseReceiptCapacity(line, byLine.get(id) ?? []);
    if (capacity.conflictingCredits || capacity.assigned > orderQty - cancelledQty || (closed && capacity.outstandingAssignments > 0)) {
      exceptions.push(issue("purchasing", "COMMITMENT_REVIEW", "Check the assignments and direct receipts for this line.", id));
      return { ...quantities, ...missing };
    }
    // Open obligations and outstanding shipments are independent. An accepted
    // overage from B must never reduce what shipment A still owes.
    return { ...quantities, openPieces: closed ? 0 : capacity.outstandingAssignments + capacity.directPieces,
      assignedPieces: closed ? 0 : capacity.outstandingAssignments, unassignedPieces: closed ? 0 : capacity.directPieces };
  });
  function total(key: Exclude<keyof QuantityLine, "id" | "sku" | "productName">): number | null {
    let value = 0;
    for (const row of rows) {
      const count = row[key];
      if (count === null) return null;
      value += count;
    }
    return value;
  }
  const balances = {
    orderedPieces: total("orderedPieces"), cancelledPieces: total("cancelledPieces"),
    receivedPieces: credits ? total("receivedPieces") : null, openPieces: credits ? total("openPieces") : null,
    assignedPieces: assignments ? total("assignedPieces") : null, unassignedPieces: assignments ? total("unassignedPieces") : null,
  };
  return { lines: rows.map(({ unassignedPieces, ...line }) => line), balances, exceptions };
}
