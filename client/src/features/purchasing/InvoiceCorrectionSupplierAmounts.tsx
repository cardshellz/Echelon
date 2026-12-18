import React from "react";
import type { InvoiceQuantityContext } from "@shared/procurement/invoice-quantity-correction";
import type { InvoiceCostReviewForm } from "@/lib/invoice-cost-review-form";
import type { InvoiceLineDraft } from "./invoice-line-editor";
import { calculatedLineCosts, displayMills, invoiceRateVariance, lineCostComparison, lineCostSource } from "./invoice-line-costs";
import { exactMoneyAsInput } from "@/lib/exact-money-input";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { InvoiceCostAdjustmentEditor } from "./InvoiceCostAdjustmentEditor";

interface Props {
  context: InvoiceQuantityContext;
  draft: InvoiceLineDraft;
  form: InvoiceCostReviewForm;
  enabled: boolean;
  disabled: boolean;
  onEnable: (value: boolean) => void;
  onChange: (value: InvoiceCostReviewForm) => void;
}

export function InvoiceCorrectionSupplierAmounts({ context, draft, enabled, form, disabled, onEnable, onChange }: Props) {
  const { currency, invoiceLineId, current, poComparison } = context;
  const prefix = "invoice-cost-" + invoiceLineId;
  const proposal = !current.beforeCostComponents && !!poComparison?.suggestedCosts;
  const comparison = lineCostComparison(draft, form);
  const isCombined = form.packagingTreatment === "combined";
  const needsReview = draft.valid && (draft.lineTotalCents !== current.invoiceLineAmountCents || draft.unitCostMills !== current.recordedUnitCostMills);
  const showCharges = !!form.adjustments?.length || !!form.adjustment && !/^0+(\.0+)?$/.test(form.adjustment);
  const calculated = !current.beforeCostComponents && (!proposal || !draft.valid || draft.changed);
  const variance = calculated && !enabled && !context.tax?.entries.length ? invoiceRateVariance(draft, poComparison, current) : null;
  function changeTreatment(value: string) {
    if (value !== "included_in_product" && value !== "combined" && value !== "separate") return;
    // One goods amount is the full bill only when there are no other charges.
    const useTotal = value !== "separate" && !showCharges && !form.adjustments?.length
      && (!form.product || (calculated && form.product === calculatedLineCosts(draft, []).product));
    const product = useTotal && draft.valid ? exactMoneyAsInput(BigInt(draft.lineTotalCents) * BigInt(100), 4) : form.product;
    onChange({ ...form, product, packagingTreatment: value, packaging: value === "separate" ? form.packaging : "0", adjustment: form.adjustment || "0" });
  }
  return <div className="space-y-2 border-t pt-3">
    <div className="flex flex-wrap items-baseline justify-between gap-1">
      <h4 className="text-sm font-semibold">Cost breakdown</h4>
      <span className="text-xs text-muted-foreground">{enabled ? "Draft · Review before saving" : proposal && (!draft.valid || draft.changed) ? "Bill changed · Verify the split" : calculated && form.product ? "Calculated from invoice rate · Unconfirmed" : lineCostSource(context)}</span>
    </div>
    <div className="grid grid-cols-2 items-end gap-3 sm:grid-cols-3">
      <div><Label htmlFor={prefix + "-product"}>{isCombined ? "Goods total" : "Product total"} ({currency})</Label>
        <Input id={prefix + "-product"} inputMode="decimal" value={form.product}
          placeholder="Unknown"
          onChange={event => onChange({ ...form, product: event.target.value })} /></div>
      {!isCombined && <div><Label htmlFor={prefix + "-packaging"}>Packaging total ({currency})</Label>
        <Input id={prefix + "-packaging"} inputMode="decimal" value={form.packaging} placeholder="Unknown"
          disabled={form.packagingTreatment === "included_in_product"}
          onChange={event => onChange({ ...form, packaging: event.target.value })} /></div>}
      <div className="col-span-2 text-sm sm:col-span-1 sm:pb-2" aria-live="polite">
        {comparison && (!comparison.complete || comparison.remaining !== BigInt(0))
          ? <span className="font-medium">{comparison.remaining === BigInt(0) ? "Split unconfirmed" : displayMills(comparison.remaining, currency) + " unexplained"}</span>
          : comparison ? "Matches billed total" : "Check the amounts"}
      </div>
    </div>
    {calculated && comparison && comparison.remaining !== BigInt(0) && <p className="text-xs text-muted-foreground">
      {variance && <>The unit price explains {displayMills(variance.byRate, currency)} of the {displayMills(variance.variance, currency)} difference. </>}
      Check the supplier invoice for packaging, tax or adjustments.
    </p>}
    {enabled && <div className="space-y-2">
      <Label htmlFor={prefix + "-treatment"}>Is packaging included in the product price?</Label>
      <Select value={form.packagingTreatment} onValueChange={changeTreatment} disabled={disabled}>
        <SelectTrigger id={prefix + "-treatment"}><SelectValue placeholder="Choose the supplier’s treatment" /></SelectTrigger>
        <SelectContent>
          <SelectItem value="separate">No, packaging is charged separately</SelectItem>
          <SelectItem value="included_in_product">Yes, packaging is included</SelectItem>
          <SelectItem value="combined">One goods total, split unknown</SelectItem>
        </SelectContent>
      </Select>
    </div>}
    {needsReview && current.beforeCostComponents && !enabled && <p role="alert" className="text-sm text-destructive">This change removes the saved breakdown unless you confirm the supplier amounts below.</p>}
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex min-h-11 items-center gap-2">
        <Checkbox id={prefix + "-include"} checked={enabled} disabled={disabled} onCheckedChange={value => onEnable(value === true)}
          aria-label="Include product and packaging amounts in this correction" />
        <Label htmlFor={prefix + "-include"}>{proposal && draft.valid && !draft.changed ? "Confirm PO breakdown" : "Include supplier breakdown"}</Label>
      </div>
      {enabled && <details open={showCharges || undefined} className="w-full text-sm">
        <summary className="cursor-pointer">Adjustments and discounts</summary>
        <div className="mt-2 space-y-2">
          <Label htmlFor={prefix + "-other"}>Billed adjustments total, including tax ({currency})</Label>
          <Input id={prefix + "-other"} inputMode="decimal" value={form.adjustment} onChange={event => onChange({ ...form, adjustment: event.target.value })} />
          <InvoiceCostAdjustmentEditor rows={form.adjustments} currency={currency} onChange={adjustments => onChange({ ...form, adjustments })} />
        </div>
      </details>}
    </div>
    {!enabled && showCharges && <p className="text-xs">Billed adjustments including tax · {form.adjustment} {currency}</p>}
  </div>;
}
