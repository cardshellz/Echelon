import { and, asc, eq, exists, getTableColumns, ne } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z, ZodError } from "zod";
import { buildInvoicePoQuantities, type InvoicePoQuantities } from "@shared/procurement/invoice-po-quantities";
import type { InvoiceLinePoComparison } from "@shared/procurement/invoice-line-po-comparison";
import { purchaseOrders, purchaseOrderLines, vendorInvoices, vendorInvoiceLines, vendorInvoiceLineTaxes, vendorInvoicePoLinks } from "@shared/schema";
import type { VendorInvoiceLine } from "@shared/schema/procurement.schema";
import { buildInvoiceLinePoComparison } from "../domain/invoice-line-po-comparison";
import type { InvoiceReceiptEvidence } from "../domain/invoice-detail-receipt";
import type { db } from "../../../db";
import { logger } from "../../../platform/observability/logger";

type InvoiceLineWithPoQuantities = VendorInvoiceLine & {
  poQuantities: InvoicePoQuantities;
  poComparison: InvoiceLinePoComparison | null;
  receiptEvidence: InvoiceReceiptEvidence | null;
};

/** Read each invoice line once. A PO link is required even when the historical
 * invoice line still names a PO line. Tax and other billing checks cannot fan out the rows. */
export async function getInvoiceLinesWithPoQuantities(
  invoiceId: number, client: Pick<typeof db, "select">, allowPoSuggestions: boolean,
): Promise<InvoiceLineWithPoQuantities[]> {
  try {
    const otherLine = alias(vendorInvoiceLines, "other_line");
    const otherInvoice = alias(vendorInvoices, "other_invoice");
    const rows = await client.select({
      invoiceLine: getTableColumns(vendorInvoiceLines),
      invoice: {
        id: vendorInvoices.id, vendorId: vendorInvoices.vendorId, status: vendorInvoices.status,
        currency: vendorInvoices.currency, inboundShipmentId: vendorInvoices.inboundShipmentId,
      },
      order: {
        id: purchaseOrders.id, vendorId: purchaseOrders.vendorId, status: purchaseOrders.status,
        physicalStatus: purchaseOrders.physicalStatus, currency: purchaseOrders.currency,
        discountCents: purchaseOrders.discountCents, taxCents: purchaseOrders.taxCents,
      },
      purchaseOrderLine: {
        id: purchaseOrderLines.id,
        purchaseOrderId: purchaseOrderLines.purchaseOrderId,
        orderQty: purchaseOrderLines.orderQty,
        receivedQty: purchaseOrderLines.receivedQty,
        sku: purchaseOrderLines.sku,
        productVariantId: purchaseOrderLines.productVariantId,
        expectedReceiveVariantId: purchaseOrderLines.expectedReceiveVariantId,
        lineType: purchaseOrderLines.lineType,
        status: purchaseOrderLines.status,
        returnedQty: purchaseOrderLines.returnedQty,
        cancelledQty: purchaseOrderLines.cancelledQty,
        unitCostCents: purchaseOrderLines.unitCostCents,
        unitCostMills: purchaseOrderLines.unitCostMills,
        lineTotalCents: purchaseOrderLines.lineTotalCents,
        totalProductCostCents: purchaseOrderLines.totalProductCostCents,
        packagingCostCents: purchaseOrderLines.packagingCostCents,
        discountCents: purchaseOrderLines.discountCents,
        taxCents: purchaseOrderLines.taxCents,
      },
      hasLineTaxes: exists(client.select({ id: vendorInvoiceLineTaxes.id }).from(vendorInvoiceLineTaxes)
        .where(eq(vendorInvoiceLineTaxes.vendorInvoiceLineId, vendorInvoiceLines.id))),
      hasOtherBilling: exists(client.select({ id: otherLine.id }).from(otherLine)
        .innerJoin(otherInvoice, eq(otherInvoice.id, otherLine.vendorInvoiceId))
        .where(and(eq(otherLine.purchaseOrderLineId, purchaseOrderLines.id),
          ne(otherLine.id, vendorInvoiceLines.id), ne(otherInvoice.status, "voided")))),
    })
      .from(vendorInvoiceLines)
      .innerJoin(vendorInvoices, eq(vendorInvoices.id, vendorInvoiceLines.vendorInvoiceId))
      .leftJoin(purchaseOrderLines, and(
        eq(purchaseOrderLines.id, vendorInvoiceLines.purchaseOrderLineId),
        exists(client.select({ id: vendorInvoicePoLinks.id }).from(vendorInvoicePoLinks).where(and(
          eq(vendorInvoicePoLinks.vendorInvoiceId, vendorInvoiceLines.vendorInvoiceId),
          eq(vendorInvoicePoLinks.purchaseOrderId, purchaseOrderLines.purchaseOrderId),
        ))),
      ))
      .leftJoin(purchaseOrders, eq(purchaseOrders.id, purchaseOrderLines.purchaseOrderId))
      .where(eq(vendorInvoiceLines.vendorInvoiceId, invoiceId))
      .orderBy(asc(vendorInvoiceLines.lineNumber));

    return rows.map(({ invoiceLine, purchaseOrderLine, invoice, order, hasLineTaxes, hasOtherBilling }) => {
      const poComparison = order && purchaseOrderLine ? buildInvoiceLinePoComparison({
        invoice, invoiceLine, order, orderLine: purchaseOrderLine, allowPoSuggestions,
        hasLineTaxes: z.boolean().parse(hasLineTaxes), hasOtherBilling: z.boolean().parse(hasOtherBilling),
      }) : null;
      return {
        ...invoiceLine, poComparison,
        poQuantities: buildInvoicePoQuantities(invoiceLine.purchaseOrderLineId, purchaseOrderLine),
        receiptEvidence: poComparison && order && purchaseOrderLine ? {
          orderStatus: order.status, physicalStatus: order.physicalStatus, lineStatus: purchaseOrderLine.status,
          ordered: purchaseOrderLine.orderQty, received: purchaseOrderLine.receivedQty,
          cancelled: purchaseOrderLine.cancelledQty, returned: purchaseOrderLine.returnedQty,
          invoiceLineTotalCents: invoiceLine.lineTotalCents, poLineTotalCents: poComparison.lineTotalCents,
        } : null,
      };
    });
  } catch (error) {
    logger.error("procurement.invoice_po_quantities_read", {
      outcome: "failed", invoice_id: invoiceId,
      error_code: error instanceof ZodError ? "AP_INVOICE_PO_QUANTITY_INVALID" : "AP_INVOICE_PO_QUANTITY_READ_FAILED",
      error_class: error instanceof Error ? error.name : "UnknownError",
    });
    throw error;
  }
}
