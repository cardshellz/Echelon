import { expect, test, type Page } from "@playwright/test";
import { installFixtures, po } from "./procurement-fixtures";
import type { PoShipmentCosts } from "../../shared/procurement/po-shipment-costs";

async function installLandedCosts(page: Page, permissions?: string[]) {
  const failures = await installFixtures(page, { permissions });
  const state: { value: PoShipmentCosts } = {
    value: {
      summary: {
        currency: "USD",
        shipmentCount: 2,
        chargeCount: 2,
        freightCents: 3000,
        dutyCents: 1500,
        otherCents: 500,
        totalCents: 5000,
        poAmountCents: 35000,
        combinedCostCents: 40000,
        estimatedCents: 0,
        unallocatedChargeCount: 0,
        unsupportedCurrencyCount: 0,
        appliedLines: 3,
        pendingLines: 0,
        reviewLines: 0,
        inventoryCosting: "applied",
      },
      supplier: { freightCents: 0, dutyCents: 0 },
      totals: { freightCents: 3000, dutyCents: 1500, combinedCostCents: 40000 },
      lines: [
        {
          lineId: 100,
          purchaseOrderLineId: 171,
          shipmentId: 42,
          shipmentNumber: "TEST-SEA",
          allocatedCents: 2500,
        },
        {
          lineId: 101,
          purchaseOrderLineId: 172,
          shipmentId: 42,
          shipmentNumber: "TEST-SEA",
          allocatedCents: 1500,
        },
        {
          lineId: 102,
          purchaseOrderLineId: 171,
          shipmentId: 43,
          shipmentNumber: "TEST-AIR",
          allocatedCents: 1000,
        },
      ].map((line) => ({
        ...line,
        shipmentStatus: "closed",
        sku: "SAME-SKU",
        status: "applied",
        applicationId: line.lineId,
        recordedAt: "2026-01-01T00:00:00Z",
        issues: [],
      })),
    },
  };
  await page.route("**/api/purchase-orders/17", (route) =>
    route.fulfill({
      json: {
        ...po(17),
        status: "received",
        physicalStatus: "received",
        currency: "USD",
        subtotalCents: 35000,
        totalCents: 35000,
        lines: [
          {
            id: 171,
            lineNumber: 1,
            productName: "Test product A",
            orderQty: 100,
            unitCostMills: 10000,
            lineTotalCents: 12000,
          },
          {
            id: 172,
            lineNumber: 2,
            productName: "Test product B",
            orderQty: 200,
            unitCostMills: 10000,
            lineTotalCents: 23000,
          },
        ].map((line) => ({
          ...line,
          purchaseOrderId: 17,
          sku: "SAME-SKU",
              receivedQty: line.orderQty,
          status: "received",
          pricingBasis: null,
        })),
      },
    }),
  );
  await page.route("**/api/purchase-orders/17/shipment-costs", (route) =>
    route.fulfill({ json: state.value }),
  );
  return { failures, state };
}

async function directFixture(page: Page, options: { linked?: boolean; pending?: boolean; permissions?: string[] }) {
  const { failures } = await installLandedCosts(page, options.permissions);
  const updatedAt = "2026-09-03T12:00:00.000Z";
  const charge = { id: 103, purchaseOrderId: 17, currency: "USD", costType: "freight", amountCents: 5000,
    description: "Port delivery", allocationMethod: "by_volume", vendorId: 5, vendorName: "Carrier",
    vendorInvoiceId: null, invoiceNumber: "F-103", costDate: null, notes: null,
    createdBy: "test-user", createdAt: updatedAt, updatedAt };
  const data = { purchaseOrderId: 17, currency: "USD", hasActiveInboundShipment: options.linked ?? false,
    totalCents: 5000, freightCents: 5000, dutyCents: 0, otherCents: 0, charges: [charge],
    pendingChargeIds: options.pending ? [103] : [],
    lineAllocations: options.pending ? [] : [{ purchaseOrderLineId: 171, sku: "SAME-SKU", productName: "Test product A",
      basePieces: 100, freightCents: 5000, dutyCents: 0, otherCents: 0, totalAllocatedCents: 5000, allocatedUnitMills: 5000 }] };
  if (!options.linked) {
    await page.route("**/api/procurement/relationships/purchase/17", route => route.fulfill({ json: {
      root: { kind: "purchase", id: 17 }, purchases: [{ id: 17, number: "TEST-PO-17" }],
      purchaseLines: [], shipments: [], shipmentLines: [], receipts: [], receiptLines: [], allocations: [], charges: [], costIssues: [],
    } }));
  }
  const removed = { ...data, totalCents: 0, freightCents: 0, charges: [], lineAllocations: [], pendingChargeIds: [] };
  const deletes: Array<{ key: string; body: unknown }> = [];
  await page.route("**/api/purchase-orders/17/landed-costs", route => route.fulfill({ json: deletes.length ? removed : data }));
  await page.route("**/api/purchase-orders/17/landed-costs/103", route => {
    expect(route.request().method()).toBe("DELETE");
    deletes.push({ key: route.request().headers()["idempotency-key"], body: route.request().postDataJSON() });
    if (deletes.length === 1) return route.abort("failed");
    return route.fulfill({ json: { ...removed, revaluation: { lotsUpdated: 0, cogsRowsUpdated: 0, totalCogsDeltaCents: 0 } } });
  });
  return { failures, deletes, updatedAt, data };
}

test("shows direct and shipment charges once in the same lifecycle and line totals", async ({ page }) => {
  const { failures } = await directFixture(page, { linked: true });
  await page.goto("/purchase-orders/17?tab=lifecycle");
  const direct = page.getByRole("region", { name: "Direct PO charges" });
  await expect(direct).toContainText("Port delivery");
  await expect(direct.getByRole("button", { name: "Remove" })).toHaveCount(0);
  await expect(page.getByTestId("po-stage-cogs")).toContainText("$450.00");
  await page.goto("/purchase-orders/17?tab=lines");
  await expect(page.getByTestId("po-landed-cost-breakdown")).toContainText("$450.00");
  const line = page.getByTestId("po-line-landed-total").filter({ visible: true }).first();
  await expect(line).toContainText("$205.00");
  await expect(line).toContainText("Direct $50.00");
  await expect(line).toContainText("Shipment $35.00");
  expect(failures).toEqual([]);
});

test("previews direct freight without posting and binds the bill to the reviewed amounts", async ({ page }) => {
  const { failures } = await directFixture(page, {});
  const previewVersion = "b".repeat(64);
  const posted: Array<{ key: string; version: string; body: unknown }> = [];
  await page.route("**/api/purchase-orders/17/landed-costs/preview", route => route.fulfill({ json: {
    version: previewVersion, pending: false, lines: [{ lineId: 171, sku: "SAME-SKU", cents: 750 }],
  } }));
  await page.route("**/api/purchase-orders/17/landed-costs", route => {
    if (route.request().method() !== "POST") return route.fallback();
    const headers = route.request().headers();
    posted.push({ key: headers["idempotency-key"], version: headers["x-allocation-version"], body: route.request().postDataJSON() });
    return route.fulfill({ status: 201, json: { purchaseOrderId: 17 } });
  });
  await page.goto("/purchase-orders/17?tab=lifecycle");
  await page.getByRole("button", { name: /Add Freight/ }).click();
  const dialog = page.getByRole("dialog", { name: /Add Freight/ });
  await dialog.getByRole("spinbutton").fill("7.50");
  await dialog.getByPlaceholder("e.g. CBP-7501 or UPS-9921").fill("F-104");
  await dialog.getByRole("button", { name: "Review split" }).click();
  await expect(dialog.getByRole("region", { name: "Allocation preview" })).toContainText("$7.50");
  expect(posted).toHaveLength(0);
  await dialog.getByRole("button", { name: "Save charge" }).click();
  await expect(dialog).toHaveCount(0);
  expect(posted).toEqual([{ key: expect.any(String), version: previewVersion,
    body: expect.objectContaining({ currency: "USD", amountCents: 750, invoiceNumber: "F-104", allocationMethod: "by_value" }) }]);
  expect(failures).toEqual([]);
});

test("keeps unresolved allocation visible and requires approval to remove direct freight", async ({ page }) => {
  const { failures } = await directFixture(page, { pending: true, permissions: ["purchasing:view", "purchasing:edit"] });
  await page.goto("/purchase-orders/17?tab=lifecycle");
  const direct = page.getByRole("region", { name: "Direct PO charges" });
  await expect(direct).toContainText("Needs allocation");
  await expect(direct.getByRole("button", { name: "Review split" })).toHaveCount(0);
  await expect(direct.getByRole("button", { name: "Remove" })).toHaveCount(0);
  await expect(page.getByTestId("po-stage-cogs")).toContainText("Incomplete");
  expect(failures).toEqual([]);
});

test("reviews a pending direct charge after shipment linking and retries exactly the reviewed allocation", async ({ page }) => {
  const { failures, data } = await directFixture(page, { linked: true, pending: true });
  const updates: Array<{ key: string; version: string; body: unknown }> = [];
  const version = "b".repeat(64);
  const lines = [{ lineId: 171, sku: "SAME-SKU", cents: 5000 }];
  await page.route("**/api/purchase-orders/17/landed-costs/103/preview", route => {
    expect(route.request().method()).toBe("POST");
    const body = route.request().postDataJSON();
    if (body.allocationMethod === "by_volume") {
      return route.fulfill({ json: { version: "a".repeat(64), pending: true, lines: [] } });
    }
    expect(body).toEqual({ allocationMethod: "by_quantity" });
    return route.fulfill({ json: { version, pending: false, lines } });
  });
  await page.route("**/api/purchase-orders/17/landed-costs/103", route => {
    expect(route.request().method()).toBe("PATCH");
    const headers = route.request().headers();
    updates.push({ key: headers["idempotency-key"], version: headers["x-allocation-version"], body: route.request().postDataJSON() });
    if (updates.length === 1) return route.abort("failed");
    data.charges[0].allocationMethod = "by_quantity";
    data.pendingChargeIds = [];
    data.lineAllocations = [{ purchaseOrderLineId: 171, sku: "SAME-SKU", productName: "Test product A",
      basePieces: 100, freightCents: 5000, dutyCents: 0, otherCents: 0, totalAllocatedCents: 5000, allocatedUnitMills: 500 }];
    return route.fulfill({ json: { ...data, revaluation: { lotsUpdated: 0, cogsRowsUpdated: 0, totalCogsDeltaCents: 0 } } });
  });
  await page.goto("/purchase-orders/17?tab=lifecycle");
  const direct = page.getByRole("region", { name: "Direct PO charges" });
  await direct.getByRole("button", { name: "Review split" }).click();
  const dialog = page.getByRole("dialog");
  const preview = dialog.getByRole("button", { name: "Preview allocation" });
  const save = dialog.getByRole("button", { name: "Save allocation" });
  await preview.click();
  await expect(dialog).toContainText("Allocation pending");
  await expect(save).toBeDisabled();
  await dialog.getByRole("combobox", { name: "Split by" }).click();
  await page.getByRole("option", { name: "Quantity" }).click();
  await expect(save).toHaveCount(0);
  await preview.click();
  await expect(dialog.getByRole("region", { name: "Allocation preview" })).toContainText("$50.00");
  expect(updates).toHaveLength(0);
  await save.click();
  await expect.poll(() => updates.length).toBe(2);
  await expect(dialog).toHaveCount(0);
  await expect(direct).toContainText("Quantity");
  await expect(direct).not.toContainText("Needs allocation");
  expect(updates[0]).toEqual({ key: expect.any(String), version, body: { allocationMethod: "by_quantity" } });
  expect(updates[1]).toEqual(updates[0]);
  expect(failures).toEqual([]);
});

test("confirms removal and preserves its version and idempotency key across a lost reply", async ({ page }) => {
  const { failures, deletes, updatedAt } = await directFixture(page, {});
  await page.goto("/purchase-orders/17?tab=lifecycle");
  const direct = page.getByRole("region", { name: "Direct PO charges" });
  await direct.getByRole("button", { name: "Remove" }).click();
  expect(deletes).toHaveLength(0);
  await page.getByRole("dialog").getByRole("button", { name: "Remove charge" }).click();
  await expect.poll(() => deletes.length).toBe(2);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(direct).toHaveCount(0);
  expect(deletes).toHaveLength(2);
  expect(deletes[0].key).toBeTruthy();
  expect(deletes[0].body).toEqual({ expectedUpdatedAt: updatedAt });
  expect(deletes[1]).toEqual(deletes[0]);
  expect(failures).toEqual([]);
});

test("shows exact landed totals including packaging and split shipments on desktop and mobile", async ({
  page,
}, info) => {
  const { failures } = await installLandedCosts(page);
  await page.goto("/purchase-orders/17?tab=lines");
  await expect(page.getByTestId("po-landed-cost-breakdown")).toContainText(
    "$400.00",
  );
  await expect(page.getByTestId("po-landed-cost-breakdown")).toContainText(
    "Supplier PO $350.00 + shipment charges $50.00",
  );
  const lines = page
    .getByTestId("po-line-landed-total")
    .filter({ visible: true });
  await expect(lines).toHaveCount(2);
  await expect(lines.nth(0)).toContainText("$155.00");
  await expect(lines.nth(0)).toContainText("Supplier $120.00");
  await expect(lines.nth(0)).toContainText("Shipment $35.00");
  await expect(lines.nth(1)).toContainText("$245.00");
  await expect(
    page.getByText("$1.550000", { exact: true }).filter({ visible: true }),
  ).toBeVisible();
  await expect(
    page.getByText("$1.225000", { exact: true }).filter({ visible: true }),
  ).toBeVisible();
  await expect(page.getByText(/Legacy price/)).toHaveCount(0);
  await lines.nth(0).scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath("po-landed-cost-lines.png") });
  expect(failures).toEqual([]);
});

test("a missing PO line link does not invent a split or hide the known supplier amount", async ({
  page,
}) => {
  const { failures, state } = await installLandedCosts(page);
  state.value.lines[0].purchaseOrderLineId = null;
  await page.goto("/purchase-orders/17?tab=lines");
  await expect(
    page.getByText(
      "Shipment charges are missing a unique purchase order line link.",
    ),
  ).toBeVisible();
  const lines = page
    .getByTestId("po-line-landed-total")
    .filter({ visible: true });
  await expect(lines.nth(0)).toContainText("—");
  await expect(lines.nth(0)).toContainText("Supplier $120.00");
  await expect(lines.nth(0)).not.toContainText("$155.00");
  await expect(page.getByTestId("po-landed-cost-breakdown")).toContainText(
    "$400.00",
  );
  expect(failures).toEqual([]);
});

test("unallocated charges keep the total incomplete rather than presenting a partial landed amount", async ({
  page,
}) => {
  const { state } = await installLandedCosts(page);
  state.value.summary.unallocatedChargeCount = 1;
  state.value.summary.combinedCostCents = null;
  state.value.totals.combinedCostCents = null;
  await page.goto("/purchase-orders/17?tab=lines");
  await expect(page.getByTestId("po-landed-cost-breakdown")).toContainText(
    "Incomplete",
  );
  await expect(
    page.getByText(
      "Complete the shipment charge allocation and currency review to calculate landed costs.",
    ),
  ).toBeVisible();
  await expect(page.getByText("$1.550000", { exact: true })).toHaveCount(0);
});
