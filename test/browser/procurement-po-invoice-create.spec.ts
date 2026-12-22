import { expect, test, type Page } from "@playwright/test";
import { installFixtures, po } from "./procurement-fixtures";

async function setup(page: Page) {
  const failures = await installFixtures(page);
  const requests: Array<{ key: string; body: Record<string, unknown> }> = [];
  const purchase = { ...po(17), currency: "USD", totalCents: 33_333, paymentTermsDays: null, paymentTermsType: "net" };
  let suggestions = 0;
  await page.route("**/api/purchase-orders/17", route => route.fulfill({ json: purchase }));
  await page.route("**/api/purchase-orders/17/invoices", route => route.fulfill({ json: {
    invoices: [{ id: 71, vendorId: 2, invoiceNumber: "SHARED-71", status: "paid", invoicedAmountCents: 65_000, allocatedAmountCents: 100 }],
  } }));
  await page.route("**/api/vendor-invoices/next-number", route => {
    suggestions++;
    return route.fulfill({ json: { invoiceNumber: "TEST-INVOICE-17" } });
  });
  await page.route("**/api/vendor-invoices", route => {
    const request = route.request();
    if (request.method() !== "POST") return route.fallback();
    requests.push({ key: request.headers()["idempotency-key"], body: request.postDataJSON() });
    if (requests.length === 1) return route.abort("failed");
    return route.fulfill({ status: 201, json: { id: 71, vendorId: 2, invoiceNumber: "TEST-INVOICE-17", currency: "USD" } });
  });
  await page.goto("/purchase-orders/17");
  const open = () => page.getByRole("button", { name: "Create Invoice", exact: true }).first().click();
  const dialog = page.getByRole("dialog", { name: "Create Invoice from PO" });
  return { failures, requests, open, dialog, suggestions: () => suggestions };
}

test("another linked bill requires explicit confirmation and a lost AP reply keeps the reviewed request", async ({ page }) => {
  const { failures, requests, open, dialog, suggestions } = await setup(page);
  await open();
  await expect(dialog).toContainText("PO total $333.33");
  await expect(dialog).not.toContainText("100% billed");
  await expect(dialog.getByRole("link", { name: "Open SHARED-71" })).toBeVisible();
  const create = dialog.getByRole("button", { name: "Create Invoice", exact: true });
  await expect(create).toBeDisabled();
  await dialog.getByRole("button", { name: "50% Deposit" }).click();
  await expect(dialog.getByLabel("Notes")).toHaveValue(/\$166\.67 of \$333\.33/);
  await expect(dialog).toContainText("The billed amount stays the same");
  await dialog.getByRole("checkbox").check();
  await create.click();
  await expect(dialog.getByRole("button", { name: "Retry saved invoice" })).toBeEnabled();
  await expect(dialog.getByLabel("Invoice Number *")).toBeDisabled();
  expect(requests).toHaveLength(1);
  expect(requests[0].body).toMatchObject({ vendorId: 2, poIds: [17], invoiceNumber: "TEST-INVOICE-17", currency: "USD" });
  expect(requests[0].body).not.toHaveProperty("invoicedAmountCents");
  expect(requests[0].body).not.toHaveProperty("paymentTermsDays");
  await page.reload();
  await open();
  await dialog.getByRole("button", { name: "Retry saved invoice" }).click();
  await expect(page).toHaveURL(/\/ap-invoices\/71(?:\?|$)/);
  expect(requests).toHaveLength(2);
  expect(requests[1]).toEqual(requests[0]);
  expect(requests[0].key).toMatch(/^po-invoice-/);
  expect(suggestions()).toBe(1);
  expect(failures).toEqual([]);
});

test("missing billing evidence disables creation and a failed suggested number has a manual fallback", async ({ page }) => {
  const { failures, open, dialog, requests } = await setup(page);
  await page.route("**/api/vendor-invoices/next-number", route => route.fulfill({ status: 503, json: {} }));
  await page.route("**/api/purchase-orders/17/invoices", route => route.fulfill({ status: 503, json: {} }));
  await page.reload();
  await open();
  await expect(dialog).toContainText("No invoice number could be suggested");
  await dialog.getByLabel("Invoice Number *").fill("SUPPLIER-REF");
  await expect(dialog).toContainText("Check the linked bills");
  await expect(dialog.getByRole("button", { name: "Create Invoice", exact: true })).toBeDisabled();
  expect(requests).toHaveLength(0);
  expect(failures).toEqual([]);
});
