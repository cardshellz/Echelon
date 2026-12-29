import { expect, test, type Locator, type Page } from "@playwright/test";
import { orderProgressPreference, procurementWorkspaceSchema } from "../../shared/procurement/workspace";
import { jinOuOrderStatus, type JinOuStage } from "../fixtures/jin-ou-order-status";
import { installFixtures } from "./procurement-fixtures";

const overview = "/procurement/orders/17";
const bills = "Bills & payments";
const shipments = "Shipments & receipts";

async function openOrder(page: Page, stage: JinOuStage, match?: "current" | "superseded") {
  const failures = await installFixtures(page);
  const { view: base, order, editor, invoice, payment, relationships, shipmentCosts } = jinOuOrderStatus(stage);
  const fingerprint = "a".repeat(64);
  const title = "3-way match discrepancy — Invoice INV-20261108-001";
  const view = match ? procurementWorkspaceSchema.parse({
    ...base,
    exceptions: [{ owner: "purchasing", code: "PO_OPEN_MATCH_MISMATCH", sourceId: "17", message: title }],
    lineCosts: { ...base.lineCosts, awaitingExceptions: [{ index: 0, id: "91", sourceFingerprint: fingerprint }] },
    actions: [...base.actions, { id: "exceptions", owner: "purchasing", label: "Review purchasing exceptions", href: "/purchase-orders/17?tab=exceptions" }],
  }) : base;
  const exceptions = match ? [{ id: 91, poId: 17, kind: "match_mismatch", title, status: "open", severity: "warn", detectedBy: "system",
    payload: { sourceVersion: 1, invoiceId: invoice.id, matchStatuses: ["over_billed"],
      sourceFingerprint: match === "current" ? fingerprint : "b".repeat(64) } }] : [];
  const receipts = relationships.receiptLines.map(line => ({
    id: line.id, receivingOrderId: line.receiptId, purchaseOrderLineId: line.purchaseLineId, qtyReceived: line.receivedUnits,
  }));
  const responses = new Map<string, unknown>([
    ["/api/purchase-orders/17", order],
    ["/api/purchase-orders/17/exceptions", { exceptions }],
    ["/api/purchase-orders/17/quantity-amendment", editor],
    ["/api/purchase-orders/17/financial-evidence", order.financialWorkflow.evidence],
    ["/api/purchase-orders/17/invoices", { invoices: [invoice] }],
    ["/api/purchase-orders/17/payments", { payments: [payment] }],
    ["/api/purchase-orders/17/deposits", { purchaseOrderId: 17, currency: "USD", poTotalCents: order.totalCents,
      totalDepositCents: 0, appliedDepositCents: 0, unappliedDepositCents: 0, deposits: [] }],
    ["/api/purchase-orders/17/shipments", relationships.shipments],
    ["/api/purchase-orders/17/shipment-costs", shipmentCosts],
    ["/api/purchase-orders/17/shipment-cost-summary", shipmentCosts.summary],
    ["/api/purchase-orders/17/receipts", { receipts }],
    ["/api/procurement/relationships/purchase/17", relationships],
  ]);
  await page.route("**/api/**", route => {
    const request = route.request();
    if (request.method() !== "GET") return route.fallback();
    const path = new URL(request.url()).pathname;
    if (path === "/api/v1/procurement/orders/17") {
      if (request.headers().prefer !== orderProgressPreference) failures.push("Order progress was not requested");
      return route.fulfill({ json: view, headers: { ETag: '"' + view.version + '"', "Preference-Applied": orderProgressPreference } });
    }
    return responses.has(path) ? route.fulfill({ json: responses.get(path) }) : route.fallback();
  });
  await page.goto(overview);
  const area = page.getByTestId("procurement-order-workspace");
  await expect(area.getByRole("heading", { name: "JIN OU HP CO LTD" })).toBeVisible();
  return { area, failures };
}

async function selectTab(area: Locator, name: string) {
  const tab = area.getByRole("tab", { name, exact: true });
  await tab.click();
  await expect(tab).toHaveAttribute("aria-selected", "true");
  const panel = area.getByRole("tabpanel");
  await expect(panel).toHaveCount(1);
  await expect(panel).toBeInViewport();
  return panel;
}

async function expectOrdinaryDelivery(area: Locator) {
  await expect(area.getByText(/Needs attention|Check bills|Balance details|Settle the supplier invoice|review a short delivery/i)).toHaveCount(0);
  await expect(area.getByText(/billed pieces unmatched|without a matching receipt/i)).toHaveCount(0);
  await expect(area.getByRole("button", { name: /^Compare / })).toHaveCount(0);
}

test("JIN OU fully billed before receiving shows the balance and usable document tabs without twelve false alarms", async ({ page }, info) => {
  const { area, failures } = await openOrder(page, "before");
  await expect(area).toContainText("PO-20261108-001");
  await expect(area).toContainText("$35,675.80");
  await expect(area).toContainText("All products invoiced");
  const financial = area.getByRole("region", { name: "Financial" });
  await expect(financial).toContainText("30% paid");
  await expect(financial).toContainText("$10,702.74 paid");
  await expect(financial).toContainText("$24,973.06 balance");
  await expect(financial).not.toContainText(/Credited|deposit/i);
  const physical = area.getByRole("region", { name: "Physical" });
  await expect(physical).toContainText("Awaiting delivery");
  await expect(physical).toContainText("0 received");
  await expect(physical).toContainText("632,900 ordered");
  await expectOrdinaryDelivery(area);
  await expect(area.getByRole("link", { name: /^(Bills & payments|Shipments and costs)$/ })).toHaveCount(0);
  await expect(area.getByRole("tab", { name: "Order lines (12)" })).toHaveAttribute("aria-selected", "true");
  await expect(area.getByRole("tabpanel").locator("summary")).toHaveCount(12);
  if (info.project.name === "desktop") await page.setViewportSize({ width: 1380, height: 1020 });
  await page.screenshot({ path: info.outputPath("jin-ou-before-delivery.png"), fullPage: true });

  const billsPanel = await selectTab(area, bills);
  await expect(billsPanel).toContainText("INV-20261108-001");
  await expect(billsPanel).toContainText("TEST-PAY-5");
  const balance = billsPanel.getByLabel("This order’s balance");
  await expect(balance).toBeInViewport();
  await expect(balance).toContainText("$24,973.06");
  await expect(balance).not.toContainText(/Supplier credits|deposits/i);
  await expect(billsPanel.getByRole("link", { name: "Open invoice", exact: true })).toHaveAttribute("href", /\/ap-invoices\/71/);
  await page.screenshot({ path: info.outputPath("jin-ou-bills.png") });
  const products = billsPanel.getByText("Invoiced PO lines (12)");
  await products.click();
  await expect(billsPanel.getByRole("listitem").filter({ hasText: "SHLZ-TOP-75PT-CLR" })).toContainText("28,800 pcs");
  await products.click();
  const shippingPanel = await selectTab(area, shipments);
  await expect(shippingPanel).toContainText("No receipts linked to this PO yet.");
  await expect(shippingPanel.getByText(/Still expected/).first()).toBeInViewport();
  await expect(shippingPanel).toContainText("632,900");
  await page.screenshot({ path: info.outputPath("jin-ou-shipments.png") });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  await page.goto(overview + "?tab=receipts");
  await expect(area.getByRole("tab", { name: shipments })).toHaveAttribute("aria-selected", "true");
  await expect(area.getByRole("tabpanel")).toContainText("No receipts linked to this PO yet.");
  expect(failures).toEqual([]);
});

test("a verified receipt-only match is still available with its history", async ({ page }) => {
  const { area, failures } = await openOrder(page, "before", "current");
  await expectOrdinaryDelivery(area);
  const panel = await selectTab(area, bills);
  await panel.getByRole("button", { name: "Invoice matching records" }).click();
  await expect(area.getByRole("tab", { name: "Invoice matching", selected: true })).toBeVisible();
  await area.getByText("Awaiting delivery · View original match record").click();
  await expect(area.getByRole("heading", { name: /3-way match discrepancy/ })).toBeVisible();
  expect(failures).toEqual([]);
});

test("a newer match result for the same record stays in the exception count", async ({ page }) => {
  const { area, failures } = await openOrder(page, "before", "superseded");
  const panel = await selectTab(area, "Exceptions (1)");
  await expect(panel.getByRole("heading", { name: /3-way match discrepancy/ })).toBeVisible();
  expect(failures).toEqual([]);
});

test("partial delivery keeps remaining billed pieces pending and retains the full five-decimal landed cost breakdown", async ({ page }) => {
  const { area, failures } = await openOrder(page, "partial");
  const physical = area.getByRole("region", { name: "Physical" });
  await expect(physical).toContainText("604,100 received");
  await expect(physical).toContainText("28,800 still expected");
  await expectOrdinaryDelivery(area);
  const costs = await selectTab(area, "Unit costs");
  const first = costs.locator("summary").filter({ hasText: "TICKET-37" });
  for (const value of ["$0.16640", "$0.00640", "$0.00100", "$0.17380"]) await expect(first).toContainText(value);
  await first.click();
  const line = costs.locator("details[open]").filter({ hasText: "TICKET-37" });
  for (const value of ["$2,080.00", "$80.00", "$12.50", "$2,172.50"]) {
    await expect(line.getByText(value, { exact: true }).first()).toBeVisible();
  }
  await expect(costs.locator("summary").filter({ hasText: "SHLZ-TOP-75PT-CLR" })).toContainText("Pending");
  const deliveries = await selectTab(area, shipments);
  const history = deliveries.getByRole("region", { name: "Receipts" });
  await expect(history.getByRole("link", { name: "RO #31" })).toHaveCount(1);
  const posted = history.getByRole("listitem").first();
  await expect(posted.locator("summary")).toContainText("11 PO lines · 604,100 pieces posted");
  await posted.locator("summary").click();
  await expect(posted).toContainText("12,500 pieces posted");
  await expect(posted).toContainText("Recorded / piece · Not recorded");
  expect(failures).toEqual([]);
});

test("closing the same remaining quantity short sends only that billed line to review", async ({ page }) => {
  const { area, failures } = await openOrder(page, "short");
  const review = area.getByRole("region", { name: "Needs attention" });
  await expect(review).toContainText("28,800");
  await expect(review.getByRole("button", { name: /^Compare / })).toHaveCount(1);
  await expect(review.getByRole("link", { name: "Open INV-20261108-001" })).toHaveAttribute("href", /\/ap-invoices\/71\?/);
  await review.getByRole("button", { name: "Compare SHLZ-TOP-75PT-CLR" }).click();
  const selected = area.locator("details[open] summary").filter({ hasText: "SHLZ-TOP-75PT-CLR" });
  await expect(selected).toBeFocused();
  await expect(selected).toBeInViewport();
  expect(failures).toEqual([]);
});

test("an actual supplier credit remains distinct from cash paid and reduces the order balance", async ({ page }) => {
  const { area, failures } = await openOrder(page, "credit");
  const financial = area.getByRole("region", { name: "Financial" });
  await expect(financial).toContainText("Credited · $50.00");
  await expect(financial).toContainText("$10,702.74 paid");
  await expect(financial).toContainText("$24,923.06 balance");
  const panel = await selectTab(area, bills);
  const balance = panel.getByLabel("This order’s balance");
  await expect(balance).toContainText("Supplier credits");
  await expect(balance).toContainText("$50.00");
  await expect(balance).not.toContainText(/deposits/i);
  expect(failures).toEqual([]);
});

test("the approved JIN OU order still opens the full editor and protects invoiced products", async ({ page }) => {
  const { area, failures } = await openOrder(page, "before");
  await area.getByRole("button", { name: "Edit PO", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Edit purchase order" });
  const table = dialog.getByRole("table", { name: "Edit PO lines" });
  await expect(table.getByLabel("Quantity (pieces)")).toHaveCount(12);
  await expect(table.getByLabel("Quantity (pieces)").first()).toHaveValue("12500");
  await expect(table.getByLabel("Product price per piece (USD)").first()).toHaveValue("0.1664");
  await expect(table.getByLabel("Packaging total (USD)").first()).toHaveValue("80.00");
  await expect(table.getByRole("button", { name: "Remove line 1", exact: true })).toBeDisabled();
  await dialog.getByRole("tab", { name: "Order details" }).click();
  await expect(dialog.getByRole("button", { name: "Edit delivery dates" })).toBeVisible();
  await dialog.getByRole("tab", { name: "Charges & discounts" }).click();
  await expect(dialog).toContainText("$35,675.80");
  await dialog.getByRole("tab", { name: "Notes & references" }).click();
  await expect(dialog).toContainText("Supplier notes");
  await dialog.getByRole("tab", { name: "Line items" }).click();
  const unitCosts = table.getByLabel("Line 1 costs per piece").locator("dd");
  await expect(unitCosts).toHaveText(["$0.16640", "$0.00640", "$0.17280"]);
  await table.getByLabel("Packaging total (USD)").first().fill("100.00");
  await expect(unitCosts).toHaveText(["$0.16640", "$0.00800", "$0.17440"]);
  await expect(dialog.getByRole("button", { name: "Review changes", exact: true })).toBeEnabled();
  expect(failures).toEqual([]);
});
