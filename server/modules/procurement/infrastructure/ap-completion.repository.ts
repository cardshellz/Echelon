import { eq, inArray, or, sql } from "drizzle-orm";
import { inboundFreightCosts, inboundShipmentLines, poLandedCosts, purchaseOrderLines, supplierReturnLines } from "@shared/schema";
import { costInteger } from "../../inventory/cost-evidence-values.api";
import type { ApLedgerDbClient } from "../application/ap-ledger.service";
import { sortedIds, type ApCompletionEvidence, type CompletionCharge } from "../domain/ap-completion-evidence";
import { readCompletionCredits, readCompletionInvoices, readCompletionPayments, rowsById } from "./ap-completion-settlement.repository";
import { readPoFinancialEvidenceSourcesWithClient } from "./po-financial-evidence.repository";
import { readShipmentBillingOwnership } from "./shipment-billing-ownership.repository";
import { readSupplierReturnCreditStates } from "./supplier-return-credit.repository";

async function readChargeFootprint(tx: ApLedgerDbClient, ids: number[]) {
  const memberships = await tx.select({
    shipmentId: inboundShipmentLines.inboundShipmentId, orderId: inboundShipmentLines.purchaseOrderId,
    lineOwner: purchaseOrderLines.purchaseOrderId,
  }).from(inboundShipmentLines).leftJoin(purchaseOrderLines, eq(purchaseOrderLines.id, inboundShipmentLines.purchaseOrderLineId))
    .where(or(inArray(inboundShipmentLines.purchaseOrderId, ids), inArray(purchaseOrderLines.purchaseOrderId, ids)))
    .orderBy(inboundShipmentLines.id);
  const shipmentIds = sortedIds(memberships.map(row => row.shipmentId));
  const shipmentCharges = shipmentIds.length ? await tx.select({
    id: inboundFreightCosts.id, inboundShipmentId: inboundFreightCosts.inboundShipmentId,
    vendorId: inboundFreightCosts.vendorId, vendorInvoiceId: inboundFreightCosts.vendorInvoiceId,
    currency: inboundFreightCosts.currency, estimatedCents: inboundFreightCosts.estimatedCents, actualCents: inboundFreightCosts.actualCents,
  }).from(inboundFreightCosts).where(inArray(inboundFreightCosts.inboundShipmentId, shipmentIds)).orderBy(inboundFreightCosts.id) : [];
  const ownership = await readShipmentBillingOwnership(tx, shipmentCharges);
  const shipments = shipmentCharges.map(row => ({
    id: row.id, shipmentId: row.inboundShipmentId, vendorId: row.vendorId,
    currency: row.currency, amountCents: row.actualCents ?? row.estimatedCents, invoiceId: row.vendorInvoiceId,
    billing: ownership.get(row.id)!,
  }));
  const direct = await tx.select({
    id: poLandedCosts.id, orderId: poLandedCosts.purchaseOrderId, vendorId: poLandedCosts.vendorId,
    invoiceId: poLandedCosts.vendorInvoiceId, amountCents: poLandedCosts.amountCents, currency: poLandedCosts.currency,
  }).from(poLandedCosts).where(inArray(poLandedCosts.purchaseOrderId, ids)).orderBy(poLandedCosts.id);
  const byOrder = rowsById(direct, row => row.orderId);
  const byShipment = rowsById(shipments, row => row.shipmentId);
  const invoiceIds = sortedIds([
    ...direct.flatMap(row => row.invoiceId == null ? [] : [row.invoiceId]),
    ...shipments.flatMap(row => row.billing.referencedInvoiceIds),
  ]);
  return {
    invoiceIds, shipmentIds,
    forOrder(orderId: number) {
      const links = memberships.filter(row => row.orderId === orderId || row.lineOwner === orderId);
      const shipmentIds = sortedIds(links.map(row => row.shipmentId));
      const charges: CompletionCharge[] = [
        ...(byOrder.get(orderId) ?? []).map(row => ({ ...row, shipmentId: null, billing: null })),
        ...shipmentIds.flatMap(id => byShipment.get(id) ?? []),
      ];
      return { charges, shipmentIds, ambiguous: links.some(row => row.orderId !== row.lineOwner) };
    },
  };
}

async function readReturnObligations(tx: ApLedgerDbClient, orderIds: number[]) {
  const rows = await tx.select({
    id: supplierReturnLines.id, orderId: supplierReturnLines.purchaseOrderId, resolution: supplierReturnLines.resolution,
  }).from(supplierReturnLines).where(inArray(supplierReturnLines.purchaseOrderId, orderIds)).orderBy(supplierReturnLines.id);
  const states = await readSupplierReturnCreditStates(tx, rows.filter(row => row.resolution === "credit").map(row => row.id));
  const returns = rows.map(row => {
    const current = states.get(row.id);
    return { ...row, creditState: current?.creditState ?? null,
      creditIds: sortedIds(current?.creditLinks.map(link => link.creditId) ?? []) };
  });
  // Pending-recognition stock is never a supplier return from owned inventory.
  // Its credit entitlement is the retained disposition, in observation units.
  const departures = await tx.execute(sql`
    SELECT d.id, d.observation_qty, d.evidence_reference, o.units_per_variant_snapshot,
           o.id AS observation_id, o.receiving_line_id, o.product_id, o.product_variant_id,
           l.purchase_order_id, l.id AS purchase_order_line_id, l.product_id AS ordered_product_id
    FROM procurement.receiving_quarantine_dispositions d
    JOIN procurement.receiving_quarantine_observations o ON o.id=d.observation_id
    JOIN procurement.purchase_order_lines l ON l.id=o.purchase_order_line_id
    WHERE l.purchase_order_id=ANY(${sql.param(orderIds)}::int[])
      AND d.kind IN ('return','return_credit','scrap_credit') AND d.acceptance_id IS NULL
    ORDER BY d.id`);
  const obligations = departures.rows.map(row => ({
    id: costInteger(row.id, "departure ID", 1), orderId: costInteger(row.purchase_order_id, "order ID", 1),
    lineId: costInteger(row.purchase_order_line_id, "order line ID", 1), quantity: costInteger(row.observation_qty, "returned quantity", 1),
    observationId: costInteger(row.observation_id, "return observation", 1),
    receivingLineId: costInteger(row.receiving_line_id, "return receipt line", 1),
    productId: costInteger(row.product_id, "returned product", 1),
    productVariantId: costInteger(row.product_variant_id, "returned variant", 1),
    orderedProductId: costInteger(row.ordered_product_id, "ordered product", 1),
    unitsPerVariant: costInteger(row.units_per_variant_snapshot, "returned units", 1), reference: String(row.evidence_reference ?? ""),
  }));
  return { byOrder: rowsById(returns, row => row.orderId), departures: rowsById(obligations, row => row.orderId),
    creditIds: sortedIds(returns.flatMap(row => row.creditIds)) };
}

/** Related rows are loaded once per source type. Do not join applications to
 * lines before grouping: each is an independent one-to-many money relation. */
export async function readCompletionEvidence(tx: ApLedgerDbClient, ids: number[]): Promise<ApCompletionEvidence[]> {
  const sources = await readPoFinancialEvidenceSourcesWithClient(tx, ids);
  const orderIds = [...sources.keys()];
  if (!orderIds.length) return [];
  const lines = await tx.select({
    id: purchaseOrderLines.id, orderId: purchaseOrderLines.purchaseOrderId, lineType: purchaseOrderLines.lineType,
    orderQty: purchaseOrderLines.orderQty, receivedQty: purchaseOrderLines.receivedQty, lineTotalCents: purchaseOrderLines.lineTotalCents,
    cancelledQty: purchaseOrderLines.cancelledQty, status: purchaseOrderLines.status, closeShortReason: purchaseOrderLines.closeShortReason,
  }).from(purchaseOrderLines).where(inArray(purchaseOrderLines.purchaseOrderId, orderIds)).orderBy(purchaseOrderLines.id);
  const linesByOrder = rowsById(lines, row => row.orderId);
  const footprint = await readChargeFootprint(tx, orderIds);
  const obligations = await readReturnObligations(tx, orderIds);
  const idsToRead = sortedIds([...footprint.invoiceIds, ...[...sources.values()].flatMap(row => row.invoices.map(doc => doc.id))]);
  const invoices = await readCompletionInvoices(tx, idsToRead, footprint.shipmentIds);
  const payments = await readCompletionPayments(tx, orderIds, invoices.map(row => row.id));
  const credits = await readCompletionCredits(tx, invoices, obligations.creditIds);
  return [...sources.values()].map(source => {
    const id = source.purchaseOrderId;
    const { charges, shipmentIds, ambiguous } = footprint.forOrder(id);
    const invoiceIds = new Set(source.invoices.map(row => row.id));
    for (const charge of charges) {
      if (charge.invoiceId !== null) invoiceIds.add(charge.invoiceId);
      for (const owner of charge.billing?.referencedInvoiceIds ?? []) invoiceIds.add(owner);
    }
    const relatedInvoices = invoices.filter(invoice => invoiceIds.has(invoice.id)
      || (invoice.inboundShipmentId !== null && shipmentIds.includes(invoice.inboundShipmentId)));
    const relatedIds = new Set(relatedInvoices.map(row => row.id));
    const returns = obligations.byOrder.get(id) ?? [];
    const relatedCredits = new Set([...returns.flatMap(row => row.creditIds),
      ...relatedInvoices.flatMap(row => row.credits.map(credit => credit.creditId))]);
    return {
      source, lines: linesByOrder.get(id) ?? [], charges, ambiguousShipment: ambiguous,
      invoices: relatedInvoices, returns, departures: obligations.departures.get(id) ?? [],
      payments: payments.filter(row => row.advanceOrderId === id || row.applications.some(app => relatedIds.has(app.invoiceId))),
      credits: credits.filter(row => relatedCredits.has(row.id) || relatedIds.has(row.sourceInvoiceId)),
    };
  });
}
