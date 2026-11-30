import { expect, test, type Page } from "@playwright/test";
import { installFixtures } from "./procurement-fixtures";

const validReport = {
  plans: [],
  summary: {
    totalProducts: 1,
    costedProducts: 1,
    uncostedProducts: 0,
    totalOnHandValueCents: 375,
    totalOnHandBasePieces: 100,
    landedPendingLots: 0,
    landedPendingValueCents: 0,
  },
  products: [
    {
      productId: 1,
      baseSku: "COST-READ",
      productName: "Cost test product",
      category: null,
      costBasisSource: "active_fifo_lots",
      costSourceKind: "legacy_manual",
      latestPoId: null,
      latestPoNumber: null,
      latestShipmentId: null,
      latestShipmentNumber: null,
      hasLandedPending: false,
      onHandBasePieces: 100,
      onHandValueCents: 375,
      activeLotCount: 1,
      basePieceQuoteMills: 350,
      basePieceLandedAddMills: 25,
      basePieceTotalMills: 375,
      sold30dBasePieces: 0,
      sold30dNetRevenueCents: 0,
      sold30dCogsCents: 0,
      variants: [
        {
          variantId: 10,
          sku: "COST-READ-PACK",
          name: "Pack of 100",
          uomType: "pack",
          uomBucket: "pack",
          hierarchyLevel: 1,
          unitsPerVariant: 100,
          onHandVariantUnits: 1,
          quoteCostMills: 35000,
          landedAddCostMills: 2500,
          totalLandedCostMills: 37500,
          retail: {
            priceCents: 999,
            profitMills: 62400,
            marginBps: 6246,
            perPiecePriceMills: 999,
            discountBps: 0,
            source: "catalog",
          },
          tierPrices: {},
          blended30d: null,
        },
      ],
      lots: [],
    },
  ],
};

const emptyReport = {
  plans: [],
  summary: {
    totalProducts: 0,
    costedProducts: 0,
    uncostedProducts: 0,
    totalOnHandValueCents: 0,
    totalOnHandBasePieces: 0,
    landedPendingLots: 0,
    landedPendingValueCents: 0,
  },
  products: [],
};

type Reply = { status: number; body: unknown; raw?: boolean };

async function setup(page: Page, reply: () => Reply) {
  const failures = await installFixtures(page);
  await page.route("**/api/cogs/**", async (route) => {
    if (route.request().method() !== "GET") {
      failures.push(`Unexpected cost mutation: ${route.request().method()}`);
      return route.abort();
    }
    const endpoint = new URL(route.request().url()).pathname;
    if (endpoint !== "/api/cogs/unit-margins") {
      failures.push(`Unexpected cost read: ${endpoint}`);
      return route.abort();
    }
    const response = reply();
    return route.fulfill({
      status: response.status,
      contentType: "application/json",
      body: response.raw ? String(response.body) : JSON.stringify(response.body),
    });
  });
  await page.goto("/inventory/costs");
  return failures;
}

test("inventory costs: HTTP failure is visible without leaking server error text and retry recovers", async ({ page }) => {
  let reply: Reply = { status: 500, body: { error: "private database details" } };
  const failures = await setup(page, () => reply);

  await expect(page.getByRole("alert")).toContainText("Inventory costs could not be loaded");
  await expect(page.getByRole("alert")).toContainText("HTTP 500");
  await expect(page.locator("body")).not.toContainText("private database details");
  await expect(page.getByText("No products match the current filter.")).toHaveCount(0);

  reply = { status: 200, body: validReport };
  await page.getByRole("button", { name: "Retry inventory costs", exact: true }).click();
  await expect(page.getByText("Cost test product", { exact: true })).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(failures).toEqual([]);
});

test("inventory costs: malformed success cannot impersonate an empty catalog", async ({ page }) => {
  let reply: Reply = { status: 200, body: { ...validReport, summary: null } };
  const failures = await setup(page, () => reply);

  await expect(page.getByRole("alert")).toContainText("response is incomplete or invalid");
  await expect(page.getByText("No products match the current filter.")).toHaveCount(0);

  reply = { status: 200, body: "not valid JSON", raw: true };
  await page.getByRole("button", { name: "Retry inventory costs", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("response is incomplete or invalid");

  reply = { status: 200, body: validReport };
  await page.getByRole("button", { name: "Retry inventory costs", exact: true }).click();
  await expect(page.getByText("Cost test product", { exact: true })).toBeVisible();
  expect(failures).toEqual([]);
});

test("inventory costs: explicit successful empty catalog is distinct from failure", async ({ page }) => {
  const failures = await setup(page, () => ({ status: 200, body: emptyReport }));
  await expect(page.getByText("No products match the current filter.", { exact: true })).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(page.getByText("$0.00", { exact: true })).toBeVisible();
  expect(failures).toEqual([]);
});
