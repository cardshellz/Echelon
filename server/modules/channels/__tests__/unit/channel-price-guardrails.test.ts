import { describe, expect, it, vi } from "vitest";
import { parseChannelPriceGuardrailsReport } from "@shared/channels/channel-price-guardrails";
import type { UnitEconomicsReport } from "@shared/inventory/unit-economics-report";
import {
  buildChannelPriceGuardrailsReport,
  ChannelPriceGuardrailsService,
} from "../../application/channel-price-guardrails.service";
import type { ChannelPricingGuardrailsSnapshot } from "../../infrastructure/channel-price-guardrails.repository";
import {
  parseDollarInputToCents,
  previewGuardrailForDraftCents,
  summarizeVariantClubTiers,
} from "../../../../../client/src/features/channel-pricing/channel-price-guardrails-display";

function makeUnitEconomicsFixture(): UnitEconomicsReport {
  return {
    plans: [
      {
        planId: "plan-hobby",
        name: ".hobby",
        internalName: "Hobby",
        defaultDiscountBps: 1500,
        primaryColor: "#2563eb",
        includesDropship: false,
      },
      {
        planId: "plan-ops",
        name: ".ops",
        internalName: "Ops Wholesale",
        defaultDiscountBps: 3000,
        primaryColor: "#059669",
        includesDropship: true,
      },
    ],
    summary: {
      totalProducts: 1,
      costedProducts: 1,
      uncostedProducts: 0,
      totalOnHandValueCents: 82_100,
      totalOnHandBasePieces: 10_000,
      landedPendingLots: 0,
      landedPendingValueCents: 0,
    },
    products: [
      {
        productId: 10,
        baseSku: "SHLZ-TOP-35PT-BLU",
        productName: "35PT Blue Hint Toploaders",
        category: "Toploaders",
        costBasisSource: "active_fifo_lots",
        costSourceKind: "po_landed",
        latestPoId: 88,
        latestPoNumber: "PO-2026-088",
        latestShipmentId: 12,
        latestShipmentNumber: "SHP-12",
        hasLandedPending: false,
        onHandBasePieces: 10_000,
        onHandValueCents: 82_100,
        activeLotCount: 1,
        zeroCostLotCount: 0,
        zeroCostBasePieces: 0,
        basePieceQuoteMills: 720,
        basePieceLandedAddMills: 101,
        basePieceTotalMills: 821,
        sold30dBasePieces: 0,
        sold30dNetRevenueCents: 0,
        sold30dCogsCents: 0,
        lots: [],
        variants: [
          {
            variantId: 101,
            sku: "SHLZ-TOP-35PT-BLU-P25",
            name: "25ct Pack",
            uomType: "pack",
            uomBucket: "pack",
            hierarchyLevel: 1,
            unitsPerVariant: 25,
            onHandVariantUnits: 0,
            quoteCostMills: 18_000,
            landedAddCostMills: 2_525,
            totalLandedCostMills: 20_525, // $2.0525
            retail: {
              priceCents: 399, // $3.99
              profitMills: 19_375,
              marginBps: 4_856,
              perPiecePriceMills: 1_596,
              discountBps: 0,
              source: "shopify",
            },
            tierPrices: {
              "plan-hobby": {
                priceCents: 339,
                profitMills: 13_375,
                marginBps: 3_945,
                perPiecePriceMills: 1_356,
                discountBps: 1500,
                source: "plan_percent",
              },
              "plan-ops": {
                priceCents: 279,
                profitMills: 7_375,
                marginBps: 2_643,
                perPiecePriceMills: 1_116,
                discountBps: 3000,
                source: "plan_percent",
              },
            },
            blended30d: null,
          },
          {
            variantId: 102,
            sku: "SHLZ-TOP-35PT-BLU-C1000",
            name: "1000ct Case",
            uomType: "case",
            uomBucket: "case",
            hierarchyLevel: 2,
            unitsPerVariant: 1000,
            onHandVariantUnits: 10,
            quoteCostMills: 720_000,
            landedAddCostMills: 101_000,
            totalLandedCostMills: 821_000, // $82.10
            retail: {
              priceCents: 10999, // $109.99
              profitMills: 278_900,
              marginBps: 2_536,
              perPiecePriceMills: 1_100,
              discountBps: 0,
              source: "shopify",
            },
            tierPrices: {
              "plan-hobby": {
                priceCents: 9349, // $93.49 -> thin margin (12.2%)
                profitMills: 113_900,
                marginBps: 1_218,
                perPiecePriceMills: 935,
                discountBps: 1500,
                source: "plan_percent",
              },
              "plan-ops": {
                priceCents: 7699, // $76.99 -> BELOW LANDED COST ($82.10)!
                profitMills: -51_100,
                marginBps: -664,
                perPiecePriceMills: 770,
                discountBps: 3000,
                source: "plan_percent",
              },
            },
            blended30d: null,
          },
        ],
      },
    ],
  };
}

function makePricingSnapshotFixture(): ChannelPricingGuardrailsSnapshot {
  return {
    channels: [
      {
        channelId: 36,
        name: "Shopify Store",
        type: "internal",
        provider: "shopify",
        status: "active",
        priority: 100,
      },
      {
        channelId: 67,
        name: "eBay",
        type: "internal",
        provider: "ebay",
        status: "active",
        priority: 80,
      },
      {
        channelId: 68,
        name: "Walmart",
        type: "internal",
        provider: "walmart",
        status: "active",
        priority: 70,
      },
      {
        channelId: 99,
        name: "Partner Dropship",
        type: "partner",
        provider: "shopify",
        status: "active",
        priority: 10,
      },
    ],
    catalogMeta: [
      {
        variantId: 101,
        productId: 10,
        productType: "toploaders",
        shopifyProductId: "8001",
        shopifyVariantId: "9001",
        sku: "SHLZ-TOP-35PT-BLU-P25",
        catalogPriceCentsRaw: 399,
      },
      {
        variantId: 102,
        productId: 10,
        productType: "toploaders",
        shopifyProductId: "8001",
        shopifyVariantId: "9002",
        sku: "SHLZ-TOP-35PT-BLU-C1000",
        catalogPriceCentsRaw: 10999,
      },
    ],
    shopifyVariants: [
      { id: "9001", sku: "SHLZ-TOP-35PT-BLU-P25", priceRaw: "3.99" },
      { id: "9002", sku: "SHLZ-TOP-35PT-BLU-C1000", priceRaw: "109.99" },
    ],
    explicitPrices: [
      {
        channelId: 68,
        variantId: 102,
        priceRaw: "11999",
        compareAtPriceRaw: null,
        currency: "USD",
      },
    ],
    pricingRules: [
      {
        id: 1,
        channelId: 67,
        scope: "channel",
        scopeId: null,
        ruleType: "percentage",
        value: "15.00",
      },
    ],
  };
}

describe("Channel Price Book & Cost Guardrails", () => {
  it("resolves read-only Shopify & Club guardrails alongside Echelon-owned eBay/Walmart rules and pins", () => {
    const report = buildChannelPriceGuardrailsReport({
      unitEconomics: makeUnitEconomicsFixture(),
      pricingSnapshot: makePricingSnapshotFixture(),
    });

    expect(parseChannelPriceGuardrailsReport(report)).toEqual(report);

    // Only internal non-Shopify marketplaces appear as editable channel columns;
    // Shopify Retail & Shellz Club have dedicated read-only columns.
    expect(report.channels.map((c) => c.name)).toEqual(["eBay", "Walmart"]);
    expect(report.channels.every((c) => c.ownershipMode === "echelon_owned" && c.editable)).toBe(
      true,
    );

    // Summary flags the Case variant where .ops (-30%) drops price ($76.99) below landed cost ($82.10)
    expect(report.summary.belowCostVariants).toBe(1);
    expect(report.summary.clubBelowCostVariants).toBe(1);
    expect(report.summary.marketplaceBelowCostVariants).toBe(0);
    expect(report.summary.explicitChannelPinCount).toBe(1);

    const caseVar = report.products[0].variants.find((v) => v.variantId === 102)!;
    expect(caseVar.worstGuardrailStatus).toBe("below_cost");
    expect(caseVar.clubTiers["plan-ops"].guardrailStatus).toBe("below_cost");

    // eBay applies +15% channel rule to $109.99 -> $126.49 (12649 cents)
    const ebayCell = caseVar.channels["67"];
    expect(ebayCell.priceCents).toBe(12649);
    expect(ebayCell.source).toBe("retail_cache");
    expect(ebayCell.appliedRule?.ruleType).toBe("percentage");
    expect(ebayCell.guardrailStatus).toBe("healthy");

    // Walmart uses explicit pinned price $119.99 (11999 cents)
    const walmartCell = caseVar.channels["68"];
    expect(walmartCell.priceCents).toBe(11999);
    expect(walmartCell.source).toBe("channel_pricing");
    expect(walmartCell.expectedPrice).toEqual({
      price: "11999",
      compareAtPrice: null,
      currency: "USD",
    });

    const clubSummary = summarizeVariantClubTiers(caseVar, report.plans);
    expect(clubSummary.lowestTierName).toBe(".ops");
    expect(clubSummary.lowestPriceCents).toBe(7699);
    expect(clubSummary.worstStatus).toBe("below_cost");
  });

  it("blocks writes to Shopify external-pull channels and enforces the below-landed-cost circuit breaker", async () => {
    const savePrice = vi.fn().mockResolvedValue({
      price: {
        id: 55,
        channelId: 67,
        productVariantId: 102,
        price: 7999,
        compareAtPrice: null,
        cost: null,
        currency: "USD",
      },
      created: true,
    });
    const deletePrice = vi.fn().mockResolvedValue(true);

    const service = new ChannelPriceGuardrailsService({
      database: {},
      pricingService: {
        savePrice,
        deletePrice,
        listRules: vi.fn(),
        saveRule: vi.fn(),
        deleteRule: vi.fn(),
      } as any,
      loadUnitEconomics: async () => makeUnitEconomicsFixture(),
      loadChannelSnapshot: async () => makePricingSnapshotFixture(),
      loadChannelById: async (channelId) =>
        makePricingSnapshotFixture().channels.find((c) => c.channelId === channelId) ?? null,
    });

    // 1. Shopify is owned by Shopify Admin (external_pull) -> write rejected with 409
    await expect(
      service.saveVariantChannelPrice(36, 102, { priceCents: 11500 }, "user-1"),
    ).rejects.toMatchObject({
      code: "CHANNEL_PRICE_EXTERNAL_OWNER",
      status: 409,
    });
    expect(savePrice).not.toHaveBeenCalled();

    // 2. eBay price $79.99 is below Case landed cost ($82.10 / 821,000 mills) -> circuit breaker trips!
    await expect(
      service.saveVariantChannelPrice(67, 102, { priceCents: 7999 }, "user-1"),
    ).rejects.toMatchObject({
      code: "CHANNEL_PRICE_BELOW_LANDED_COST",
      status: 409,
      context: {
        channelId: 67,
        variantId: 102,
        priceCents: 7999,
        landedCostMills: 821_000,
      },
    });
    expect(savePrice).not.toHaveBeenCalled();

    // 3. Explicit below-cost confirmation with a non-empty audit reason unlocks ChannelPricingService.savePrice
    await service.saveVariantChannelPrice(
      67,
      102,
      {
        priceCents: 7999,
        allowBelowLandedCost: true,
        belowCostReason: "Damaged box clearance",
      },
      "user-1",
    );
    expect(savePrice).toHaveBeenCalledTimes(1);
    expect(savePrice).toHaveBeenCalledWith(
      67,
      102,
      { price: 7999, compareAtPrice: undefined, currency: undefined },
      "user-1",
      expect.any(Date),
      undefined,
    );

    // 4. Clearing a pin delegates to ChannelPricingService.deletePrice
    await expect(service.clearVariantChannelPrice(67, 102, "user-1")).resolves.toBe(true);
    expect(deletePrice).toHaveBeenCalledWith(67, 102, "user-1", expect.any(Date));
  });

  it("parses dollar inputs with exact Decimal math and previews live margin status", () => {
    expect(parseDollarInputToCents("$129.99")).toEqual({
      valid: true,
      cents: 12999,
      error: null,
    });
    expect(parseDollarInputToCents("12.999").valid).toBe(false);

    const below = previewGuardrailForDraftCents({
      priceCents: 7999,
      totalLandedCostMills: 821_000,
    });
    expect(below.status).toBe("below_cost");
    expect(below.profitMills).toBe(-21_100);

    const thin = previewGuardrailForDraftCents({
      priceCents: 9999,
      totalLandedCostMills: 821_000,
    });
    expect(thin.status).toBe("thin_margin");
  });
});
