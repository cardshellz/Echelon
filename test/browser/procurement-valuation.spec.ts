import { expect, test } from "@playwright/test";
import { installFixtures } from "./procurement-fixtures";
import type { ValuationPreview } from "../../shared/procurement/valuation-approval";

const review: ValuationPreview = {
  state: "ready", purchaseOrderId: 17, sourceVersion: "a".repeat(64), previewVersion: "b".repeat(64),
  previous: { id: 9, approvedAt: "2026-01-01T00:00:00Z", approverId: "test-user" },
  charges: [{ chargeId: 12, shipmentId: 42, kind: "freight", amountCents: 6000 }],
  sources: [
    { lineId: 1, shipmentLineId: null, revision: 1, fingerprint: "d".repeat(64), component: "product", totalMills: 1000000, basePieces: 100 },
    { lineId: 1, shipmentLineId: null, revision: 1, fingerprint: "e".repeat(64), component: "packaging", totalMills: 0, basePieces: 100 },
    { lineId: 1, shipmentLineId: 6, revision: 2, fingerprint: "f".repeat(64), component: "landed", totalMills: 600000, basePieces: 100 },
  ],
  inventory: [{ lotId: 2, lotNumber: "Stock A", onHandUnits: 40, beforeMills: 600000, afterMills: 640000 }],
  impact: { lots: [], orderCosts: [{ costId: 3, orderId: 201, quantity: 60, totalMills: { before: 900000, after: 960000 }}], historicalCosts: [] },
  returnedCosts: [], deltaMills: { stock: 40000, costOfGoodsSold: 60000, returns: 0, variance: 0 },
};

test("review a late charge, verify both impacts, and recover an interrupted valuation approval", async ({ page }) => {
  const failures = await installFixtures(page);
  await page.route("**/api/purchase-orders/17/cost-revisions/preview", route => route.fulfill({ json: review }));
  const keys: string[] = [];
  let canConfirm = false;
  await page.route(`**/api/cost-revisions/${review.sourceVersion}/finalizations`, async route => {
    const request = route.request();
    expect(request.postDataJSON()).toEqual({ purchaseOrderId: 17, previewVersion: review.previewVersion, chargeConfirmation: "all_confirmed" });
    keys.push(request.headers()["idempotency-key"]);
    if (!canConfirm) return route.fulfill({ status: 200, json: {} });
    return route.fulfill({ json: { approvalId: 10, preview: review } });
  });
  await page.goto("/purchase-orders/17?tab=lines");
  const open = page.getByRole("button", { name: "Review final costs" });
  await open.click();
  const dialog = page.getByRole("dialog", { name: "Review cost changes" });
  await expect(dialog.getByText("$4.0000")).toBeVisible();
  await expect(dialog.getByText("$6.0000")).toBeVisible();
  await expect(dialog.getByText("$60.00", { exact: true })).toBeVisible();
  const submit = dialog.getByRole("button", { name: "Approve adjustments" });
  await expect(submit).toBeDisabled();
  await dialog.getByRole("checkbox").click();
  await Promise.all([page.waitForResponse(response => response.url().endsWith("/finalizations")), submit.click()]);
  // Reload before automatic retry. The fresh page has only browser recovery.
  await page.reload();
  canConfirm = true;
  await open.click();
  await dialog.getByRole("button", { name: "Retry saved approval" }).click();
  await expect(page.getByRole("dialog", { name: "Approved costs" })).toBeVisible();
  expect(keys.length).toBeGreaterThanOrEqual(2);
  expect(keys[0]).toBeTruthy();
  expect(new Set(keys).size).toBe(1);
  expect(failures).toEqual([]);
});

test("a missing charge basis is actionable and cannot be approved", async ({ page }) => {
  const failures = await installFixtures(page);
  await page.route("**/api/purchase-orders/17/cost-revisions/preview", route => route.fulfill({
    status: 409, json: { code: "VALUATION_CHARGE_REVIEW", error: "Record carton dimensions before approving." },
  }));
  await page.goto("/purchase-orders/17?tab=lines");
  await page.getByRole("button", { name: "Review final costs" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("alert")).toContainText("Record carton dimensions");
  await expect(dialog.getByRole("checkbox")).toHaveCount(0);
  expect(failures).toEqual([]);
});
