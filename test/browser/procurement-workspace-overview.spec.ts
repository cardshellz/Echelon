import { expect, test, type Page } from "@playwright/test";
import type { ProcurementWorkspace } from "../../shared/procurement/workspace";
import { installFixtures, po } from "./procurement-fixtures";

const endpoint = "/api/v1/procurement/orders/17";
const overview = "/procurement/orders/17";
const version = "c".repeat(64);
function fixture(): ProcurementWorkspace {
  return {
    version, approvalReview: null,
    order: {
      id: "17", poNumber: "TEST-PO-17", vendorId: "2", vendorName: "Northstar Packaging",
      status: "acknowledged", physicalStatus: "partially_received", financialStatus: "awaiting_approval",
      currency: "USD", totalCents: 200000,
      lines: [
        { id: "1", sku: "KFT-620", productName: "Kraft mailer", orderedPieces: 600, receivedPieces: 200,
          cancelledPieces: 0, openPieces: 400, assignedPieces: 400 },
        { id: "2", sku: "ARC-800", productName: "Card storage box", orderedPieces: 400, receivedPieces: 200,
          cancelledPieces: 0, openPieces: 200, assignedPieces: 200 },
      ],
    },
    balances: {
      orderedPieces: 1000, receivedPieces: 400, cancelledPieces: 0, openPieces: 600,
      assignedPieces: 600, unassignedPieces: 0, pendingPutawayPieces: 20, billedCents: 200000,
      paidCents: 0, creditedCents: 0, outstandingCents: 200000, advanceCents: 60000, unappliedAdvanceCents: 60000,
    },
    sources: {
      shipments: [{ id: "42", number: "TEST-SHIP-42", status: "at_dock", href: "/shipments/42?tab=lines" }],
      receipts: [{ id: "31", number: "TEST-RECEIPT-31", status: "closed", href: "/receiving?open=31" }],
      invoices: [{ id: "71", number: "TEST-INV-71", status: "awaiting_approval", href: "/ap-invoices/71?tab=lines" }],
      payments: [{ id: "8", number: "TEST-PAY-8", status: "recorded", href: "/ap-payments?paymentId=8" }],
    },
    costing: { status: "pending", pendingCount: 1 },
    exceptions: [],
    primaryActionId: "receive",
    actions: [
      { id: "receive", owner: "receiving", label: "Find delivery", href: "/receiving?purchaseOrderId=17" },
      { id: "putaway", owner: "inventory", label: "Open putaway", href: "/receiving?tab=putaway" },
      { id: "review", owner: "purchasing", label: "Order details", href: "/purchase-orders/17?tab=lifecycle" },
      { id: "history", owner: "purchasing", label: "History", href: "/purchase-orders/17?tab=history" },
    ],
  };
}

async function prepare(page: Page, permissions?: string[]) {
  const failures = await installFixtures(page, { permissions });
  const state = { view: fixture(), status: 200, etag: '"' + version + '"', reads: 0 };
  await page.route("**" + endpoint, route => {
    if (route.request().method() !== "GET") return route.fallback();
    state.reads++;
    return route.fulfill({ status: state.status, headers: { ETag: state.etag }, json: state.view });
  });
  await page.route("**/api/purchase-orders?*", route => route.request().method() === "GET"
    ? route.fulfill({ json: { purchaseOrders: [{ ...po(17), createdAt: "2026-01-03T16:00:00Z" }], total: 1 } })
    : route.fallback());
  await page.route("**/api/purchase-orders/17/receive-options", route => route.fulfill({ json: {
    purchaseOrderId: 17, poNumber: "TEST-PO-17", shipmentOptions: [],
    poDirect: { allowed: true, warning: "Direct receipt available." },
  } }));
  return { state, failures };
}

const link = (page: Page, name: string) => page.getByRole("link", { name, exact: true });
const back = (page: Page) => link(page, "Back to order overview #17");

test("overview keeps the list search, filters and keyboard focus through shipment navigation", async ({ page }, info) => {
  const { failures } = await prepare(page);
  await page.goto("/purchase-orders");
  const search = page.getByPlaceholder("Search PO#, reference...");
  const reference = "TEST-PO-17 & cartons 5+2! %23";
  await search.fill(reference);
  await page.getByTestId("scope-all").click();
  const selected = link(page, "Overview for TEST-PO-17");
  await selected.focus();
  await page.keyboard.press("Enter");
  const workspace = page.getByTestId("procurement-order-workspace");
  await expect(workspace.getByRole("heading", { level: 1 })).toHaveText("Northstar Packaging");
  await expect(workspace.getByLabel("Order balances")).toContainText("$2,000.00");
  await expect(workspace.getByLabel("Order balances").getByText("400", { exact: true })).toBeVisible();
  await expect(workspace.getByRole("link", { name: "Find delivery" })).toHaveCount(1);
  await expect(workspace.locator("form")).toHaveCount(0);
  await page.evaluate(() => document.fonts.ready);
  await expect(page.getByRole("navigation", { name: "Order navigation" })).toBeInViewport();
  await workspace.getByText("Kraft mailer", { exact: true }).click();
  await expect(workspace.getByText("Open", { exact: true }).first()).toBeVisible();
  await workspace.getByText("Kraft mailer", { exact: true }).click();
  await page.screenshot({ path: info.outputPath("overview.png") });
  const shipment = link(page, "TEST-SHIP-42");
  await shipment.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("tab", { name: /^Lines/ })).toHaveAttribute("data-state", "active");
  await page.reload();
  await back(page).click();
  await expect(shipment).toBeFocused();
  await page.getByRole("navigation", { name: "Order navigation" }).getByRole("link").click();
  await expect(search).toHaveValue(reference);
  await expect(page).toHaveURL(/scope=all/);
  await expect(selected).toBeFocused();
  expect(failures).toEqual([]);
});

test("reads lead to the original receiving, putaway and payment screens with no commands", async ({ page }) => {
  const { failures } = await prepare(page);
  await page.goto(overview);
  await link(page, "Find delivery").click();
  await expect(page).toHaveURL(/receiving\?purchaseOrderId=17/);
  await expect(page.getByRole("dialog")).toContainText("TEST-PO-17");
  await page.reload();
  await expect(page.getByRole("dialog")).toContainText("TEST-PO-17");
  await page.goBack();
  await expect(link(page, "Find delivery")).toBeFocused();
  await link(page, "TEST-RECEIPT-31").click();
  await expect(page.getByRole("dialog").getByRole("heading", { name: /^Receipt TEST-RECEIPT-31/ })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(link(page, "TEST-RECEIPT-31")).toBeFocused();
  await link(page, "Open putaway").click();
  await expect(page.getByTestId("tab-putaway-queue")).toHaveAttribute("data-state", "active");
  await link(page, "Return to order overview #17").click();
  await expect(link(page, "Open putaway")).toBeFocused();
  await link(page, "TEST-PAY-8").click();
  await expect(page.getByRole("dialog", { name: /Payment #8/ })).toBeVisible();
  await page.keyboard.press("Escape");
  await link(page, "Return to order overview #17").click();
  await expect(link(page, "TEST-PAY-8")).toBeFocused();
  expect(failures).toEqual([]);
});

test("zero, unknown and restricted values stay distinct, including a narrow dark appearance", async ({ page }, info) => {
  const { state, failures } = await prepare(page, ["purchasing:view"]);
  const view = state.view;
  view.order.vendorName = "LongName".repeat(14);
  view.order.lines[0].productName = "LongItem".repeat(20);
  view.balances.openPieces = null;
  view.balances.outstandingCents = null;
  view.balances.receivedPieces = 0;
  view.sources.receipts[0].href = null;
  view.primaryActionId = null;
  view.actions = [];
  view.exceptions = [{ owner: "ap", sourceId: null, code: "REVIEW", message: "Check the invoice allocations." }];
  await page.goto(overview);
  const area = page.getByTestId("procurement-order-workspace");
  await expect(area.getByText(/Check the invoice allocations/)).toBeVisible();
  await expect(area.getByLabel("Order balances").getByText("0", { exact: true })).toBeVisible();
  await expect(area.getByLabel("Order balances").getByText("Unavailable")).toBeVisible();
  await expect(link(page, "TEST-RECEIPT-31")).toHaveCount(0);
  await expect(area.getByText("TEST-RECEIPT-31")).toBeVisible();
  await expect(link(page, "Find delivery")).toHaveCount(0);
  await area.getByText("Balance details").click();
  await expect(area.getByText("$0.00", { exact: true }).first()).toBeVisible();
  await expect(area.getByText("$600.00", { exact: true }).first()).toBeVisible();
  await page.evaluate(() => document.documentElement.classList.add("dark"));
  await page.setViewportSize({ width: 320, height: 700 });
  expect(await page.locator("[data-app-scroll-container]").evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath("narrow-dark.png") });
  expect(failures).toEqual([]);
});

test("a failed refresh or mismatched response hides old data and permissions until a verified read", async ({ page }) => {
  const { state, failures } = await prepare(page);
  await page.goto(overview);
  const area = page.getByTestId("procurement-order-workspace");
  await expect(area).toBeVisible();
  state.status = 503;
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(page.getByText("The order could not be loaded. Try again.")).toBeVisible();
  await expect(area).toHaveCount(0);
  state.status = 200;
  state.etag = '"wrong"';
  const retry = page.getByRole("button", { name: "Retry order" });
  await retry.click();
  await expect(page.getByText(/version could not be verified/)).toBeVisible();
  await expect(retry).toBeFocused();
  await expect(area).toHaveCount(0);
  state.etag = '"' + version + '"';
  await retry.click();
  await expect(area).toBeVisible();
  state.status = 403;
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(page.getByText(/no longer have access/)).toBeVisible();
  await expect(area).toHaveCount(0);
  await expect(retry).toHaveCount(0);
  expect(failures).toEqual([]);
});

test("a malformed address does not fetch or redirect an order", async ({ page }) => {
  const { failures } = await prepare(page);
  const attempts: string[] = [];
  page.on("request", request => {
    if (new URL(request.url()).pathname.startsWith("/api/v1/procurement/orders/")) attempts.push(request.url());
  });
  await page.goto("/procurement/orders/17x?returnTo=https://unused.invalid");
  await expect(page.getByText("This order link is invalid.")).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Order navigation" }).getByRole("link")).toHaveAttribute("href", "/purchase-orders");
  expect(attempts).toEqual([]);
  expect(failures).toEqual([]);
});

test("a purchasing approval opens the original review without submitting it", async ({ page }) => {
  const { state, failures } = await prepare(page);
  const expectedUpdatedAt = "2026-10-18T12:00:00.000Z";
  Object.assign(state.view.order, { status: "pending_approval", physicalStatus: "draft" });
  state.view.primaryActionId = "approve";
  state.view.approvalReview = { expectedUpdatedAt, expectedTotalCents: 200000, expectedLinesFingerprint: "a".repeat(64) };
  state.view.actions = [{ id: "approve", owner: "purchasing", href: "/purchase-orders/17?tab=lifecycle", label: "Review approval" }];
  await page.route("**/api/purchase-orders/17", route => route.request().method() === "GET"
    ? route.fulfill({ json: { ...po(17), status: "pending_approval", physicalStatus: "draft", totalCents: 200000, updatedAt: expectedUpdatedAt,
      currency: "USD", vendor: { name: "Northstar Packaging" }, approvalLinesFingerprint: "a".repeat(64),
      lines: state.view.order.lines.map(row => ({ id: Number(row.id), lineType: "product", orderQty: row.orderedPieces,
        sku: row.sku, productName: row.productName, unitCostCents: 200, lineTotalCents: row.id === "1" ? 120000 : 80000 })) } })
    : route.fallback());
  await page.goto(overview);
  await expect(page.getByRole("button", { name: /approve/i })).toHaveCount(0);
  await link(page, "Review approval").click();
  await expect(page.getByRole("tab", { name: "Lifecycle" })).toHaveAttribute("data-state", "active");
  await expect(page.getByRole("button", { name: "Approve", exact: true })).toBeEnabled();
  await back(page).click();
  await expect(link(page, "Review approval")).toBeFocused();
  expect(failures).toEqual([]);
});

test("the existing draft editor keeps input on a declined cancellation and restores the overview on exit", async ({ page }) => {
  const { state, failures } = await prepare(page);
  Object.assign(state.view.order, { status: "draft", physicalStatus: "draft" });
  state.view.primaryActionId = "edit";
  state.view.actions = [{ id: "edit", owner: "purchasing", href: "/purchase-orders/17/edit", label: "Edit draft" }];
  const draft = { ...po(17), status: "draft", physicalStatus: "draft", source: "manual", updatedAt: "2026-10-18T12:00:00.000Z",
    vendor: { id: 2, code: "TEST", name: "Test vendor", isActive: 1 },
    lines: [{ id: 9, purchaseOrderId: 17, lineType: "fee", status: "open", description: "Handling",
      orderQty: 1, unitCostMills: 100000, unitCostCents: 1000, totalProductCostCents: 1000, packagingCostCents: 0, parentLineId: null }] };
  await page.route("**/api/purchase-orders/17", route => route.request().method() === "GET"
    ? route.fulfill({ json: draft }) : route.fallback());
  await page.goto(overview);
  await link(page, "Edit draft").click();
  const input = page.getByTestId("input-line-description-0");
  await input.fill("Supplier handling fee");
  await expect(page.getByText(/unsaved changes/)).toBeVisible();
  const cancel = page.getByRole("button", { name: "Cancel", exact: true }).first();
  page.once("dialog", dialog => dialog.dismiss());
  await cancel.click();
  await expect(input).toHaveValue("Supplier handling fee");
  page.once("dialog", dialog => dialog.accept());
  await cancel.click();
  await expect(link(page, "Edit draft")).toBeFocused();
  expect(failures).toEqual([]);
});

test("the order details adapter returns to the original tab after a nested visit", async ({ page }) => {
  const { failures } = await prepare(page);
  await page.goto("/purchase-orders/17?tab=history");
  await link(page, "Order overview").click();
  await link(page, "Open putaway").click();
  await expect(page.getByTestId("tab-putaway-queue")).toHaveAttribute("data-state", "active");
  await link(page, "Return to order overview #17").click();
  await expect(link(page, "Open putaway")).toBeFocused();
  await link(page, "Back to TEST-PO-17").click();
  await expect(page.getByRole("tab", { name: "History" })).toHaveAttribute("data-state", "active");
  await expect(link(page, "Back to purchase orders")).toBeVisible();
  expect(failures).toEqual([]);
});

test("an actor without purchasing access cannot start the read", async ({ page }) => {
  const { state, failures } = await prepare(page, ["inventory:view"]);
  await page.goto(overview);
  await expect(page.getByTestId("staff-access-notice")).toBeVisible();
  expect(state.reads).toBe(0);
  expect(failures).toEqual([]);
});
