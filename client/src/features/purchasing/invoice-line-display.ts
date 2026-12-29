import type { VendorInvoiceLine } from "@shared/schema/procurement.schema";
import type { InvoiceSettlement } from "@shared/procurement/ap-invoice-settlement";
import { invoiceLinePoComparisonSchema, type InvoiceLinePoComparison } from "@shared/procurement/invoice-line-po-comparison";
import { invoicePoQuantitiesSchema, type InvoicePoQuantities } from "@shared/procurement/invoice-po-quantities";
import { formatLandedCostPerPiece } from "@shared/procurement/po-line-landed-cost";
import { formatWorkspaceMills, formatWorkspaceMoney, purchaseTotalCents } from "./purchase-workspace-format";

export type InvoiceTableLine = Pick<VendorInvoiceLine,
  "id" | "lineNumber" | "sku" | "productName" | "description" | "qtyInvoiced" | "qtyOrdered" | "qtyReceived"
  | "lineTotalCents" | "unitCostMills" | "unitCostCents" | "matchStatus" | "purchaseOrderLineId" | "freightCostId"
  | "costComponentEvidence"
> & {
  costReviewVersion?: string;
  currentMatchStatus?: string;
  awaitingReceipt?: boolean;
  poQuantities?: InvoicePoQuantities;
  poComparison?: InvoiceLinePoComparison | null;
};

function quantityComparison(line: InvoiceTableLine): InvoicePoQuantities | undefined {
  if (line.purchaseOrderLineId == null) return { status: "unlinked" };
  if (line.poQuantities === undefined) return undefined;
  const parsed = invoicePoQuantitiesSchema.safeParse(line.poQuantities);
  if (!parsed.success || parsed.data.status !== "current" || parsed.data.purchaseOrderLineId !== line.purchaseOrderLineId) {
    return { status: "unavailable" };
  }
  return parsed.data;
}

// Compare only a full quantity against the PO total. A partial bill is not a discount.
function amountDifference(line: InvoiceTableLine, order: InvoiceLinePoComparison | null, orderedQty: number | null, currency: string) {
  if (order?.lineTotalCents == null || orderedQty === null || orderedQty <= 0 || orderedQty !== line.qtyInvoiced
      || !Number.isSafeInteger(line.lineTotalCents) || line.lineTotalCents < 0) return null;
  const difference = BigInt(line.lineTotalCents) - BigInt(order.lineTotalCents);
  if (difference === BigInt(0)) return null;
  return `${difference > BigInt(0) ? "+" : ""}${formatWorkspaceMoney(Number(difference), currency)} vs PO`;
}

// Preserve the invoice's six-place gross rate unless it fits the four-place
// recorded rate display. PO estimates have a separate display precision.
function billedRate(line: InvoiceTableLine, currency: string): string {
  const rate = formatLandedCostPerPiece(line.lineTotalCents, line.qtyInvoiced, currency, 6);
  return rate?.replace(/(\.\d{4})00$/, "$1") ?? "—";
}

// Manual and freight lines can have a signed recorded rate and no PO piece basis.
function recordedRate(line: InvoiceTableLine, currency: string): string {
  if (line.unitCostMills != null) {
    return Number.isSafeInteger(line.unitCostMills) ? formatWorkspaceMills(line.unitCostMills, currency) : "Invalid amount";
  }
  if (!Number.isSafeInteger(line.unitCostCents)) return "Unavailable";
  return formatWorkspaceMoney(line.unitCostCents, currency).replace(/\.\d{2}(?= |$)/, fraction => fraction + "00");
}

// A historical match flag alone cannot explain today's hold. Only use AP's
// live receipt assessment when it belongs to the current linked PO line.
function waitsForReceipt(line: InvoiceTableLine, quantities: InvoicePoQuantities | undefined) {
  return line.awaitingReceipt === true && line.currentMatchStatus === "over_billed" && quantities?.status === "current";
}

export function invoiceMatchSummary(match: InvoiceSettlement, lines: readonly InvoiceTableLine[]) {
  const byId = new Map(lines.map(line => [line.id, line]));
  let waiting = false;
  const issues = match.lines.filter(row => {
    if (row.differenceMills || row.basis === "missing_link") return true;
    if (!row.heldQty && !row.heldCents) return false;
    const line = byId.get(row.invoiceLineId);
    const quantities = line && quantityComparison(line);
    if (match.sourceIssue || !line || !waitsForReceipt(line, quantities) || quantities?.status !== "current"
      || row.basis !== "accepted" || !row.heldQty || line.qtyInvoiced !== row.invoicedQty
      || quantities.purchaseOrderId !== row.purchaseOrderId || quantities.purchaseOrderLineId !== row.purchaseOrderLineId
      || quantities.receivedQty !== row.acceptedQty) return true;
    waiting = true;
    return false;
  });
  return { issues, waiting };
}

export function invoiceLineDisplay(line: InvoiceTableLine, currency: string) {
  const match = line.currentMatchStatus ?? line.matchStatus;
  const quantities = quantityComparison(line);
  const comparison = invoiceLinePoComparisonSchema.safeParse(line.poComparison);
  const order = quantities?.status === "current" && comparison.success ? comparison.data : null;
  const variance = amountDifference(line, order, quantities?.status === "current" ? quantities.orderedQty : null, currency);
  const linked = line.purchaseOrderLineId != null;
  const waiting = waitsForReceipt(line, quantities) && !variance;
  // Billed / unit is the gross average. If the totals agree, show which
  // recorded product prices the settlement actually compared.
  const rateIssue = order?.unitCostMills != null && order.lineTotalCents === line.lineTotalCents
    && line.unitCostMills != null && Number.isSafeInteger(line.unitCostMills) && order.unitCostMills !== line.unitCostMills
    ? `Product price ${recordedRate(line, currency)} vs PO ${formatWorkspaceMills(order.unitCostMills, currency)}`
    : "Price Mismatch";
  const issue = match === "qty_discrepancy" ? "Qty Mismatch"
    : match === "over_billed" && !waiting ? "Over-billed"
    : match === "po_line_missing" ? "PO Line Missing"
    : match === "price_discrepancy" && !variance ? rateIssue : null;
  return {
    linked, quantities,
    sku: line.sku?.trim() || order?.sku || null,
    unit: linked ? billedRate(line, currency) : recordedRate(line, currency),
    amount: formatWorkspaceMoney(purchaseTotalCents([line.lineTotalCents]), currency),
    quantity: Number.isSafeInteger(line.qtyInvoiced) ? line.qtyInvoiced.toLocaleString("en-US") : "Unavailable",
    issue, variance,
    needsCorrection: !waiting && ["qty_discrepancy", "over_billed", "price_discrepancy"].includes(match),
  };
}

export function invoiceLineSummary(lines: readonly InvoiceTableLine[], currency: string) {
  const quantity = lines.every(line => Number.isSafeInteger(line.qtyInvoiced))
    ? lines.reduce((total, line) => total + BigInt(line.qtyInvoiced), BigInt(0)).toLocaleString("en-US")
    : "Unavailable";
  return {
    quantity,
    amount: formatWorkspaceMoney(purchaseTotalCents(lines.map(line => line.lineTotalCents)), currency),
  };
}
