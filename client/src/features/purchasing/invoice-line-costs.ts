import type { InvoiceQuantityContext } from "@shared/procurement/invoice-quantity-correction";
import { exactMoneyAsInput, parseExactMoneyInput } from "@/lib/exact-money-input";
import { invoiceCostReviewForm, type InvoiceCostReviewForm } from "@/lib/invoice-cost-review-form";
import type { InvoiceLineDraft } from "./invoice-line-editor";

type LineSources = Pick<InvoiceQuantityContext, "poComparison"> & {
  current: Pick<InvoiceQuantityContext["current"], "beforeCostComponents">;
};

export function initialLineCosts(context: LineSources): InvoiceCostReviewForm {
  // Billed evidence takes precedence. A PO proposal remains a draft until reviewed.
  return invoiceCostReviewForm(context.current.beforeCostComponents ?? context.poComparison?.suggestedCosts);
}

export function lineCostSource(context: LineSources): string {
  const recorded = context.current.beforeCostComponents;
  if (recorded) return recorded.source === "purchase_order_import" ? "Imported from PO" : "Saved invoice breakdown";
  if (context.poComparison?.suggestedCosts) return "Suggested from PO · Unconfirmed";
  return "No confirmed breakdown";
}

/** Quantity × rate is reproducible, but it is not an approved supplier split.
 * Pre-fill only the calculated product and any actual tax entries. A difference
 * is never assigned to packaging or to discounts without a user's decision. */
export function calculatedLineCosts(draft: InvoiceLineDraft, taxes: readonly { amountMills: number }[]): InvoiceCostReviewForm {
  const blank = invoiceCostReviewForm(null);
  if (!draft.valid) return blank;
  const atRate = BigInt(draft.quantityPieces) * BigInt(draft.unitCostMills);
  const tax = taxes.reduce((sum, entry) => sum + BigInt(entry.amountMills), BigInt(0));
  const limit = BigInt(Number.MAX_SAFE_INTEGER);
  return { ...blank,
    product: atRate <= limit ? exactMoneyAsInput(atRate, 4) : "",
    adjustment: taxes.length && tax <= limit ? exactMoneyAsInput(tax, 4) : "",
  };
}

/** Attribute part of the variance to the rate only when the PO price explains
 * the whole ordered line. Partial bills, offsets and charges need separate evidence. */
export function invoiceRateVariance(draft: InvoiceLineDraft, order: InvoiceQuantityContext["poComparison"],
  current: Pick<InvoiceQuantityContext["current"], "orderedQuantity" | "otherInvoicedQuantity">) {
  if (!draft.valid || draft.changed || !order || order.unitCostMills === null || order.lineTotalCents === null
    || order.productCents !== order.lineTotalCents || order.packagingCents !== 0
    || draft.quantityPieces !== current.orderedQuantity || current.otherInvoicedQuantity !== 0) return null;
  const quantity = BigInt(draft.quantityPieces);
  const ordered = BigInt(order.lineTotalCents) * BigInt(100);
  if (BigInt(order.unitCostMills) * quantity !== ordered) return null;
  const byRate = BigInt(draft.unitCostMills) * quantity - ordered;
  const variance = BigInt(draft.lineTotalCents) * BigInt(100) - ordered;
  if (variance > byRate && byRate > BigInt(0)) return { byRate, variance };
  if (variance < byRate && byRate < BigInt(0)) return { byRate: -byRate, variance: -variance };
  return null;
}

export function displayMills(mills: bigint, currency: string): string {
  const value = mills < BigInt(0) ? -mills : mills;
  const digits = value % BigInt(100) === BigInt(0) ? exactMoneyAsInput(value / BigInt(100), 2) : exactMoneyAsInput(value, 4);
  const grouped = digits.replace(/\B(?=(\d{3})+\.)/g, ",");
  return (mills < BigInt(0) ? "−" : "") + (currency === "USD" ? "$" + grouped : grouped + " " + currency);
}

/** Show what the unit rate explains. A residual may be tax, packaging or an
 * adjustment. Never insert it into a cost category or a submitted command. */
export function lineCostComparison(draft: InvoiceLineDraft, form: InvoiceCostReviewForm) {
  if (!draft.valid) return null;
  const atRate = BigInt(draft.quantityPieces) * BigInt(draft.unitCostMills);
  const lineMills = BigInt(draft.lineTotalCents) * BigInt(100);
  try {
    const product = form.product.trim() ? BigInt(parseExactMoneyInput(form.product, 4)) : atRate;
    const packaging = form.packaging.trim() ? BigInt(parseExactMoneyInput(form.packaging, 4)) : BigInt(0);
    const adjustment = form.adjustment.trim() ? BigInt(parseExactMoneyInput(form.adjustment, 4, true)) : BigInt(0);
    const remaining = lineMills - product - packaging - adjustment;
    return { atRate, remaining, complete: !!(form.product.trim() && form.packaging.trim() && form.adjustment.trim() && form.packagingTreatment) };
  } catch {
    // Form validation owns invalid or incomplete decimal text. Hide the computed
    // difference while typing instead of presenting a false zero.
    return null;
  }
}
