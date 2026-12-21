import { expect, test, type Page } from "@playwright/test";
import { installFixtures, po } from "./procurement-fixtures";
import { purchaseEntryFixture, purchasingAuthFixture } from "./procurement-purchase-order-entry-fixtures";
const REVIEWED = "2026-10-24T12:00:00.000Z";
const SAVED = "2026-10-24T12:01:00.000Z";
const save = (page: Page) => page.getByRole("button", { name: "Save draft", exact: true }).filter({ visible: true }).first();

async function setupSleeveOrder(page: Page, scenario: "piece" | "case" | "legacy" | "packaging") {
  await page.clock.setFixedTime(new Date(SAVED));
  const failures = await installFixtures(page);
  const supplier = { id: 2, isActive: 1, code: "JIN-OU", name: "JIN OU HP CO LTD", country: "CN", paymentTermsDays: 30, paymentTermsType: "net" };
  const product = {
    productId: 10, productVariantId: 20, sku: "EG-SLV-THK", productName: "Easy Glide Soft Sleeves for Thick Trading Cards",
    expectedReceiveVariantId: 21, expectedReceiveUnitsPerVariant: 5000, unitCostMills: 50, unitCostCents: 1,
  };
  const catalog = scenario === "case"
    ? { pricingBasis: "per_purchase_uom", productVariantId: 21, purchaseUom: "Case", piecesPerPurchaseUom: 5000,
        quotedUnitCostMills: 250000, catalogSource: "vendor_catalog", vendorProductId: 311, quotedAt: REVIEWED }
    : { pricingBasis: "per_piece", quotedUnitCostMills: 50, catalogSource: "manual" };
  const productCents = scenario === "case" ? 60000 : scenario === "packaging" ? 62500 : 62501;
  const packagingCents = scenario === "packaging" ? 500 : 0;
  const cents = productCents + packagingCents;
  const savedPricing = {
    case: { ...catalog, purchaseUomQuantity: 24, pricingSource: "vendor_catalog" },
    legacy: { pricingBasis: "legacy_unknown", pricingSource: "legacy" },
    piece: { pricingBasis: "extended_total", pricingSource: "manual", quotedTotalCents: productCents },
    packaging: { ...catalog, pricingSource: "manual" },
  }[scenario];
  const saved = {
    ...po(71), vendor: supplier, status: "draft", physicalStatus: "draft", source: "manual", updatedAt: SAVED,
    subtotalCents: cents, totalCents: cents, lineCount: 1, lines: [{
      ...product, id: 70, purchaseOrderId: 71, lineNumber: 1, lineType: "product", status: "open", orderQty: scenario === "case" ? 120000 : 125000,
      ...savedPricing, totalProductCostCents: productCents, packagingCostCents: packagingCents,
    }],
  };
  const commands: { lines: Record<string, unknown>[] }[] = [];
  await page.route("**/api/**", route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === "POST" && path === "/api/purchase-orders") {
      commands.push(request.postDataJSON());
      return route.fulfill({ status: 201, json: purchaseEntryFixture(request, "create", null, { po: saved }) });
    }
    if (request.method() !== "GET") return route.fallback();
    if (path === "/api/auth/me") return route.fulfill({ json: purchasingAuthFixture });
    if (path === "/api/vendors") return route.fulfill({ json: [supplier] });
    if (path === "/api/purchase-orders/new-preload") return route.fulfill({ json: {
      vendor: supplier, lines: [{ ...product, suggestedQty: 125000, ...catalog }],
    } });
    if (path === "/api/products/10") return route.fulfill({ json: { id: 10, variants: [
      { id: 20, sku: product.sku, name: "Each", unitsPerVariant: 1, isActive: true },
      { id: 21, sku: "EG-SLV-THK-C5000", name: "Case of 100 Packs (5000 Sleeves)", unitsPerVariant: 5000, isActive: true },
    ] } });
    if (path === "/api/purchase-orders/71") return route.fulfill({ json: saved });
    return route.fallback();
  });

  await page.goto(scenario === "legacy" ? "/purchase-orders/71/edit" : "/purchase-orders/new?vendor_id=2");
  return { commands, failures };
}

test("a piece quote and a packaging total stay separate on save and reload", async ({ page }) => {
  const { commands, failures } = await setupSleeveOrder(page, "packaging");
  const packaging = page.getByLabel("Line 1 packaging total");
  const costs = page.getByLabel("Line 1 costs per piece").locator("dd");
  await expect(page.getByLabel("Line 1 unit price")).toHaveValue("0.0050");
  await packaging.fill("5.00");
  await expect(costs).toHaveText(["$0.0050", "$0.000040", "$0.005040"]);
  await page.getByLabel("Line 1 order quantity").fill("100000");
  await expect(costs).toHaveText(["$0.0050", "$0.000050", "$0.005050"]);
  await expect(packaging).toHaveValue("5.00");
  await page.getByLabel("Line 1 order quantity").fill("125000");
  await save(page).click();
  await expect(page).toHaveURL(/\/purchase-orders\/71\/edit$/);
  expect(commands).toHaveLength(1);
  expect(commands[0].lines).toMatchObject([{
    pricing: { basis: "per_piece", quantityPieces: 125000, unitCostMills: 50 },
    packaging_cost_cents: 500,
  }]);
  await expect(packaging).toHaveValue("5.00");
  await expect(costs).toHaveText(["$0.0050", "$0.000040", "$0.005040"]);
  await expect(page.getByTestId("totals-subtotal")).toHaveText("$630.00");
  expect(failures).toEqual([]);
});

test("quantity changes keep the supplier case quote and catalog validation even in piece view", async ({ page }) => {
  const { commands, failures } = await setupSleeveOrder(page, "case");
  await expect(page.getByLabel("Line 1 pack price")).toHaveValue("25.0000");
  await page.getByRole("button", { name: "Per piece", exact: true }).click();
  const quantity = page.getByLabel("Line 1 order quantity");
  await quantity.fill("");
  await quantity.pressSequentially("12");
  await expect(save(page)).toBeDisabled();
  await quantity.pressSequentially("0000");
  await expect(quantity).toHaveValue("120000");
  await expect(page.getByTestId("totals-subtotal")).toHaveText("$600.00");
  await save(page).click();
  await expect(page).toHaveURL(/\/purchase-orders\/71\/edit$/);
  expect(commands).toHaveLength(1);
  await expect(page.getByLabel("Line 1 pack price")).toHaveValue("25.0000");
  expect(commands[0].lines).toMatchObject([{
    vendor_product_id: 311, pricingSource: "vendor_catalog", quantity_ordered: 120000,
    pricing: { basis: "per_purchase_uom", uomQuantity: 24, piecesPerUom: 5000, quotedCostMillsPerUom: 250000 },
  }]);
  expect(failures).toEqual([]);
});

test("a legacy total cannot be replaced by retyping the same quantity at its rounded rate", async ({ page }) => {
  const { commands, failures } = await setupSleeveOrder(page, "legacy");
  const total = page.getByLabel("Line 1 product total");
  await expect(total).toHaveValue("625.01");
  await page.getByRole("button", { name: "Per piece", exact: true }).click();
  await expect(page.getByLabel("Line 1 unit price")).toHaveValue("");
  const quantity = page.getByLabel("Line 1 order quantity");
  await quantity.fill("");
  await quantity.pressSequentially("125000");
  await expect(save(page)).toBeDisabled();
  await expect(page.getByTestId("totals-subtotal")).toHaveCount(0);
  await expect(page.getByLabel("Line 1 unit price")).toHaveValue("");
  expect(commands).toEqual([]);
  expect(failures).toEqual([]);
});

test("a long receiving case fits the order editor and exact quoted totals survive a change of entry mode", async ({ page }, info) => {
  const desktop = info.project.name === "desktop";
  if (desktop) await page.setViewportSize({ width: 1189, height: 757 });
  const { commands, failures } = await setupSleeveOrder(page, "piece");
  const table = page.getByRole("table", { name: "Purchase order lines", exact: true });
  const entry = table.getByRole("group", { name: "Line 1 price entry", exact: true });
  const perPiece = entry.getByRole("button", { name: "Per piece", exact: true });
  const byTotal = entry.getByRole("button", { name: "Total", exact: true });
  const price = table.getByLabel("Line 1 unit price", { exact: true });
  const total = table.getByLabel("Line 1 product total", { exact: true });
  const breakdown = table.getByLabel("Line 1 costs per piece");
  const packaging = table.getByLabel("Line 1 packaging total");
  const checkFit = async () => {
    // Catch overflow in the table's own scroller as well as the application shell.
    expect(await table.evaluate(node => {
      for (let el: Element | null = node; el; el = el.parentElement) {
        if (el.clientWidth && el.scrollWidth > el.clientWidth + 1) return [el.tagName, el.className, el.clientWidth, el.scrollWidth];
      }
      return null;
    })).toBeNull();
    await expect(page.getByRole("button", { name: "Advanced options" })).toBeInViewport({ ratio: 1 });
    await expect(entry).toBeInViewport({ ratio: 1 });
    await expect(breakdown).toBeInViewport({ ratio: 1 });
    expect(await entry.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    const shell = page.locator("[data-app-scroll-container]");
    expect(await shell.evaluate(el => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1);
  };
  await expect(table.getByTestId("select-receive-as-0")).toBeVisible();
  await expect(table.getByLabel("Line 1 order quantity")).toHaveValue("125000");
  await expect(table.getByText("125,000 pcs", { exact: true })).toHaveCount(0);
  await expect(perPiece).toHaveAttribute("aria-pressed", "true");
  await expect(price).toHaveValue("0.0050");
  await expect(page.getByTestId("totals-subtotal")).toHaveText("$625.00");
  await checkFit();
  await expect(breakdown.locator("dd")).toHaveText(["$0.0050", "$0.0000", "$0.0050"]);
  await packaging.fill("5.00");
  await expect(page.getByTestId("totals-subtotal")).toHaveText("$630.00");
  const unitCosts = ["$0.0050", "$0.000040", "$0.005040"];
  await expect(breakdown.locator("dd")).toHaveText(unitCosts);
  await packaging.blur();
  await checkFit();
  await page.screenshot({ path: info.outputPath("po-lines.png") });
  const receive = table.getByTestId("select-receive-as-0");
  expect(await receive.evaluate(el => el.clientWidth)).toBeLessThan(220);
  await expect(receive).toHaveText("Case of 100 Packs");
  expect(await receive.locator("span").first().evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await receive.click();
  await expect(page.getByRole("option", { name: /Case of 100 Packs .*EG-SLV-THK-C5000.*5,000 pcs/ })).toBeVisible();
  await page.keyboard.press("Escape");
  if (desktop) {
    for (const width of [1440, 1024, 900, 1189]) {
      await page.setViewportSize({ width, height: 757 });
      await checkFit();
    }
  }
  await entry.getByRole("button", { name: "Per case" }).click();
  await expect(table.getByLabel("Line 1 order quantity")).toHaveValue("25");
  await expect(breakdown.locator("dd")).toHaveText(unitCosts);
  await expect(packaging).toHaveValue("5.00");
  await checkFit();
  await expect(table.getByLabel("Line 1 pack price")).toHaveValue("25.0000");
  await expect(table.getByText("125,000 pcs", { exact: true })).toBeVisible();
  await perPiece.click();
  await expect(table.getByLabel("Line 1 order quantity")).toHaveValue("125000");
  await expect(price).toHaveValue("0.0050");
  await table.getByRole("button", { name: "Edit vendor quote for line 1" }).click();
  await expect(page.getByText("Vendor quote", { exact: true }).first()).toBeVisible();
  await page.keyboard.press("Escape");
  await byTotal.click();
  await expect(byTotal).toHaveAttribute("aria-pressed", "true");
  await expect(total).toHaveValue("625.00");
  await expect(packaging).toHaveValue("5.00");
  await expect(breakdown.locator("dd")).toHaveText(unitCosts);
  await checkFit();
  await page.mouse.move(0, 0);
  await page.screenshot({ path: info.outputPath("po-total.png") });
  await perPiece.click();
  await expect(price).toHaveValue("0.0050");
  await byTotal.click();
  // $625.01 cannot be reconstructed by multiplying a four-decimal rate.
  await total.fill("");
  await total.pressSequentially("625.01");
  await total.blur();
  await perPiece.click();
  await expect(price).toHaveValue("");
  await expect(table.getByText(/\$625\.01 kept/)).toBeVisible();
  await byTotal.click();
  await expect(total).toHaveValue("625.01");
  await expect(breakdown.locator("dd")).toHaveText(["$0.00500008", "$0.000040", "$0.00504008"]);
  await expect(page.getByTestId("totals-subtotal")).toHaveText("$630.01");
  await packaging.fill("5.009");
  await expect(save(page)).toBeDisabled();
  await expect(breakdown).toHaveCount(0);
  await expect(page.getByTestId("totals-subtotal")).toHaveCount(0);
  await packaging.blur();
  await expect(packaging).toHaveValue("5.009");
  await packaging.fill("0");
  await packaging.blur();
  await expect(page.getByTestId("totals-subtotal")).toHaveText("$625.01");
  expect(commands).toHaveLength(0);
  await save(page).click();
  await expect(page).toHaveURL(/\/purchase-orders\/71\/edit$/);
  expect(commands).toHaveLength(1);
  expect(commands[0].lines).toMatchObject([{
    product_id: 10, expected_receive_variant_id: 21, expected_receive_units_per_variant: 5000, quantity_ordered: 125000,
    pricing: { basis: "extended_total", quantityPieces: 125000, quotedTotalCents: 62501 }, packaging_cost_cents: 0,
  }]);
  expect(commands[0].lines[0]).not.toHaveProperty("catalogWrite");
  await expect(total).toHaveValue("625.01");
  expect(failures).toEqual([]);
});
