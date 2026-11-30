import { z } from "zod";
import { CostReportResponseError } from "./cost-report-read";

export const variantUomBucketSchema = z.enum(["piece", "pack", "box", "case"]);
export type VariantUomBucket = z.infer<typeof variantUomBucketSchema>;

export const unitEconomicsPlanSchema = z
  .object({
    planId: z.string().min(1),
    name: z.string().min(1),
    internalName: z.string().nullable().optional(),
    defaultDiscountBps: z.number().int().min(0).max(10_000),
    primaryColor: z.string().nullable(),
    includesDropship: z.boolean(),
  })
  .strict();
export type UnitEconomicsPlan = z.infer<typeof unitEconomicsPlanSchema>;

export const variantPriceMarginSchema = z
  .object({
    priceCents: z.number().int().nonnegative().nullable(),
    profitMills: z.number().int().safe().nullable(),
    marginBps: z.number().int().safe().nullable(),
    perPiecePriceMills: z.number().int().nonnegative().nullable(),
    discountBps: z.number().int().min(0).max(10_000).nullable(),
    source: z.enum([
      "catalog",
      "shopify",
      "plan_percent",
      "variant_fixed_price",
      "variant_percent",
      "excluded",
      "retail",
      "missing",
    ]),
  })
  .strict();
export type VariantPriceMargin = z.infer<typeof variantPriceMarginSchema>;

export const variantBlendedRealizedSchema = z
  .object({
    unitsSold: z.number().int().nonnegative(),
    netRevenueCents: z.number().int().nonnegative(),
    avgRealizedUnitPriceCents: z.number().int().nonnegative().nullable(),
    recordedCogsCents: z.number().int().safe(),
    realizedProfitCents: z.number().int().safe(),
    realizedMarginBps: z.number().int().safe().nullable(),
  })
  .strict();
export type VariantBlendedRealized = z.infer<typeof variantBlendedRealizedSchema>;

export const unitEconomicsVariantRowSchema = z
  .object({
    variantId: z.number().int().positive(),
    sku: z.string(),
    name: z.string(),
    uomType: z.string().nullable(),
    uomBucket: variantUomBucketSchema,
    hierarchyLevel: z.number().int().min(1),
    unitsPerVariant: z.number().int().positive(),
    onHandVariantUnits: z.number().int().nonnegative(),
    quoteCostMills: z.number().int().nonnegative().nullable(),
    landedAddCostMills: z.number().int().nonnegative().nullable(),
    totalLandedCostMills: z.number().int().nonnegative().nullable(),
    retail: variantPriceMarginSchema,
    tierPrices: z.record(z.string(), variantPriceMarginSchema),
    blended30d: variantBlendedRealizedSchema.nullable(),
  })
  .strict();
export type UnitEconomicsVariantRow = z.infer<typeof unitEconomicsVariantRowSchema>;

export const unitEconomicsLotRowSchema = z
  .object({
    lotId: z.number().int().positive(),
    lotNumber: z.string(),
    variantId: z.number().int().positive(),
    variantSku: z.string(),
    unitsPerVariant: z.number().int().positive(),
    qtyOnHand: z.number().int().nonnegative(),
    qtyReceived: z.number().int().nonnegative().nullable(),
    receivedAt: z.string().nullable(),
    locationCode: z.string().nullable().optional(),
    locationType: z.string().nullable().optional(),
    quotePerPieceMills: z.number().int().nonnegative(),
    landedAddPerPieceMills: z.number().int().nonnegative(),
    totalPerPieceMills: z.number().int().nonnegative(),
    totalPerLotUnitMills: z.number().int().nonnegative(),
    costProvisional: z.boolean(),
    costSource: z.string().nullable(),
    purchaseOrderId: z.number().int().positive().nullable(),
    poNumber: z.string().nullable(),
    inboundShipmentId: z.number().int().positive().nullable(),
    shipmentNumber: z.string().nullable(),
  })
  .strict();
export type UnitEconomicsLotRow = z.infer<typeof unitEconomicsLotRowSchema>;

export const productCostSourceKindSchema = z.enum([
  "po_landed",
  "po_quote",
  "legacy_manual",
  "unrecorded",
]);
export type ProductCostSourceKind = z.infer<typeof productCostSourceKindSchema>;

export const unitEconomicsProductRowSchema = z
  .object({
    productId: z.number().int().positive(),
    baseSku: z.string(),
    productName: z.string(),
    category: z.string().nullable(),
    costBasisSource: z.enum(["active_fifo_lots", "historical_variant_cost", "unrecorded"]),
    costSourceKind: productCostSourceKindSchema.optional(),
    latestPoId: z.number().int().positive().nullable().optional(),
    latestPoNumber: z.string().nullable().optional(),
    latestShipmentId: z.number().int().positive().nullable().optional(),
    latestShipmentNumber: z.string().nullable().optional(),
    hasLandedPending: z.boolean(),
    onHandBasePieces: z.number().int().nonnegative(),
    onHandValueCents: z.number().int().nonnegative(),
    activeLotCount: z.number().int().nonnegative(),
    zeroCostLotCount: z.number().int().nonnegative().optional(),
    zeroCostBasePieces: z.number().int().nonnegative().optional(),
    basePieceQuoteMills: z.number().int().nonnegative().nullable(),
    basePieceLandedAddMills: z.number().int().nonnegative().nullable(),
    basePieceTotalMills: z.number().int().nonnegative().nullable(),
    sold30dBasePieces: z.number().int().nonnegative(),
    sold30dNetRevenueCents: z.number().int().nonnegative(),
    sold30dCogsCents: z.number().int().safe(),
    variants: z.array(unitEconomicsVariantRowSchema),
    lots: z.array(unitEconomicsLotRowSchema),
  })
  .strict();
export type UnitEconomicsProductRow = z.infer<typeof unitEconomicsProductRowSchema>;

export const unitEconomicsSummarySchema = z
  .object({
    totalProducts: z.number().int().nonnegative(),
    costedProducts: z.number().int().nonnegative(),
    uncostedProducts: z.number().int().nonnegative(),
    totalOnHandValueCents: z.number().int().nonnegative(),
    totalOnHandBasePieces: z.number().int().nonnegative(),
    landedPendingLots: z.number().int().nonnegative(),
    landedPendingValueCents: z.number().int().nonnegative(),
  })
  .strict();
export type UnitEconomicsSummary = z.infer<typeof unitEconomicsSummarySchema>;

export const unitEconomicsReportSchema = z
  .object({
    plans: z.array(unitEconomicsPlanSchema),
    summary: unitEconomicsSummarySchema,
    products: z.array(unitEconomicsProductRowSchema),
  })
  .strict();
export type UnitEconomicsReport = z.infer<typeof unitEconomicsReportSchema>;

export function parseUnitEconomicsReport(value: unknown): UnitEconomicsReport {
  const result = unitEconomicsReportSchema.safeParse(value);
  if (!result.success) {
    throw new CostReportResponseError(
      "unit-margins",
      result.error.issues.map((issue) => issue.path.join(".")),
    );
  }
  return result.data;
}
