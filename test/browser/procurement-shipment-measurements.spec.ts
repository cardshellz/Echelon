import { expect, test, type Page } from "@playwright/test";
import { installFixtures } from "./procurement-fixtures";
import type { ShipmentMeasurementPreview } from "../../shared/procurement/shipment-measurement-correction";
import { reconciliationDestinations, type ReconciliationDestination } from "../../shared/procurement/cost-reconciliation";

async function setup(page: Page, options: { loseResponse?: boolean; cannotApprove?: boolean; stale?: boolean; costing?: boolean; historicalDestination?: ReconciliationDestination } = {}) {
  const failures = await installFixtures(page);
  const state = { saved: false, keys: [] as string[], previews: 0, approvalCount: 0, closed: !options.costing, closes: 0 };
  const before = { cartonCount: 2, dimensionBasis: "carton" as const, weightKg: "5.000", lengthCm: "10.00", widthCm: "10.00", heightCm: "10.00" };
  const after = { ...before, lengthCm: "30.00" };
  const lines = [{ lineId: 1, sku: "FIRST-PO-PRODUCT", purchaseOrderId: 17, shippedPieces: 100 },
    { lineId: 2, sku: "SECOND-PO-PRODUCT", purchaseOrderId: 99, shippedPieces: 100 }];
  let approvedPreview: ShipmentMeasurementPreview;
  await page.route("**/api/**", async route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    if (path === "/api/inbound-shipments/42" && request.method() === "GET") return route.fulfill({ json: {
      id: 42, shipmentNumber: "TEST-MEASUREMENT-SHIP", status: state.closed ? "closed" : "costing", mode: "sea_fcl", purchaseOrderId: 17,
      allocationMethodDefault: "by_volume", statusHistory: [], lines: lines.map(line => ({ id: line.lineId, purchaseOrderId: line.purchaseOrderId,
        purchaseOrderLineId: line.lineId + 100, sku: line.sku, productName: line.sku, qtyShipped: line.shippedPieces,
        ...(state.saved && line.lineId === 1 ? after : { ...before, lengthCm: options.costing && line.lineId === 1 ? null : before.lengthCm }), allocatedCostCents: line.lineId === 1 ? state.saved ? 3750 : 2500 : state.saved ? 1250 : 2500 })),
      costs: [{ id: 71, costType: "freight", actualCents: 5000, estimatedCents: 5000, allocationMethod: "by_volume", currency: "USD", costStatus: "finalized" }],
    } });
    if (path.endsWith("/42/measurements") && request.method() === "GET") return route.fulfill({ json: {
      shipmentId: 42, shipmentNumber: "TEST-MEASUREMENT-SHIP", status: state.closed ? "closed" : "costing", sourceVersion: state.saved ? "c".repeat(64) : "a".repeat(64),
      canApprove: !options.cannotApprove, blockedReason: null, lines: lines.map(line => ({ ...line, measurements: state.saved && line.lineId === 1 ? after : { ...before, lengthCm: options.costing && line.lineId === 1 ? null : before.lengthCm } })),
      approvals: state.saved ? [{ id: 1, actorId: "test-user", actorName: "Test administrator", approvedAt: "2026-10-29T12:00:00Z", preview: approvedPreview }] : [],
    } });
    if (path.endsWith("/42/measurements/preview")) {
      state.previews++;
      const input = request.postDataJSON();
      expect(input.lines[0].measurements.lengthCm).toBe("30");
      approvedPreview = { shipmentId: 42, shipmentNumber: "TEST-MEASUREMENT-SHIP", status: state.closed ? "closed" : "costing", sourceVersion: input.sourceVersion,
        previewVersion: "b".repeat(64), reason: input.reason, chargeCents: 5000,
        lines: lines.map((line, index) => ({ ...line, before: { ...before, lengthCm: options.costing && index === 0 ? null : before.lengthCm }, after: index === 0 ? after : before,
          physicalTotals: { before: { totalWeightKg: "10.000", totalVolumeCbm: options.costing && index === 0 ? "0.000000" : "0.002000", chargeableWeightKg: "10.000" },
            after: { totalWeightKg: "10.000", totalVolumeCbm: index === 0 ? "0.006000" : "0.002000", chargeableWeightKg: "10.000" } },
          allocatedCents: { before: 2500, after: index === 0 ? 3750 : 1250 }, landedTotalCents: { before: 13500, after: index === 0 ? 14750 : 12250 } })),
        impact: { lots: [{ lotId: 501, lotNumber: "TEST-LOT-501", onHandUnits: 1, unitCostMills: { before: 675000, after: 737500 } }],
          orderCosts: [{ costId: 10, orderId: 1, quantity: 1, totalMills: { before: 675000, after: 737500 } }],
          historicalCosts: options.historicalDestination ? [{ purchaseOrderLineId: 101, shipmentLineId: 1, component: "landed",
            destination: options.historicalDestination, totalMills: { before: 10000, after: 15000 } }] : [], applications: [] } };
      return route.fulfill({ json: approvedPreview });
    }
    if (path.endsWith("/42/close") && request.method() === "POST") {
      state.closes++;
      if (!state.saved) return route.fulfill({ status: 400, json: { code: "MISSING_ALLOCATION_DIMENSIONS", error: "Box dimensions are missing.", details: { code: "MISSING_ALLOCATION_DIMENSIONS" } } });
      state.closed = true;
      return route.fulfill({ json: { id: 42, status: "closed", costApplication: { status: "applied", updated: 1, total: 1, skipped: [] } } });
    }
    if (path.endsWith("/42/update-costs") && request.method() === "POST") {
      const input = request.postDataJSON();
      if (!input.measurementCorrection) return route.fulfill({ status: 400, json: { code: "MISSING_ALLOCATION_DIMENSIONS", error: "Box dimensions are missing." } });
      expect(input.measurementCorrection.previewVersion).toBe("b".repeat(64));
      expect(input.measurementCorrection.evidenceConfirmed).toBe(true);
      expect(input.measurementCorrection.lines[0].measurements).not.toHaveProperty("qtyShipped");
      state.keys.push(request.headers()["idempotency-key"]);
      if (options.stale) return route.fulfill({ status: 409, json: { code: "SHIPMENT_MEASUREMENTS_STALE", error: "The shipment charges changed. Reload and review the measurements again." } });
      state.saved = true; state.approvalCount = 1;
      if (options.loseResponse && state.keys.length === 1) return route.abort("connectionreset");
      return route.fulfill({ json: { shipmentId: 42, status: "applied", updated: 1, total: 1, skipped: [], finalizedLines: 2, adjustments: 2,
        measurementCorrection: { auditEventId: 1, actorId: "test-user", actorName: "Test administrator", approvedAt: "2026-10-29T12:00:00Z", preview: approvedPreview } } });
    }
    return route.fallback();
  });
  await page.goto("/shipments/42?tab=allocation&purchase=purchase%3A17%3Alines");
  await page.getByRole("button", { name: "Measurements and approvals", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByLabel("Length (cm) FIRST-PO-PRODUCT", { exact: true })).toBeVisible();
  return { state, failures, dialog };
}
async function editAndReview(page: Page) {
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Length (cm) FIRST-PO-PRODUCT", { exact: true }).fill("30");
  await dialog.getByLabel("Reason / packing document reference").fill("Packing document confirms the shipping carton dimensions");
  await dialog.getByRole("button", { name: "Review changes", exact: true }).click();
  await expect(dialog.getByRole("region", { name: "Shipment cost shares before and after" })).toBeVisible();
  await dialog.getByLabel("I checked these measurements against the packing document and reviewed the cost changes.").check();
}
test("one admin approval corrects closed-shipment measurements and shows every PO cost share and saved approval", async ({ page }, info) => {
  const { state, failures, dialog } = await setup(page);
  await editAndReview(page);
  const shares = dialog.getByRole("region", { name: "Shipment cost shares before and after" });
  if (page.viewportSize()!.width < 640) {
    await expect(shares.getByTestId("mobile-cost-share-1")).toContainText("$37.50");
    await expect(shares.getByTestId("mobile-cost-share-2")).toContainText("$12.50");
  } else {
    await expect(shares.getByRole("row").filter({ hasText: "FIRST-PO-PRODUCT" })).toContainText("$37.50");
    await expect(shares.getByRole("row").filter({ hasText: "SECOND-PO-PRODUCT" })).toContainText("$12.50");
  }
  await expect(dialog).toContainText("Shipped pieces, receipts and stock counts stay unchanged.");
  expect(state.saved).toBe(false);
  const bounds = await dialog.boundingBox();
  expect(bounds!.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  expect(bounds!.height).toBeLessThanOrEqual(page.viewportSize()!.height);
  await page.screenshot({ path: info.outputPath("measurement-cost-preview.png"), fullPage: true });
  await dialog.getByRole("button", { name: "Approve and update costs" }).click();
  await expect(dialog.getByRole("heading", { name: "Measurements and costs saved" })).toBeVisible();
  await expect(dialog.getByText("Saved approvals (1)", { exact: true })).toBeVisible();
  await expect(dialog).toContainText("Test administrator");
  expect(state.keys).toHaveLength(1); expect(state.approvalCount).toBe(1);
  await page.screenshot({ path: info.outputPath("measurement-cost-approval.png"), fullPage: true });
  await dialog.getByRole("button", { name: "Close review", exact: true }).click();
  await expect(page.getByText("Closed", { exact: true }).first()).toBeVisible();
  expect(new URL(page.url()).searchParams.get("purchase")).toBe("purchase:17:lines");
  expect(failures).toEqual([]);
});
test("a lost approval response retains its reviewed request and idempotency key", async ({ page }) => {
  const { state, failures, dialog } = await setup(page, { loseResponse: true });
  await editAndReview(page);
  await dialog.getByRole("button", { name: "Approve and update costs" }).click();
  await expect(dialog.getByRole("alert")).toContainText("We could not confirm");
  await expect(dialog.getByRole("button", { name: "Edit measurements" })).toBeDisabled();
  await dialog.getByRole("button", { name: "Retry saved approval" }).click();
  await expect(dialog.getByRole("heading", { name: "Measurements and costs saved" })).toBeVisible();
  expect(state.keys).toHaveLength(2); expect(state.keys[0]).toBe(state.keys[1]); expect(state.approvalCount).toBe(1);
  expect(failures).toEqual([]);
});
test("a changed source offers a direct reload and cannot save stale costs", async ({ page }) => {
  const { state, dialog } = await setup(page, { stale: true });
  await editAndReview(page);
  await dialog.getByRole("button", { name: "Approve and update costs" }).click();
  await expect(dialog.getByRole("alert")).toContainText("Reload and review");
  await dialog.getByRole("button", { name: "Reload measurements" }).click();
  await expect(dialog.getByLabel("Length (cm) FIRST-PO-PRODUCT", { exact: true })).toHaveValue("10.00");
  expect(state.saved).toBe(false);
});
test("server authority controls measurement corrections even for an apparent admin session", async ({ page }) => {
  const { dialog, state } = await setup(page, { cannotApprove: true });
  await expect(dialog.getByText("A current Administrator with purchasing approval permission must approve this correction.")).toBeVisible();
  await expect(dialog.getByLabel("Length (cm) FIRST-PO-PRODUCT", { exact: true })).toBeDisabled();
  await expect(dialog.getByRole("button", { name: "Review changes", exact: true })).toHaveCount(0);
  expect(state.previews).toBe(0); expect(state.keys).toEqual([]);
});
for (const destination of ["historical_cogs", "inventory_variance"] as const) {
  test(`shows the approved ${destination} before and after without requiring another destination choice`, async ({ page }, info) => {
    const { dialog, state, failures } = await setup(page, { historicalDestination: destination });
    await editAndReview(page);
    const costs = dialog.getByRole("region", { name: "Approved historical cost changes" });
    await expect(costs).toBeVisible();
    await expect(costs).toContainText(reconciliationDestinations[destination]);
    await expect(costs).toContainText("$1.0000"); await expect(costs).toContainText("$1.5000");
    await expect(dialog.getByRole("radio")).toHaveCount(0);
    await page.screenshot({ path: info.outputPath("historical-posting-preview.png"), fullPage: true });
    await dialog.getByRole("button", { name: "Approve and update costs" }).click();
    await expect(dialog.getByRole("heading", { name: "Measurements and costs saved" })).toBeVisible();
    expect(state.approvalCount).toBe(1); expect(state.keys).toHaveLength(1); expect(failures).toEqual([]);
  });
}
test("a cost update blocked by missing measurements opens the same correction without leaving the shipment", async ({ page }) => {
  const { dialog, failures } = await setup(page);
  await dialog.getByRole("button", { name: "Close review", exact: true }).click();
  await page.getByRole("button", { name: "Update shipment costs", exact: true }).click();
  await expect(dialog.getByRole("heading", { name: "Correct shipment measurements" })).toBeVisible();
  await expect(dialog.getByLabel("Length (cm) FIRST-PO-PRODUCT", { exact: true })).toHaveValue("10.00");
  expect(new URL(page.url()).pathname).toBe("/shipments/42"); expect(failures).toEqual([]);
});
test("closing a received shipment opens the same approved measurement editor and can finish after correction", async ({ page }) => {
  const { dialog, state, failures } = await setup(page, { costing: true });
  await dialog.getByRole("button", { name: "Close review", exact: true }).click();
  await page.getByRole("tab", { name: "Lines (2)", exact: true }).click();
  await page.getByRole("button", { name: "Close Shipment", exact: true }).click();
  await expect(dialog.getByRole("heading", { name: "Correct shipment measurements" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Enter missing dimensions", exact: true })).toHaveCount(0);
  await editAndReview(page);
  await dialog.getByRole("button", { name: "Approve and update costs" }).click();
  await expect(dialog.getByRole("heading", { name: "Measurements and costs saved" })).toBeVisible();
  await dialog.getByRole("button", { name: "Close review", exact: true }).click();
  await page.getByRole("button", { name: "Close Shipment", exact: true }).click();
  await expect(page.getByText("Closed", { exact: true }).first()).toBeVisible();
  expect(state.closes).toBe(2); expect(state.approvalCount).toBe(1); expect(failures).toEqual([]);
});

for (const action of ["update-costs", "close"] as const) {
  test(`a late ${action} blocker cannot open a correction or change tabs on another shipment`, async ({ page }) => {
    const { dialog, failures } = await setup(page, { costing: action === "close" });
    await dialog.getByRole("button", { name: "Close review", exact: true }).click();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let started = false;
    await page.route(`**/api/inbound-shipments/42/${action}`, async route => {
      started = true; await gate;
      await route.fulfill({ status: 400, json: { code: "MISSING_ALLOCATION_DIMENSIONS", error: "Original shipment measurements are missing." } });
    });
    await page.route("**/api/inbound-shipments/43", route => route.fulfill({ json: {
      id: 43, shipmentNumber: "CURRENT-SHIPMENT-43", status: "costing", mode: "sea_fcl", allocationMethodDefault: "by_line_count",
      statusHistory: [], costs: [], lines: [{ id: 3, purchaseOrderId: 99, purchaseOrderLineId: 103, sku: "CURRENT-PRODUCT-43", productName: "Current product", qtyShipped: 100, cartonCount: 2 }],
    } }));
    await page.route("**/api/inbound-shipments/43/allocation-status", route => route.fulfill({ json: {
      shipmentId: 43, status: "allocated", lineCount: 1, allocatableCostCount: 0, effectiveCostCents: 0, allocatedCostCents: 0,
      unallocatedCents: 0, blockerCount: 0, warningCount: 0, issues: [], costs: [],
    } }));
    await page.route("**/api/inbound-shipments/43/invoices", route => route.fulfill({ json: {
      invoices: [], summary: { invoiceCount: 0, activeInvoiceCount: 0, totalInvoicedCents: 0, totalPaidCents: 0, outstandingCents: 0 },
    } }));
    await page.getByRole("button", { name: action === "close" ? "Close Shipment" : "Update shipment costs", exact: true }).click();
    await expect.poll(() => started).toBe(true);
    await page.evaluate(() => { window.history.pushState(null, "", "/shipments/43?tab=lines"); window.dispatchEvent(new PopStateEvent("popstate")); });
    await expect(page.getByRole("heading", { name: "CURRENT-SHIPMENT-43", exact: true })).toBeVisible();
    const response = page.waitForResponse(value => new URL(value.url()).pathname === `/api/inbound-shipments/42/${action}`);
    release(); await (await response).finished();
    // Observe the rendered frame after the completed response, rather than
    // asserting absence while the old request is still waiting on the gate.
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(new URL(page.url()).pathname).toBe("/shipments/43");
    expect(new URL(page.url()).searchParams.get("tab")).toBe("lines");
    expect(failures).toEqual([]);
  });
}

test("received delivered shipment routes missing-dimensions CTA to audited measurement correction instead of read-only line editor", async ({ page }) => {
  const failures = await installFixtures(page);
  const state = { saved: false, status: "delivered" };
  const before = { cartonCount: 20, dimensionBasis: "carton" as const, weightKg: "6.805", lengthCm: null, widthCm: null, heightCm: null };
  const after = { cartonCount: 20, dimensionBasis: "carton" as const, weightKg: "6.805", lengthCm: "40.00", widthCm: "30.00", heightCm: "25.00" };
  let approvedPreview: ShipmentMeasurementPreview;

  await page.route("**/api/**", async route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    if (path === "/api/inbound-shipments/97" && request.method() === "GET") {
      return route.fulfill({
        json: {
          id: 97,
          shipmentNumber: "S260929002035",
          status: state.status,
          mode: "sea_lcl",
          purchaseOrderId: 120,
          allocationMethodDefault: "by_chargeable_weight",
          statusHistory: [],
          lines: [{
            id: 501,
            purchaseOrderId: 120,
            purchaseOrderLineId: 601,
            sku: "EG-SLV-SLM-C10000",
            productName: "Easy Glide Soft Sleeves",
            qtyShipped: 200000,
            ...(state.saved ? after : before),
            allocatedCostCents: state.saved ? 132366 : 0,
          }],
          costs: [{
            id: 91,
            costType: "freight",
            actualCents: 132366,
            estimatedCents: 132366,
            allocationMethod: "by_chargeable_weight",
            currency: "USD",
            costStatus: "finalized",
          }],
          operationalState: {
            transitStage: "arrived",
            receiving: {
              state: "received",
              expectedBaseUnits: 200000,
              receivedBaseUnits: 200000,
              remainingBaseUnits: 0,
              putawayComplete: true,
              receipts: [{
                id: 301,
                receiptNumber: "RCV-20261019-001",
                purchaseOrderId: 120,
                poNumber: "PO-20260903-001",
                status: "closed",
                expectedBaseUnits: 200000,
                receivedBaseUnits: 200000,
                lineCount: 1,
                putawayComplete: true,
                closedDate: "2026-10-19T18:00:00.000Z",
                createdAt: "2026-10-19T14:00:00.000Z",
              }],
              activeReceiptId: null,
              activeReceiptNumber: null,
              canCreateReceipt: false,
              blockedReason: "All 200,000 shipped units have already been received on RCV-20261019-001.",
            },
            costing: {
              state: state.saved ? "provisional_live" : "blocked",
              effectiveCostCents: 132366,
              blockerCount: state.saved ? 0 : 1,
              provisionalLotsCount: state.saved ? 1 : 0,
            },
            capabilities: {
              canAdvanceTransit: false,
              canCreateReceipt: false,
              canOpenActiveReceipt: false,
              canEditLinesDirectly: false,
              canApplyProvisionalCosts: false,
              canCloseShipment: true,
              canReopenCosting: false,
              canCancel: false,
              cancelBlockedReasons: ["receivingHistory", "inventoryHistory"],
            },
          },
        },
      });
    }
    if (path === "/api/inbound-shipments/97/allocation-status" && request.method() === "GET") {
      return route.fulfill({
        json: {
          shipmentId: 97,
          status: state.saved ? "allocated" : "blocked",
          lineCount: 1,
          costCount: 1,
          allocatableCostCount: 1,
          effectiveCostCents: 132366,
          allocatedCostCents: state.saved ? 132366 : 0,
          unallocatedCents: state.saved ? 0 : 132366,
          blockerCount: state.saved ? 0 : 1,
          warningCount: 0,
          issues: state.saved ? [] : [{
            severity: "blocker",
            code: "missing_dimensions",
            message: "freight is allocated by chargeable weight, but 1 line(s) are missing it: EG-SLV-SLM-C10000.",
          }],
          costs: [],
        },
      });
    }
    if (path === "/api/inbound-shipments/97/measurements" && request.method() === "GET") {
      return route.fulfill({
        json: {
          shipmentId: 97,
          shipmentNumber: "S260929002035",
          status: state.status,
          sourceVersion: state.saved ? "c".repeat(64) : "a".repeat(64),
          canApprove: true,
          blockedReason: null,
          lines: [{
            lineId: 501,
            sku: "EG-SLV-SLM-C10000",
            purchaseOrderId: 120,
            shippedPieces: 200000,
            measurements: state.saved ? after : before,
          }],
          approvals: state.saved ? [{
            id: 1,
            actorId: "test-user",
            actorName: "Test administrator",
            approvedAt: "2026-12-07T14:30:00Z",
            preview: approvedPreview,
          }] : [],
        },
      });
    }
    if (path === "/api/inbound-shipments/97/measurements/preview" && request.method() === "POST") {
      const input = request.postDataJSON();
      approvedPreview = {
        shipmentId: 97,
        shipmentNumber: "S260929002035",
        status: "costing",
        sourceVersion: input.sourceVersion,
        previewVersion: "b".repeat(64),
        reason: input.reason,
        chargeCents: 132366,
        lines: [{
          lineId: 501,
          sku: "EG-SLV-SLM-C10000",
          purchaseOrderId: 120,
          shippedPieces: 200000,
          before,
          after,
          physicalTotals: {
            before: { totalWeightKg: "136.100", totalVolumeCbm: "0.000000", chargeableWeightKg: "136.100" },
            after: { totalWeightKg: "136.100", totalVolumeCbm: "0.600000", chargeableWeightKg: "136.100" },
          },
          allocatedCents: { before: 0, after: 132366 },
          landedTotalCents: { before: 200000, after: 332366 },
        }],
        impact: {
          lots: [{ lotId: 801, lotNumber: "LOT-97-1", onHandUnits: 200000, unitCostMills: { before: 1000, after: 1662 } }],
          orderCosts: [],
          historicalCosts: [],
          applications: [],
        },
      };
      return route.fulfill({ json: approvedPreview });
    }
    if (path === "/api/inbound-shipments/97/update-costs" && request.method() === "POST") {
      state.saved = true;
      state.status = "costing";
      return route.fulfill({
        json: {
          shipmentId: 97,
          status: "applied",
          updated: 1,
          total: 1,
          skipped: [],
          finalizedLines: 1,
          adjustments: 0,
          measurementCorrection: {
            auditEventId: 1,
            actorId: "test-user",
            actorName: "Test administrator",
            approvedAt: "2026-12-07T14:30:00Z",
            preview: approvedPreview,
          },
        },
      });
    }
    return route.fallback();
  });

  await page.goto("/shipments/97?tab=lines");
  await expect(page.getByRole("button", { name: "Enter dimensions", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Resolve from product data", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Correct measurements and costs", exact: true }).click();
  await expect(page.getByText("This shipment is read-only")).toHaveCount(0);

  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "Correct shipment measurements" })).toBeVisible();
  await dialog.getByLabel("Length (cm) EG-SLV-SLM-C10000", { exact: true }).fill("40");
  await dialog.getByLabel("Width (cm) EG-SLV-SLM-C10000", { exact: true }).fill("30");
  await dialog.getByLabel("Height (cm) EG-SLV-SLM-C10000", { exact: true }).fill("25");
  await dialog.getByLabel("Reason / packing document reference").fill("Packing list confirms 40x30x25cm shipping cartons");
  await dialog.getByRole("button", { name: "Review changes", exact: true }).click();
  await expect(dialog).toContainText("Shipment moves to costing.");
  await dialog.getByLabel("I checked these measurements against the packing document and reviewed the cost changes.").check();
  await dialog.getByRole("button", { name: "Approve and update costs" }).click();
  await expect(dialog.getByRole("heading", { name: "Measurements and costs saved" })).toBeVisible();
  expect(failures).toEqual([]);
});
