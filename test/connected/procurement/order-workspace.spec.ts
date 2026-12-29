import { procurementWorkspaceSchema } from "../../../shared/procurement/workspace";
import { expect, login, test } from "./fixtures";

test("JIN OU shows one normal delivery wait from the PO through its partially paid invoice", async ({ page, backend }, info) => {
  const actor = backend.actors.find(candidate => candidate.id === "connected-admin");
  if (!actor) throw new Error("Missing connected administrator");
  const { orderId, invoiceId } = await backend.control<{ orderId: number; invoiceId: number }>("jin-ou-order", {});
  await login(page, backend, actor);
  if (info.project.name === "desktop") await page.setViewportSize({ width: 1380, height: 1020 });
  const writes: string[] = [];
  const errors: string[] = [];
  page.on("response", response => {
    const path = new URL(response.url()).pathname;
    if (path.startsWith("/api/") && response.status() >= 400) errors.push(response.status() + " " + path);
  });
  page.on("pageerror", error => errors.push(error.message));
  page.on("request", request => {
    const path = new URL(request.url()).pathname;
    if (path === "/api/settings") errors.push("The order requested unrelated administrator settings");
    if (path.startsWith("/api/") && !["GET", "HEAD", "OPTIONS"].includes(request.method())) {
      writes.push(request.method() + " " + path);
    }
  });
  const read = page.waitForResponse(backend.url + "/api/v1/procurement/orders/" + orderId);
  await page.goto(backend.url + "/procurement/orders/" + orderId);
  const response = await read;
  expect(response.status()).toBe(200);
  const workspace = procurementWorkspaceSchema.parse(await response.json());
  expect(workspace.lineCosts?.awaitingReceipts).toBe(true);
  expect(workspace.lineCosts?.lines.map(row => row.billing?.receiptState)).toEqual(Array(12).fill("waiting"));
  expect(workspace.balances).toMatchObject({ billedCents: 3567580, paidCents: 1070274, outstandingCents: 2497306,
    orderedPieces: 632900, receivedPieces: 0, openPieces: 632900 });
  const area = page.getByTestId("procurement-order-workspace");
  await expect(area.getByRole("heading", { name: "JIN OU HP CO LTD" })).toBeVisible();
  await expect(area.getByRole("region", { name: "Financial" })).toContainText("30% paid");
  await expect(area.getByRole("region", { name: "Physical" })).toContainText("Awaiting delivery");
  await expect(area.getByText(/Needs attention|Check bills|unmatched to receipts/)).toHaveCount(0);
  await expect(area.getByRole("button", { name: "Edit PO", exact: true })).toBeVisible();
  await expect(area.getByRole("tabpanel").locator("summary")).toHaveCount(12);
  await expect(page.getByText("Some data on this page could not be loaded.")).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("jin-ou-connected.png") });
  await area.getByRole("button", { name: "Edit PO", exact: true }).click();
  const editor = page.getByRole("dialog", { name: "Edit purchase order" });
  await expect(editor.getByLabel("Quantity (pieces)")).toHaveCount(12);
  await page.keyboard.press("Escape");
  await expect(editor).toHaveCount(0);

  await area.getByRole("tab", { name: "Unit costs" }).click();
  const costs = area.getByRole("region", { name: "Unit costs" });
  const first = costs.locator("summary").filter({ hasText: "TICKET-37" });
  await expect(first).toContainText("$0.16640");
  await expect(first).toContainText("$0.00640");
  await page.screenshot({ path: info.outputPath("jin-ou-unit-costs.png") });
  await area.getByRole("tab", { name: "Shipments & receipts" }).click();
  await expect(area.getByRole("tabpanel")).toContainText("No receipts linked to this PO yet.");
  await area.getByRole("tab", { name: "Bills & payments" }).click();
  await expect(area.getByLabel("This order’s balance")).toContainText("$24,973.06");
  await expect(area.getByRole("region", { name: "Payment history" })).toContainText("$10,702.74");
  await expect(page.getByText("Some data on this page could not be loaded.")).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("jin-ou-connected-bills.png") });
  await area.getByRole("link", { name: "Open invoice", exact: true }).click();
  await expect(page).toHaveURL(new RegExp("/ap-invoices/" + invoiceId + "[?]"));
  const match = page.getByRole("region", { name: "Invoice matching" });
  await expect(match).toContainText("Awaiting delivery");
  await expect(match).toContainText("Payable $0.00 · Held $24,973.06");
  const lines = page.getByRole("table", { name: "Invoice lines" });
  await expect(lines.getByRole("button", { name: /^Edit invoice line for line / })).toHaveCount(12);
  await expect(lines).not.toContainText("Over-billed");
  expect(writes).toEqual([]);
  expect(errors).toEqual([]);
  await expect(page.getByText("Some data on this page could not be loaded.")).toHaveCount(0);

  // Only the explicit Run Match writes. Even after Purchasing saves a
  // mismatch, AP must hold the same amount and the PO must explain the wait.
  const run = page.waitForResponse(backend.url + "/api/vendor-invoices/" + invoiceId + "/match");
  await page.getByRole("button", { name: "Run Match", exact: true }).click();
  expect((await run).status()).toBe(200);
  await expect(page.getByText("Match completed", { exact: true }).first()).toBeVisible();
  await expect(match).toContainText("Payable $0.00 · Held $24,973.06");
  const reread = page.waitForResponse(backend.url + "/api/v1/procurement/orders/" + orderId);
  await page.goto(backend.url + "/procurement/orders/" + orderId);
  const matched = procurementWorkspaceSchema.parse(await (await reread).json());
  expect(matched.balances).toEqual(workspace.balances);
  expect(matched.lineCosts?.awaitingExceptions).toHaveLength(1);
  await expect(area.getByRole("region", { name: "Physical" })).toContainText("Awaiting delivery");
  await expect(area.getByText(/Needs attention|Check bills|unmatched to receipts/)).toHaveCount(0);
  await area.getByRole("tab", { name: "Bills & payments" }).click();
  await expect(area.getByRole("button", { name: "Invoice matching records" })).toBeVisible();
  expect(writes).toEqual(["POST /api/vendor-invoices/" + invoiceId + "/match"]);
  expect(errors).toEqual([]);
});

test("a purchasing viewer follows the order overview to its shipment and returns without posting", async ({ page, backend }) => {
  const actor = backend.actors.find(candidate => candidate.id === "connected-viewer");
  if (!actor) throw new Error("The connected viewer is missing.");
  await login(page, backend, actor);
  const { purchaseOrderIds: [id], shipmentId } = backend.navigation;
  const before = await backend.control("navigation-state");
  const stock = await backend.state();
  const writes: string[] = [];
  const errors: string[] = [];
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.origin === backend.url && url.pathname.startsWith("/api/") && !["GET", "HEAD", "OPTIONS"].includes(request.method())) {
      writes.push(request.method() + " " + url.pathname);
    }
  });
  page.on("pageerror", error => errors.push(error.message));

  await page.goto(backend.url + "/purchase-orders?search=CONNECTED-PO-A");
  const item = page.getByRole("link", { name: "Overview for CONNECTED-PO-A", exact: true });
  await expect(item).toHaveText("CONNECTED-PO-A");
  const read = page.waitForResponse(backend.url + "/api/v1/procurement/orders/" + id);
  await item.click();
  const response = await read;
  expect(response.status()).toBe(200);
  const workspace = procurementWorkspaceSchema.parse(await response.json());
  expect(response.headers().etag).toBe('"' + workspace.version + '"');
  expect(workspace.order).toMatchObject({ id: String(id), poNumber: "CONNECTED-PO-A", totalCents: 2500 });
  expect(workspace.balances.orderedPieces).toBe(25);
  expect(workspace.approvalReview).toBeNull();
  expect(response.request().headers().prefer).toBe('include="order-progress"');
  expect(response.headers()["preference-applied"]).toBe('include="order-progress"');
  expect(workspace.lineCosts?.lines).toMatchObject([{
    orderCents: 2500, unitMills: 10000,
    billing: { billedCents: 2500, billedPieces: 25, unmatchedPieces: 25, receiptState: "waiting", invoiceIds: [String(backend.navigation.goodsInvoiceId)] },
    // This shared shipment has a carrier invoice but no saved allocation.
    // Only the verified PO split can be shown. Never infer a freight share.
    landed: null,
    components: { source: "order", status: "review_required", pieces: 25, productCents: 2500,
      packagingCents: 0, adjustmentCents: 0, inboundCents: null, landedCents: null },
  }]);
  await expect(page.getByText(/billed pieces unmatched to receipts|Check bills|Balance details/)).toHaveCount(0);
  await expect(page.getByRole("tab", { name: "Order lines (1)", exact: true, selected: true })).toBeVisible();
  const line = page.getByRole("region", { name: "Order lines", exact: true }).locator("summary");
  await expect(line).toContainText("Invoiced25");
  await expect(line).toContainText("Received0");
  await expect(page.getByRole("heading", { name: "Connected goods supplier", level: 1 })).toBeVisible();
  await expect(page.getByLabel("Order balances")).toContainText("$25.00");
  if (!workspace.completion) throw new Error("The connected workspace is missing completion evidence.");
  const header = page.getByTestId("procurement-order-workspace").locator("header");
  await expect(header).toContainText(workspace.order.poNumber);
  await expect(header.getByTestId("purchase-order-status")).toHaveText("In transit");
  await expect(page.getByRole("region", { name: "Physical" })).toContainText("Awaiting delivery");
  await expect(page.getByRole("region", { name: "Financial" })).toContainText("paid");
  const costing = page.getByRole("region", { name: "Costing", exact: true });
  await expect(costing).toContainText("Landed estimates unavailable");

  const costsTab = page.getByRole("tab", { name: "Unit costs", exact: true });
  await costsTab.click();
  const costs = page.getByRole("region", { name: "Unit costs", exact: true });
  await expect(costs).toContainText("Review costs");
  const row = costs.getByRole("listitem").locator("summary");
  await expect(row).toContainText("Connected five-piece case");
  await expect(row).toContainText("25 pcs");
  await expect(row).toContainText("Purchase order");
  await expect(row).toContainText("$1.00000");
  await expect(row).toContainText("$0.00000");
  await expect(row.getByText("—", { exact: true })).toHaveCount(1);
  await expect(row).toContainText("Review");
  await row.click();
  await expect(costs.getByText("Line totals · USD", { exact: true })).toBeVisible();
  await expect(costs.getByText("Estimated landed total", { exact: true })).toHaveCount(0);

  const shipment = page.getByRole("link", { name: "CONNECTED-SHIPMENT", exact: true });
  await shipment.focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp("/shipments/" + shipmentId + "[?]"));
  await page.reload();
  await expect(page.getByRole("heading", { name: "CONNECTED-SHIPMENT", exact: true, level: 1 })).toBeVisible();
  await page.getByRole("link", { name: "Back to order overview #" + id, exact: true }).click();
  await expect(shipment).toBeFocused();
  await expect(costsTab).toHaveAttribute("aria-selected", "true");
  await expect(costs.getByText("Line totals · USD", { exact: true })).toBeVisible();
  await expect(page.getByLabel("Order balances")).toContainText("$25.00");
  await page.getByRole("navigation", { name: "Order navigation" }).getByRole("link").click();
  await expect(item).toBeFocused();
  await expect(page.getByRole("textbox", { name: "Search purchase orders" })).toHaveValue("CONNECTED-PO-A");
  expect(writes).toEqual([]);
  expect(errors).toEqual([]);
  expect(await backend.control("navigation-state")).toEqual(before);
  expect(await backend.state()).toEqual(stock);
});
