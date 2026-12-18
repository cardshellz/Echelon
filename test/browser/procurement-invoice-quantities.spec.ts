import { expect, test, type Locator, type Page } from "@playwright/test";
import { installFixtures } from "./procurement-fixtures";
import { invoiceSourceFixture } from "../fixtures/invoice-source";

const exceptionUrl = "/purchase-orders/17?tab=exceptions";

async function setup(page: Page) {
  const failures = await installFixtures(page);
  let orderedQty = 25000;
  let available = true;
  await page.route("**/api/purchase-orders/17/exceptions*", (route) => route.fulfill({ json: { exceptions: [{
    id: 81, poId: 17, kind: "match_mismatch", severity: "warn", status: "open",
    title: "3-way match discrepancy — Invoice TEST-INV-71", message: "Quantity discrepancy", detectedBy: "system",
    detectedAt: "2026-10-08T12:00:00Z", payload: { invoiceId: 71, mismatchedLineIds: [72] },
  }] } }));
  await page.route("**/api/vendor-invoices/71", (route) => route.fulfill({ json: {
    id: 71, invoiceNumber: "TEST-INV-71", vendorId: 2, vendorName: "Test vendor", status: "paid", currency: "USD",
    invoicedAmountCents: 669375, balanceCents: 0, paidAmountCents: 669375, attachments: [], payments: [],
    poLinks: [{ id: 1, purchaseOrderId: 17, poNumber: "TEST-PO-17" }],
    lines: [{ id: 72, lineNumber: 1, purchaseOrderLineId: 18, sku: "COMPARE-SKU", productName: "Synthetic quantity comparison",
      qtyInvoiced: 12500, qtyOrdered: 12500, qtyReceived: 12500, unitCostCents: 50, unitCostMills: 5023,
      lineTotalCents: 669375, matchStatus: "qty_discrepancy",
      poQuantities: available
        ? { status: "current", purchaseOrderId: 17, purchaseOrderLineId: 18, orderedQty, receivedQty: 25000 }
        : { status: "unavailable" },
    }],
  } }));
  return { failures, correctPo: (quantity: number) => { orderedQty = quantity; }, removePo: () => { available = false; } };
}

async function expectComparison(row: Locator, ordered: string) {
  await expect(row.locator(".ec-bill-order").getByText(ordered, { exact: true })).toBeVisible();
  await expect(row.locator(".ec-bill-received").getByText("25,000", { exact: true })).toBeVisible();
  await expect(row.getByText("12,500", { exact: true })).toBeVisible();
  await expect(row.getByText("$6,693.75", { exact: true })).toBeVisible();
  await expect(row.getByText("$0.5355", { exact: true })).toBeVisible();
  await expect(row.getByText("Qty Mismatch", { exact: true })).toBeVisible();
}

test("keeps current PO counts and original invoice economics consistent through exception, direct, and refreshed views", async ({ page }, testInfo) => {
  const proof = await setup(page);
  await page.goto(exceptionUrl);
  await page.getByRole("link", { name: "Open invoice issues", exact: true }).click();
  const row = page.getByRole("row").filter({ hasText: "COMPARE-SKU" });
  await expectComparison(row, "25,000");
  const table = page.getByRole("table", { name: "Invoice lines", exact: true });
  await expect(row.getByRole("button")).toHaveCount(1);
  await expect(row.getByText("Billed / unit", { exact: true })).toBeVisible({ visible: testInfo.project.name === "mobile" });
  await expect(row.getByRole("button", { name: "Edit invoice line for line 1" })).toBeVisible();
  expect(await table.evaluate(node => node.parentElement!.scrollWidth <= node.parentElement!.clientWidth)).toBe(true);
  await table.screenshot({ path: testInfo.outputPath("invoice-current-po-comparison.png") });
  await page.goto("/ap-invoices/71");
  await expectComparison(row, "25,000");
  proof.correctPo(30000);
  await page.reload();
  await expectComparison(row, "30,000");
  await expect(page.getByRole("heading", { name: "Invoice #TEST-INV-71", exact: true })).toBeVisible();
  expect(proof.failures).toEqual([]);
});

test("keeps a signed PO discount out of product correction and preserves guarded removal", async ({ page }) => {
  const failures = await installFixtures(page);
  const commands: string[] = [];
  let editable = false;
  let removed = false;
  const product = {
    id: 72, lineNumber: 1, purchaseOrderLineId: 18, productName: "Invoice product", qtyInvoiced: 1,
    unitCostCents: 1500, unitCostMills: 150000, lineTotalCents: 1500, matchStatus: "matched",
  };
  const discount = {
    ...product, id: 73, lineNumber: 2, purchaseOrderLineId: 19, productName: "Supplier discount",
    unitCostCents: -125, unitCostMills: null, lineTotalCents: -125,
  };
  await page.route("**/api/vendor-invoices/71", route => route.fulfill({ json: {
    id: 71, invoiceNumber: "BILL-71", vendorId: 2, vendorName: "Test vendor", status: "draft", currency: "USD",
    invoicedAmountCents: removed ? 1500 : 1375, balanceCents: removed ? 1500 : 1375, paidAmountCents: 0,
    lines: removed ? [product] : [product, discount], attachments: [], payments: [],
    poLinks: [{ id: 1, purchaseOrderId: 17, poNumber: "TEST-PO-17" }],
    sourceCapabilities: invoiceSourceFixture("ordinary"),
    capabilities: editable ? { edit: { allowed: true, requiredPermission: "purchasing:edit", code: "AP_INVOICE_EDITABLE", reason: "Editable." } } : {},
  } }));
  await page.route("**/api/vendor-invoice-lines/**", route => {
    const command = `${route.request().method()} ${new URL(route.request().url()).pathname}`;
    commands.push(command);
    if (command !== "DELETE /api/vendor-invoice-lines/73") return route.abort();
    removed = true;
    return route.fulfill({ json: {} });
  });
  await page.goto("/ap-invoices/71?tab=lines");
  const table = page.getByRole("table", { name: "Invoice lines" });
  const row = table.getByRole("row").filter({ hasText: "Supplier discount" });
  await expect(row.getByText("-$1.2500", { exact: true })).toBeVisible();
  await expect(row.getByText("-$1.25", { exact: true })).toBeVisible();
  await expect(row.getByRole("button")).toHaveCount(0);
  await expect(table.getByRole("button", { name: "Edit invoice line for line 1", exact: true })).toBeVisible();
  await expect(table.getByText("$13.75", { exact: true })).toBeVisible();
  editable = true;
  await page.reload();
  const remove = row.getByRole("button", { name: "Remove invoice line 2", exact: true });
  await expect(remove).toBeEnabled();
  await expect(row.getByRole("button")).toHaveCount(1);
  expect(commands).toEqual([]);
  await remove.click();
  await expect(row).toHaveCount(0);
  expect(commands).toEqual(["DELETE /api/vendor-invoice-lines/73"]);
  expect(failures).toEqual([]);
});

test("marks unavailable PO comparisons without presenting the historical count as current", async ({ page }) => {
  const proof = await setup(page);
  proof.removePo();
  await page.goto("/ap-invoices/71");
  const row = page.getByRole("row").filter({ hasText: "COMPARE-SKU" });
  await expect(row.locator(".ec-bill-order").getByText("PO comparison unavailable", { exact: true })).toBeVisible();
  await expect(row.locator(".ec-bill-received").getByText("PO comparison unavailable", { exact: true })).toBeVisible();
  await expect(row.getByText("12,500", { exact: true })).toHaveCount(1);
  await expect(row.getByText("12,500", { exact: true })).toBeVisible();
  expect(proof.failures).toEqual([]);
});
