import { z } from "zod";
import { CostReportResponseError } from "../inventory/cost-report-read";
import {
  productCostSourceKindSchema,
  unitEconomicsPlanSchema,
  variantPriceMarginSchema,
  variantUomBucketSchema,
} from "../inventory/unit-economics-report";

export const THIN_GROSS_MARGIN_BPS = 2_500;

export const guardrailStatusSchema = z.enum([
  "below_cost",
  "thin_margin",
  "healthy",
  "missing_cost",
  "missing_price",
  "excluded",
  "resolution_error",
]);
export type GuardrailStatus = z.infer<typeof guardrailStatusSchema>;

export const channelOwnershipModeSchema = z.enum(["external_pull", "echelon_owned"]);
export type ChannelOwnershipMode = z.infer<typeof channelOwnershipModeSchema>;

export const guardrailAppliedRuleSchema = z
  .object({
    id: z.number().int().positive(),
    scope: z.enum(["channel", "category", "product", "variant"]),
    scopeId: z.string().nullable(),
    ruleType: z.enum(["percentage", "fixed", "override"]),
    value: z.string(),
  })
  .strict();
export type GuardrailAppliedRule = z.infer<typeof guardrailAppliedRuleSchema>;

export const guardrailExpectedPriceSchema = z
  .object({
    price: z.string(),
    compareAtPrice: z.string().nullable(),
    currency: z.string().regex(/^[A-Z]{3}$/),
  })
  .strict();
export type GuardrailExpectedPrice = z.infer<typeof guardrailExpectedPriceSchema>;

export const guardrailChannelSummarySchema = z
  .object({
    channelId: z.number().int().positive(),
    name: z.string().min(1),
    provider: z.string().min(1),
    status: z.string().min(1),
    ownershipMode: channelOwnershipModeSchema,
    ownerLabel: z.string().min(1),
    editable: z.boolean(),
    defaultRule: guardrailAppliedRuleSchema.nullable(),
  })
  .strict();
export type GuardrailChannelSummary = z.infer<typeof guardrailChannelSummarySchema>;

export const variantChannelPriceCellSchema = z
  .object({
    channelId: z.number().int().positive(),
    editable: z.boolean(),
    priceCents: z.number().int().nonnegative().nullable(),
    basePriceCents: z.number().int().nonnegative().nullable(),
    profitMills: z.number().int().safe().nullable(),
    marginBps: z.number().int().safe().nullable(),
    perPiecePriceMills: z.number().int().nonnegative().nullable(),
    source: z.enum(["channel_pricing", "retail_cache", "catalog_variant", "missing"]),
    appliedRule: guardrailAppliedRuleSchema.nullable(),
    expectedPrice: guardrailExpectedPriceSchema.nullable(),
    guardrailStatus: guardrailStatusSchema,
    resolutionError: z
      .object({
        code: z.string(),
        message: z.string(),
      })
      .strict()
      .nullable(),
  })
  .strict();
export type VariantChannelPriceCell = z.infer<typeof variantChannelPriceCellSchema>;

export const variantTierGuardrailCellSchema = variantPriceMarginSchema
  .extend({
    guardrailStatus: guardrailStatusSchema,
  })
  .strict();
export type VariantTierGuardrailCell = z.infer<typeof variantTierGuardrailCellSchema>;

export const guardrailVariantRowSchema = z
  .object({
    variantId: z.number().int().positive(),
    sku: z.string(),
    name: z.string(),
    uomType: z.string().nullable(),
    uomBucket: variantUomBucketSchema,
    hierarchyLevel: z.number().int().min(1),
    unitsPerVariant: z.number().int().positive(),
    onHandVariantUnits: z.number().int().nonnegative(),
    shopifyVariantId: z.string().nullable(),
    quoteCostMills: z.number().int().nonnegative().nullable(),
    landedAddCostMills: z.number().int().nonnegative().nullable(),
    totalLandedCostMills: z.number().int().nonnegative().nullable(),
    shopifyRetail: variantTierGuardrailCellSchema,
    clubTiers: z.record(z.string(), variantTierGuardrailCellSchema),
    channels: z.record(z.string(), variantChannelPriceCellSchema),
    worstGuardrailStatus: guardrailStatusSchema,
  })
  .strict();
export type GuardrailVariantRow = z.infer<typeof guardrailVariantRowSchema>;

export const guardrailProductRowSchema = z
  .object({
    productId: z.number().int().positive(),
    baseSku: z.string(),
    productName: z.string(),
    category: z.string().nullable(),
    productType: z.string().nullable(),
    shopifyProductId: z.string().nullable(),
    costSourceKind: productCostSourceKindSchema,
    latestPoNumber: z.string().nullable(),
    hasLandedPending: z.boolean(),
    onHandBasePieces: z.number().int().nonnegative(),
    basePieceTotalMills: z.number().int().nonnegative().nullable(),
    worstGuardrailStatus: guardrailStatusSchema,
    belowCostSurfaceCount: z.number().int().nonnegative(),
    thinMarginSurfaceCount: z.number().int().nonnegative(),
    variants: z.array(guardrailVariantRowSchema),
  })
  .strict();
export type GuardrailProductRow = z.infer<typeof guardrailProductRowSchema>;

export const channelPriceGuardrailsSummarySchema = z
  .object({
    thinMarginThresholdBps: z.number().int().nonnegative(),
    totalProducts: z.number().int().nonnegative(),
    totalVariants: z.number().int().nonnegative(),
    belowCostVariants: z.number().int().nonnegative(),
    shopifyBelowCostVariants: z.number().int().nonnegative(),
    clubBelowCostVariants: z.number().int().nonnegative(),
    marketplaceBelowCostVariants: z.number().int().nonnegative(),
    thinMarginVariants: z.number().int().nonnegative(),
    uncostedVariants: z.number().int().nonnegative(),
    explicitChannelPinCount: z.number().int().nonnegative(),
  })
  .strict();
export type ChannelPriceGuardrailsSummary = z.infer<typeof channelPriceGuardrailsSummarySchema>;

export const channelPriceGuardrailsReportSchema = z
  .object({
    channels: z.array(guardrailChannelSummarySchema),
    plans: z.array(unitEconomicsPlanSchema),
    summary: channelPriceGuardrailsSummarySchema,
    products: z.array(guardrailProductRowSchema),
  })
  .strict();
export type ChannelPriceGuardrailsReport = z.infer<typeof channelPriceGuardrailsReportSchema>;

export const saveGuardrailChannelPriceInputSchema = z
  .object({
    priceCents: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    compareAtPriceCents: z
      .number()
      .int()
      .nonnegative()
      .max(Number.MAX_SAFE_INTEGER)
      .nullable()
      .optional(),
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/)
      .optional(),
    expected: guardrailExpectedPriceSchema.nullable().optional(),
    allowBelowLandedCost: z.boolean().optional(),
    belowCostReason: z.string().trim().max(500).nullable().optional(),
  })
  .strict();
export type SaveGuardrailChannelPriceInput = z.infer<typeof saveGuardrailChannelPriceInputSchema>;

export function classifyMarginGuardrailStatus(input: {
  priceCents: number | null;
  totalLandedCostMills: number | null;
  profitMills: number | null;
  marginBps: number | null;
  source?: string | null;
  thinMarginThresholdBps?: number;
}): GuardrailStatus {
  if (input.source === "excluded") return "excluded";
  if (input.priceCents === null) return "missing_price";
  if (input.totalLandedCostMills === null || input.profitMills === null) return "missing_cost";
  if (input.profitMills < 0) return "below_cost";
  const threshold = input.thinMarginThresholdBps ?? THIN_GROSS_MARGIN_BPS;
  if (input.marginBps !== null && input.marginBps < threshold) return "thin_margin";
  return "healthy";
}

export function parseChannelPriceGuardrailsReport(value: unknown): ChannelPriceGuardrailsReport {
  const result = channelPriceGuardrailsReportSchema.safeParse(value);
  if (!result.success) {
    throw new CostReportResponseError(
      "channel-price-guardrails",
      result.error.issues.map((issue) => issue.path.join(".")),
    );
  }
  return result.data;
}
