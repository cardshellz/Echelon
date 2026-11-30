import { expect, test, type Page } from "@playwright/test";
import { installFixtures } from "./procurement-fixtures";

const unitMarginsFixture = {
  plans: [
    { planId: "core", name: ".core", internalName: null, defaultDiscountBps: 1000, primaryColor: "#2563eb", includesDropship: false },
    { planId: "hobby_m", name: ".hobby", internalName: "Hobby Monthly", defaultDiscountBps: 1500, primaryColor: "#7c3aed", includesDropship: false },
    { planId: "hobby_a", name: ".hobby", internalName: "Hobby Annual", defaultDiscountBps: 1500, primaryColor: "#7c3aed", includesDropship: false },
    { planId: "hobby_pro", name: ".hobby", internalName: "Hobby Pro", defaultDiscountBps: 2000, primaryColor: "#7c3aed", includesDropship: false },
    { planId: "club", name: ".club", internalName: null, defaultDiscountBps: 2000, primaryColor: "#059669", includesDropship: true },
  ],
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
      sold30dBasePieces: 20000,
      sold30dNetRevenueCents: 51000,
      sold30dCogsCents: 7600,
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
          tierPrices: {
            core: { priceCents: 269, profitMills: 23100, marginBps: 8587, perPiecePriceMills: 269, discountBps: 1000, source: "plan_percent" as const },
            hobby_m: { priceCents: 254, profitMills: 21600, marginBps: 8504, perPiecePriceMills: 254, discountBps: 1500, source: "plan_percent" as const },
            hobby_a: { priceCents: 254, profitMills: 21600, marginBps: 8504, perPiecePriceMills: 254, discountBps: 1500, source: "plan_percent" as const },
            hobby_pro: { priceCents: 219, profitMills: 18100, marginBps: 8265, perPiecePriceMills: 219, discountBps: 2676, source: "variant_fixed_price" as const },
            club: { priceCents: 239, profitMills: 20100, marginBps: 8410, perPiecePriceMills: 239, discountBps: 2000, source: "plan_percent" as const },
          },
          blended30d: {
            unitsSold: 200,
            netRevenueCents: 51000,
            avgRealizedUnitPriceCents: 255,
            recordedCogsCents: 7600,
            realizedProfitCents: 43400,
            realizedMarginBps: 8510,
          },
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
          tierPrices: {
            core: { priceCents: 5399, profitMills: 159900, marginBps: 2962, perPiecePriceMills: 54, discountBps: 1000, source: "plan_percent" as const },
            hobby_m: { priceCents: 5099, profitMills: 129900, marginBps: 2548, perPiecePriceMills: 51, discountBps: 1500, source: "plan_percent" as const },
            hobby_a: { priceCents: 5099, profitMills: 129900, marginBps: 2548, perPiecePriceMills: 51, discountBps: 1500, source: "plan_percent" as const },
            hobby_pro: { priceCents: 4200, profitMills: 40000, marginBps: 952, perPiecePriceMills: 42, discountBps: 2999, source: "variant_fixed_price" as const },
            club: { priceCents: 4799, profitMills: 99900, marginBps: 2082, perPiecePriceMills: 48, discountBps: 2000, source: "plan_percent" as const },
          },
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
      activeLotCount: 1,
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
          tierPrices: {
            core: { priceCents: 2249, profitMills: null, marginBps: null, perPiecePriceMills: 224900, discountBps: 1000, source: "plan_percent" as const },
            hobby_m: { priceCents: 2124, profitMills: null, marginBps: null, perPiecePriceMills: 212400, discountBps: 1500, source: "plan_percent" as const },
            hobby_a: { priceCents: 2124, profitMills: null, marginBps: null, perPiecePriceMills: 212400, discountBps: 1500, source: "plan_percent" as const },
            hobby_pro: { priceCents: 1999, profitMills: null, marginBps: null, perPiecePriceMills: 199900, discountBps: 2000, source: "plan_percent" as const },
            club: { priceCents: 1999, profitMills: null, marginBps: null, perPiecePriceMills: 199900, discountBps: 2000, source: "plan_percent" as const },
          },
          blended30d: null,
        },
      ],
      lots: [],
    },
  ],
};

const orderCogsFixture = {
  orderId: 7,
  orderNumber: "TEST-COST-7",
  totalRevenueCents: 20000,
  totalCogsCents: 23000,
  grossMarginCents: -3000,
  marginPercent: -15,
  lineItems: [
    {
      orderItemId: 8,
      sku: "COST-A-P100",
      productName: "Synthetic Sleeves",
      qty: 100,
      revenueCents: 20000,
      cogsCents: 23000,
      marginCents: -3000,
      marginPercent: -15,
      lotBreakdown: [
        { lotId: 9, lotNumber: "TEST-LOT-9", qty: 100, unitCostCents: 230, totalCostCents: 23000 },
      ],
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
    if (path === "/api/cogs/order") {
      return route.fulfill({ json: orderCogsFixture });
    }
    failures.push(`Unexpected cost read: ${path}`);
    return route.abort();
  });
  await page.goto("/inventory/costs");
  await expect(page.getByRole("heading", { name: "Inventory Costs" })).toBeVisible();
  return failures;
}

test("master table displays unit, pack, and case costs plus member tier range without horizontal overflow", async ({ page }) => {
  const failures = await setup(page);
  await expect(page.getByText("$190.00").first()).toBeVisible();
  await expect(page.getByText("52,500 total base units in stock")).toBeVisible();

  const row = page.getByRole("row").filter({ hasText: "Synthetic Sleeves" });
  await expect(row).toContainText("$0.0038");
  await expect(row).toContainText("Pack (×100): $0.38");
  await expect(row).toContainText("Case (×10,000): $38.00");
  await expect(row).toContainText("82.7% – 85.9%");
  await expect(row.getByRole("link", { name: /TEST-PO-17/ })).toHaveAttribute("href", "/purchase-orders/17");

  // Uncosted pre-PO item displays actionable Set Cost button
  const legacyRow = page.getByRole("row").filter({ hasText: "Legacy Pre-PO Binder" });
  await expect(legacyRow.getByRole("button", { name: "Set Cost" })).toBeVisible();
  expect(failures).toEqual([]);
});

test("clicking a product opens the vertical detail drawer with deduplicated tiers and clickable PO & shipment links", async ({ page }) => {
  const failures = await setup(page);
  await page.getByRole("row").filter({ hasText: "Synthetic Sleeves" }).click();

  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("Customer Membership Tier Margins")).toBeVisible();

  // Hobby Monthly and Hobby Annual ($2.54) collapse into one .hobby row, while Hobby Pro ($2.19) stays distinct
  await expect(dialog.getByText("Hobby Pro")).toBeVisible();
  await expect(dialog.getByText("$2.54")).toBeVisible();
  await expect(dialog.getByText("$2.19")).toBeVisible();

  // Switch to Master Case inside drawer -> shows $42.00 FIXED override at 9.5% margin
  await dialog.getByRole("button", { name: /Master Case/ }).click();
  await expect(dialog.getByText("$42.00")).toBeVisible();
  await expect(dialog.getByText("9.5%")).toBeVisible();

  // FIFO lot links directly to PO and Inbound Shipment
  await expect(dialog.getByRole("link", { name: /TEST-PO-17/ })).toHaveAttribute("href", "/purchase-orders/17");
  await expect(dialog.getByRole("link", { name: /TEST-SHIP-42/ })).toHaveAttribute("href", "/shipments/42");
  expect(failures).toEqual([]);
});

test("inline legacy cost editor validates 4-decimal input and saves pre-PO unit cost", async ({ page }) => {
  const failures = await setup(page);
  const savedBodies: unknown[] = [];

  await page.route("**/api/cogs/products/2/legacy-cost", async (route) => {
    if (route.request().method() !== "POST") {
      failures.push("Unexpected method on legacy-cost");
      return route.abort();
    }
    savedBodies.push(route.request().postDataJSON());
    return route.fulfill({
      json: { productId: 2, costPerUnitMills: 42500, variantsAffected: 1, lotsAffected: 1 },
    });
  });

  const legacyRow = page.getByRole("row").filter({ hasText: "Legacy Pre-PO Binder" });
  await legacyRow.getByRole("button", { name: "Set Cost" }).click();

  const drawer = page.getByRole("dialog");
  const costInput = drawer.getByPlaceholder("0.0380");
  await costInput.fill("0.00015");
  await expect(drawer.getByRole("alert")).toContainText("at most 4 decimal places");
  expect(savedBodies).toEqual([]);

  await costInput.fill("4.25");
  await expect(drawer.getByText("$4.2500")).toBeVisible();
  await drawer.getByRole("button", { name: "Save Unit Cost" }).click();

  expect(savedBodies).toEqual([{ costPerUnit: "4.25", reason: "manual_legacy_unit_cost" }]);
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
            costPerUnitMills: 42500,
            packCostMills: 170000,
            packLabel: "4-Pack (×4)",
            caseCostMills: 1020000,
            caseLabel: "Case (×24)",
            variantsAffected: 2,
            lotsAffected: 3,
            message: null,
          },
        ],
      },
    });
  });

  await page.getByRole("button", { name: "Upload Cost Spreadsheet" }).click();
  const modal = page.getByRole("dialog");
  await modal.locator('input[type="file"]').setInputFiles({
    name: "legacy-costs.csv",
    mimeType: "text/csv",
    buffer: Buffer.from("sku,cost_per_unit\nLEGACY-B,4.25\nOTHER,\n"),
  });
  await modal.getByRole("button", { name: "Preview Spreadsheet" }).click();

  await expect(modal.getByText("1 product(s) ready to update")).toBeVisible();
  await expect(modal.getByText("$4.2500")).toBeVisible();
  await expect(modal.getByText("$17.00")).toBeVisible();
  await expect(modal.getByText("$102.00")).toBeVisible();
  expect(previews).toBe(1);
  expect(failures).toEqual([]);
});

test("order COGS lookup dialog distinguishes missing orders, currency errors, and recorded lot breakdowns", async ({ page }) => {
  const failures = await setup(page);
  let mode: "404" | "422" | "ok" = "404";

  await page.route("**/api/cogs/order?*", (route) => {
    if (mode === "404") return route.fulfill({ status: 404, json: { error: "Not found" } });
    if (mode === "422") {
      return route.fulfill({
        status: 422,
        json: { code: "ORDER_COGS_CURRENCY_UNSUPPORTED", currency: "CAD", error: "PRIVATE-TEXT" },
      });
    }
    return route.fulfill({ json: orderCogsFixture });
  });

  await page.getByRole("button", { name: "Order COGS Lookup" }).click();
  const modal = page.getByRole("dialog");
  const input = modal.getByPlaceholder("Enter order number (e.g., 1234 or #CS-1234)");

  await input.fill("MISSING-99");
  await modal.getByRole("button", { name: "Search", exact: true }).click();
  await expect(modal.getByText('No order found for "MISSING-99". Try a different order number.')).toBeVisible();

  mode = "422";
  await input.fill("CAD-ORDER");
  await modal.getByRole("button", { name: "Search", exact: true }).click();
  await expect(modal.getByRole("alert")).toContainText("Order margins require a recorded exchange rate");
  await expect(modal).not.toContainText("PRIVATE-TEXT");

  mode = "ok";
  await modal.getByRole("button", { name: "Retry order costs" }).click();
  await expect(modal.getByText("$200.00")).toBeVisible();
  await expect(modal.getByText("-$30.00")).toBeVisible();
  expect(failures).toEqual([]);
});
