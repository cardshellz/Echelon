import type { PurchaseOrder, PurchaseOrderLine, VendorInvoice, VendorInvoiceLine } from "@shared/schema/procurement.schema";
import { invoiceLinePoComparisonSchema, type InvoiceLinePoComparison } from "@shared/procurement/invoice-line-po-comparison";
import { centsToMills } from "@shared/utils/money";

interface ComparisonSource {
  invoice: Pick<VendorInvoice, "id" | "vendorId" | "currency" | "status" | "inboundShipmentId">;
  invoiceLine: Pick<VendorInvoiceLine, "vendorInvoiceId" | "purchaseOrderLineId" | "freightCostId" | "sku" | "productVariantId"
    | "costComponentEvidence" | "qtyInvoiced" | "lineTotalCents" | "unitCostMills" | "unitCostCents">;
  order: Pick<PurchaseOrder, "id" | "vendorId" | "currency" | "status" | "physicalStatus" | "discountCents" | "taxCents">;
  orderLine: Pick<PurchaseOrderLine, "id" | "purchaseOrderId" | "lineType" | "sku" | "productVariantId" | "expectedReceiveVariantId"
    | "status" | "orderQty" | "receivedQty" | "returnedQty" | "cancelledQty" | "unitCostMills" | "unitCostCents"
    | "lineTotalCents" | "totalProductCostCents" | "packagingCostCents" | "taxCents" | "discountCents">;
  hasLineTaxes: boolean;
  hasOtherBilling: boolean;
  allowPoSuggestions: boolean;
}

const maxConvertibleCents = Number(BigInt(Number.MAX_SAFE_INTEGER) / BigInt(100));

function rate(line: Pick<VendorInvoiceLine, "unitCostMills" | "unitCostCents">): number | null {
  if (line.unitCostMills !== null) return line.unitCostMills;
  const cents = line.unitCostCents;
  return Number.isSafeInteger(cents) && cents >= 0 && cents <= maxConvertibleCents ? centsToMills(cents) : null;
}

/** A full PO row can seed an explicit review only when the entire billed row is accounted for.
 * In particular, an unclassified residual is never treated as packaging. */
function suggestCosts(source: ComparisonSource, unitCostMills: number | null): InvoiceLinePoComparison["suggestedCosts"] {
  const { invoice, invoiceLine, order, orderLine } = source;
  if (!source.allowPoSuggestions || invoiceLine.costComponentEvidence !== null || source.hasLineTaxes || source.hasOtherBilling) return null;
  if (invoice.currency !== "USD" || !["draft", "received", "approved", "partially_paid", "paid"].includes(invoice.status)
    || ["cancelled", "short_closed"].includes(order.status) || ["cancelled", "short_closed"].includes(order.physicalStatus)
    || ["cancelled", "short_closed", "closed"].includes(orderLine.status)) return null;
  if (order.taxCents !== 0 || order.discountCents !== 0 || orderLine.taxCents !== 0 || orderLine.discountCents !== 0
    || orderLine.returnedQty !== 0 || orderLine.cancelledQty !== 0) return null;
  const { orderQty, totalProductCostCents: product, packagingCostCents: packaging, lineTotalCents: total } = orderLine;
  if (!Number.isSafeInteger(orderQty) || orderQty <= 0 || orderQty !== orderLine.receivedQty || orderQty !== invoiceLine.qtyInvoiced
    || total === null || total !== invoiceLine.lineTotalCents || unitCostMills === null || unitCostMills !== rate(invoiceLine)) return null;
  // Zero separate packaging alone cannot distinguish included, combined and unrecorded amounts.
  if (!Number.isSafeInteger(product) || !Number.isSafeInteger(packaging) || !Number.isSafeInteger(total) || !Number.isSafeInteger(unitCostMills)
    || product <= 0 || packaging <= 0 || total > maxConvertibleCents || BigInt(product) + BigInt(packaging) !== BigInt(total)) return null;
  const productMills = centsToMills(product);
  if (BigInt(productMills) !== BigInt(unitCostMills) * BigInt(orderQty)) return null;
  return { contractVersion: 1, source: "purchase_order_import", packagingTreatment: "separate",
    productMills, packagingMills: centsToMills(packaging), adjustmentMills: 0 };
}

/** Callers supply only invoice-linked PO lines. A broken identity has no comparison,
 * while a genuine price or quantity variance retains the PO figures for inspection. */
export function buildInvoiceLinePoComparison(source: ComparisonSource): InvoiceLinePoComparison | null {
  const { invoice, invoiceLine, order, orderLine } = source;
  if (invoiceLine.purchaseOrderLineId !== orderLine.id || orderLine.purchaseOrderId !== order.id
    || invoiceLine.vendorInvoiceId !== invoice.id || order.vendorId !== invoice.vendorId || order.currency !== invoice.currency
    || orderLine.lineType !== "product" || invoiceLine.freightCostId !== null || invoice.inboundShipmentId !== null
    || invoiceLine.lineTotalCents < 0 || (orderLine.lineTotalCents !== null && orderLine.lineTotalCents < 0)) return null;
  const sku = orderLine.sku?.trim() || null;
  if (invoiceLine.sku?.trim() && sku && invoiceLine.sku.trim() !== sku) return null;
  const variant = orderLine.expectedReceiveVariantId ?? orderLine.productVariantId;
  if (invoiceLine.productVariantId !== null && variant !== null && invoiceLine.productVariantId !== variant) return null;
  const unitCostMills = rate(orderLine);
  return invoiceLinePoComparisonSchema.parse({
    sku, unitCostMills, lineTotalCents: orderLine.lineTotalCents,
    productCents: orderLine.totalProductCostCents, packagingCents: orderLine.packagingCostCents,
    suggestedCosts: suggestCosts(source, unitCostMills),
  });
}
