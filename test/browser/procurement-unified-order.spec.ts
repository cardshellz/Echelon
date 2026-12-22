import { expect, test, type Page } from "@playwright/test";
import { procurementWorkspaceSchema, type ProcurementWorkspace } from "../../shared/procurement/workspace";
import { installFixtures, po } from "./procurement-fixtures";

const overview = "/procurement/orders/17";
const version = "b".repeat(64);
const items = [
  ["EG-SLV-THK", "Easy Glide Soft Sleeves for Thick Trading Cards", 125000, 62500, 0],
  ["SHLZ-TOP-100PT", "100PT 3×4 Premium Toploader - UV Shield - Blue Hint", 20000, 228800, 19000],
  ["SHLZ-TOP-130PT", "130PT 3×4 Premium Toploader - UV Shield - Blue Hint", 12500, 204000, 22000],
  ["SHLZ-MAG-55PT-SLV", "Magnetic Holder 55PT w/ Precise-Fit Notched Sleeve", 6250, 368750, 27000],
  ["GLV-TOP-130PT", "Glove-Fit Sleeve Toploader 130PT-180PT", 125000, 123750, 11500],
  ["GLV-TOP-35PT", "Glove-Fit Sleeve Toploader 35PT-100PT", 250000, 247500, 14400],
  ["QUAD-BOX-DIV-WHT", 'Trading Card Dividers 4.4"x3" - White', 12500, 86250, 10500],
] as const;

async function prepare(page: Page, freight: number | null = null) {
  const failures = await installFixtures(page);
  const lines = items.map(([sku, productName, orderedPieces], index) => ({
    id: String(index + 1), sku, productName, orderedPieces, receivedPieces: 0,
    cancelledPieces: 0, openPieces: orderedPieces, assignedPieces: 0,
  }));
  const view: ProcurementWorkspace = {
    version, approvalReview: null,
    order: { id: "17", poNumber: "PO-20261222-001", vendorId: "2", vendorName: "JIN OU HP CO LTD", status: "approved",
      physicalStatus: "draft", financialStatus: "unbilled", currency: "USD", totalCents: 1425950, lines },
    balances: { orderedPieces: 551250, receivedPieces: 0, cancelledPieces: 0, openPieces: 551250, assignedPieces: 0,
      unassignedPieces: 551250, pendingPutawayPieces: 0, billedCents: 0, paidCents: 0, creditedCents: 0,
      outstandingCents: 0, advanceCents: 0, unappliedAdvanceCents: 0 },
    sources: { shipments: [], receipts: [], invoices: [], payments: [] },
    costing: { status: "no_requests", pendingCount: 0 }, exceptions: [],
    completion: {
      state: "open", label: "Open",
      physical: { state: "open", label: "Awaiting goods", detail: "Receive the outstanding pieces or review a short delivery.", actionId: null },
      financial: { state: "open", label: "Bills pending", detail: "Review supplier invoices, payments and credits.", actionId: "invoices" },
      costing: { state: "open", label: "Provisional", detail: "Review and approve final costs.", actionId: "costing" },
    },
    primaryActionId: "dispatch",
    actions: [
      { id: "dispatch", owner: "purchasing", label: "PO sending options", href: "/purchase-orders/17?tab=lifecycle" },
      { id: "invoices", owner: "ap", label: "Bills", href: "/purchase-orders/17?tab=invoices" },
      { id: "payments", owner: "ap", label: "Payments", href: "/purchase-orders/17?tab=payments" },
      { id: "shipments", owner: "shipping", label: "Shipments and costs", href: "/purchase-orders/17?tab=shipments" },
      { id: "costing", owner: "costing", label: "Review final costs", href: "/purchase-orders/17?tab=lifecycle&review=costing" },
    ],
    lineCosts: { adjustmentCents: 0, landedIssue: null,
      lines: items.map(([, , pieces, productCents, packagingCents], index) => {
        const orderCents = productCents + packagingCents;
        const landed = freight === null ? null : { totalCents: orderCents + freight, pieces };
        return { lineId: lines[index].id, orderCents, unitMills: null, billing: null, landed,
          components: { source: "order", status: landed ? "estimate" : "shipping_pending", pieces, productCents,
            packagingCents, adjustmentCents: 0, inboundCents: freight, landedCents: landed?.totalCents ?? null } };
      }) },
  };
  procurementWorkspaceSchema.parse(view);
  const purchase = { ...po(17), ...view.order, id: 17, vendorId: 2, vendor: { name: view.order.vendorName },
    subtotalCents: view.order.totalCents, updatedAt: "2026-12-22T12:00:00.000Z",
    lines: lines.map((line, i) => ({ ...line, id: i + 1, lineNumber: i + 1, status: "open", lineType: "product",
      orderQty: line.orderedPieces, receivedQty: 0, lineTotalCents: view.lineCosts!.lines[i].orderCents })) };
  await page.route("**/api/v1/procurement/orders/17", route => route.fulfill({
    json: view, headers: { ETag: '"' + version + '"', "Preference-Applied": 'include="line-cost-components"' },
  }));
  await page.route("**/api/purchase-orders/17", route => route.request().method() === "GET"
    ? route.fulfill({ json: purchase }) : route.fallback());
  return { failures, view, purchase };
}

test("JIN OU order has a single workspace and never treats missing inbound as free", async ({ page }, info) => {
  const { failures } = await prepare(page);
  await page.goto(overview);
  const area = page.getByTestId("procurement-order-workspace");
  await expect(area.getByRole("heading", { name: "JIN OU HP CO LTD" })).toBeVisible();
  await expect(area.getByText("Review supplier delivery")).toHaveCount(0);
  await expect(area.getByText("PO sending options")).toHaveCount(0);
  await expect(area.getByRole("button", { name: "Edit PO", exact: true })).toBeVisible();
  await expect(area.getByRole("button", { name: "Skip sending" })).toBeVisible();
  await expect(area.getByRole("tab", { name: "Order lines (7)" })).toHaveAttribute("aria-selected", "true");
  await page.screenshot({ path: info.outputPath("order.png"), fullPage: true });
  for (const name of ["Bills & payments", "Shipments", "Receipts", "History", "Unit costs"]) {
    await area.getByRole("tab", { name, exact: true }).click();
    await expect(area.getByRole("tabpanel")).toHaveCount(1);
    await expect(area.getByRole("tab", { name, exact: true })).toHaveAttribute("aria-selected", "true");
    await expect(page).toHaveURL(/procurement\/orders\/17\?tab=/);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  }
  await expect(area.getByText("Shipping pending", { exact: true })).toBeVisible();
  const row = area.locator("summary").filter({ hasText: "GLV-TOP-35PT" });
  await expect(row).toContainText("$0.00990");
  await expect(row).toContainText("$0.00058");
  await expect(row).toContainText("Pending");
  await page.screenshot({ path: info.outputPath("costs.png"), fullPage: true });
  await row.click();
  await expect(area.getByText("$144.00", { exact: true }).first()).toBeVisible();
  await page.reload();
  await expect(area.getByRole("tab", { name: "Unit costs" })).toHaveAttribute("aria-selected", "true");
  await expect(area.getByText("$144.00", { exact: true }).first()).toBeVisible();
  expect(failures).toEqual([]);
});

test("shipping and packaging use five decimals while order totals retain all cents", async ({ page }, info) => {
  const { failures } = await prepare(page, 25000);
  await page.goto(overview + "?tab=costs");
  const row = page.locator("summary").filter({ hasText: "GLV-TOP-35PT" });
  await expect(row).toContainText("$0.00100");
  await expect(row).toContainText("$0.01148");
  await expect(page.getByText("$16,009.50", { exact: true })).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: info.outputPath("allocated.png"), fullPage: true });
  expect(failures).toEqual([]);
});

test("conflicting order snapshots cannot be edited", async ({ page }) => {
  const { purchase, failures } = await prepare(page);
  purchase.totalCents = 1425951;
  await page.goto(overview);
  await expect(page.getByText(/summary no longer agree/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Edit PO" })).toHaveCount(0);
  expect(failures).toEqual([]);
});
