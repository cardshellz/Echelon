import Papa from "papaparse";
import { describe, expect, it, vi } from "vitest";
import {
  applyBpsDiscountToCents,
  classifyVariantUomBucket,
  computeVariantPriceMargin,
  normalizeShopifyNumericId,
  parseDecimalDollarsToCents,
  parsePercentToBps,
  resolveMemberTierPrice,
} from "../../domain/unit-economics";
import * as unitEconomicsService from "../../application/unit-economics.service";
import { buildUnitEconomicsReportFromSnapshot } from "../../application/unit-economics.service";
import {
  applyLegacyCostRows,
  buildLegacyCostTemplateCsv,
  parseStrictUnitCostDollarsToMills,
} from "../../application/legacy-cost-upload.service";
import type { UnitEconomicsSnapshot } from "../../infrastructure/unit-economics.repository";
import { parseUnitEconomicsReport } from "@shared/inventory/unit-economics-report";
import { buildDeduplicatedTierRows } from "../../../../../client/src/features/inventory/unit-economics-display";

vi.mock("../../../catalog/cross-module-product-mutations.api", () => ({
  updateVariantBackfillCostsInCatalog: vi.fn().mockResolvedValue(undefined),
  syncVariantCostRollupFromLotsInCatalog: vi.fn().mockResolvedValue(undefined),
}));

describe("unit-economics domain math, tier deduplication & legacy spreadsheet upload", () => {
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

  it("parses legacy unit cost spreadsheet inputs including Excel 5+ decimal formatting", () => {
    expect(parseStrictUnitCostDollarsToMills("0.0380")).toEqual({ ok: true, mills: 380 });
    expect(parseStrictUnitCostDollarsToMills("0.01210")).toEqual({ ok: true, mills: 121 });
    expect(parseStrictUnitCostDollarsToMills("8.83410")).toEqual({ ok: true, mills: 88341 });
    expect(parseStrictUnitCostDollarsToMills("0.01215")).toEqual({ ok: true, mills: 122 });
    expect(parseStrictUnitCostDollarsToMills(".08400")).toEqual({ ok: true, mills: 840 });
    expect(parseStrictUnitCostDollarsToMills("$1.745")).toEqual({ ok: true, mills: 17450 });
    expect(parseStrictUnitCostDollarsToMills("0")).toEqual({
      ok: false,
      error: "Cost per unit must be greater than $0.0000.",
    });
    expect(parseStrictUnitCostDollarsToMills("-0.0380")).toEqual({
      ok: false,
      error: "Enter a non-negative dollar amount (e.g. 0.0380).",
    });
  });

  it("normalizes Shopify numeric IDs and resolves tier overrides & collection exclusions", () => {
    expect(
      normalizeShopifyNumericId("gid://shopify/ProductVariant/4499112233", "ProductVariant"),
    ).toBe("4499112233");
    expect(applyBpsDiscountToCents(299, 1000)).toBe(269);
    expect(applyBpsDiscountToCents(299, 1500)).toBe(254);
    expect(applyBpsDiscountToCents(299, 2000)).toBe(239);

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
  });

  it("collapses duplicate billing-interval plans with identical prices while keeping distinct overrides", () => {
    const retail = computeVariantPriceMargin({
      priceCents: 399,
      totalLandedCostMills: 17450,
      unitsPerVariant: 25,
      discountBps: 0,
      source: "catalog",
    });
    const tierPrices = {
      hobby_monthly: computeVariantPriceMargin({
        priceCents: 349,
        totalLandedCostMills: 17450,
        unitsPerVariant: 25,
        discountBps: 1253,
        source: "variant_fixed_price",
      }),
      hobby_annual: computeVariantPriceMargin({
        priceCents: 349,
        totalLandedCostMills: 17450,
        unitsPerVariant: 25,
        discountBps: 1253,
        source: "variant_fixed_price",
      }),
      hobby_pro: computeVariantPriceMargin({
        priceCents: 299,
        totalLandedCostMills: 17450,
        unitsPerVariant: 25,
        discountBps: 2506,
        source: "variant_fixed_price",
      }),
    };
    const plans = [
      {
        planId: "hobby_monthly",
        name: ".hobby",
        internalName: "Hobby Monthly",
        defaultDiscountBps: 1000,
        primaryColor: null,
        includesDropship: false,
      },
      {
        planId: "hobby_annual",
        name: ".hobby",
        internalName: "Hobby Annual",
        defaultDiscountBps: 1000,
        primaryColor: null,
        includesDropship: false,
      },
      {
        planId: "hobby_pro",
        name: ".hobby",
        internalName: "Hobby Pro",
        defaultDiscountBps: 1500,
        primaryColor: null,
        includesDropship: false,
      },
    ];

    const deduped = buildDeduplicatedTierRows(retail, tierPrices, plans);
    // Retail + collapsed $3.49 .hobby (mergedCount=2) + distinct $2.99 .hobby (Hobby Pro)
    expect(deduped).toHaveLength(3);
    expect(deduped[1].label).toBe(".hobby");
    expect(deduped[1].mergedCount).toBe(2);
    expect(deduped[1].cell.priceCents).toBe(349);
    expect(deduped[2].label).toBe(".hobby");
    expect(deduped[2].subtitle).toBe("Hobby Pro");
    expect(deduped[2].cell.priceCents).toBe(299);
  });

  it("builds a validated UnitEconomicsReport with honest costSourceKind and PO provenance", () => {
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
          variantName: "Master Case",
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
          qtyOnHand: 5,
          qtyReceived: 10,
          receivedAt: "2026-11-15T12:00:00.000Z",
          poUnitCostMills: 290_000,
          landedCostMills: 90_000,
          totalUnitCostMills: 380_000,
          costProvisional: true,
          costSource: "po_landed",
          purchaseOrderId: 77,
          poNumber: "PO-2026-077",
          inboundShipmentId: 42,
          shipmentNumber: "SHP-2026-042",
        },
      ],
      shopifyPricesByNumericVariantId: new Map([["9002", 5999]]),
      plans: [
        {
          planId: "club",
          name: ".club",
          internalName: "Club Annual",
          defaultDiscountBps: 2000,
          primaryColor: "#059669",
          includesDropship: true,
          priorityModifier: 1,
        },
      ],
      overrides: [],
      excludedCollectionsByPlan: new Map(),
      collectionsByNumericProductId: new Map(),
      sold30dByVariantId: new Map(),
    };

    const report = buildUnitEconomicsReportFromSnapshot(snapshot);
    expect(parseUnitEconomicsReport(report)).toEqual(report);

    const prod = report.products[0];
    expect(prod.costSourceKind).toBe("po_landed");
    expect(prod.latestPoId).toBe(77);
    expect(prod.latestPoNumber).toBe("PO-2026-077");
    expect(prod.basePieceTotalMills).toBe(38);
    expect(prod.variants[0].totalLandedCostMills).toBe(3_800);
    expect(prod.variants[1].totalLandedCostMills).toBe(380_000);
    expect(
      classifyVariantUomBucket({
        unitsPerVariant: 100,
        uomType: null,
        hierarchyLevel: 1,
        sortedProductUpvs: [100, 10_000],
      }),
    ).toBe("pack");

    // Live Shopify retail price takes precedence over stale catalog.product_variants.price_cents
    const liveOverrideSnapshot: UnitEconomicsSnapshot = {
      ...snapshot,
      shopifyPricesByNumericVariantId: new Map([
        ["9001", 349],
        ["9002", 5999],
      ]),
    };
    const liveReport = buildUnitEconomicsReportFromSnapshot(liveOverrideSnapshot);
    expect(liveReport.products[0].variants[0].retail.priceCents).toBe(349);
    expect(liveReport.products[0].variants[0].retail.source).toBe("shopify");
  });

  it("skips blank spreadsheet rows and scales per-unit cost to pack & case variants", async () => {
    const revalueLotCostMills = vi.fn().mockResolvedValue({ cogsRowsUpdated: 2 });
    let queryCall = 0;
    const fakeDb = {
      execute: vi.fn().mockImplementation(async () => {
        queryCall += 1;
        if (queryCall === 1) {
          return {
            rows: [
              { product_id: 10, base_sku: "SLV-STD", variant_sku: "SLV-STD-P100" },
              { product_id: 10, base_sku: "SLV-STD", variant_sku: "SLV-STD-C10000" },
            ],
          };
        }
        if (queryCall === 2) {
          return {
            rows: [
              {
                product_id: 10,
                base_sku: "SLV-STD",
                product_name: "Penny Sleeves",
                variant_id: 101,
                variant_sku: "SLV-STD-P100",
                variant_name: "100ct Pack",
                uom_type: "pack",
                units_per_variant: 100,
              },
              {
                product_id: 10,
                base_sku: "SLV-STD",
                product_name: "Penny Sleeves",
                variant_id: 102,
                variant_sku: "SLV-STD-C10000",
                variant_name: "Master Case",
                uom_type: "case",
                units_per_variant: 10_000,
              },
            ],
          };
        }
        return {
          rows: [{ lot_id: 901, variant_id: 102, units_per_variant: 10_000 }],
        };
      }),
    };

    const excelCsv = [
      "sku,product_name,selling_uoms,on_hand_units,current_cost_per_unit,cost_per_unit,,",
      "SLV-STD,Penny Sleeves,100ct Pack (x100) | Master Case (x10000),50000,,0.00380,,",
      "UNFILLED-SKU,Unfilled,,, , ,,",
    ].join("\r\n");
    const parsedCsv = Papa.parse<Record<string, unknown>>(excelCsv, {
      header: true,
      skipEmptyLines: true,
    });
    expect(parsedCsv.errors).toEqual([]);

    const res = await applyLegacyCostRows(
      { revalueLotCostMills },
      parsedCsv.data,
      { apply: true, actorId: "test-admin" },
      fakeDb,
    );

    expect(res.summary).toEqual({
      rowsProvided: 2,
      rowsWithCost: 1,
      blankRowsSkipped: 1,
      productsUpdated: 1,
      variantsUpdated: 2,
      lotsUpdated: 1,
      cogsRowsUpdated: 2,
      errors: 0,
    });
    expect(res.results[0].packCostMills).toBe(3_800); // $0.38
    expect(res.results[0].caseCostMills).toBe(380_000); // $38.00
    expect(revalueLotCostMills).toHaveBeenCalledWith(
      expect.objectContaining({
        lotId: 901,
        productCostMills: 380_000,
        costSource: "manual",
        clearProvisional: true,
      }),
    );
  });

  it("emits 5-column template without current_cost_per_unit and includes mixed $0-lot products in uncosted scope", async () => {
    const spy = vi.spyOn(unitEconomicsService, "getUnitEconomicsReport").mockResolvedValue({
      plans: [],
      summary: {
        totalProducts: 2,
        costedProducts: 2,
        uncostedProducts: 0,
        totalOnHandValueCents: 40000,
        totalOnHandBasePieces: 110000,
        landedPendingLots: 0,
        landedPendingValueCents: 0,
      },
      products: [
        {
          productId: 1,
          baseSku: "FULLY-COSTED",
          productName: "Fully Costed Item",
          category: null,
          costBasisSource: "active_fifo_lots",
          costSourceKind: "po_landed",
          latestPoId: 10,
          latestPoNumber: "PO-10",
          latestShipmentId: null,
          latestShipmentNumber: null,
          hasLandedPending: false,
          onHandBasePieces: 50000,
          onHandValueCents: 20000,
          activeLotCount: 1,
          zeroCostLotCount: 0,
          zeroCostBasePieces: 0,
          basePieceQuoteMills: 40,
          basePieceLandedAddMills: 0,
          basePieceTotalMills: 40,
          sold30dBasePieces: 0,
          sold30dNetRevenueCents: 0,
          sold30dCogsCents: 0,
          variants: [],
          lots: [],
        },
        {
          productId: 2,
          baseSku: "SHLZ-TOP-35PT-BLU",
          productName: "35PT Blue Hint",
          category: null,
          costBasisSource: "active_fifo_lots",
          costSourceKind: "po_landed",
          latestPoId: 11,
          latestPoNumber: "PO-11",
          latestShipmentId: null,
          latestShipmentNumber: null,
          hasLandedPending: false,
          onHandBasePieces: 60000,
          onHandValueCents: 20000,
          activeLotCount: 2,
          zeroCostLotCount: 1,
          zeroCostBasePieces: 10000,
          basePieceQuoteMills: 700,
          basePieceLandedAddMills: 0,
          basePieceTotalMills: 700,
          sold30dBasePieces: 0,
          sold30dNetRevenueCents: 0,
          sold30dCogsCents: 0,
          variants: [],
          lots: [],
        },
      ],
    });

    const uncostedCsv = await buildLegacyCostTemplateCsv("uncosted", {});
    const lines = uncostedCsv.split("\n");
    expect(lines[0]).toBe("sku,product_name,selling_uoms,on_hand_units,cost_per_unit");
    expect(lines).toHaveLength(2);
    expect(lines[1]).toBe("SHLZ-TOP-35PT-BLU,35PT Blue Hint,,60000,");

    const allCsv = await buildLegacyCostTemplateCsv("all", {});
    const allLines = allCsv.split("\n");
    expect(allLines[0]).toBe("sku,product_name,selling_uoms,on_hand_units,cost_per_unit");
    expect(allLines).toHaveLength(3);
    expect(allLines[1]).toContain("0.0700");

    spy.mockRestore();
  });
});
