import { postReviewedReceipt, respondToDockRequest } from "./procurement-receiving-helpers";
import { expect, test, type Page } from "@playwright/test";
import { installFixtures, receipt } from "./procurement-fixtures";
import { openReceivingLineOptions, openReceivingSetup } from "./procurement-receiving-helpers";

const locations = [
  { id: 5, code: "RCV-01", name: "Receiving one", warehouseId: 1, isActive: 1, locationType: "receiving" },
  { id: 6, code: "RCV-02", name: "Receiving two", warehouseId: 1, isActive: 1, locationType: "receiving" },
  { id: 8, code: "OTHER-01", name: "Other warehouse", warehouseId: 2, isActive: 1, locationType: "receiving" },
];
type Options = {
  shipmentId?: number;
  warehouseFailure?: "rejected" | "lost";
  close?: "source" | "cached_error" | "cost_pending";
  delayDefault?: boolean;
  defaultRead?: "delayed" | "failed";
};

async function setup(page: Page, options: Options = {}) {
  const failures = await installFixtures(page, { permissions: ["inventory:view", "inventory:adjust", "purchasing:view"] });
  const line = (id: number, putawayLocationId: number | null) => ({
    id, receivingOrderId: 31, sku: `REVIEW-${id}`, productName: `Review product ${id}`, productId: 10, productVariantId: 2,
    unitsPerVariantSnapshot: 1, unitVersion: "a".repeat(64), expectedQty: 2, receivedQty: 2, damagedQty: 0,
    status: "complete", putawayLocationId, putawayComplete: 0, unitCost: 25, notes: null, purchaseOrderLineId: 9,
  });
  const secondLine = line(8, options.close ? 5 : null);
  const awaitingCount = options.defaultRead !== undefined;
  const state = {
    order: { ...receipt(31), sourceType: "po", inboundShipmentId: options.shipmentId ?? null, status: "open", warehouseId: 1,
      poNumber: "PO-99", asnNumber: null, expectedDate: null, receivedDate: null, closedDate: null,
      expectedLineCount: 2, receivedLineCount: awaitingCount ? 1 : 2, expectedTotalUnits: 4,
      receivedTotalUnits: awaitingCount ? 2 : 4, notes: null, createdBy: null, receivingLocationId: 5 as number | null,
      lines: [line(7, options.warehouseFailure === "lost" ? null : 5),
        awaitingCount ? { ...secondLine, receivedQty: 0, status: "pending" } : secondLine] },
    writes: [] as Array<{ path: string; body: Record<string, unknown> }>,
    reads: 0,
  };
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/api/**", async (route) => {
    const request = route.request(), path = new URL(request.url()).pathname;
    if (request.method() === "GET") {
      if (path === "/api/receiving/31") {
        state.reads++;
        if (state.reads === 2 && options.defaultRead === "delayed") await gate;
        if (state.reads === 2 && options.defaultRead === "failed") return route.fulfill({ status: 503, json: { error: "Unavailable" } });
        return route.fulfill({ json: state.order });
      }
      if (path === "/api/v1/receiving/orders/31/review") return respondToDockRequest(route, state.order.lines, options.close);
      if (path === "/api/v1/receiving/orders/31/destinations") return route.fulfill({ json: {
        receivingOrderId: 31, defaultDock: null, destinations: locations.filter(item => item.warehouseId === state.order.warehouseId)
          .map(({ id, code, locationType }) => ({ id, code, locationType, primaryForLineIds: [] })),
      } });
      if (path === "/api/warehouse/locations") return route.fulfill({ json: locations });
      if (path === "/api/warehouses") return route.fulfill({ json: [
        { id: 1, code: "W1", name: "Main" }, { id: 2, code: "W2", name: "Other" },
      ] });
      if (path === "/api/product-variants") return route.fulfill({ json: [{ id: 2, sku: "EACH", name: "Piece", productId: 10, unitsPerVariant: 1 }] });
      return route.fallback();
    }
    if (path === "/api/receiving/31" && request.method() === "PATCH") {
      const body = request.postDataJSON() as Record<string, unknown>;
      state.writes.push({ path, body });
      if (body.warehouseId && options.warehouseFailure === "rejected") return route.fulfill({ status: 409, json: {
        error: "Receipt locations require review.", code: "RECEIVING_CLOSE_INTEGRITY_REVIEW_REQUIRED",
        issues: [{ receivingLineId: 7, code: "RECEIVING_LOCATION_WAREHOUSE_MISMATCH", message: "Clear or review the existing location before changing warehouse." }],
      } });
      if (body.applyDefaultToUnassigned === true && options.delayDefault) await gate;
      if (typeof body.warehouseId === "number") state.order.warehouseId = body.warehouseId;
      if (body.receivingLocationId === null || typeof body.receivingLocationId === "number") state.order.receivingLocationId = body.receivingLocationId;
      if (body.applyDefaultToUnassigned === true) state.order.lines = state.order.lines.map((item) => item.putawayLocationId === null
        ? { ...item, putawayLocationId: state.order.receivingLocationId, unitVersion: "b".repeat(64) } : item);
      if (body.warehouseId && options.warehouseFailure === "lost") return route.abort("connectionreset");
      const { id, warehouseId, receivingLocationId } = state.order;
      return route.fulfill({ json: { id, warehouseId, receivingLocationId } });
    }
    if (path === "/api/receiving/lines/8" && request.method() === "PATCH") {
      const body = request.postDataJSON() as Record<string, unknown>;
      state.writes.push({ path, body });
      const saved = state.order.lines[1];
      if (body.expectedUnitVersion !== saved.unitVersion) return route.fulfill({ status: 409, json: { error: "Stale count" } });
      if (body.receivedQty !== saved.expectedQty) return route.fulfill({ status: 400, json: { error: "Unexpected count" } });
      const confirmed = { ...saved, receivedQty: body.receivedQty, status: "complete", unitVersion: "c".repeat(64) };
      state.order.lines[1] = confirmed;
      return route.fulfill({ json: confirmed });
    }
    if (path === "/api/v1/receiving/orders/31/post") {
      state.writes.push({ path, body: request.postDataJSON() as Record<string, unknown> });
      return respondToDockRequest(route, state.order.lines, options.close);
    }
    return route.fallback();
  });
  await page.goto("/receiving?open=31");
  await expect(page.getByRole("heading", { name: /Receipt TEST-RECEIPT-31/ })).toBeVisible();
  await openReceivingSetup(page);
  await openReceivingLineOptions(page, 7);
  await openReceivingLineOptions(page, 8);
  return { state, failures, release };
}

const warehouse = (page: Page) => page.getByRole("combobox", { name: "Receiving warehouse", exact: true });
const lineLocations = (page: Page) => page.getByRole("combobox", { name: /^Location for line / }).filter({ visible: true });
const savedLineLocation = (page: Page, lineId: number) => page.getByTestId(`receipt-line-options-${lineId}`).locator("summary");

test("default location fills only unassigned lines with one atomic command", async ({ page }) => {
  const { state, failures } = await setup(page);
  await page.getByRole("combobox", { name: "Default receiving location" }).click();
  await page.getByRole("option", { name: /RCV-02/ }).click();
  await expect.poll(() => state.reads).toBeGreaterThan(1);
  await expect(savedLineLocation(page, 7)).toContainText("RCV-01");
  await expect(savedLineLocation(page, 8)).toContainText("RCV-02");
  expect(state.writes).toEqual([{ path: "/api/receiving/31", body: { receivingLocationId: 6, applyDefaultToUnassigned: true } }]);
  expect(failures).toEqual([]);
});

test("failed warehouse save preserves the confirmed warehouse and explains the conflict", async ({ page }) => {
  const { state, failures } = await setup(page, { warehouseFailure: "rejected" });
  await warehouse(page).click();
  await page.getByRole("option", { name: "Other (W2)", exact: true }).click();
  await expect(page.getByText("Receipt settings were not confirmed", { exact: true })).toBeVisible();
  await expect(warehouse(page)).toContainText("Main (W1)");
  await expect(page.getByRole("alert").filter({ hasText: "Clear or review the existing location" })).toBeVisible();
  await expect(page.getByTestId("btn-close-receipt")).toBeDisabled();
  expect(state.order.warehouseId).toBe(1);
  expect(failures).toEqual([]);
});

test("lost warehouse response requires readback before further receiving", async ({ page }, testInfo) => {
  const { state, failures } = await setup(page, { warehouseFailure: "lost" });
  await warehouse(page).click();
  await page.getByRole("option", { name: "Other (W2)", exact: true }).click();
  await expect(page.getByText("Receipt settings were not confirmed", { exact: true })).toBeVisible();
  await expect(page.getByTestId("btn-add-line")).toHaveCount(0);
  await expect(page.getByTestId("btn-record-unexpected")).toBeDisabled();
  await expect(warehouse(page)).toContainText("Main (W1)");
  await expect(page.getByTestId("btn-close-receipt")).toBeDisabled();
  if (testInfo.project.name === "mobile") {
    const defaults = page.getByRole("button", { name: "Use default (RCV-01)", exact: true });
    await expect(defaults).toHaveCount(2);
    await expect(defaults.nth(0)).toBeDisabled();
    await expect(defaults.nth(1)).toBeDisabled();
  }
  await page.getByRole("button", { name: "Load latest receipt and discard unsaved counts" }).click();
  await expect(page.locator('summary[aria-label="Receiving setup"]')).toContainText("Other");
  await openReceivingSetup(page);
  await expect(warehouse(page)).toContainText("Other (W2)");
  expect(state.order.warehouseId).toBe(2);
  expect(state.writes).toHaveLength(1);
  expect(failures).toEqual([]);
});

test("line location choices stay within the receipt warehouse on both layouts", async ({ page }) => {
  const { failures } = await setup(page);
  await lineLocations(page).nth(0).click();
  await expect(page.getByRole("option", { name: /RCV-02/ })).toBeVisible();
  await expect(page.getByRole("option", { name: /OTHER-01/ })).toHaveCount(0);
  expect(failures).toEqual([]);
});

test("source rejection remains on the receipt with a persistent actionable explanation", async ({ page }) => {
  const { failures } = await setup(page, { close: "source" });
  await page.getByTestId("btn-close-receipt").click();
  await expect(page.getByRole("alert").filter({ hasText: "This product has no matching purchase order line." })).toBeVisible();
  await expect(page).toHaveURL(/receiving\?open=31$/);
  await expect(page.getByText("Receipt closed — inventory updated", { exact: true })).toHaveCount(0);
  expect(failures).toEqual([]);
});

test("an HTTP success containing an error cannot show receipt completion", async ({ page }) => {
  const { failures } = await setup(page, { close: "cached_error" });
  await postReviewedReceipt(page);
  await expect(page.getByRole("alert").filter({ hasText: "posting result could not be verified" })).toBeVisible();
  await expect(page).toHaveURL(/receiving\?open=31$/);
  await expect(page.getByText("Receipt closed — inventory updated", { exact: true })).toHaveCount(0);
  expect(failures).toEqual([]);
});

test("physical posting keeps cost work separate and offers directed putaway", async ({ page }) => {
  const { failures } = await setup(page, { close: "cost_pending" });
  await postReviewedReceipt(page);
  await expect(page.getByText(/^4 accepted pieces .*Costs are reviewed separately/)).toBeVisible();
  await page.getByRole("button", { name: "Directed putaway" }).click();
  await expect(page.getByTestId("tab-putaway-queue")).toHaveAttribute("data-state", "active");
  await expect(page).toHaveURL(/tab=putaway&receiptId=31/);
  expect(failures).toEqual([]);
});

for (const mode of ["unavailable", "existing", "blocked", "complete", "new"] as const) {
  test(`shipment after receipt close stays read-only when options are ${mode}`, async ({ page }) => {
    const { state, failures } = await setup(page, { close: "cost_pending", shipmentId: 42 });
    const writes: string[] = [];
    const option = {
      shipmentId: 42, purchaseOrderId: 17, poNumber: "TEST-PO-17", status: "delivered",
      action: mode === "existing" ? "open_existing_receipt" : mode === "new" ? "create_receipt" : "blocked",
      existingReceiptId: mode === "existing" ? 32 : null, existingReceiptStatus: mode === "existing" ? "open" : null,
      receivable: mode === "existing" || mode === "new", remainingBaseQty: mode === "complete" ? 0 : 8, lineCount: 1,
      receivedBaseQty: mode === "complete" ? 10 : 2, qtyShipped: 10, missingPurchaseOrderLineCount: 0,
      reason: mode === "blocked" ? "Verify the receiving history." : null,
    };
    await page.route("**/api/inbound-shipments/42/po-receive-options", route => route.fulfill(mode === "unavailable"
      ? { status: 503, json: { error: "Unavailable" } }
      : { json: { shipmentId: 42, shipmentNumber: "TEST-SHIP-42", status: "delivered", unlinkedLineCount: 0, purchaseOrders: [option] } }));
    await page.route("**/api/inbound-shipments/42/apply-provisional-costs", route => {
      writes.push(route.request().method());
      return route.fulfill({ status: 503, json: { error: "Unexpected cost write" } });
    });
    await page.route("**/api/receiving/32", route => route.fulfill({ json: { ...state.order, id: 32, receiptNumber: "TEST-RECEIPT-32", purchaseOrderId: 17 } }));
    await postReviewedReceipt(page);
    const modal = page.getByRole("alertdialog");
    await expect(modal).toBeVisible();
    if (mode === "existing") {
      await expect(modal.getByRole("button", { name: /Resume receipt 32/ })).toBeVisible();
      await modal.getByRole("button", { name: /Resume receipt 32/ }).click();
      await expect(page.getByRole("heading", { name: /TEST-RECEIPT-32/ })).toBeVisible();
    } else if (mode === "new") {
      await expect(modal.getByRole("button", { name: "Receive next PO" })).toBeVisible();
      await modal.getByRole("button", { name: "Later" }).click();
      await expect(modal).not.toBeVisible();
    } else {
      if (mode === "unavailable") await expect(modal).toContainText("Remaining deliveries could not be verified");
      if (mode === "blocked") await expect(modal).toContainText("Verify the receiving history.");
      await expect(modal).not.toContainText("are received at the dock");
      await modal.getByRole("button", { name: "View costs" }).click();
      await expect(page).toHaveURL(/shipments\/42\?tab=costs/);
      await expect(page.getByText("TEST-SHIP-42", { exact: true }).first()).toBeVisible();
      await page.reload();
      await expect(page.getByText("TEST-SHIP-42", { exact: true }).first()).toBeVisible();
    }
    expect(writes).toEqual([]);
    expect(state.writes.map(write => write.path)).toEqual(["/api/v1/receiving/orders/31/post"]);
    expect(failures).toEqual([]);
  });
}

test("a pending default save cannot discard a newly edited count", async ({ page }, testInfo) => {
  const { state, release, failures } = await setup(page, { delayDefault: true });
  await page.getByRole("combobox", { name: "Default receiving location" }).click();
  await page.getByRole("option", { name: /RCV-02/ }).click();
  await expect(page.locator('input[aria-label="Received count for line 7"]:visible')).toBeDisabled();
  await expect(page.getByTestId("btn-add-line")).toHaveCount(0);
  await expect(page.getByTestId("btn-record-unexpected")).toBeDisabled();
  await expect(page.getByTestId("btn-close-receipt")).toBeDisabled();
  if (testInfo.project.name === "mobile") {
    await expect(page.getByRole("button", { name: "Use default (RCV-01)", exact: true })).toBeDisabled();
  }
  expect(state.writes).toHaveLength(1);
  release();
  await expect(savedLineLocation(page, 8)).toContainText("RCV-02");
  expect(failures).toEqual([]);
});

test("default location keeps counts locked until the refreshed line versions are available", async ({ page }) => {
  const { state, failures, release } = await setup(page, { defaultRead: "delayed" });
  const count = page.getByRole("spinbutton", { name: "Received count for line 8", exact: true });
  await page.getByRole("combobox", { name: "Default receiving location" }).click();
  await page.getByRole("option", { name: /RCV-02/ }).click();
  try {
    await expect.poll(() => state.reads).toBe(2);
    // The header has committed. Do not enable the old line, even briefly.
    await expect(count).toBeDisabled();
    await expect(page.getByTestId("btn-close-receipt")).toBeDisabled();
    expect(state.writes).toHaveLength(1);
  } finally {
    release();
  }
  await expect(count).toBeEnabled();
  await expect(count).toHaveValue("");
  await expect(savedLineLocation(page, 8)).toContainText("RCV-02");
  await count.fill("2");
  await page.getByTestId("btn-complete-line-8").click();
  await expect(page.getByRole("status", { name: "Received count confirmed for line 8" })).toBeVisible();
  expect(state.writes).toEqual([
    { path: "/api/receiving/31", body: { receivingLocationId: 6, applyDefaultToUnassigned: true } },
    { path: "/api/receiving/lines/8", body: { receivedQty: 2, expectedUnitVersion: "b".repeat(64) } },
  ]);
  expect(failures).toEqual([]);
});

test("a new visit to the same receipt during a location save loads the committed lines", async ({ page }) => {
  const { state, failures, release } = await setup(page, { delayDefault: true });
  await page.getByRole("combobox", { name: "Default receiving location" }).click();
  await page.getByRole("option", { name: /RCV-02/ }).click();
  try {
    await expect.poll(() => state.writes.length).toBe(1);
    await page.evaluate(() => {
      history.pushState(null, "", "/receiving?open=31&purchase=purchase%3A17%3Alifecycle");
      dispatchEvent(new PopStateEvent("popstate"));
    });
    await expect(page.getByRole("heading", { name: "Loading receipt", exact: true })).toBeVisible();
    expect(state.reads).toBe(1);
  } finally {
    release();
  }
  await expect(savedLineLocation(page, 8)).toContainText("RCV-02");
  await expect(page.getByRole("spinbutton", { name: "Received count for line 8", exact: true })).toBeEnabled();
  expect(state.writes).toHaveLength(1);
  expect(failures).toEqual([]);
});

test("failed default location readback blocks changes and retries only the read", async ({ page }) => {
  const { state, failures } = await setup(page, { defaultRead: "failed" });
  await page.getByRole("combobox", { name: "Default receiving location" }).click();
  await page.getByRole("option", { name: /RCV-02/ }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Load the latest receipt" })).toBeVisible();
  await expect(page.getByRole("spinbutton", { name: "Received count for line 8", exact: true })).toBeDisabled();
  await expect(page.getByTestId("btn-close-receipt")).toBeDisabled();
  await page.getByRole("button", { name: "Load latest receipt and discard unsaved counts" }).click();
  await expect(savedLineLocation(page, 8)).toContainText("RCV-02");
  await expect(page.getByRole("spinbutton", { name: "Received count for line 8", exact: true })).toBeEnabled();
  expect(state.writes).toHaveLength(1);
  expect(state.reads).toBe(3);
  expect(failures).toEqual([]);
});

test("an unsaved count must be resolved before changing the default", async ({ page }) => {
  const { state, failures } = await setup(page);
  await page.locator('input[aria-label="Received count for line 7"]:visible').fill("3");
  await expect(page.getByRole("combobox", { name: "Default receiving location" })).toBeDisabled();
  expect(state.writes).toEqual([]);
  expect(failures).toEqual([]);
});


test("the receipt list offers discard only for drafts and preserves a concurrent-start rejection", async ({ page }) => {
  const failures = await installFixtures(page, { permissions: ["inventory:view", "inventory:adjust", "purchasing:view"] });
  const orders = [
    { ...receipt(31), status: "draft", receivedTotalUnits: 0 },
    { ...receipt(32), status: "open" },
    { ...receipt(33), status: "closed" },
  ];
  const writes: string[] = [];
  await page.route("**/api/**", async route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    if (request.method() === "GET" && path === "/api/receiving") return route.fulfill({ json: orders });
    if (request.method() === "DELETE") {
      writes.push(path);
      return route.fulfill({ status: 409, json: { error: "Cannot discard a started receipt", code: "RECEIVING_DISCARD_STARTED" } });
    }
    return route.fallback();
  });
  await page.goto("/receiving");
  const discard = page.getByRole("button", { name: "Discard draft TEST-RECEIPT-31" }).filter({ visible: true });
  await expect(discard).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Discard draft TEST-RECEIPT-32" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Discard draft TEST-RECEIPT-33" })).toHaveCount(0);
  page.once("dialog", dialog => dialog.accept());
  await discard.click();
  await expect(page.getByText("Cannot discard a started receipt", { exact: true })).toBeVisible();
  await expect(discard).toBeVisible();
  await expect(page.getByText("Receipt discarded", { exact: true })).toHaveCount(0);
  expect(writes).toEqual(["/api/receiving-orders/31/discard"]);
  expect(failures).toEqual([]);
});
