import { expect, test, type Page } from "@playwright/test";
import { installFixtures, receipt } from "./procurement-fixtures";
import { openReceivingLineOptions } from "./procurement-receiving-helpers";

const version = "a".repeat(64);
const dock = { id: 5, code: "RCV-01" };
const shipment = { shipmentId: 42, shipmentNumber: "TEST-SHIP-42", status: "delivered" };
const line = (id: number, purchaseOrderId: number) => ({
  id, receivingOrderId: 31, sku: "SHARED-PC", productName: "Shared item", productId: 10, productVariantId: 2,
  unitsPerVariantSnapshot: 1, unitVersion: version, expectedQty: 2, receivedQty: 0, damagedQty: 0,
  status: "pending", putawayLocationId: null as number | null, putawayComplete: 0, unitCost: 25, notes: null,
  purchaseOrderId, poNumber: "PO-" + purchaseOrderId, purchaseOrderLineId: 20 + id, inboundShipmentLineId: 50 + id,
});

function plan(item: ReturnType<typeof line>) {
  return {
    ...shipment, purchaseOrderId: item.purchaseOrderId, poNumber: item.poNumber, canCreateReceipt: true,
    unresolvedCount: 0, lineCount: 1, issue: null, lines: [{
      shipmentLineId: item.inboundShipmentLineId, purchaseOrderLineId: item.purchaseOrderLineId,
      sku: item.sku, productId: item.productId, productName: item.productName, qtyShipped: 2,
      cartonCount: null, unitsPerCarton: null, status: "resolved", blocking: false, issue: null,
      matchedVariant: { id: 2, sku: item.sku, name: "Piece", unitsPerVariant: 1 }, activeVariants: [],
      receivePlan: { productVariantId: 2, unitsPerVariant: 1, expectedQty: 2, countsAsPieces: true,
        preferredVariantId: 2, preferredUnitsPerVariant: 1 },
    }],
  };
}

async function mixedDelivery(page: Page) {
  const failures = await installFixtures(page);
  const lines = [line(7, 17), line(8, 18)];
  const order = { ...receipt(31), sourceType: "shipment", inboundShipmentId: 42, purchaseOrderId: null,
    vendorId: null, status: "open", warehouseId: 1, poNumber: null, receivingLocationId: null, lines,
    expectedLineCount: 2, receivedLineCount: 0, expectedTotalUnits: 4, receivedTotalUnits: 0 };
  const writes: { path: string; body: unknown; key?: string }[] = [];
  await page.route("**/api/**", async route => {
    const request = route.request(), url = new URL(request.url()), path = url.pathname;
    if (request.method() === "GET") {
      if (path === "/api/inbound-shipments/42/po-receive-options") return route.fulfill({ json: {
        ...shipment, unlinkedLineCount: 0, purchaseOrders: lines.map(item => ({
          ...shipment, purchaseOrderId: item.purchaseOrderId, poNumber: item.poNumber, action: "create_receipt",
          existingReceiptId: null, existingReceiptStatus: null, receivable: true, remainingBaseQty: 2, reason: null,
        })),
      } });
      if (path === "/api/inbound-shipments/42/receipt-pack-resolution") {
        const item = lines.find(line => line.purchaseOrderId === Number(url.searchParams.get("purchaseOrderId")));
        if (item) return route.fulfill({ json: plan(item) });
      }
      if (path === "/api/receiving/31") return route.fulfill({ json: order });
      if (path === "/api/product-variants") return route.fulfill({ json: [
        { id: 2, sku: "SHARED-PC", name: "Piece", productId: 10, unitsPerVariant: 1 },
      ] });
      if (path === "/api/v1/receiving/orders/31/destinations") return route.fulfill({ json: {
        receivingOrderId: 31, defaultDock: dock, destinations: [
          { ...dock, locationType: "receiving", primaryForLineIds: [] },
          { id: 6, code: "PICK-01", locationType: "pick", primaryForLineIds: [7] },
        ],
      } });
      if (path === "/api/v1/receiving/orders/31/review") return route.fulfill({ headers: { ETag: '"' + version + '"' }, json: {
        receivingOrderId: 31, defaultDock: dock, acceptedPieces: 1, heldPieces: 0, unconvertedHolds: [],
        reviewVersion: version, overLines: [], lines: lines.map(item => ({
          lineId: item.id, purchaseOrderId: item.purchaseOrderId, purchaseOrderLineId: item.purchaseOrderLineId,
          inboundShipmentLineId: item.inboundShipmentLineId, sku: item.sku, expectedPieces: 2, acceptedPieces: item.receivedQty,
          destinationId: item.putawayLocationId ?? 5, destinationCode: item.putawayLocationId ? "PICK-01" : dock.code,
          staged: item.putawayLocationId === null && item.receivedQty > 0,
        })),
      } });
      return route.fallback();
    }
    const body = request.postDataJSON();
    writes.push({ path, body, key: request.headers()["idempotency-key"] });
    if (path === "/api/inbound-shipments/42/create-receipt" && request.method() === "POST") {
      return route.fulfill({ status: 201, json: order });
    }
    const index = lines.findIndex(item => path === "/api/receiving/lines/" + item.id);
    if (index >= 0 && request.method() === "PATCH") {
      const item = lines[index];
      if ("receivedQty" in body) {
        expect(body.expectedUnitVersion).toBe(item.unitVersion);
        lines[index] = { ...item, receivedQty: body.receivedQty, status: body.receivedQty ? "partial" : "counted_zero",
          unitVersion: "c".repeat(64) };
      } else {
        lines[index] = { ...item, putawayLocationId: body.putawayLocationId, unitVersion: "d".repeat(64) };
      }
      return route.fulfill({ json: lines[index] });
    }
    return route.fallback();
  });
  return { failures, writes };
}

test("mixed shipment keeps PO identity through a shared scan, saved zero and direct bin review", async ({ page }, info) => {
  const { failures, writes } = await mixedDelivery(page);
  await page.goto("/receiving?shipmentId=42");
  const dialog = page.getByRole("dialog", { name: "Find delivery" });
  for (const name of [/PO-18/, /PO-17/]) {
    const option = dialog.getByRole("checkbox", { name });
    await option.click();
    await expect(option).toBeChecked();
  }
  expect(writes).toEqual([]);
  await dialog.getByRole("button", { name: "Start one receipt for 2 orders" }).click();
  await expect(page).toHaveURL(/open=31/);
  await expect(page.getByTestId("receipt-line-7")).toContainText("PO-17 · line #27");
  await expect(page.getByTestId("receipt-line-8")).toContainText("PO-18 · line #28");
  await expect(page.getByTestId("btn-add-line")).toHaveCount(0);
  await expect(page.getByTestId("btn-import-csv")).toHaveCount(0);
  await expect(page.getByTestId("receipt-line-7")).toContainText("RCV-01 (default)");
  const count = page.getByLabel("Received count for line 8", { exact: true });
  await expect(count).toHaveValue("");
  const scan = page.getByTestId("input-receiving-scan");
  await scan.fill("SHARED-PC");
  await scan.press("Enter");
  const choose = page.getByRole("dialog", { name: "Choose the delivery line" });
  await expect(choose).toBeVisible();
  expect(writes).toEqual([{ path: "/api/inbound-shipments/42/create-receipt", body: { purchaseOrderIds: [17, 18] }, key: expect.any(String) }]);
  await choose.getByRole("button", { name: /PO-17/ }).click();
  await expect(page.getByLabel("Received count for line 7", { exact: true })).toHaveValue("1");
  expect(writes[1]).toMatchObject({ path: "/api/receiving/lines/7", body: { receivedQty: 1, expectedUnitVersion: version } });
  await count.fill("0");
  await expect(page.getByTestId("btn-close-receipt")).toBeDisabled();
  await page.reload();
  await expect(count).toHaveValue("0");
  await expect(page.getByTestId("btn-close-receipt")).toBeDisabled();
  expect(writes).toHaveLength(2);
  await page.getByRole("button", { name: "Confirm received count for line 8" }).click();
  await expect(page.getByTestId("btn-close-receipt")).toBeEnabled();
  expect(writes[2]).toMatchObject({ path: "/api/receiving/lines/8", body: { receivedQty: 0, expectedUnitVersion: version } });
  await openReceivingLineOptions(page, 7);
  await page.getByRole("button", { name: "Use suggested bin PICK-01" }).click();
  await expect(page.getByTestId("receipt-line-options-7").locator("summary").first()).toContainText("PICK-01");
  expect(writes[3]).toMatchObject({ path: "/api/receiving/lines/7", body: { putawayLocationId: 6 } });
  await page.getByTestId("btn-close-receipt").click();
  const review = page.getByTestId("dock-review");
  await expect(review).toContainText("Direct to bin · PICK-01");
  await expect(review).toContainText("PO #18");
  await expect(review).toContainText("0 accepted");
  await expect(page.getByTestId("btn-post-receipt")).toBeEnabled();
  await page.screenshot({ path: info.outputPath("mixed-review.png"), animations: "disabled" });
  expect(writes).toHaveLength(4);
  expect(failures).toEqual([]);
});

test("unexpected stock opens a separate quarantine form and blocks posting without writing", async ({ page }) => {
  const { failures, writes } = await mixedDelivery(page);
  await page.goto("/receiving?open=31");
  await page.getByTestId("btn-record-unexpected").click();
  const form = page.getByRole("form", { name: "Record quarantine" });
  await expect(form.getByLabel("Goods being held")).toHaveValue("unidentified");
  await expect(page.getByTestId("btn-close-receipt")).toBeDisabled();
  await expect(page.getByTestId("input-receiving-scan")).toBeDisabled();
  await form.getByRole("button", { name: /Cancel/ }).click();
  await openReceivingLineOptions(page, 8);
  await page.getByRole("button", { name: "Record damage" }).click();
  await expect(form.getByLabel("Goods being held")).toHaveValue("receipt_line");
  await expect(form.getByRole("combobox", { name: "Receipt line", exact: true })).toContainText("PO-18 · line 8 · SHARED-PC");
  expect(writes).toEqual([]);
  expect(failures).toEqual([]);
});

test("direct delivery link requires receive and adjust before opening a PO", async ({ page }) => {
  const failures = await installFixtures(page, { permissions: ["inventory:view", "inventory:adjust", "purchasing:view"] });
  const calls: string[] = [];
  await page.route("**/api/purchase-orders/17/*", route => {
    calls.push(route.request().method());
    return route.fulfill({ status: 403, json: {} });
  });
  await page.goto("/receiving?purchaseOrderId=17");
  await expect(page.getByRole("alert").filter({ hasText: "You need purchasing view" })).toBeVisible();
  await expect(page.getByTestId("btn-create-receipt")).toHaveCount(0);
  expect(calls).toEqual([]);
  expect(failures).toEqual([]);
});
