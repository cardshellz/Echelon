import { expect, test, type Page } from "@playwright/test";
import { installFixtures } from "./procurement-fixtures";

const unitMarginsFixture = {
  plans: [],
  summary: {
    totalProducts: 2,
    costedProducts: 1,
    uncostedProducts: 1,
    totalOnHandValueCents: 19000,
    totalOnHandBasePieces: 52500,
    landedPendingLots: 0,
    landedPendingValueCents: 0,
  },
  products: [
    {
      productId: 1,
      baseSku: "COST-A",
      productName: "Synthetic Sleeves",
      category: "Supplies",
      costBasisSource: "active_fifo_lots" as const,
      costSourceKind: "po_landed" as const,
      latestPoId: 17,
      latestPoNumber: "TEST-PO-17",
      latestShipmentId: 42,
      latestShipmentNumber: "TEST-SHIP-42",
      hasLandedPending: false,
      onHandBasePieces: 50000,
      onHandValueCents: 19000,
      activeLotCount: 1,
      basePieceQuoteMills: 29,
      basePieceLandedAddMills: 9,
      basePieceTotalMills: 38,
      sold30dBasePieces: 0,
      sold30dNetRevenueCents: 0,
      sold30dCogsCents: 0,
      variants: [
        {
          variantId: 101,
          sku: "COST-A-P100",
          name: "100ct Pack",
          uomType: "pack",
          uomBucket: "pack" as const,
          hierarchyLevel: 1,
          unitsPerVariant: 100,
          onHandVariantUnits: 0,
          quoteCostMills: 2900,
          landedAddCostMills: 900,
          totalLandedCostMills: 3800,
          retail: { priceCents: 299, profitMills: 26100, marginBps: 8729, perPiecePriceMills: 299, discountBps: 0, source: "catalog" as const },
          tierPrices: {},
          blended30d: null,
        },
        {
          variantId: 102,
          sku: "COST-A-C10000",
          name: "Master Case",
          uomType: "case",
          uomBucket: "case" as const,
          hierarchyLevel: 2,
          unitsPerVariant: 10000,
          onHandVariantUnits: 5,
          quoteCostMills: 290000,
          landedAddCostMills: 90000,
          totalLandedCostMills: 380000,
          retail: { priceCents: 5999, profitMills: 219900, marginBps: 3666, perPiecePriceMills: 60, discountBps: 0, source: "shopify" as const },
          tierPrices: {},
          blended30d: null,
        },
      ],
      lots: [
        {
          lotId: 9,
          lotNumber: "LOT-SYNTH-9",
          variantId: 102,
          variantSku: "COST-A-C10000",
          unitsPerVariant: 10000,
          qtyOnHand: 5,
          qtyReceived: 10,
          receivedAt: "2026-11-15T12:00:00.000Z",
          locationCode: "BULK-A-02-C-1",
          locationType: "reserve",
          quotePerPieceMills: 29,
          landedAddPerPieceMills: 9,
          totalPerPieceMills: 38,
          totalPerLotUnitMills: 380000,
          costProvisional: false,
          costSource: "po_landed",
          purchaseOrderId: 17,
          poNumber: "TEST-PO-17",
          inboundShipmentId: 42,
          shipmentNumber: "TEST-SHIP-42",
        },
      ],
    },
    {
      productId: 2,
      baseSku: "LEGACY-B",
      productName: "Legacy Pre-PO Binder",
      category: "Binders",
      costBasisSource: "unrecorded" as const,
      costSourceKind: "unrecorded" as const,
      latestPoId: null,
      latestPoNumber: null,
      latestShipmentId: null,
      latestShipmentNumber: null,
      hasLandedPending: false,
      onHandBasePieces: 2500,
      onHandValueCents: 0,
      activeLotCount: 0,
      basePieceQuoteMills: null,
      basePieceLandedAddMills: null,
      basePieceTotalMills: null,
      sold30dBasePieces: 0,
      sold30dNetRevenueCents: 0,
      sold30dCogsCents: 0,
      variants: [
        {
          variantId: 201,
          sku: "LEGACY-B-EA",
          name: "Single Binder",
          uomType: "each",
          uomBucket: "piece" as const,
          hierarchyLevel: 1,
          unitsPerVariant: 1,
          onHandVariantUnits: 2500,
          quoteCostMills: null,
          landedAddCostMills: null,
          totalLandedCostMills: null,
          retail: { priceCents: 2499, profitMills: null, marginBps: null, perPiecePriceMills: 249900, discountBps: 0, source: "catalog" as const },
          tierPrices: {},
          blended30d: null,
        },
        {
          variantId: 202,
          sku: "LEGACY-B-C10",
          name: "Master Carton",
          uomType: "case",
          uomBucket: "case" as const,
          hierarchyLevel: 2,
          unitsPerVariant: 10,
          onHandVariantUnits: 0,
          quoteCostMills: null,
          landedAddCostMills: null,
          totalLandedCostMills: null,
          retail: { priceCents: 21999, profitMills: null, marginBps: null, perPiecePriceMills: 219990, discountBps: 0, source: "catalog" as const },
          tierPrices: {},
          blended30d: null,
        },
      ],
      lots: [],
    },
  ],
};

async function setup(page: Page) {
  const failures = await installFixtures(page);
  await page.route("**/api/cogs/**", async (route) => {
    if (route.request().method() !== "GET") {
      failures.push(`Unexpected cost mutation: ${route.request().method()}`);
      return route.abort();
    }
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/cogs/unit-margins") {
      return route.fulfill({ json: unitMarginsFixture });
    }
    failures.push(`Unexpected cost read: ${path}`);
    return route.abort();
  });
  await page.goto("/inventory/costs");
  await expect(page.getByRole("heading", { name: "Inventory Costs" })).toBeVisible();
  return failures;
}

test("pure cost table displays dedicated unit, pack, and case cost columns, normalized units, and total value", async ({ page }) => {
  const failures = await setup(page);
  await expect(page.getByText("$190.00").first()).toBeVisible();
  await expect(page.getByText("52,500 base units across active warehouse lots")).toBeVisible();

  const row = page.getByRole("row").filter({ hasText: "Synthetic Sleeves" });
  await expect(row.getByRole("cell", { name: "$0.0038", exact: true })).toBeVisible();
  await expect(row).toContainText("$0.38");
  await expect(row).toContainText("×100");
  await expect(row).toContainText("$38.00");
  await expect(row).toContainText("×10,000");
  await expect(row.getByRole("cell", { name: "50,000", exact: true })).toBeVisible();
  await expect(row.getByRole("cell", { name: "$190.00", exact: true })).toBeVisible();
  await expect(row.getByRole("link", { name: /TEST-PO-17/ })).toHaveAttribute("href", "/purchase-orders/17");

  // Uncosted pre-PO item shows Set Cost button and Unvalued status
  const legacyRow = page.getByRole("row").filter({ hasText: "Legacy Pre-PO Binder" });
  await expect(legacyRow.getByRole("button", { name: "Set Cost" })).toBeVisible();
  await expect(legacyRow.getByRole("cell", { name: "Unvalued", exact: true })).toBeVisible();
  expect(failures).toEqual([]);
});

test("clicking a product expands inline FIFO cost layers with quote + freight breakdown and PO & shipment links", async ({ page }) => {
  const failures = await setup(page);
  await page.getByRole("row").filter({ hasText: "Synthetic Sleeves" }).click();

  await expect(page.getByText("Supplier Quote:")).toBeVisible();
  await expect(page.getByText("$0.0029").first()).toBeVisible();
  await expect(page.getByText("$0.0009").first()).toBeVisible();
  await expect(page.getByText("LOT-SYNTH-9", { exact: true })).toBeVisible();

  const lotRow = page.getByRole("row", { name: /^LOT-SYNTH-9\b/ });
  await expect(lotRow).toContainText("BULK-A-02-C-1");
  await expect(lotRow.getByRole("link", { name: /TEST-PO-17/ })).toHaveAttribute("href", "/purchase-orders/17");
  await expect(lotRow.getByRole("link", { name: /TEST-SHIP-42/ })).toHaveAttribute("href", "/shipments/42");
  expect(failures).toEqual([]);
});

test("inline pre-PO cost editor validates 4-decimal input, previews case cost, and saves unit cost", async ({ page }) => {
  const failures = await setup(page);
  const savedBodies: unknown[] = [];

  await page.route("**/api/cogs/products/2/legacy-cost", async (route) => {
    if (route.request().method() !== "POST") {
      failures.push("Unexpected method on legacy-cost");
      return route.abort();
    }
    savedBodies.push(route.request().postDataJSON());
    return route.fulfill({
      json: { productId: 2, costPerUnitMills: 83200, variantsAffected: 2, lotsAffected: 0 },
    });
  });

  const legacyRow = page.getByRole("row").filter({ hasText: "Legacy Pre-PO Binder" });
  await legacyRow.getByRole("button", { name: "Set Cost" }).click();

  const costInput = page.getByPlaceholder("e.g. 0.0380");
  await costInput.fill("0.00015");
  await expect(page.getByRole("alert")).toContainText("at most 4 decimal places");
  expect(savedBodies).toEqual([]);

  await costInput.fill("8.32");
  await expect(page.getByText("$8.3200")).toBeVisible();
  await expect(page.getByText("$83.20")).toBeVisible();
  await page.getByRole("button", { name: "Save Unit Cost" }).click();

  expect(savedBodies).toEqual([{ costPerUnit: "8.32", reason: "manual_legacy_unit_cost" }]);
  expect(failures).toEqual([]);
});

test("legacy spreadsheet upload previews unit, pack, and case costs before writing", async ({ page }) => {
  const failures = await setup(page);
  let previews = 0;

  await page.route("**/api/cogs/legacy-cost-upload*", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (req.method() !== "POST" || url.searchParams.get("apply") === "true") {
      failures.push("Unexpected spreadsheet apply write");
      return route.abort();
    }
    previews += 1;
    return route.fulfill({
      json: {
        apply: false,
        summary: {
          rowsProvided: 2,
          rowsWithCost: 1,
          blankRowsSkipped: 1,
          productsUpdated: 1,
          variantsUpdated: 2,
          lotsUpdated: 3,
          cogsRowsUpdated: 0,
          errors: 0,
        },
        results: [
          {
            rowNumber: 2,
            status: "preview",
            sku: "LEGACY-B",
            productId: 2,
            productName: "Legacy Pre-PO Binder",
            costPerUnitMills: 83200,
            packCostMills: null,
            packLabel: null,
            caseCostMills: 832000,
            caseLabel: "Master Carton (×10)",
            variantsAffected: 2,
            lotsAffected: 3,
            message: null,
          },
        ],
      },
    });
  });

  await page.getByRole("button", { name: /Upload Cost Spreadsheet/ }).click();
  const modal = page.getByRole("dialog");
  await modal.locator('input[type="file"]').setInputFiles({
    name: "legacy-costs.csv",
    mimeType: "text/csv",
    buffer: Buffer.from("sku,cost_per_unit\nLEGACY-B,8.32\nOTHER,\n"),
  });
  await modal.getByRole("button", { name: "Preview Spreadsheet" }).click();

  await expect(modal.getByText("1 product(s) ready to update")).toBeVisible();
  await expect(modal.getByText("$8.3200")).toBeVisible();
  await expect(modal.getByText("$83.20")).toBeVisible();
  expect(previews).toBe(1);
  expect(failures).toEqual([]);
});
