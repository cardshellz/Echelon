import { expect, type Page, type Route } from "@playwright/test";

export async function postReviewedReceipt(page: Page) {
  await page.getByTestId("btn-close-receipt").click();
  await expect(page.getByTestId("dock-review")).toBeVisible();
  await page.getByTestId("btn-post-receipt").click();
}

type MockLine = { id: number; sku: string | null; receivedQty: number; expectedQty: number; unitsPerVariantSnapshot?: number | null; purchaseOrderLineId: number | null; inboundShipmentLineId?: number | null };
export async function respondToDockRequest(route: Route, lines: MockLine[], error?: "cached_error" | "source" | "cost_pending") {
  const request = route.request();
  const etag = '"' + "b".repeat(64) + '"';
  const totals = { receivingOrderId: 31, acceptedPieces: lines.reduce((n, line) => n + line.receivedQty * (line.unitsPerVariantSnapshot ?? 1), 0),
    heldPieces: 0, unconvertedHolds: [] };
  if (request.method() === "GET") {
    if (error === "source") return route.fulfill({ status: 409, json: {
      commandKey: null, outcome: "rejected", code: "RECEIVING_CLOSE_INTEGRITY_REVIEW_REQUIRED", retryable: false,
      message: "This product has no matching purchase order line.", context: {}, correlationId: "test-review-31",
    } });
    return route.fulfill({ headers: { ETag: etag }, json: {
      ...totals, reviewVersion: "b".repeat(64), defaultDock: { id: 5, code: "RCV-01" }, overLines: [],
      lines: lines.map(line => ({ lineId: line.id, sku: line.sku, purchaseOrderId: 99, purchaseOrderLineId: line.purchaseOrderLineId,
        inboundShipmentLineId: line.inboundShipmentLineId ?? null, expectedPieces: line.expectedQty * (line.unitsPerVariantSnapshot ?? 1),
        acceptedPieces: line.receivedQty * (line.unitsPerVariantSnapshot ?? 1), destinationId: 5, destinationCode: "RCV-01", staged: true })),
    } });
  }
  expect(request.method()).toBe("POST");
  expect(request.headers()["if-match"]).toEqual(etag);
  expect(request.postDataJSON()).toEqual({ allowOverReceipt: false });
  if (error === "cached_error") return route.fulfill({ status: 200, json: { error: "Source still needs review" } });
  return route.fulfill({ status: 201, json: { ...totals, commandKey: request.headers()["idempotency-key"], status: "closed",
    outcome: "succeeded", linesProcessed: lines.length, dockStagedCount: lines.length } });
}

/** Exercise the same progressive disclosure controls used by receipt operators. */
export async function openReceivingSetup(page: Page): Promise<void> {
  const summary = page.locator('summary[aria-label="Receiving setup"]');
  if (await summary.locator("..").getAttribute("open") === null) await summary.click();
}

export async function openReceivingLineOptions(page: Page, lineId: number): Promise<void> {
  const details = page.getByTestId(`receipt-line-options-${lineId}`);
  if (await details.getAttribute("open") === null) await details.locator("summary").click();
}

export async function openReceivingPackSelector(page: Page, lineId: number): Promise<void> {
  const summary = page.locator(`summary[aria-label="Change receive pack for line ${lineId}"]`);
  // A missing recorded factor already exposes its required confirmation controls.
  if (await summary.count() > 0 && await summary.locator("..").getAttribute("open") === null) await summary.click();
}

export async function openReceivingMoreActions(page: Page): Promise<void> {
  const summary = page.getByTestId("receipt-workspace").locator("summary").filter({ hasText: /^More actions$/ });
  if (await summary.locator("..").getAttribute("open") === null) await summary.click();
}
