import React from "react";
import type { InvoiceCostAdjustment } from "@shared/procurement/invoice-cost-adjustments";
import type { InvoiceCostComponentEvidence } from "@shared/procurement/invoice-cost-evidence";
import type { InvoiceQuantityPreview } from "@shared/procurement/invoice-quantity-correction";
import { displayMills } from "./invoice-line-costs";

type Breakdown = Pick<InvoiceQuantityPreview, "costComponentsReviewed" | "beforeCostComponents" | "afterCostComponents">;
type Split = InvoiceCostComponentEvidence | null | undefined;
const categories = { discount: "Discount", supplier_freight: "Supplier freight", other: "Other" };
const destinations = { product: "Product cost", packaging: "Packaging cost", excluded: "Outside inventory" };

/** The amounts on the bill can differ from the inventory cost after tax,
 * discounts and other adjustments. Show the actual reviewed split first. */
export function InvoiceSupplierBreakdown({ preview, currency }: { preview: Breakdown; currency: string }) {
  if (!preview.costComponentsReviewed) return null;
  const before = preview.beforeCostComponents, after = preview.afterCostComponents;
  const money = (value: number) => displayMills(BigInt(value), currency);
  function packaging(split: Split): string {
    if (!split) return "Unknown";
    if (split.packagingTreatment === "combined") return "Split unknown";
    if (split.packagingTreatment === "included_in_product") return "Included in product";
    return money(split.packagingMills) + " separate";
  }
  function adjustment(entry: InvoiceCostAdjustment | undefined): string {
    return entry ? [entry.label, categories[entry.category], money(entry.amountMills), destinations[entry.destination]].join(" · ") : "—";
  }
  const oldItems = new Map(before?.adjustments?.map(item => [item.key, item]));
  const newItems = new Map(after?.adjustments?.map(item => [item.key, item]));
  const keys = new Set([...oldItems.keys(), ...newItems.keys()]);
  const goodsLabel = before?.packagingTreatment === "combined" || after?.packagingTreatment === "combined" ? "Product / goods" : "Product";
  const rows = [
    { key: "product", label: goodsLabel, current: before ? money(before.productMills) : "Unknown", next: after ? money(after.productMills) : "Unknown" },
    { key: "packaging", label: "Packaging", current: packaging(before), next: packaging(after) },
    { key: "adjustments", label: "Adjustments incl. tax", current: before ? money(before.adjustmentMills) : "Unknown", next: after ? money(after.adjustmentMills) : "Unknown" },
    ...Array.from(keys, key => ({ key: "item-" + key, label: "Included adjustment", current: adjustment(oldItems.get(key)), next: adjustment(newItems.get(key)) })),
  ];
  return <section aria-label="Supplier breakdown" className="rounded border p-3 text-sm">
    <div className="grid grid-cols-3 gap-2 pb-1">
      <h3 className="font-semibold">Billed costs</h3>
      <span aria-hidden="true" className="text-right text-muted-foreground">Before</span>
      <span aria-hidden="true" className="text-right text-muted-foreground">After</span>
    </div>
    <dl>{rows.map(row => <div key={row.key} className="grid grid-cols-3 gap-2 border-t py-1">
      <dt>{row.label}</dt>
      <dd className="break-words text-right"><span className="sr-only">Before </span>{row.current}</dd>
      <dd className="break-words text-right font-medium"><span className="sr-only">After </span>{row.next}</dd>
    </div>)}</dl>
  </section>;
}
