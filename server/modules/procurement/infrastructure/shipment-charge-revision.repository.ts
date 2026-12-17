import { asc, eq, getTableColumns, inArray, or, sql } from "drizzle-orm";
import { inboundFreightAllocations, inboundFreightCosts, inboundShipmentLines, vendorInvoiceLines, vendors } from "@shared/schema";
import { costInteger, type CostEvidenceTransaction } from "../../inventory/cost-evidence.repository.api";
import { shipmentReviewRequired } from "../domain/shipment-charge-revision";
import { readPoAmendmentDependencies } from "./po-amendment-dependencies.repository";
import { readPoLandedCostRecordsForOrders } from "./po-landed-cost.repository";
import { hasProtectedShipmentLineHistory } from "./shipment-measurement-correction.repository";
import type { AmendmentTransaction } from "./po-quantity-amendment.repository";

export async function readShipmentRevisionRecords(tx: AmendmentTransaction, shipmentId: number, invoiceId: number, lock = true) {
  // Freeze the same complete cost graph used by reviewed quantity amendments.
  // Include every charge and all competing reverse links, even off this bill.
  const dependencies = await readPoAmendmentDependencies(tx, [], { shipmentIds: [shipmentId], lock });
  const shipment = dependencies.shipments[0];
  if (!shipment) shipmentReviewRequired("Choose an existing shipment that has not been cancelled.");
  const lines = dependencies.shipmentLines;
  if (!lines.length) shipmentReviewRequired("Add shipment lines before revising allocated charges.");
  const shipmentOnly = lines.every(line => line.purchase_order_id === null && line.purchase_order_line_id === null);
  const lineIds = lines.map(line => costInteger(line.id, "shipment line", 1));
  const protectedHistory = await hasProtectedShipmentLineHistory(tx, shipmentId)
    || dependencies.postings.length > 0 || dependencies.approvals.length > 0
    || dependencies.evidence.some(row => row.graph.lots.length > 0);
  if (shipmentOnly) {
    const history = (await tx.execute(sql`SELECT EXISTS (
      SELECT 1 FROM procurement.cost_source_revisions WHERE inbound_shipment_line_id=ANY(${sql.param(lineIds)}::int[])
      UNION ALL SELECT 1 FROM inventory.lot_cost_origins WHERE inbound_shipment_line_id=ANY(${sql.param(lineIds)}::int[])
    ) AS found`)).rows[0];
    if (protectedHistory || history?.found !== false) {
      shipmentReviewRequired("This unlinked shipment has posted or received history. Resolve its purchase sources before revising costs.");
    }
  } else {
    for (const line of lines) {
      const source = dependencies.evidence.find(row => row.id === line.purchase_order_line_id)?.source;
      if (!source || source.purchaseOrderLine.purchase_order_id !== line.purchase_order_id) {
        shipmentReviewRequired("Resolve incomplete shipment purchase links before revising costs.");
      }
    }
  }

  const costs = await tx.select().from(inboundFreightCosts)
    .where(eq(inboundFreightCosts.inboundShipmentId, shipmentId)).orderBy(asc(inboundFreightCosts.id));
  const costIds = costs.map(cost => cost.id);
  const linksQuery = tx.select({ id: vendorInvoiceLines.id, invoiceId: vendorInvoiceLines.vendorInvoiceId,
    chargeId: vendorInvoiceLines.freightCostId }).from(vendorInvoiceLines)
    .where(or(eq(vendorInvoiceLines.vendorInvoiceId, invoiceId), inArray(vendorInvoiceLines.freightCostId, costIds)))
    .orderBy(asc(vendorInvoiceLines.id));
  const links = await (lock ? linksQuery.for("update") : linksQuery);
  if (links.some(line => line.invoiceId === invoiceId && line.chargeId !== null && !costIds.includes(line.chargeId))) {
    shipmentReviewRequired("This bill references another shipment. Review each charge in its original scope.");
  }
  const mislinked = (await tx.execute(sql`SELECT EXISTS (
    SELECT 1 FROM procurement.inbound_freight_costs
    WHERE vendor_invoice_id=${invoiceId} AND inbound_shipment_id<>${shipmentId}
    UNION ALL SELECT 1 FROM procurement.inbound_freight_allocations
    WHERE (shipment_cost_id=ANY(${sql.param(costIds)}::int[]))
       <> (inbound_shipment_line_id=ANY(${sql.param(lineIds)}::int[]))
  ) AS found`)).rows[0];
  if (mislinked?.found !== false) shipmentReviewRequired("Review conflicting shipment charge or allocation ownership.");
  const providerIds = costs.flatMap(row => row.vendorId === null ? [] : [row.vendorId]);
  const providersQuery = tx.select({ id: vendors.id, name: vendors.name }).from(vendors)
    .where(inArray(vendors.id, providerIds)).orderBy(asc(vendors.id));
  const providers = await (lock ? providersQuery.for("share") : providersQuery);
  const orderIds = [...new Set(lines.flatMap(row => row.purchase_order_id === null ? [] : [costInteger(row.purchase_order_id, "PO", 1)]))];
  const direct = await readPoLandedCostRecordsForOrders(tx, orderIds);
  return { dependencies, shipment, shipmentOnly, protectedHistory, costs, links, providers, direct, lineIds };
}

export async function readSavedShipmentAllocation(tx: AmendmentTransaction, shipmentId: number) {
  const allocations = await tx.select(getTableColumns(inboundFreightAllocations)).from(inboundFreightAllocations)
    .innerJoin(inboundFreightCosts, eq(inboundFreightCosts.id, inboundFreightAllocations.shipmentCostId))
    .where(eq(inboundFreightCosts.inboundShipmentId, shipmentId));
  const lines = await tx.select({ id: inboundShipmentLines.id, qty: inboundShipmentLines.qtyShipped,
    allocated: inboundShipmentLines.allocatedCostCents, landed: inboundShipmentLines.landedUnitCostCents })
    .from(inboundShipmentLines).where(eq(inboundShipmentLines.inboundShipmentId, shipmentId));
  return { allocations, lines };
}

/** Fetch every reverse claim, including claims from another invoice. The
 * document total includes all lines even when revising only one reduction. */
export async function readSignedShipmentInvoiceRows(tx: CostEvidenceTransaction, chargeIds: number[]) {
  if (!chargeIds.length) return [];
  const result = await tx.execute(sql`
    SELECT l.id, l.vendor_invoice_id AS "invoiceId", l.freight_cost_id AS "freightCostId",
      l.purchase_order_line_id AS "purchaseOrderLineId", l.product_variant_id AS "productVariantId",
      l.qty_invoiced AS "quantity", l.unit_cost_cents AS "unitCostCents", l.unit_cost_mills AS "unitCostMills",
      l.line_total_cents AS "lineTotalCents", i.invoiced_amount_cents AS "invoiceTotalCents",
      i.vendor_id AS "vendorId", i.inbound_shipment_id AS "shipmentId", i.invoice_number AS "invoiceNumber",
      i.replaces_invoice_id AS "replacesInvoiceId", i.currency, i.status,
      i.approved_by AS "approvedBy", i.approved_at AS "approvedAt",
      (SELECT SUM(source.line_total_cents)::text FROM procurement.vendor_invoice_lines source
        WHERE source.vendor_invoice_id=i.id) AS "documentLinesTotalCents"
    FROM procurement.vendor_invoice_lines l
    JOIN procurement.vendor_invoices i ON i.id=l.vendor_invoice_id
    WHERE l.freight_cost_id=ANY(${sql.param(chargeIds)}::int[])
    ORDER BY l.freight_cost_id,l.id`);
  return result.rows;
}
