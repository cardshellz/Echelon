import { invoiceQuantityIdSchema, type InvoiceQuantityContext } from "@shared/procurement/invoice-quantity-correction";
import {
  invoiceLinePriceMatches, invoiceLineTotalCents, invoiceProductCents, invoiceProductMills,
  invoiceProductPriceMatches, invoiceUnitCostMills,
} from "@shared/procurement/invoice-product-pricing";
import { MILLS_PER_CENT } from "@shared/utils/po-line-pricing";
import { exactMoneyAsInput, parseExactMoneyInput } from "@/lib/exact-money-input";
import { invoiceCostReviewAmounts, type InvoiceCostReviewForm } from "@/lib/invoice-cost-review-form";
import { calculatedLineCosts, initialLineCosts } from "./invoice-line-costs";
import { invoiceLineDraft, type InvoiceLineDraft } from "./invoice-line-editor";

export interface InvoicePricing {
  basis: "source" | "unitPrice" | "product" | "lineAmount";
  quantity: string;
  unitPrice: string;
  lineAmount: string;
  form: InvoiceCostReviewForm;
  includeCosts: boolean;
  error: string | null;
}

export type PricingEdit =
  | { field: "quantity" | "unitPrice" | "lineAmount" | "product"; value: string }
  | { field: "form"; value: InvoiceCostReviewForm }
  | { field: "include"; value: boolean };

export function initialInvoicePricing(context: InvoiceQuantityContext): InvoicePricing {
  const { current } = context;
  const values = {
    quantity: String(current.beforeQuantity),
    unitPrice: exactMoneyAsInput(current.recordedUnitCostMills, 4),
    lineAmount: exactMoneyAsInput(current.invoiceLineAmountCents, 2),
  };
  const form = current.beforeCostComponents || context.poComparison?.suggestedCosts
    ? initialLineCosts(context)
    : calculatedLineCosts(invoiceLineDraft(values, current), context.tax?.entries ?? []);
  return { ...values, basis: "source", form, includeCosts: false, error: null };
}

function pieces(input: string): number {
  const count = /^[1-9]\d*$/.test(input.trim()) && invoiceQuantityIdSchema.safeParse(Number(input));
  if (!count || !count.success) throw new RangeError("Enter a positive whole number of pieces.");
  return count.data;
}

function updateInput(state: InvoicePricing, edit: PricingEdit): InvoicePricing {
  if (edit.field === "include") return { ...state, includeCosts: edit.value };
  if (edit.field === "product") {
    return { ...state, basis: "product", form: { ...state.form, product: edit.value }, includeCosts: true, error: null };
  }
  if (edit.field === "form") {
    const basis = edit.value.product !== state.form.product ? "product" : state.basis;
    return { ...state, basis, form: edit.value, includeCosts: true, error: null };
  }
  return { ...state, [edit.field]: edit.value, basis: edit.field === "quantity" ? state.basis : edit.field, error: null };
}

function plainBill(context: InvoiceQuantityContext) {
  const { current } = context;
  return !context.tax?.entries.length && invoiceLinePriceMatches(current.beforeQuantity, current.recordedUnitCostMills,
    current.invoiceLineAmountCents, context.purchaseUomPrice);
}

// Inverse rounding is lossy. Re-entering a valid recorded rate (or total)
// must preserve its original counterpart, even after intermediate keystrokes.
// Never use a stale rate, a combined goods total or an unexplained charge.
function verifiedOriginalProduct(context: InvoiceQuantityContext, qty: number): bigint | null {
  const { current } = context;
  if (qty !== current.beforeQuantity) return null;
  const split = current.beforeCostComponents ?? context.poComparison?.suggestedCosts;
  if (!split) return plainBill(context) ? BigInt(current.invoiceLineAmountCents) * BigInt(MILLS_PER_CENT) : null;
  if (split.packagingTreatment === "combined" ||
      !invoiceProductPriceMatches(qty, current.recordedUnitCostMills, split, context.purchaseUomPrice)) return null;
  return BigInt(split.productMills);
}

function fromRate(rate: number, qty: number, form: InvoiceCostReviewForm, complete: boolean): string {
  // Fractional-cent extras need the exact product extension to balance.
  // An ordinary per-piece invoice rounds the extension once to whole cents.
  if (complete) {
    const extra = BigInt(parseExactMoneyInput(form.packaging, 4)) + BigInt(parseExactMoneyInput(form.adjustment, 4, true));
    if (extra % BigInt(MILLS_PER_CENT) !== BigInt(0)) return exactMoneyAsInput(invoiceProductMills(rate, qty), 4);
  }
  const rounded = BigInt(invoiceProductCents(rate, qty)) * BigInt(MILLS_PER_CENT);
  if (rounded > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError("Product amount exceeds the supported limit.");
  return exactMoneyAsInput(rounded, 4);
}

function productAfterCharges(lineAmount: string, form: InvoiceCostReviewForm, complete: boolean): string {
  const billed = BigInt(parseExactMoneyInput(lineAmount, 2)) * BigInt(MILLS_PER_CENT);
  const extra = complete ? BigInt(parseExactMoneyInput(form.packaging, 4)) + BigInt(parseExactMoneyInput(form.adjustment, 4, true)) : BigInt(0);
  if (billed < extra) throw new RangeError("Line amount cannot be less than packaging and adjustments.");
  return exactMoneyAsInput(billed - extra, 4);
}

/** Keep the last explicit price basis even during incomplete input. A quantity
 * correction alone preserves the supplier's extended amount. After entering a
 * rate, subsequent quantity changes extend that rate instead. */
export function editInvoicePricing(context: InvoiceQuantityContext, state: InvoicePricing, edit: PricingEdit): InvoicePricing {
  const next = updateInput(state, edit);
  if (edit.field === "include") return edit.value ? next : initialInvoicePricing(context);
  const split = next.form.packagingTreatment;
  const complete = !!split && !!next.form.packaging.trim() && !!next.form.adjustment.trim();
  const productBasis = split !== "combined";
  const unclassified = !context.current.beforeCostComponents && !context.poComparison?.suggestedCosts;
  const includeCosts = next.includeCosts || !!split;
  let { form, unitPrice, lineAmount, basis } = next;
  try {
    // Folding a separate packaging charge into goods is a reclassification.
    // Changing only the selector must never remove money from the bill.
    if (edit.field === "form" && split !== state.form.packagingTreatment && (split === "combined" || split === "included_in_product")) {
      const packaging = BigInt(parseExactMoneyInput(state.form.packaging.trim() || "0", 4));
      if (packaging !== BigInt(0)) {
        const goods = BigInt(parseExactMoneyInput(form.product, 4)) + packaging;
        form = { ...form, product: exactMoneyAsInput(goods, 4) };
        basis = "product";
      }
      if (split === "combined") {
        unitPrice = exactMoneyAsInput(context.current.recordedUnitCostMills, 4);
        if (basis === "unitPrice") basis = "product";
      } else if (state.form.packagingTreatment === "combined") {
        basis = "product";
      }
    }
    const qty = pieces(next.quantity);
    const original = verifiedOriginalProduct(context, qty);
    const plain = !split && plainBill(context);
    const quantityChanged = qty !== context.current.beforeQuantity;
    if (basis === "unitPrice" && productBasis) {
      const rate = parseExactMoneyInput(unitPrice, 4);
      const product = original !== null && rate === context.current.recordedUnitCostMills
        ? exactMoneyAsInput(original, 4) : fromRate(rate, qty, form, complete);
      form = { ...form, product };
    } else if (basis === "lineAmount" && (complete || plain)) {
      const product = productAfterCharges(lineAmount, form, complete);
      form = { ...form, product };
      // Following packaging edits change the total, never the entered product.
      basis = "product";
    } else if (basis === "source" && quantityChanged && (split || plain)) {
      if (plain) form = { ...form, product: productAfterCharges(lineAmount, form, false) };
      basis = "product";
    } else if (basis === "source" && edit.field === "quantity" && !split && !includeCosts) {
      form = calculatedLineCosts(invoiceLineDraft(next, context.current), context.tax?.entries ?? []);
    }
    if (basis === "product" && productBasis) {
      const product = parseExactMoneyInput(form.product, 4);
      const rate = original === BigInt(product) ? context.current.recordedUnitCostMills : invoiceUnitCostMills(product, qty);
      unitPrice = exactMoneyAsInput(rate, 4);
    }
    // An unconfirmed calculation is not permission to replace the recorded
    // total. Keep unexplained charges visible until the price is edited.
    const keepBill = unclassified && basis === "source";
    // Preserve the active text and caret while the user types a line amount.
    if (complete && !keepBill && basis !== "lineAmount" && edit.field !== "lineAmount") {
      const amounts = invoiceCostReviewAmounts(form);
      lineAmount = exactMoneyAsInput(invoiceLineTotalCents(amounts.productMills, amounts.packagingMills, amounts.adjustmentMills), 2);
    } else if (plain && basis === "unitPrice") {
      lineAmount = exactMoneyAsInput(invoiceLineTotalCents(parseExactMoneyInput(form.product, 4), 0, 0), 2);
    }
    return { ...next, unitPrice, lineAmount, form, includeCosts, basis };
  } catch (error) {
    // Retain partial inputs and the price basis. Do not submit an older result.
    return { ...next, unitPrice, lineAmount, form, includeCosts, basis,
      error: error instanceof Error ? error.message : "Check the invoice amounts." };
  }
}

export function invoicePricingIssue(context: InvoiceQuantityContext, state: InvoicePricing, draft: InvoiceLineDraft): string | null {
  if (!draft.valid) return draft.message;
  if (state.error) return state.error;
  const { quantityPieces, unitCostMills, lineTotalCents } = draft;
  if (!state.includeCosts) {
    if ((unitCostMills !== context.current.recordedUnitCostMills || lineTotalCents !== context.current.invoiceLineAmountCents
      || (quantityPieces !== context.current.beforeQuantity && plainBill(context)))
      && !invoiceLinePriceMatches(quantityPieces, unitCostMills, lineTotalCents, context.purchaseUomPrice)) {
      return "Check the product price or include the supplier breakdown to explain the line amount.";
    }
    return null;
  }
  const { packagingTreatment } = state.form;
  if (!packagingTreatment) return "Choose how the supplier billed packaging.";
  try {
    const amounts = invoiceCostReviewAmounts(state.form);
    if (packagingTreatment === "combined" && unitCostMills !== context.current.recordedUnitCostMills)
      return "A combined goods total cannot establish a separate product price.";
    if (!invoiceProductPriceMatches(quantityPieces, unitCostMills, { packagingTreatment, productMills: amounts.productMills }, context.purchaseUomPrice))
      return "Check the product total against the quantity and unit price.";
    if (invoiceLineTotalCents(amounts.productMills, amounts.packagingMills, amounts.adjustmentMills) !== lineTotalCents)
      return "Product, packaging and adjustments must equal the line amount.";
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : "Check the invoice amounts.";
  }
}

export function savedProductConflict(context: InvoiceQuantityContext): boolean {
  const { beforeQuantity, recordedUnitCostMills, beforeCostComponents } = context.current;
  return !!beforeCostComponents && !invoiceProductPriceMatches(beforeQuantity, recordedUnitCostMills, beforeCostComponents, context.purchaseUomPrice);
}
