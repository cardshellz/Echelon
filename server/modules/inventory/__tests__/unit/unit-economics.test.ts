import { describe, expect, it } from "vitest";
import {
  applyBpsDiscountToCents,
  classifyVariantUomBucket,
  computeVariantPriceMargin,
  normalizeShopifyNumericId,
  parseDecimalDollarsToCents,
  parsePercentToBps,
  resolveMemberTierPrice,
} from "../../domain/unit-economics";
import { buildUnitEconomicsReportFromSnapshot } from "../../application/unit-economics.service";
import type { UnitEconomicsSnapshot } from "../../infrastructure/unit-economics.repository";
import { parseUnitEconomicsReport } from "@shared/inventory/unit-economics-report";

describe("unit-economics domain math & tier pricing", () => {
  it("parses decimal dollars and percentage strings into exact integer cents and bps", () => {
    expect(parseDecimalDollarsToCents("2.99")).toBe(299);
    expect(parseDecimalDollarsToCents("0.0050")).toBe(1);
    expect(parseDecimalDollarsToCents("0.0049")).toBe(0);
    expect(parseDecimalDollarsToCents("invalid")).toBeNull();

    expect(parsePercentToBps("10")).toBe(1000);
    expect(parsePercentToBps("15.5")).toBe(1550);
    expect(parsePercentToBps("22.25")).toBe(2225);
    expect(parsePercentToBps("105")).toBeNull();
  });

  it("normalizes Shopify numeric IDs from both GID and bare numeric formats", () => {
    expect(
      normalizeShopifyNumericId("gid://shopify/ProductVariant/4499112233", "ProductVariant"),
    ).toBe("4499112233");
    expect(normalizeShopifyNumericId("4499112233", "ProductVariant")).toBe("4499112233");
    expect(normalizeShopifyNumericId("", "ProductVariant")).toBeNull();
  });

  it("applies half-up basis-point discounts and resolves overrides & collection exclusions", () => {
    expect(applyBpsDiscountToCents(299, 1000)).toBe(269); // $2.99 - 10% ($0.30) = $2.69
    expect(applyBpsDiscountToCents(299, 1500)).toBe(254); // $2.99 - 15% ($0.45) = $2.54
    expect(applyBpsDiscountToCents(299, 2000)).toBe(239); // $2.99 - 20% ($0.60) = $2.39

    // Collection exclusion keeps retail price with 0 bps discount
    expect(
      resolveMemberTierPrice({
        retailPriceCents: 299,
        defaultPlanDiscountBps: 2000,
        isExcludedCollection: true,
        override: null,
      }),
    ).toEqual({
      priceCents: 299,
      discountBps: 0,
      source: "excluded",
    });

    // Fixed-price variant override wins over default plan discount
    expect(
      resolveMemberTierPrice({
        retailPriceCents: 299,
        defaultPlanDiscountBps: 2000,
        isExcludedCollection: false,
        override: { overrideType: "fixed_price", fixedPrice: "1.99", discountPercent: null },
      }),
    ).toEqual({
      priceCents: 199,
      discountBps: 3344,
      source: "variant_fixed_price",
    });

    // Variant percent override wins over default plan discount
    expect(
      resolveMemberTierPrice({
        retailPriceCents: 1000,
        defaultPlanDiscountBps: 1000,
        isExcludedCollection: false,
        override: { overrideType: "flat_percent", fixedPrice: null, discountPercent: "25" },
      }),
    ).toEqual({
      priceCents: 750,
      discountBps: 2500,
      source: "variant_percent",
    });
  });

  it("computes exact 4-decimal subcent landed COGS vs pack/case/piece margins across membership tiers", () => {
    // 100ct Pack: Retail $2.99 (299 cents = 29,900 mills), Landed COGS $0.3800 (3,800 mills)
    const packRetail = computeVariantPriceMargin({
      priceCents: 299,
      totalLandedCostMills: 3_800,
      unitsPerVariant: 100,
      discountBps: 0,
      source: "catalog",
    });
    expect(packRetail).toEqual({
      priceCents: 299,
      profitMills: 26_100, // +$2.6100
      marginBps: 8729, // 87.29% -> 87.3%
      perPiecePriceMills: 299, // $0.0299 / sleeve
      discountBps: 0,
      source: "catalog",
    });

    expect(
      classifyVariantUomBucket({
        unitsPerVariant: 100,
        uomType: null,
        hierarchyLevel: 1,
        sortedProductUpvs: [100, 1000, 10_000],
      }),
    ).toBe("pack");
    expect(
      classifyVariantUomBucket({
        unitsPerVariant: 1000,
        uomType: null,
        hierarchyLevel: 2,
        sortedProductUpvs: [100, 1000, 10_000],
      }),
    ).toBe("box");
    expect(
      classifyVariantUomBucket({
        unitsPerVariant: 10_000,
        uomType: null,
        hierarchyLevel: 3,
        sortedProductUpvs: [100, 1000, 10_000],
      }),
    ).toBe("case");
  });

  it("builds a validated UnitEconomicsReport from multi-pack FIFO lots, Shellz Club plans, and 30d sales", () => {
    const snapshot: UnitEconomicsSnapshot = {
      variants: [
        {
          variantId: 101,
          productId: 10,
          baseSku: "SLV-STD",
          productName: "Penny Sleeves",
          category: "Supplies",
          shopifyProductId: "gid://shopify/Product/8001",
          sku: "SLV-STD-P100",
          variantName: "100ct Pack",
          uomType: "pack",
          hierarchyLevel: 1,
          unitsPerVariant: 100,
          shopifyVariantId: "gid://shopify/ProductVariant/9001",
          catalogPriceCents: 299,
          avgCostMills: null,
          lastCostMills: null,
          standardCostMills: null,
        },
        {
          variantId: 102,
          productId: 10,
          baseSku: "SLV-STD",
          productName: "Penny Sleeves",
          category: "Supplies",
          shopifyProductId: "gid://shopify/Product/8001",
          sku: "SLV-STD-C10000",
          variantName: "Master Case (100 Packs)",
          uomType: "case",
          hierarchyLevel: 2,
          unitsPerVariant: 10_000,
          shopifyVariantId: "gid://shopify/ProductVariant/9002",
          catalogPriceCents: null,
          avgCostMills: null,
          lastCostMills: null,
          standardCostMills: null,
        },
      ],
      lots: [
        {
          lotId: 501,
          lotNumber: "LOT-SLV-01",
          productId: 10,
          variantId: 102,
          variantSku: "SLV-STD-C10000",
          unitsPerVariant: 10_000,
          qtyOnHand: 5, // 5 cases = 50,000 base pieces
          qtyReceived: 10,
          receivedAt: "2026-11-15T12:00:00.000Z",
          poUnitCostMills: 290_000, // $29.00 quote per case = $0.0029 / pc (29 mills)
          landedCostMills: 90_000, // $9.00 freight+duty per case = $0.0009 / pc (9 mills)
          totalUnitCostMills: 380_000, // $38.00 landed per case = $0.0038 / pc (38 mills)
          costProvisional: true,
          costSource: "po_landed",
          purchaseOrderId: 77,
          poNumber: "PO-2026-077",
          inboundShipmentId: 42,
          shipmentNumber: "SHP-2026-042",
        },
      ],
      shopifyPricesByNumericVariantId: new Map([["9002", 5999]]), // $59.99 case fallback from Shopify
      plans: [
        {
          planId: "core",
          name: ".core",
          defaultDiscountBps: 1000,
          primaryColor: "#2563eb",
          includesDropship: false,
          priorityModifier: 1,
        },
        {
          planId: "hobby",
          name: ".hobby",
          defaultDiscountBps: 1500,
          primaryColor: "#7c3aed",
          includesDropship: false,
          priorityModifier: 2,
        },
        {
          planId: "club",
          name: ".club",
          defaultDiscountBps: 2000,
          primaryColor: "#059669",
          includesDropship: true,
          priorityModifier: 3,
        },
      ],
      overrides: [
        {
          planId: "club",
          shopifyVariantId: "9002",
          overrideType: "fixed_price",
          fixedPrice: "42.00", // Low-margin case override ($42.00 vs $38.00 landed COGS = 9.5% margin!)
          discountPercent: null,
        },
      ],
      excludedCollectionsByPlan: new Map(),
      collectionsByNumericProductId: new Map(),
      sold30dByVariantId: new Map([
        [
          101,
          {
            variantId: 101,
            unitsSold: 200,
            netRevenueCents: 51_000, // $510.00 ($2.55 avg realized)
            recordedCogsCents: 7_600, // $76.00 ($0.38 * 200)
          },
        ],
      ]),
    };

    const report = buildUnitEconomicsReportFromSnapshot(snapshot);
    expect(parseUnitEconomicsReport(report)).toEqual(report);

    expect(report.summary).toEqual({
      totalProducts: 1,
      costedProducts: 1,
      uncostedProducts: 0,
      totalOnHandValueCents: 19_000, // 5 cases * $38.00 = $190.00
      totalOnHandBasePieces: 50_000,
      landedPendingLots: 1,
      landedPendingValueCents: 19_000,
    });

    const prod = report.products[0];
    expect(prod.basePieceQuoteMills).toBe(29); // $0.0029
    expect(prod.basePieceLandedAddMills).toBe(9); // $0.0009
    expect(prod.basePieceTotalMills).toBe(38); // $0.0038

    // 100ct Pack: Landed COGS = 3,800 mills ($0.38)
    const pack = prod.variants[0];
    expect(pack.totalLandedCostMills).toBe(3_800);
    expect(pack.retail.priceCents).toBe(299);
    expect(pack.tierPrices.core.priceCents).toBe(269);
    expect(pack.tierPrices.hobby.priceCents).toBe(254);
    expect(pack.tierPrices.club.priceCents).toBe(239);
    expect(pack.blended30d?.avgRealizedUnitPriceCents).toBe(255);
    expect(pack.blended30d?.realizedMarginBps).toBe(8510); // ($510 - $76) / $510 = 85.10%

    // 10,000ct Case: Landed COGS = 380,000 mills ($38.00), Shopify Retail $59.99, .club Fixed $42.00
    const masterCase = prod.variants[1];
    expect(masterCase.totalLandedCostMills).toBe(380_000);
    expect(masterCase.retail.priceCents).toBe(5999);
    expect(masterCase.retail.source).toBe("shopify");
    expect(masterCase.tierPrices.club.priceCents).toBe(4200);
    expect(masterCase.tierPrices.club.source).toBe("variant_fixed_price");
    expect(masterCase.tierPrices.club.profitMills).toBe(40_000); // +$4.0000
    expect(masterCase.tierPrices.club.marginBps).toBe(952); // 9.52% (< 25% margin floor!)

    // Source PO & Inbound Shipment links preserved on FIFO lot
    expect(prod.lots[0].purchaseOrderId).toBe(77);
    expect(prod.lots[0].poNumber).toBe("PO-2026-077");
    expect(prod.lots[0].inboundShipmentId).toBe(42);
    expect(prod.lots[0].shipmentNumber).toBe("SHP-2026-042");
  });
});
