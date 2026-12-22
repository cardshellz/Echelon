import { z } from "zod";
import { purchaseTaxCostsSchema } from "./purchase-tax-costs";
import { poLandedCostsResponseSchema, type PoLandedCostsResponse } from "./po-landed-cost";
import type { PoShipmentCosts } from "./po-shipment-costs";

const cents = z.number().int().safe();
const id = z.number().int().positive().safe();
const optionalHeaderCents = cents.nullish().transform((value) => value ?? 0);
const inputSchema = z.object({
  poHeader: z.object({
    totalCents: cents,
    id: id.optional(),
    discountCents: optionalHeaderCents,
    taxCents: optionalHeaderCents,
    shippingCostCents: optionalHeaderCents,
  }),
  direct: poLandedCostsResponseSchema.nullable().optional(),
  poLines: z.array(
    z.object({
      id,
      orderQty: z.number().int().nonnegative().safe(),
      lineTotalCents: cents,
      status: z.string().optional(),
    }),
  ),
  costs: z.object({
    taxCosts: purchaseTaxCostsSchema.optional(),
    summary: z.object({
      totalCents: cents,
      poAmountCents: cents,
      combinedCostCents: cents.nullable(),
    }),
    lines: z.array(
      z.object({
        lineId: id,
        purchaseOrderLineId: id.nullable().optional(),
        allocatedCents: cents,
      }),
    ),
  }),
});

export interface PoLandedCostLine {
  purchaseOrderLineId: number;
  pieces: number;
  supplierCents: number;
  shipmentCents: number;
  directCents?: number;
  totalCents: number;
}
export type PoLineLandedCosts =
  | {
      status: "complete";
      lines: PoLandedCostLine[];
      poLevelAdjustmentCents: number;
    }
  | { status: "unavailable"; reason: string };

function safeCents(amount: bigint): number | null {
  return amount > BigInt(Number.MAX_SAFE_INTEGER) ||
    amount < BigInt(-Number.MAX_SAFE_INTEGER)
    ? null
    : Number(amount);
}

// Shipment totals include the supplier quote and shipment charges only. The
// PO's direct carrier bills have their own identity and allocation evidence.
function directIssue(direct: PoLandedCostsResponse | undefined | null): string | null {
  if (!direct) return "Direct charge history is unavailable. Reload costs before using the landed amount.";
  if (direct.pendingChargeIds?.length) return "Direct charges need allocation. Review the missing measurements or allocation method.";
  const buckets = ["freightCents", "dutyCents", "otherCents"] as const;
  const lineAmountsMatch = direct.lineAllocations.every(row =>
    BigInt(row.freightCents) + BigInt(row.dutyCents) + BigInt(row.otherCents) === BigInt(row.totalAllocatedCents));
  const categoryAmountsMatch = buckets.every(bucket =>
    direct.lineAllocations.reduce((sum, row) => sum + BigInt(row[bucket]), BigInt(0)) === BigInt(direct[bucket]));
  if (new Set(direct.charges.map(row => row.id)).size !== direct.charges.length
    || direct.charges.some(row => row.purchaseOrderId !== direct.purchaseOrderId)
    || new Set(direct.lineAllocations.map(row => row.purchaseOrderLineId)).size !== direct.lineAllocations.length
    || direct.charges.reduce((sum, row) => sum + BigInt(row.amountCents), BigInt(0)) !== BigInt(direct.totalCents)
    || BigInt(direct.freightCents) + BigInt(direct.dutyCents) + BigInt(direct.otherCents) !== BigInt(direct.totalCents)
    || !lineAmountsMatch || !categoryAmountsMatch)
    return "Direct charges do not reconcile to their saved line allocations.";
  return null;
}

/** Reuse the same direct charge evidence on the lifecycle and detail screens.
 * Never add supplier header costs to a total that already contains them. */
export function projectPoLandedTotals(costs?: PoShipmentCosts, direct?: PoLandedCostsResponse) {
  const issue = directIssue(direct);
  const combined = costs?.taxCosts ? costs.taxCosts.inventoryLandedCents : costs?.totals.combinedCostCents;
  const add = (value: number | null | undefined, extra: number | undefined) =>
    value == null || extra == null || issue ? null : safeCents(BigInt(value) + BigInt(extra));
  return {
    issue,
    combinedCostCents: add(combined, direct?.totalCents),
    freightCents: add(costs?.totals.freightCents, direct?.freightCents),
    dutyCents: add(costs?.totals.dutyCents, direct?.dutyCents),
    otherCents: add(costs?.summary.otherCents, direct?.otherCents),
  };
}

export function projectPoLineLandedCosts(input: unknown): PoLineLandedCosts {
  const parsed = inputSchema.safeParse(input);
  if (!parsed.success) return { status: "unavailable", reason: "Line cost details are unavailable." };
  const base = projectSupplierAndShipment(parsed.data);
  const { direct, poHeader } = parsed.data;
  // Older read-only integrations supply the original shipment-only contract.
  // PO screens pass null while the direct evidence is unavailable.
  if (base.status !== "complete" || direct === undefined) return base;
  const issue = directIssue(direct);
  if (!direct || issue) return { status: "unavailable", reason: issue ?? "Direct costs are unavailable." };
  if (poHeader.id !== direct.purchaseOrderId)
    return { status: "unavailable", reason: "Direct charges belong to another order." };
  const lineIds = new Set(base.lines.map(line => line.purchaseOrderLineId));
  if (direct.lineAllocations.some(row => row.totalAllocatedCents && !lineIds.has(row.purchaseOrderLineId)))
    return { status: "unavailable", reason: "Direct charges are missing a purchase order line." };
  const allocations = new Map(direct.lineAllocations.map(row => [row.purchaseOrderLineId, row]));
  const lines: PoLandedCostLine[] = [];
  for (const line of base.lines) {
    const row = allocations.get(line.purchaseOrderLineId);
    if (!row) {
      lines.push(line);
      continue;
    }
    // The cost owner uses actual coverage on a closed short line. Its
    // denominator must not change just because this line earned a zero share.
    if (!row.totalAllocatedCents) {
      lines.push({ ...line, pieces: row.basePieces });
      continue;
    }
    const totalCents = safeCents(BigInt(line.totalCents) + BigInt(row.totalAllocatedCents));
    if (totalCents === null) return { status: "unavailable", reason: "The landed amount exceeds the supported currency range." };
    lines.push({ ...line, directCents: row.totalAllocatedCents, pieces: row.basePieces, totalCents });
  }
  return { ...base, lines };
}

/** Read projection only: use the saved charge allocations, never split a whole
 * shipment again or match by SKU. Supplier line totals already include packaging,
 * line discounts and tax. PO-level adjustments are kept separate rather than
 * inventing an allocation policy for them. */
function projectSupplierAndShipment(data: z.infer<typeof inputSchema>): PoLineLandedCosts {
  const { poHeader, costs } = data;
  // The purchasing total owner excludes cancelled lines and treats absent
  // header charges as zero. Check those same saved amounts; a difference is
  // not evidence of a new charge or discount.
  const poLines = data.poLines.filter(
    (line) => line.status !== "cancelled",
  );
  if (costs.taxCosts) {
    const tax = costs.taxCosts;
    if (tax.inventoryLandedCents === null || tax.reason !== null) return { status: "unavailable", reason: tax.reason ?? "Review the saved tax treatment before using inventory costs." };
    const selected = tax.lines.filter(row => poLines.some(line => line.id === row.purchaseOrderLineId));
    if (selected.length !== tax.lines.length || new Set(selected.map(row => row.purchaseOrderLineId)).size !== selected.length
      || selected.some(row => row.supplierInventoryCents === null || row.inventoryLandedCents === null)
      || selected.reduce((sum, row) => sum + BigInt(row.inventoryLandedCents!), BigInt(0)) !== BigInt(tax.inventoryLandedCents))
      return { status: "unavailable", reason: "The selected inventory costs do not reconcile to their purchase lines." };
    return { status: "complete", lines: selected.map(row => ({ purchaseOrderLineId: row.purchaseOrderLineId, pieces: row.pieces,
      supplierCents: row.supplierInventoryCents!, shipmentCents: row.shipmentInventoryCents, totalCents: row.inventoryLandedCents! })), poLevelAdjustmentCents: 0 };
  }
  if (costs.summary.combinedCostCents === null)
    return {
      status: "unavailable",
      reason:
        "Complete the shipment charge allocation and currency review to calculate landed costs.",
    };
  if (
    BigInt(costs.summary.combinedCostCents) !==
    BigInt(costs.summary.poAmountCents) + BigInt(costs.summary.totalCents)
  )
    return {
      status: "unavailable",
      reason:
        "The supplier and shipment amounts do not reconcile to the landed total.",
    };
  const lineIds = new Set(poLines.map((line) => line.id));
  const shipmentLineIds = new Set(costs.lines.map((line) => line.lineId));
  if (
    lineIds.size !== poLines.length ||
    shipmentLineIds.size !== costs.lines.length ||
    costs.lines.some(
      (line) =>
        line.purchaseOrderLineId == null ||
        !lineIds.has(line.purchaseOrderLineId),
    )
  )
    return {
      status: "unavailable",
      reason: "Shipment charges are missing a unique purchase order line link.",
    };
  const allocated = new Map<number, bigint>();
  let allocatedTotal = BigInt(0);
  for (const line of costs.lines) {
    const amount = BigInt(line.allocatedCents);
    allocated.set(
      line.purchaseOrderLineId!,
      (allocated.get(line.purchaseOrderLineId!) ?? BigInt(0)) + amount,
    );
    allocatedTotal += amount;
  }
  if (allocatedTotal !== BigInt(costs.summary.totalCents))
    return {
      status: "unavailable",
      reason:
        "The saved line allocations do not cover the shipment charge total.",
    };
  const lines: PoLandedCostLine[] = [];
  let supplierTotal = BigInt(0);
  for (const line of poLines) {
    const shipment = allocated.get(line.id) ?? BigInt(0);
    const shipmentCents = safeCents(shipment);
    const totalCents = safeCents(BigInt(line.lineTotalCents) + shipment);
    if (shipmentCents === null || totalCents === null)
      return {
        status: "unavailable",
        reason: "The landed amount exceeds the supported currency range.",
      };
    supplierTotal += BigInt(line.lineTotalCents);
    lines.push({
      purchaseOrderLineId: line.id,
      pieces: line.orderQty,
      supplierCents: line.lineTotalCents,
      shipmentCents,
      totalCents,
    });
  }
  const adjustment = safeCents(
    BigInt(poHeader.taxCents) +
      BigInt(poHeader.shippingCostCents) -
      BigInt(poHeader.discountCents),
  );
  if (adjustment === null)
    return {
      status: "unavailable",
      reason: "The supplier adjustment exceeds the supported currency range.",
    };
  if (
    poHeader.totalCents !== costs.summary.poAmountCents ||
    supplierTotal + BigInt(adjustment) !== BigInt(poHeader.totalCents)
  )
    return {
      status: "unavailable",
      reason:
        "The PO line amounts do not reconcile to the current PO total. Reload costs before using the landed line amounts.",
    };
  return { status: "complete", lines, poLevelAdjustmentCents: adjustment };
}

/** Display-only half-up rounding. Large PO quantities can require eight decimals.
 * Exact line cents remain authoritative. Never post a rounded display rate. */
export function formatLandedCostPerPiece(
  amountCents: number,
  pieces: number,
  currency: string,
  decimals: 5 | 6 | 8 = 6,
): string | null {
  if (
    (decimals !== 5 && decimals !== 6 && decimals !== 8) ||
    !Number.isSafeInteger(amountCents) ||
    !Number.isSafeInteger(pieces) ||
    pieces <= 0 ||
    !/^[A-Z]{3}$/.test(currency)
  )
    return null;
  const signed = BigInt(amountCents);
  const magnitude = signed < BigInt(0) ? -signed : signed;
  const divisor = BigInt(pieces);
  const scale = BigInt({ 5: 100_000, 6: 1_000_000, 8: 100_000_000 }[decimals]);
  const rate = (magnitude * (scale / BigInt(100)) + divisor / BigInt(2)) / divisor;
  const whole = rate / scale;
  const fraction = String(rate % scale).padStart(decimals, "0");
  const displayWhole =
    signed < BigInt(0) ? (whole === BigInt(0) ? -0 : -whole) : whole;
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency,
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  })
    .formatToParts(displayWhole)
    .map((part) => (part.type === "fraction" ? fraction : part.value))
    .join("");
}
