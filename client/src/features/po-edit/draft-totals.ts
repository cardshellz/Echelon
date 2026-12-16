import { sumCents } from "@shared/money-read";
import type { PoLineType } from "@shared/procurement/po-line-type";
import { computeLineTotalCentsFromMills } from "@shared/utils/money";

export type RetainedCharges = {
  savedProductId?: number | null;
  discountCents?: number;
  taxCents?: number;
};

type DraftLine = RetainedCharges & {
  lineType: PoLineType;
  productId: number | null;
  orderQty: number;
  unitCostMills: number;
  totalProductCostCents?: number;
  packagingCostCents?: number;
};
type DraftHeader = {
  discountCents?: number | null;
  taxCents?: number | null;
  shippingCostCents?: number | null;
};

// Purchasing retains these charges only while the original line keeps its
// product identity. They are never sent as writable draft fields.
export function retainedCharges(line: DraftLine) {
  const retained = line.savedProductId !== undefined && line.savedProductId === line.productId;
  return { discountCents: retained ? line.discountCents ?? 0 : 0, taxCents: retained ? line.taxCents ?? 0 : 0 };
}

export function draftLineCents(line: DraftLine): number | null {
  const { discountCents, taxCents } = retainedCharges(line);
  try {
    const values = line.lineType === "product"
      ? [line.totalProductCostCents ?? 0, line.packagingCostCents ?? 0]
      : [Math.sign(line.unitCostMills) * computeLineTotalCentsFromMills(Math.abs(line.unitCostMills), line.orderQty)];
    return sumCents([...values, -discountCents, taxCents], "draft line", true);
  } catch {
    // A partially typed or out-of-range input has no trustworthy amount.
    return null;
  }
}

export function draftTotals(lines: readonly DraftLine[], header?: DraftHeader) {
  const entries = { product: [] as number[], discount: [] as number[], fee: [] as number[], tax: [] as number[], adjustment: [] as number[] };
  for (const line of lines) {
    const cents = draftLineCents(line);
    if (cents === null) return null;
    entries[line.lineType === "rebate" ? "discount" : line.lineType].push(cents);
  }
  try {
    const subtotalCents = sumCents(Object.values(entries).flat(), "draft subtotal", true);
    return {
      productSubtotalCents: sumCents(entries.product, "products", true),
      discountTotalCents: sumCents(entries.discount, "discounts", true),
      feeTotalCents: sumCents(entries.fee, "fees", true),
      taxTotalCents: sumCents(entries.tax, "taxes", true),
      adjustmentTotalCents: sumCents(entries.adjustment, "adjustments", true),
      subtotalCents,
      totalCents: sumCents([subtotalCents, -(header?.discountCents ?? 0), header?.taxCents ?? 0, header?.shippingCostCents ?? 0], "draft total", true),
      hasNonProductLines: lines.some(line => line.lineType !== "product"),
    };
  } catch {
    return null;
  }
}
