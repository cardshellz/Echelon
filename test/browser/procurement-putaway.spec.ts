import { expect, test, type Page } from "@playwright/test";
import { installFixtures } from "./procurement-fixtures";
import { putawayCommandPath } from "../../shared/procurement/putaway-command";

const task = {
  receivingLineId: 51, receivingOrderId: 31, receiptNumber: "TEST-RECEIPT", poNumber: null, warehouseId: 1,
  productId: 10, productVariantId: 101, sku: "PACK-5", barcode: "100051", productName: "Pack of five",
  unitsPerVariant: 5, netReceivedQty: 4, alreadyPutAwayQty: 0, remainingQty: 4, availableOnDockQty: 2,
  dockLocationId: 106, dockLocationCode: "DOCK", dockLocationType: "receiving",
  suggestedLocationId: 108, suggestedLocationCode: "PICK-A", suggestedLocationType: "pick",
  suggestionReason: "primary_pick_slot", closedDate: null, taskVersion: "a".repeat(64), blockedReason: null as string | null,
};

async function queue(page: Page, tasks: Array<typeof task>) {
  const failures = await installFixtures(page, { permissions: ["inventory:view", "inventory:adjust", "purchasing:view"] });
  const writes: Array<{ key: string; body: Record<string, unknown> }> = [];
  await page.route("**/api/**", async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === "GET" && path === "/api/warehouse/locations") {
      return route.fulfill({ json: [
        { id: 106, code: "DOCK", warehouseId: 1, isActive: 1, locationType: "receiving" },
        { id: 108, code: "PICK-A", warehouseId: 1, isActive: 1, locationType: "pick" },
      ] });
    }
    if (request.method() === "GET" && path === "/api/receiving/putaway-queue") {
      return route.fulfill({ json: tasks });
    }
    if (request.method() === "POST" && path === putawayCommandPath(51)) {
      const key = request.headers()["idempotency-key"];
      writes.push({ key, body: request.postDataJSON() });
      tasks[0] = { ...task, remainingQty: 2, alreadyPutAwayQty: 2, taskVersion: "b".repeat(64) };
      if (writes.length === 1) return route.abort("failed");
      return route.fulfill({ json: {
        commandKey: key, taskVersion: task.taskVersion, receivingLineId: 51, receivingOrderId: 31, transferReceiptId: 4,
        alreadyComplete: false, putawayComplete: 0, movedQty: 2, remainingQty: 2,
        fromLocationId: 106, toLocationId: 108, toLocationCode: "PICK-A",
      } });
    }
    return route.fallback();
  });
  await page.goto("/receiving");
  await page.getByTestId("tab-putaway-queue").click();
  await expect(page.getByTestId("putaway-row-51")).toBeVisible();
  return { writes, failures };
}

async function scan(page: Page, value: string) {
  const input = page.getByTestId("input-putaway-scan");
  await input.fill(value);
  await input.press("Enter");
}

test("scanner sends the displayed available quantity and recovers a lost response after reload", async ({ page }) => {
  const { writes, failures } = await queue(page, [{ ...task }]);
  await expect(page.getByLabel("Putaway quantity for line 51")).toHaveValue("2");
  await expect(page.getByTestId("btn-execute-putaway-51")).toBeEnabled();
  await scan(page, "100051");
  await scan(page, "PICK-A");
  const retry = page.getByRole("button", { name: "Retry saved transfer" });
  await expect(retry).toBeVisible();
  await expect(page.getByTestId("input-putaway-scan")).toBeDisabled();
  expect(writes).toHaveLength(1);
  expect(writes[0].key).toBeTruthy();
  expect(writes[0].body).toEqual({ fromLocationId: 106, toLocationId: 108, method: "scan", qty: 2, taskVersion: task.taskVersion });
  await page.reload();
  await page.getByTestId("tab-putaway-queue").click();
  await retry.click();
  await expect(page.getByTestId("input-putaway-scan")).toBeEnabled();
  await expect(page.getByTestId("input-putaway-scan")).toBeFocused();
  await expect(page.getByTestId("putaway-row-51")).toContainText("2 remaining");
  expect(writes).toEqual([writes[0], writes[0]]);
  expect(failures).toEqual([]);
});

test("an older server cannot clear or reroute a saved putaway during an upgrade", async ({ page }) => {
  const { writes, failures } = await queue(page, [{ ...task }]);
  const move = page.getByTestId("btn-execute-putaway-51");
  const retry = page.getByRole("button", { name: "Retry saved transfer" });
  await move.click();
  await expect(retry).toBeVisible();
  expect(writes).toHaveLength(1);

  for (const response of [
    { status: 404, body: "Cannot POST" },
    { status: 200, json: { movedQty: 2, transferReceiptId: 4, receivingLineId: 51 } },
  ]) {
    const path = putawayCommandPath(51);
    await page.route(`**${path}`, route => route.fulfill(response), { times: 1 });
    const received = page.waitForResponse(res => new URL(res.url()).pathname === path);
    await retry.click();
    const request = (await received).request();
    expect(request.headers()["idempotency-key"]).toBe(writes[0].key);
    expect(request.postDataJSON()).toEqual(writes[0].body);
    await expect(retry).toBeVisible();
    await expect(move).toBeDisabled();
    expect(writes).toHaveLength(1);
  }

  await retry.click();
  await expect(move).toBeEnabled();
  expect(writes).toEqual([writes[0], writes[0]]);
  expect(failures).toEqual([]);
});

test("a blocked dock and a shared SKU never authorize a transfer from a scan", async ({ page }) => {
  const blocked = { ...task, availableOnDockQty: 0, blockedReason: "Review this receipt’s movement history." };
  const { writes, failures } = await queue(page, [blocked, { ...task, receivingLineId: 52, taskVersion: "b".repeat(64) }]);
  await expect(page.getByText(blocked.blockedReason)).toBeVisible();
  await expect(page.getByTestId("btn-execute-putaway-51")).toBeDisabled();
  await scan(page, "PACK-5");
  await expect(page.getByText("Several matches", { exact: true })).toBeVisible();
  await scan(page, "PICK-A");
  await expect(page.getByText("Select a receipt line first", { exact: true })).toBeVisible();
  expect(writes).toEqual([]);
  expect(failures).toEqual([]);
});

test("a failed queue read never reports a clear dock", async ({ page }) => {
  const failures = await installFixtures(page, { permissions: ["inventory:view", "inventory:adjust", "purchasing:view"] });
  await page.route("**/api/receiving/putaway-queue", route =>
    route.fulfill({ status: 503, json: { error: "Unavailable" } }));
  await page.goto("/receiving");
  await page.getByTestId("tab-putaway-queue").click();
  await expect(page.getByTestId("tab-putaway-queue")).toContainText("Unavailable");
  await expect(page.getByText("Could not load current dock stock.")).toBeVisible();
  await expect(page.getByText("Receiving dock is clear")).toHaveCount(0);
  expect(failures).toEqual([]);
});

test("manual entry refuses empty or excessive quantities and saves one immutable request", async ({ page }) => {
  const { writes, failures } = await queue(page, [{ ...task }]);
  const qty = page.getByLabel("Putaway quantity for line 51");
  const move = page.getByTestId("btn-execute-putaway-51");
  await qty.clear();
  await expect(move).toBeDisabled();
  await qty.fill("3");
  await expect(move).toBeDisabled();
  await qty.fill("2");
  await move.click();
  await expect(page.getByRole("button", { name: "Retry saved transfer" })).toBeVisible();
  await expect(move).toBeDisabled();
  expect(writes).toHaveLength(1);
  expect(writes[0].body).toEqual({ fromLocationId: 106, toLocationId: 108, method: "manual", qty: 2, taskVersion: task.taskVersion });
  await page.getByRole("button", { name: "Retry saved transfer" }).click();
  await expect(move).toBeEnabled();
  expect(writes).toEqual([writes[0], writes[0]]);
  expect(failures).toEqual([]);
});
