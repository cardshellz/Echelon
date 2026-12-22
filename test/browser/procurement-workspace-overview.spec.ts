import { expect, test, type Page } from "@playwright/test";
import type { ProcurementWorkspace } from "../../shared/procurement/workspace";
import { installFixtures, po } from "./procurement-fixtures";
import { expectStaffHeading } from "./fixtures/staff-typography";

const endpoint = "/api/v1/procurement/orders/17";
const overview = "/procurement/orders/17";
const version = "c".repeat(64);
function progress(): NonNullable<ProcurementWorkspace["completion"]> {
  return {
    state: "open", label: "In progress",
    physical: { state: "open", label: "Partially received", detail: "600 pieces still expected.", actionId: "receive" },
    financial: { state: "review_required", label: "Approval needed", detail: "Review the supplier invoice.", actionId: "invoices" },
    costing: { state: "open", label: "Provisional costs", detail: "Review final costs after receiving.", actionId: null },
  };
}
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

function comparisonFixture(): ProcurementWorkspace {
  const view = fixture();
  const items = [
    { id: "1", sku: "STO-12", productName: "Storage carton, 12 pack", pieces: 1000, mills: 30000,
      order: 300000, billed: 300000, landed: 329000 },
    { id: "2", sku: "ARC-800", productName: "Card storage box", pieces: 5000, mills: 5000,
      order: 250000, billed: 267500, landed: 287500 },
    { id: "3", sku: "KFT-620", productName: "Kraft mailer", pieces: 10000, mills: 1000,
      order: 100000, billed: 100000, landed: 110225 },
  ];
  view.order = { ...view.order, totalCents: 650000, status: "closed", physicalStatus: "received",
    financialStatus: "review_required", lines: items.map(item => ({
      id: item.id, productName: item.productName, sku: item.sku, orderedPieces: item.pieces,
      receivedPieces: item.pieces, openPieces: 0, cancelledPieces: 0, assignedPieces: 0,
    })),
  };
  view.balances = {
    orderedPieces: 16000, receivedPieces: 16000, openPieces: 0, cancelledPieces: 0,
    assignedPieces: 0, unassignedPieces: 0, pendingPutawayPieces: 0, billedCents: 667500, paidCents: 600000,
    creditedCents: 0, outstandingCents: 67500, advanceCents: 0, unappliedAdvanceCents: 0,
  };
  view.lineCosts = { adjustmentCents: 0, landedIssue: null, lines: items.map(item => ({
    lineId: item.id, orderCents: item.order, unitMills: item.mills,
    billing: { invoiceIds: ["71"], billedPieces: item.pieces, unmatchedPieces: 0, billedCents: item.billed,
      unitMills: item.id === "2" ? 5020 : item.mills, differenceCents: item.billed - item.order,
      priceVariance: item.order !== item.billed },
    landed: { totalCents: item.landed, pieces: item.pieces },
  })) };
  view.primaryActionId = "exceptions";
  view.actions = [
    { id: "exceptions", owner: "purchasing", label: "Review purchasing exceptions", href: "/purchase-orders/17?tab=exceptions" },
    { id: "invoices", owner: "ap", label: "Review bills", href: "/purchase-orders/17?tab=invoices" },
    { id: "payments", owner: "ap", label: "Payments", href: "/purchase-orders/17?tab=payments" },
    { id: "shipments", owner: "shipping", label: "Shipments and costs", href: "/purchase-orders/17?tab=shipments" },
    { id: "costing", owner: "costing", label: "Review final costs", href: "/purchase-orders/17?tab=lifecycle&review=costing" },
    { id: "review", owner: "purchasing", label: "Open purchase order", href: "/purchase-orders/17?tab=lifecycle" },
    { id: "history", owner: "purchasing", label: "Order history", href: "/purchase-orders/17?tab=history" },
  ];
  view.sources.shipments[0].status = "closed";
  view.sources.invoices[0].status = "partially_paid";
  view.costing = { status: "review_required", pendingCount: 0 };
  view.completion = { state: "review_required", label: "Needs review",
    physical: { state: "complete", label: "Received", detail: "All pieces are accounted for.", actionId: null },
    financial: { state: "review_required", label: "Check bills", detail: "3-way match discrepancy — Invoice TEST-INV-71", actionId: "invoices" },
    costing: { state: "review_required", label: "Check costs", detail: "Review missing or unsuccessful receipt cost requests.", actionId: "costing" },
  };
  view.exceptions = [
    { code: "PO_OPEN_MATCH_MISMATCH", owner: "purchasing", message: view.completion.financial.detail, sourceId: "17" },
    { code: "RECEIPT_COST_REVIEW", owner: "costing", message: view.completion.costing.detail, sourceId: "17" },
  ];
  return view;
}

test("separates payment from receipt and traces a price difference to its bill", async ({ page }, info) => {
  const { state, failures } = await prepare(page);
  state.view = comparisonFixture();
  const writes: string[] = [];
  page.on("request", request => {
    if (request.url().includes("/api/") && request.method() !== "GET") writes.push(request.url());
  });
  await page.goto(overview);
  const area = page.getByTestId("procurement-order-workspace");
  const finance = area.getByRole("region", { name: "Financial", exact: true });
  const goods = area.getByRole("region", { name: "Physical", exact: true });
  for (const amount of ["$6,500.00", "$6,675.00", "$6,000.00", "$675.00"]) {
    await expect(finance.getByText(amount, { exact: true })).toBeVisible();
  }
  await expect(finance.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "90");
  await expect(goods.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "100");
  await expect(goods.getByRole("link", { name: "TEST-SHIP-42", exact: true })).toBeVisible();
  await expect(goods.getByText("Closed", { exact: true })).toBeVisible();
  await expect(area.getByText("3-way match discrepancy", { exact: false })).toHaveCount(1);
  await expect(area.locator("img")).toHaveCount(0);
  await expect(area.getByRole("region", { name: "Needs attention" })).toContainText("$175.00 above PO");
  await expect(link(page, "Open TEST-INV-71")).toHaveAttribute("href", /^\/ap-invoices\/71\?tab=lines&/);
  const lines = area.getByRole("region", { name: "Unit costs", exact: true });
  for (const cost of ["$0.50000", "$0.53500"]) {
    await expect(lines.getByText(cost, { exact: true }).filter({ visible: true })).toHaveCount(1);
  }
  // Old servers can send a pre-shipping total without the component evidence.
  // Present the verified PO and billed rates, never a misleading landed rate.
  for (const unsupported of ["$0.57500", "$0.11023"]) {
    await expect(lines.getByText(unsupported, { exact: true })).toHaveCount(0);
  }
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: info.outputPath("comparison.png") });
  await area.getByRole("button", { name: "Compare Card storage box" }).click();
  await expect(page.locator("#order-line-2")).toBeFocused();
  await expect(lines.getByText("$0.5020")).toBeVisible();
  await expect(lines.getByText("$2,675.00")).toBeVisible();
  await expect(page).toHaveURL(/expanded=2/);
  const source = link(page, "Review TEST-INV-71");
  await expect(source).toHaveAttribute("href", /^\/ap-invoices\/71\?tab=lines&/);
  await page.screenshot({ path: info.outputPath("comparison-open.png") });
  await source.click();
  await expect(page).toHaveURL(/\/ap-invoices\/71\?tab=lines/);
  await back(page).click();
  await expect(source).toBeFocused();
  await expect(lines.getByText("$0.5020")).toBeVisible();
  expect(writes).toEqual([]);
  expect(failures).toEqual([]);
});

test("compact overview keeps costs and warnings visible with a keyboard-accessible calculation guide", async ({ page }, info) => {
  const mobile = info.project.name === "mobile";
  await page.setViewportSize(mobile ? { width: 390, height: 844 } : { width: 1550, height: 900 });
  const { state, failures } = await prepare(page);
  const view = comparisonFixture();
  view.lineCosts!.lines.forEach(line => { line.landed = null; });
  view.lineCosts!.landedIssue = "Review the shipment charges and linked invoices before using landed costs.";
  state.view = view;
  await page.goto(overview);
  const area = page.getByTestId("procurement-order-workspace");
  const title = area.getByRole("heading", { level: 1 });
  const row = page.locator("#order-line-1");
  await expect(row).toContainText("STO-12");
  await expectStaffHeading(title, "page");
  await expectStaffHeading(area.getByRole("heading", { name: "Supplier payments" }), "section");
  await expect(row).toHaveCSS("font-family", /Echelon Geist/);
  await expect(row).toHaveCSS("font-variant-numeric", "tabular-nums");
  await expect(area.getByText(/Landed estimates unavailable/)).toBeVisible();
  await expect(area.getByText(view.completion!.financial.detail, { exact: true })).toHaveCount(1);
  await expect(area.getByText(view.completion!.costing.detail, { exact: true })).toBeVisible();
  await page.evaluate(() => document.fonts.ready);

  // Bound empty space at the two reference widths without fixing the height
  // of rows that need to wrap on smaller screens or with longer product names.
  const first = (await row.boundingBox())!;
  const heading = (await title.boundingBox())!;
  expect(first.y - heading.y).toBeLessThan(mobile ? 900 : 510);
  expect(first.height).toBeGreaterThanOrEqual(44);
  if (!mobile) expect(first.height).toBeLessThanOrEqual(50);
  expect(await area.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);

  const guide = area.getByRole("button", { name: "How unit costs are calculated" });
  const bounds = (await guide.boundingBox())!;
  expect(Math.min(bounds.width, bounds.height)).toBeGreaterThanOrEqual(44);
  await guide.focus();
  await page.keyboard.press("Enter");
  const explanation = page.getByRole("dialog", { name: "How unit costs are calculated" });
  await expect(explanation).toContainText("line total divided by pieces");
  await expect(explanation).toContainText("A dash means the cost is unavailable.");
  await page.keyboard.press("Escape");
  await expect(guide).toBeFocused();
  await expect(area.locator("details[open]")).toHaveCount(0);
  expect(failures).toEqual([]);
});

test("large balances wrap as whole amounts without obscuring exceptions", async ({ page }, info) => {
  const { state, failures } = await prepare(page);
  const view = state.view;
  const totalCents = 123456789012;
  view.order.totalCents = totalCents;
  view.balances.billedCents = totalCents;
  view.balances.outstandingCents = totalCents;
  view.completion = progress();
  view.completion.financial.actionId = null;
  const detail = "Confirm the receipt reference.";
  view.completion.physical = { state: "complete", label: "Received", detail, actionId: null };
  view.exceptions = [{ owner: "receiving", sourceId: "31", code: "REVIEW", message: detail }];
  await page.setViewportSize({ width: info.project.name === "mobile" ? 320 : 1280, height: 800 });
  await page.goto(overview);
  const area = page.getByTestId("procurement-order-workspace");
  await expect(area.getByRole("region", { name: "Needs attention" })).toContainText(detail);
  const amounts = area.getByRole("region", { name: "Financial" }).getByText("$1,234,567,890.12", { exact: true });
  await expect(amounts).toHaveCount(3);
  await page.evaluate(() => document.fonts.ready);
  expect(await amounts.evaluateAll(values => values.every(value => value.scrollWidth <= value.clientWidth))).toBe(true);
  expect(await area.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  expect(failures).toEqual([]);
});

test("unverified landed costs retain the order, invoices and owner warning, even on a narrow phone", async ({ page }) => {
  const { state, failures } = await prepare(page, ["purchasing:view"]);
  const view = comparisonFixture();
  state.view = view;
  const costs = view.lineCosts!;
  costs.lines.forEach(line => { line.landed = null; });
  costs.landedIssue = "Check the shipment allocation.";
  view.sources.invoices[0].href = null;
  view.exceptions.push({ code: "PAYMENT_EVIDENCE_REVIEW", owner: "ap", message: "Check the payment applications.", sourceId: "8" });
  await page.setViewportSize({ width: 320, height: 700 });
  await page.goto(overview);
  await expect(page.getByText(/Check the shipment allocation/)).toBeVisible();
  await expect(link(page, "Review bills and payments")).toHaveAttribute("href", /^\/purchase-orders\/17\?tab=payments&/);
  await expect(page.getByRole("region", { name: "Costing", exact: true }).getByRole("link", { name: "Shipments and costs" })).toBeVisible();
  await page.getByRole("button", { name: "Compare Card storage box" }).click();
  await expect(page.getByRole("region", { name: "Unit costs", exact: true }).getByText("$0.53500", { exact: true })).toBeVisible();
  await expect(link(page, "Review TEST-INV-71")).toHaveCount(0);
  await expect(link(page, "Open TEST-INV-71")).toHaveCount(0);
  await expect(page.getByText("$0.57500")).toHaveCount(0);
  expect(await page.locator("[data-app-scroll-container]").evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  expect(failures).toEqual([]);
});

test("separates unmatched pieces from a price difference and avoids double counting credits", async ({ page }) => {
  const { state, failures } = await prepare(page);
  const view = comparisonFixture();
  state.view = view;
  const line = view.order.lines[0];
  line.openPieces = 50;
  line.receivedPieces = 950;
  view.balances.receivedPieces = 15950;
  view.balances.openPieces = 50;
  view.balances.unassignedPieces = 50;
  view.sources.shipments.push({ id: "43", number: "TEST-SHIP-43", status: "in_transit", href: "/shipments/43?tab=lines" });
  view.balances.creditedCents = 67500;
  view.balances.outstandingCents = 0;
  view.balances.advanceCents = 20000;
  view.balances.unappliedAdvanceCents = 10000;
  view.lineCosts!.lines[0].billing!.unmatchedPieces = 50;
  view.completion!.physical = { state: "open", label: "Partially received", detail: "50 pieces still expected.", actionId: null };
  await page.goto(overview);
  const goods = page.getByRole("region", { name: "Physical", exact: true });
  await expect(goods.getByRole("progressbar")).toHaveAttribute("aria-valuetext", ">99% received");
  await expect(goods.getByText("2 shipments")).toBeVisible();
  await expect(link(page, "TEST-SHIP-42")).toHaveCount(1);
  await expect(link(page, "TEST-SHIP-43")).toHaveCount(1);
  const finance = page.getByRole("region", { name: "Financial", exact: true });
  await expect(finance.getByRole("progressbar")).toHaveAttribute("aria-valuetext", "100% paid or credited");
  await expect(finance.getByText("Advance still available · $100.00")).toBeVisible();
  const warning = page.getByRole("region", { name: "Needs attention" }).getByRole("listitem").filter({ hasText: "Storage carton" });
  await expect(warning).toContainText("50 billed pieces unmatched to receipts");
  await expect(warning).not.toContainText("above PO");
  await warning.getByRole("button").click();
  await expect(page.locator("#order-line-1")).toBeFocused();
  expect(failures).toEqual([]);
});

test("overview keeps list filters, expanded details and keyboard focus through shipment navigation", async ({ page }, info) => {
  const { state, failures } = await prepare(page);
  state.view.completion = progress();
  state.view.actions.push({ id: "invoices", owner: "ap", label: "Review bills", href: "/purchase-orders/17?tab=invoices" });
  await page.goto("/purchase-orders");
  const search = page.getByPlaceholder("Search PO#, reference...");
  const reference = "TEST-PO-17 & cartons 5+2! %23";
  await search.fill(reference);
  await page.getByTestId("scope-active").click();
  const selected = link(page, "Overview for TEST-PO-17");
  await expect(selected).toHaveText("TEST-PO-17");
  await selected.focus();
  await page.keyboard.press("Enter");
  const workspace = page.getByTestId("procurement-order-workspace");
  await expect(workspace.getByRole("heading", { level: 1 })).toHaveText("Northstar Packaging");
  await expect(workspace.getByLabel("Order balances")).toContainText("$2,000.00");
  await expect(workspace.getByLabel("Order balances").getByText("400", { exact: true })).toBeVisible();
  await expect(workspace.getByRole("link", { name: "Find delivery" })).toHaveCount(1);
  await expect(workspace.getByRole("region", { name: "Physical" })).toContainText("600 pieces still expected.");
  await expect(workspace.getByRole("region", { name: "Financial" })).toContainText("Approval needed");
  await expect(workspace.getByRole("region", { name: "Costing" })).toContainText("Provisional costs");
  await expect(link(page, "Review bills")).toHaveCount(1);
  await expect(workspace.locator("form")).toHaveCount(0);
  await page.evaluate(() => document.fonts.ready);
  await expect(page.getByRole("navigation", { name: "Order navigation" })).toBeInViewport();
  await workspace.getByText("Kraft mailer", { exact: true }).click();
  await expect(workspace.getByText("Open", { exact: true }).first()).toBeVisible();
  await page.screenshot({ path: info.outputPath("overview.png") });
  await workspace.getByText("Balance details").click();
  await expect(workspace.getByText("Unapplied advances")).toBeVisible();
  const shipment = link(page, "TEST-SHIP-42");
  await shipment.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("tab", { name: /^Lines/ })).toHaveAttribute("data-state", "active");
  await page.reload();
  await back(page).click();
  await expect(shipment).toBeFocused();
  await expect(workspace.getByText("Open", { exact: true }).first()).toBeVisible();
  await expect(workspace.getByText("Unapplied advances")).toBeVisible();
  await page.getByRole("navigation", { name: "Order navigation" }).getByRole("link").click();
  await expect(search).toHaveValue(reference);
  await expect(page).toHaveURL(/scope=active/);
  await expect(page.getByTestId("scope-active")).toHaveAttribute("aria-pressed", "true");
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

test("the default list includes legacy closed orders and restores the selected page and focus", async ({ page }, info) => {
  const { state, failures } = await prepare(page);
  const requests: URLSearchParams[] = [];
  await page.route("**/api/purchase-orders?*", route => {
    const params = new URL(route.request().url()).searchParams;
    requests.push(params);
    const id = params.get("offset") === "50" ? 17 : 19;
    return route.fulfill({ json: { purchaseOrders: [{ ...po(id), createdAt: "2026-01-03T16:00:00Z",
      status: "closed", physicalStatus: "short_closed", vendor: { name: "Northstar Packaging" }, currency: "USD" }], total: 51 } });
  });
  Object.assign(state.view.order, { status: "closed", physicalStatus: "short_closed" });
  await page.goto("/purchase-orders");
  const pages = page.getByRole("navigation", { name: "purchase orders pages" });
  await pages.getByRole("button", { name: "Next" }).click();
  await expect(pages).toContainText("51–51 of 51");
  await expect(page.getByText("Closed short", { exact: true }).filter({ visible: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath("purchase-orders.png") });
  await page.getByText("Northstar Packaging", { exact: true }).filter({ visible: true }).click();
  const area = page.getByTestId("procurement-order-workspace");
  await expect(area).toBeVisible();
  // Older responses must not turn a legacy status into overall completion.
  await expect(area.getByRole("region", { name: "Order progress" })).toHaveCount(0);
  await expect(area.getByText("Closed", { exact: true })).toHaveCount(1); // receipt only
  await page.getByRole("navigation", { name: "Order navigation" }).getByRole("link").click();
  await expect(link(page, "Overview for TEST-PO-17")).toBeFocused();
  await expect(pages).toContainText("51–51 of 51");
  expect(requests.every(request => !request.has("status") && request.get("limit") === "50")).toBe(true);
  expect(requests.at(-1)?.get("offset")).toBe("50");
  expect(failures).toEqual([]);
});

test("unverified purchase IDs and money cannot become list links or draft actions", async ({ page }) => {
  const { failures } = await prepare(page);
  const draft = { ...po(17), status: "draft", physicalStatus: "draft", createdAt: "2026-01-03T16:00:00Z", currency: "USD" };
  const payloads = [[{ ...draft, id: 0 }], [draft, draft], [{ ...draft, totalCents: Number.MAX_SAFE_INTEGER + 1 }]];
  let attempt = 0;
  await page.route("**/api/purchase-orders?*", route => {
    const rows = payloads[attempt] ?? [draft];
    return route.fulfill({ json: { purchaseOrders: rows, total: rows.length } });
  });
  await page.goto("/purchase-orders?status=draft");
  const reload = page.getByRole("button", { name: "Reload purchase orders" });
  while (attempt < payloads.length) {
    await expect(reload).toBeVisible();
    await expect(link(page, "Overview for TEST-PO-17")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Delete draft TEST-PO-17" })).toHaveCount(0);
    attempt++;
    await reload.click();
  }
  await expect(link(page, "Overview for TEST-PO-17")).toBeVisible();
  await expect(page.getByTestId("scope-draft")).toHaveAttribute("aria-pressed", "true");
  expect(failures).toEqual([]);
});

test("costing goes to the existing review without starting a preview or posting", async ({ page }) => {
  const { state, failures } = await prepare(page);
  const writes: string[] = [];
  page.on("request", request => {
    if (new URL(request.url()).pathname.startsWith("/api/") && request.method() !== "GET") writes.push(request.url());
  });
  state.view.completion = { ...progress(), state: "review_required", label: "Review required",
    physical: { state: "complete", label: "Received", detail: "All deliveries accounted for.", actionId: null },
    financial: { state: "complete", label: "Settled", detail: "All invoices paid.", actionId: null },
    costing: { state: "review_required", label: "Final costs pending", detail: "Check the freight bill.", actionId: "costing" },
  };
  state.view.primaryActionId = "costing";
  state.view.actions = [{ id: "costing", owner: "costing", label: "Review costs", href: "/purchase-orders/17?tab=lifecycle&review=costing" }];
  await page.goto(overview);
  const action = link(page, "Review costs");
  await expect(action).toHaveCount(1);
  await action.click();
  await expect(page.getByRole("tab", { name: "Lifecycle" })).toHaveAttribute("data-state", "active");
  await expect(page.getByRole("button", { name: "Review final costs", exact: true })).toBeFocused();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await back(page).click();
  await expect(action).toBeFocused();
  expect(writes).toEqual([]);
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
  const completion = progress();
  completion.physical.actionId = null;
  completion.financial.actionId = null;
  view.completion = completion;
  view.exceptions = [{ owner: "ap", sourceId: null, code: "REVIEW", message: "Check the invoice allocations." }];
  await page.goto(overview);
  const area = page.getByTestId("procurement-order-workspace");
  await expect(area.getByText(/Check the invoice allocations/)).toBeVisible();
  await expect(area.getByLabel("Order balances").getByText("0", { exact: true })).toBeVisible();
  await expect(area.getByRole("region", { name: "Financial", exact: true }).getByText("Unavailable")).toBeVisible();
  await expect(area.getByRole("region", { name: "Physical", exact: true }).getByText("Unavailable")).toBeVisible();
  await expect(area.getByRole("progressbar")).toHaveCount(0);
  await expect(link(page, "TEST-RECEIPT-31")).toHaveCount(0);
  await expect(area.getByText("TEST-RECEIPT-31")).toBeVisible();
  await expect(link(page, "Find delivery")).toHaveCount(0);
  await area.getByText("Balance details").click();
  await expect(area.getByText("$0.00", { exact: true }).first()).toBeVisible();
  await expect(area.getByText("$600.00", { exact: true }).first()).toBeVisible();
  await page.evaluate(() => document.documentElement.classList.add("dark"));
  await page.setViewportSize({ width: 320, height: 700 });
  await area.getByRole("region", { name: "Order progress" }).scrollIntoViewIfNeeded();
  expect(await page.locator("[data-app-scroll-container]").evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath("narrow-dark.png") });
  expect(failures).toEqual([]);
});

test("a workspace outage retains read-only navigation to Purchasing and a retry with context", async ({ page }) => {
  const { state, failures } = await prepare(page, ["purchasing:view"]);
  state.status = 503;
  await page.goto(overview + "?scope=all&search=TEST&expanded=balances");
  await link(page, "Open purchase record").click();
  await expect(page.getByRole("tab", { name: "Lifecycle" })).toHaveAttribute("data-state", "active");
  await expect(page.getByRole("button", { name: "Approve", exact: true })).toHaveCount(0);
  await back(page).click();
  const retry = page.getByRole("button", { name: "Retry order" });
  await expect(retry).toBeVisible();
  state.status = 200;
  await retry.click();
  await expect(page.getByText("Unapplied advances", { exact: true })).toBeVisible();
  expect(new URL(page.url()).searchParams.get("search")).toBe("TEST");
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
  await expect(link(page, "Open purchase record")).toHaveCount(0);
  await expect(retry).toBeFocused();
  await expect(area).toHaveCount(0);
  state.etag = '"' + version + '"';
  await retry.click();
  await expect(area).toBeVisible();
  state.status = 403;
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(page.getByText(/no longer have access/)).toBeVisible();
  await expect(link(page, "Open purchase record")).toHaveCount(0);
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
