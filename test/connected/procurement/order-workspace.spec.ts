import { procurementWorkspaceSchema } from "../../../shared/procurement/workspace";
import { expect, login, test } from "./fixtures";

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
  expect(response.request().headers().prefer).toBe('include="line-costs"');
  expect(response.headers()["preference-applied"]).toBe('include="line-costs"');
  expect(workspace.lineCosts?.lines).toMatchObject([{
    orderCents: 2500, unitMills: 10000,
    billing: { billedCents: 2500, billedPieces: 25, unmatchedPieces: 25, invoiceIds: [String(backend.navigation.goodsInvoiceId)] },
  }]);
  await expect(page.getByRole("region", { name: "Needs attention" })).toContainText("25 billed pieces unmatched to receipts");
  await expect(page.getByRole("region", { name: "Unit costs", exact: true })).toContainText("$1.0000");
  await expect(page.getByRole("heading", { name: "Connected goods supplier", level: 1 })).toBeVisible();
  await expect(page.getByLabel("Order balances")).toContainText("$25.00");
  if (!workspace.completion) throw new Error("The connected workspace is missing completion evidence.");
  await expect(page.getByTestId("procurement-order-workspace").locator("header")).toContainText(workspace.completion.label);
  for (const [key, title] of [["physical", "Physical"], ["financial", "Financial"], ["costing", "Costing"]] as const) {
    const section = page.getByRole("region", { name: title, exact: true });
    await expect(section).toContainText(workspace.completion[key].label);
    await expect(section).toContainText(workspace.completion[key].detail);
  }
  await page.getByText("Balance details", { exact: true }).click();
  await expect(page.getByText("Unapplied advances", { exact: true })).toBeVisible();

  const shipment = page.getByRole("link", { name: "CONNECTED-SHIPMENT", exact: true });
  await shipment.focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp("/shipments/" + shipmentId + "[?]"));
  await page.reload();
  await expect(page.getByRole("heading", { name: "CONNECTED-SHIPMENT", exact: true, level: 1 })).toBeVisible();
  await page.getByRole("link", { name: "Back to order overview #" + id, exact: true }).click();
  await expect(shipment).toBeFocused();
  await expect(page.getByText("Unapplied advances", { exact: true })).toBeVisible();
  await page.getByRole("navigation", { name: "Order navigation" }).getByRole("link").click();
  await expect(item).toBeFocused();
  await expect(page.getByRole("textbox", { name: "Search purchase orders" })).toHaveValue("CONNECTED-PO-A");
  expect(writes).toEqual([]);
  expect(errors).toEqual([]);
  expect(await backend.control("navigation-state")).toEqual(before);
  expect(await backend.state()).toEqual(stock);
});
