import {
  parseDecimalCents,
  parseRoundedDecimalCents,
  readIntegerCents,
  readIntegerMills,
} from "@shared/money-read";
import type {
  VariantPriceMargin,
  VariantUomBucket,
} from "@shared/inventory/unit-economics-report";

const MAX_SAFE_BIG = BigInt(Number.MAX_SAFE_INTEGER);
const TEN_THOUSAND = BigInt(10_000);

export function parseDecimalDollarsToCents(raw: unknown): number | null {
  if (raw == null) return null;
  const text = String(raw).trim();
  if (!/^\d{1,14}(?:\.\d{1,4})?$/.test(text)) return null;
  try {
    return parseRoundedDecimalCents(text, "decimal_dollars_to_cents");
  } catch {
    return null;
  }
}

export function parsePercentToBps(raw: unknown): number | null {
  if (raw == null) return null;
  const text = String(raw).trim();
  if (!/^\d{1,3}(?:\.\d{1,2})?$/.test(text)) return null;
  try {
    const bps = parseDecimalCents(text, "percent_to_bps");
    if (bps < 0 || bps > 10_000) return null;
    return bps;
  } catch {
    return null;
  }
}

export function normalizeShopifyNumericId(
  raw: unknown,
  kind: "Product" | "ProductVariant" | "Collection",
): string | null {
  if (raw == null) return null;
  const text = String(raw).trim();
  if (!text) return null;
  const stripped = text.startsWith(`gid://shopify/${kind}/`)
    ? text.slice(`gid://shopify/${kind}/`.length)
    : text;
  return /^[1-9]\d{0,29}$/.test(stripped) ? stripped : null;
}

export function applyBpsDiscountToCents(retailCents: number, discountBps: number): number {
  if (discountBps <= 0) return retailCents;
  if (discountBps >= 10_000) return 0;
  const discount =
    (BigInt(retailCents) * BigInt(discountBps) + BigInt(5_000)) / TEN_THOUSAND;
  const net = BigInt(retailCents) - discount;
  return readIntegerCents(net < BigInt(0) ? BigInt(0) : net, "discounted_price_cents", true);
}

export function roundHalfUpBigIntDivision(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= BigInt(0)) return BigInt(0);
  if (numerator >= BigInt(0)) {
    return (numerator * BigInt(2) + denominator) / (denominator * BigInt(2));
  }
  const absNum = -numerator;
  return -((absNum * BigInt(2) + denominator) / (denominator * BigInt(2)));
}

export function computeRatioBps(numerator: bigint, denominator: bigint): number | null {
  if (denominator <= BigInt(0)) return null;
  const bpsBig = roundHalfUpBigIntDivision(numerator * TEN_THOUSAND, denominator);
  if (bpsBig < -MAX_SAFE_BIG || bpsBig > MAX_SAFE_BIG) return null;
  return Number(bpsBig);
}

export function classifyVariantUomBucket(input: {
  unitsPerVariant: number;
  uomType: string | null;
  hierarchyLevel: number;
  sortedProductUpvs: readonly number[];
}): VariantUomBucket {
  if (input.unitsPerVariant === 1) return "piece";
  const uom = (input.uomType ?? "").trim().toLowerCase();
  if (uom === "each" || uom === "piece" || uom === "single") return "piece";
  if (uom === "case" || uom === "carton" || uom === "master_case" || uom === "pallet") {
    return "case";
  }
  if (uom === "box" || uom === "inner" || uom === "display") {
    return "box";
  }
  if (uom === "pack" || uom === "bag" || uom === "bundle") {
    return "pack";
  }

  const nonPieceUpvs = input.sortedProductUpvs.filter((u) => u > 1);
  if (nonPieceUpvs.length <= 1) {
    return input.unitsPerVariant >= 500 ? "case" : "pack";
  }
  const maxUpv = nonPieceUpvs[nonPieceUpvs.length - 1];
  const minPackUpv = nonPieceUpvs[0];
  if (input.unitsPerVariant === maxUpv) return "case";
  if (input.unitsPerVariant === minPackUpv) return "pack";
  return "box";
}

export function computeVariantPriceMargin(input: {
  priceCents: number | null;
  totalLandedCostMills: number | null;
  unitsPerVariant: number;
  discountBps: number | null;
  source: VariantPriceMargin["source"];
}): VariantPriceMargin {
  const { priceCents, totalLandedCostMills, unitsPerVariant, discountBps, source } = input;
  if (priceCents === null) {
    return {
      priceCents: null,
      profitMills: null,
      marginBps: null,
      perPiecePriceMills: null,
      discountBps: null,
      source: "missing",
    };
  }

  const priceMillsBig = BigInt(priceCents) * BigInt(100);
  const perPieceMillsBig = roundHalfUpBigIntDivision(
    priceMillsBig,
    BigInt(Math.max(1, unitsPerVariant)),
  );
  const perPiecePriceMills = readIntegerMills(perPieceMillsBig, "per_piece_price_mills", true);

  if (totalLandedCostMills === null) {
    return {
      priceCents,
      profitMills: null,
      marginBps: null,
      perPiecePriceMills,
      discountBps,
      source,
    };
  }

  const profitMillsBig = priceMillsBig - BigInt(totalLandedCostMills);
  const profitMills = readIntegerMills(profitMillsBig, "variant_profit_mills", true);
  const marginBps = computeRatioBps(profitMillsBig, priceMillsBig);

  return {
    priceCents,
    profitMills,
    marginBps,
    perPiecePriceMills,
    discountBps,
    source,
  };
}

export interface TierOverrideCandidate {
  overrideType: string | null;
  fixedPrice: string | number | null;
  discountPercent: string | number | null;
}

export function resolveMemberTierPrice(input: {
  retailPriceCents: number | null;
  defaultPlanDiscountBps: number;
  isExcludedCollection: boolean;
  override: TierOverrideCandidate | null;
}): {
  priceCents: number | null;
  discountBps: number | null;
  source: VariantPriceMargin["source"];
} {
  const { retailPriceCents, defaultPlanDiscountBps, isExcludedCollection, override } = input;

  if (isExcludedCollection) {
    return {
      priceCents: retailPriceCents,
      discountBps: retailPriceCents === null ? null : 0,
      source: retailPriceCents === null ? "missing" : "excluded",
    };
  }

  if (override) {
    const kind = (override.overrideType ?? "").trim().toLowerCase();
    if (kind === "fixed_price") {
      const fixedCents = parseDecimalDollarsToCents(override.fixedPrice);
      if (fixedCents !== null) {
        const impliedBps =
          retailPriceCents !== null && retailPriceCents > 0 && fixedCents <= retailPriceCents
            ? computeRatioBps(BigInt(retailPriceCents - fixedCents), BigInt(retailPriceCents))
            : null;
        return {
          priceCents: fixedCents,
          discountBps: impliedBps,
          source: "variant_fixed_price",
        };
      }
    } else if (kind === "exclude") {
      return {
        priceCents: retailPriceCents,
        discountBps: retailPriceCents === null ? null : 0,
        source: retailPriceCents === null ? "missing" : "excluded",
      };
    } else if (kind === "flat_percent") {
      const bps = parsePercentToBps(override.discountPercent);
      if (bps !== null && retailPriceCents !== null) {
        return {
          priceCents: applyBpsDiscountToCents(retailPriceCents, bps),
          discountBps: bps,
          source: "variant_percent",
        };
      }
    }
  }

  if (retailPriceCents === null) {
    return { priceCents: null, discountBps: null, source: "missing" };
  }

  if (defaultPlanDiscountBps > 0) {
    return {
      priceCents: applyBpsDiscountToCents(retailPriceCents, defaultPlanDiscountBps),
      discountBps: defaultPlanDiscountBps,
      source: "plan_percent",
    };
  }

  return {
    priceCents: retailPriceCents,
    discountBps: 0,
    source: "retail",
  };
}
