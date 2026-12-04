import Decimal from "decimal.js";
import {
  classifyMarginGuardrailStatus,
  THIN_GROSS_MARGIN_BPS,
  type GuardrailAppliedRule,
  type GuardrailStatus,
  type GuardrailVariantRow,
} from "@shared/channels/channel-price-guardrails";
import type { UnitEconomicsPlan } from "@shared/inventory/unit-economics-report";

const Money = Decimal.clone({ precision: 60, rounding: Decimal.ROUND_HALF_UP });

export interface ParsedDollarCents {
  valid: boolean;
  cents: number;
  error: string | null;
}

export function parseDollarInputToCents(raw: string): ParsedDollarCents {
  const cleaned = raw.replace(/[$,\s]/g, "").trim();
  if (!cleaned) {
    return { valid: false, cents: 0, error: "Enter a dollar price (e.g. 14.99)." };
  }
  if (!/^\d{1,9}(?:\.\d{1,2})?$/.test(cleaned)) {
    return {
      valid: false,
      cents: 0,
      error: "Use a nonnegative dollar amount with up to 2 decimal places.",
    };
  }
  const centsDec = new Money(cleaned).times(100);
  if (!centsDec.isInteger() || centsDec.gt(Number.MAX_SAFE_INTEGER)) {
    return { valid: false, cents: 0, error: "Amount is outside the supported range." };
  }
  return { valid: true, cents: centsDec.toNumber(), error: null };
}

export function formatCentsForInput(cents: number | null | undefined): string {
  if (cents === null || cents === undefined) return "";
  return new Money(cents).div(100).toFixed(2);
}

export function formatMarginBps(bps: number | null | undefined): string {
  if (bps === null || bps === undefined) return "—";
  return `${new Money(bps).div(100).toFixed(1)}%`;
}

export function formatSignedProfitMills(mills: number | null | undefined): string {
  if (mills === null || mills === undefined) return "—";
  const dec = new Money(mills).div(10_000).toDecimalPlaces(2);
  const absText = dec
    .abs()
    .toFixed(2)
    .replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  if (dec.isNegative() && !dec.isZero()) return `-$${absText}`;
  if (dec.isPositive() && !dec.isZero()) return `+$${absText}`;
  return `$${absText}`;
}

export function previewGuardrailForDraftCents(input: {
  priceCents: number | null;
  totalLandedCostMills: number | null;
}): {
  profitMills: number | null;
  marginBps: number | null;
  status: GuardrailStatus;
} {
  const { priceCents, totalLandedCostMills } = input;
  if (priceCents === null) {
    return { profitMills: null, marginBps: null, status: "missing_price" };
  }
  if (totalLandedCostMills === null) {
    return { profitMills: null, marginBps: null, status: "missing_cost" };
  }
  const priceMills = new Money(priceCents).times(100);
  const profitDec = priceMills.minus(totalLandedCostMills);
  const profitMills = profitDec.toNumber();
  const marginBps = priceMills.gt(0)
    ? profitDec.times(10_000).div(priceMills).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toNumber()
    : null;
  const status = classifyMarginGuardrailStatus({
    priceCents,
    totalLandedCostMills,
    profitMills,
    marginBps,
    thinMarginThresholdBps: THIN_GROSS_MARGIN_BPS,
  });
  return { profitMills, marginBps, status };
}

export function formatAppliedRuleBadge(rule: GuardrailAppliedRule | null): string {
  if (!rule) return "Retail Base";
  const scopePrefix =
    rule.scope === "channel"
      ? "Ch"
      : rule.scope === "category"
        ? "Cat"
        : rule.scope === "product"
          ? "Prod"
          : "SKU";
  if (rule.ruleType === "percentage") {
    return `${scopePrefix} +${Number(rule.value)}%`;
  }
  if (rule.ruleType === "fixed") {
    return `${scopePrefix} +$${rule.value}`;
  }
  return `${scopePrefix} $${rule.value}`;
}

export interface ClubTierFloorSummary {
  hasAnyTier: boolean;
  lowestPriceCents: number | null;
  highestPriceCents: number | null;
  lowestTierName: string | null;
  lowestProfitMills: number | null;
  lowestMarginBps: number | null;
  worstStatus: GuardrailStatus;
  belowCostTierCount: number;
}

export function summarizeVariantClubTiers(
  variant: GuardrailVariantRow,
  plans: readonly UnitEconomicsPlan[],
): ClubTierFloorSummary {
  let lowestPriceCents: number | null = null;
  let highestPriceCents: number | null = null;
  let lowestTierName: string | null = null;
  let lowestProfitMills: number | null = null;
  let lowestMarginBps: number | null = null;
  let worstStatus: GuardrailStatus = "healthy";
  let belowCostTierCount = 0;

  const rank: Record<GuardrailStatus, number> = {
    below_cost: 6,
    resolution_error: 5,
    thin_margin: 4,
    missing_cost: 3,
    missing_price: 2,
    healthy: 1,
    excluded: 0,
  };

  for (const plan of plans) {
    const cell = variant.clubTiers[plan.planId];
    if (!cell || cell.source === "excluded" || cell.priceCents === null) continue;
    if (rank[cell.guardrailStatus] > rank[worstStatus]) {
      worstStatus = cell.guardrailStatus;
    }
    if (cell.guardrailStatus === "below_cost") {
      belowCostTierCount += 1;
    }
    if (lowestPriceCents === null || cell.priceCents < lowestPriceCents) {
      lowestPriceCents = cell.priceCents;
      lowestTierName = plan.name;
      lowestProfitMills = cell.profitMills;
      lowestMarginBps = cell.marginBps;
    }
    if (highestPriceCents === null || cell.priceCents > highestPriceCents) {
      highestPriceCents = cell.priceCents;
    }
  }

  return {
    hasAnyTier: lowestPriceCents !== null,
    lowestPriceCents,
    highestPriceCents,
    lowestTierName,
    lowestProfitMills,
    lowestMarginBps,
    worstStatus: lowestPriceCents === null ? "excluded" : worstStatus,
    belowCostTierCount,
  };
}
