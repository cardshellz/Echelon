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

  const read = page.waitForResponse(backend.url + "/api/v1/procurement/orders/" + id);
  await page.goto(backend.url + "/procurement/orders/" + id);
  const response = await read;
  expect(response.status()).toBe(200);
  const workspace = procurementWorkspaceSchema.parse(await response.json());
  expect(response.headers().etag).toBe('"' + workspace.version + '"');
  expect(workspace.order).toMatchObject({ id: String(id), poNumber: "CONNECTED-PO-A", totalCents: 2500 });
  expect(workspace.balances.orderedPieces).toBe(25);
  expect(workspace.approvalReview).toBeNull();
  await expect(page.getByRole("heading", { name: "Connected goods supplier", level: 1 })).toBeVisible();
  await expect(page.getByLabel("Order balances")).toContainText("$25.00");

  const shipment = page.getByRole("link", { name: "CONNECTED-SHIPMENT", exact: true });
  await shipment.focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp("/shipments/" + shipmentId + "[?]"));
  await page.reload();
  await expect(page.getByRole("heading", { name: "CONNECTED-SHIPMENT", exact: true, level: 1 })).toBeVisible();
  await page.getByRole("link", { name: "Back to order overview #" + id, exact: true }).click();
  await expect(shipment).toBeFocused();
  expect(writes).toEqual([]);
  expect(errors).toEqual([]);
  expect(await backend.control("navigation-state")).toEqual(before);
  expect(await backend.state()).toEqual(stock);
});
