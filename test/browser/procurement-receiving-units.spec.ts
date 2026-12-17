import { postReviewedReceipt, respondToDockRequest } from "./procurement-receiving-helpers";
import { staffAuthorityFixture } from "./fixtures/staff-authority.fixture";
import { expect, test, type Page, type Locator } from "@playwright/test";
import { installFixtures, po, receipt } from "./procurement-fixtures";
import { openReceivingLineOptions, openReceivingPackSelector } from "./procurement-receiving-helpers";

const version = "a".repeat(64), nextVersion = "b".repeat(64);
const variants = [
  { id: 2, sku: "TEST-PC1", name: "Piece", productId: 10, unitsPerVariant: 1 },
  { id: 3, sku: "TEST-C50", name: "Case", productId: 10, unitsPerVariant: 50 },
];
const makeLine = () => ({ id: 7, receivingOrderId: 31, sku: "TEST-PC1", productName: "Partial carton product", productId: 10, productVariantId: 2 as number | null,
  unitsPerVariantSnapshot: 1 as number | null, unitVersion: version, inboundShipmentLineId: 17, expectedQty: 501, receivedQty: 401, damagedQty: 3,
  status: "partial", putawayLocationId: 5, putawayComplete: 0, barcode: null, unitCost: 25 as number | null, unitCostMills: 250 as number | null, notes: null, purchaseOrderLineId: 9 });

function receiptWithLines(id: number, lines: ReturnType<typeof makeLine>[], status = "receiving") {
  return { ...receipt(id), status, sourceType: "shipment", warehouseId: 1, receivingLocationId: 5,
    poNumber: "TEST-PO-99", asnNumber: null, expectedDate: null, receivedDate: null, closedDate: null,
    expectedLineCount: lines.length, receivedLineCount: lines.filter((line) => line.receivedQty > 0).length,
    expectedTotalUnits: lines.reduce((total, line) => total + line.expectedQty, 0),
    receivedTotalUnits: lines.reduce((total, line) => total + line.receivedQty, 0),
    notes: null, createdBy: "fixture-user", lines };
}

type Command = { path: string; body: Record<string, any> };

async function setup(page: Page, options: { catalogCreate?: boolean; catalogSku?: string; legacy?: boolean; unresolved?: boolean; conflict?: boolean; failRefresh?: boolean; delay?: boolean; exact?: boolean; lost?: boolean; drift?: boolean; manualConflict?: boolean; legacyFactorDrift?: boolean; draft?: boolean; unversionedOpen?: boolean; missingRefreshVersion?: boolean; shipmentCase?: boolean } = {}) {
  const failures = await installFixtures(page);
  const catalog = variants.map((variant) => ({ ...variant }));
  if (options.shipmentCase) { catalog[1].unitsPerVariant = 1000; catalog[1].name = "Case of 1000"; }
  const state = { line: { ...makeLine(), ...(options.exact ? { expectedQty: 500, receivedQty: 400, damagedQty: 50 } : {}),
    ...(options.catalogSku ? { sku: options.catalogSku } : {}), ...(options.legacy ? { unitsPerVariantSnapshot: null } : {}), ...(options.unresolved ? { productVariantId: null } : {}),
    ...(options.drift ? { unitsPerVariantSnapshot: 50, expectedQty: 10, receivedQty: 8, damagedQty: 1 } : {}),
    ...(options.shipmentCase ? { sku: "TEST-TOP-STD-SLV-CLR", productName: "Toploader Essentials Clear and Easy Glide Combo Pack", productVariantId: 3, unitsPerVariantSnapshot: 1000, expectedQty: 525, receivedQty: 0, damagedQty: 0, status: "pending" } : {}) },
    commands: [] as Command[], addedLines: [] as ReturnType<typeof makeLine>[], opened: !options.draft, conflictUsed: false, reads: 0, committed: false, manualConflictUsed: false, catalogConflictUsed: false };
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/api/**", async (route) => {
    const req = route.request(), path = new URL(req.url()).pathname;
    const order = (id: number) => ({ ...receiptWithLines(id,
      [{ ...state.line, ...(id === 32 ? { id: 8, receivingOrderId: 32, sku: "OTHER-RECEIPT", receivedQty: 12 } : {}) }, ...(id === 31 ? state.addedLines : [])],
      options.draft ? (state.opened ? "open" : "draft") : "receiving"),
      ...(options.manualConflict ? { sourceType: "initial_load", purchaseOrderId: null, inboundShipmentId: null, poNumber: null } : {}),
    });
    if (req.method() === "GET") {
      if (path === "/api/v1/receiving/orders/31/review") return respondToDockRequest(route, [state.line]);
      if (path === "/api/auth/me") return route.fulfill({ json: staffAuthorityFixture({ user: { id: "test-user", username: "test", role: "admin" }, systemRoles: ["admin"], permissions: ["inventory:adjust", ...(options.catalogCreate ? ["inventory:create"] : [])] }) });
      if (path === "/api/product-variants") return route.fulfill({ json: catalog });
      if (path === "/api/warehouse/locations") return route.fulfill({ json: [{ id: 5, code: "RCV-01", name: "Receiving", warehouseId: 1, isActive: 1, locationType: "receiving" }] });
      if (/^\/api\/receiving\/(31|32)$/.test(path)) {
        state.reads++;
        if (options.failRefresh && state.commands.length) return route.fulfill({ status: 503, json: { error: "Unavailable" } });
        if (options.missingRefreshVersion && state.reads > 1) return route.fulfill({ json: { ...order(31), lines: [{ ...state.line, unitVersion: undefined }] } });
        return route.fulfill({ json: order(Number(path.split("/").at(-1))) });
      }
      if (path.includes("search") && path.includes("sku")) return route.fulfill({ json: catalog.map((variant) => ({ ...variant, productVariantId: variant.id })) });
      return route.fallback();
    }
    if (path === "/api/receiving/31/open") {
      state.commands.push({ path, body: {} }); state.opened = true;
      const current = order(31);
      return route.fulfill({ json: { ...current, lines: options.unversionedOpen ? [{ ...state.line, unitVersion: undefined }] : current.lines } });
    }
    if (path === "/api/v1/receiving/orders/31/post") {
      state.commands.push({ path, body: req.postDataJSON() });
      return respondToDockRequest(route, [state.line]);
    }
    if (path === "/api/receiving/31/lines") {
      const body = req.postDataJSON(); state.commands.push({ path, body });
      if (options.manualConflict && !state.manualConflictUsed) {
        state.manualConflictUsed = true; catalog[1].unitsPerVariant = 100;
        return route.fulfill({ status: 409, json: { error: "The catalog factor changed.", code: "RECEIVING_UNIT_CHANGED", details: { receivingEntryOutcome: "rejected", idempotencyKey: req.headers()["idempotency-key"] } } });
      }
      if (body.expectedUnitsPerVariant !== catalog.find((variant) => variant.id === body.productVariantId)?.unitsPerVariant) return route.fulfill({ status: 409, json: { error: "The selected factor was not reviewed" } });
      state.addedLines.push({ ...makeLine(), ...body, id: 9, damagedQty: 0, unitCost: null, unitCostMills: null, unitsPerVariantSnapshot: body.expectedUnitsPerVariant, unitVersion: nextVersion });
      return route.fulfill({ status: 201, json: { ...order(31),
        entryCommand: { action: "add-line", targetId: 31, receivingOrderId: 31, receivingLineId: 9, actorId: "test-user", idempotencyKey: req.headers()["idempotency-key"] } } });
    }
    if (path === "/api/receiving/31/complete-all") {
      state.commands.push({ path, body: req.postDataJSON() });
      return route.fulfill({ json: { order: order(31) } });
    }
    if (path === "/api/receiving/lines/7/create-variant") {
      state.commands.push({ path, body: {} });
      return route.fulfill({ json: { line: state.line, variant: variants[1], product: { id: 10, name: "Test" }, requiresUnitConfirmation: true } });
    }
    if (path !== "/api/receiving/lines/7" || req.method() !== "PATCH") return route.fallback();
    const body = req.postDataJSON(); state.commands.push({ path, body });
    if (options.delay) await gate;
    if (options.conflict && !state.conflictUsed) {
      state.conflictUsed = true; state.line.unitVersion = nextVersion; state.line.receivedQty = 402;
      return route.fulfill({ status: 409, json: { error: "Receive unit changed. Load latest before continuing." } });
    }
    if (body.expectedUnitVersion !== state.line.unitVersion) return route.fulfill({ status: 409, json: { error: "Stale unit version" } });
    if (body.productVariantId) {
      if (options.legacyFactorDrift && body.confirmLegacyUnit && !state.catalogConflictUsed) {
        state.catalogConflictUsed = true; catalog[0].unitsPerVariant = 2;
        return route.fulfill({ status: 409, json: { error: "The catalog factor changed; review it again.", code: "RECEIVING_UNIT_CHANGED" } });
      }
      const factor = catalog.find((variant) => variant.id === body.productVariantId)!.unitsPerVariant;
      if (body.confirmLegacyUnit && body.expectedUnitsPerVariant !== factor) return route.fulfill({ status: 409, json: { error: "Reviewed factor does not match" } });
      if (state.line.unitsPerVariantSnapshot !== null) {
        const oldFactor = state.line.unitsPerVariantSnapshot;
        if ([state.line.expectedQty, state.line.receivedQty, state.line.damagedQty].some((qty) => qty * oldFactor % factor !== 0)) {
          return route.fulfill({ status: 409, json: { error: "These base pieces cannot be represented as whole units of the selected variant." } });
        }
        state.line.expectedQty = state.line.expectedQty * oldFactor / factor;
        state.line.receivedQty = state.line.receivedQty * oldFactor / factor;
        state.line.damagedQty = state.line.damagedQty * oldFactor / factor;
      }
      state.line.productVariantId = body.productVariantId; state.line.unitsPerVariantSnapshot = factor;
    }
    if ("receivedQty" in body) {
      state.line.receivedQty = body.receivedQty;
      state.line.status = body.receivedQty === 0 ? "counted_zero"
        : body.receivedQty < state.line.expectedQty ? "partial"
        : body.receivedQty === state.line.expectedQty ? "complete" : "overage";
    }
    state.line.unitVersion = nextVersion; state.committed = true;
    if (options.lost) return route.abort("connectionreset");
    return route.fulfill({ json: state.line });
  });
  await page.goto("/receiving?open=31");
  await expect(page.getByRole("heading", { name: /Receipt TEST-RECEIPT-31/ })).toBeVisible();
  await openReceivingLineOptions(page, 7);
  return { state, failures, release };
}
const control = (page: Page) => page.getByTestId("receipt-line-7");
const count = (page: Page) => page.locator('input[aria-label="Received count for line 7"]:visible');
const done = (page: Page) => page.locator('[data-testid="btn-complete-line-7"]:visible, [data-testid="btn-complete-line-mobile-7"]:visible');
const confirmedCount = (page: Page) => control(page).getByRole("status", { name: "Received count confirmed for line 7", exact: true });
const savedCount = (page: Page) => control(page).getByRole("status", { name: "Saved count for line 7", exact: true });
const refreshLine = (page: Page) => page.getByRole("button", { name: "Load latest line and discard count draft" }).filter({ visible: true });

async function expectReviewReachable(page: Page) {
  const review = page.getByTestId("btn-close-receipt");
  await expect(review).toBeEnabled();
  // Check immediately. Waiting for a toast to disappear would miss a blocked tap.
  const hit = await review.evaluate(button => {
    const rect = button.getBoundingClientRect();
    const target = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
    return { reachable: button.contains(target), text: target?.textContent };
  });
  expect(hit, "The center of Review receipt must accept the tap").toMatchObject({ reachable: true });
}

test("a shipment count can be saved beside its field without horizontal scrolling", async ({ page }, testInfo) => {
  if (testInfo.project.name === "desktop") await page.setViewportSize({ width: 935, height: 867 });
  const { state, failures } = await setup(page, { draft: true, shipmentCase: true });
  await page.getByTestId("btn-open-receipt").click();
  await count(page).fill("525");
  await expect(page.getByTestId("btn-complete-all")).toBeDisabled();
  await expect(page.getByTestId("btn-close-receipt")).toBeDisabled();
  // Mobile cards require vertical scrolling to reach the count field.
  // Keep the desktop table at its original horizontal position.
  if (testInfo.project.name === "mobile") await count(page).scrollIntoViewIfNeeded();
  await expect(count(page)).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: testInfo.outputPath("shipment-count-draft.png"), fullPage: true, animations: "disabled" });
  await expect(done(page)).toBeInViewport({ ratio: 1 });
  await expect(done(page)).toHaveText("Confirm count");
  await expect(done(page)).toHaveAccessibleName("Confirm received count for line 7");
  const confirmBounds = await done(page).boundingBox();
  expect(confirmBounds!.height).toBeGreaterThanOrEqual(44);
  await expect(confirmedCount(page)).toHaveCount(0);
  await expect(page.getByText("Unsaved count", { exact: true }).filter({ visible: true })).toBeVisible();
  await expect(page.getByText(/Use Confirm count beside each Received field/)).toBeVisible();
  await done(page).click();
  await expect(confirmedCount(page)).toHaveText("Count confirmed");
  expect(await page.getByText("Count saved", { exact: true }).count()).toBe(0);
  await expect(control(page)).toContainText("Received: 525,000 pieces");
  await expectReviewReachable(page);
  expect(state.commands).toEqual([
    { path: "/api/receiving/31/open", body: {} },
    { path: "/api/receiving/lines/7", body: { receivedQty: 525, expectedUnitVersion: version } },
  ]);
  await expect(confirmedCount(page)).toBeInViewport({ ratio: 1 });
  await expect(done(page)).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath("shipment-count-saved.png"), fullPage: true, animations: "disabled" });
  expect(failures).toEqual([]);
});

test("an overage stays visible beside the saved count until the next edit", async ({ page }) => {
  const { state, failures } = await setup(page, { shipmentCase: true });
  await count(page).fill("526");
  await done(page).click();
  await expect(savedCount(page)).toContainText("Count saved");
  await expect(savedCount(page)).toContainText("exceeds the expected quantity");
  await expect(confirmedCount(page)).toHaveCount(0);
  await expect(page.getByTestId("btn-close-receipt")).toBeEnabled();
  await count(page).fill("525");
  await expect(savedCount(page)).toHaveCount(0);
  await expect(page.getByTestId("btn-close-receipt")).toBeDisabled();
  expect(state.commands).toEqual([
    { path: "/api/receiving/lines/7", body: { receivedQty: 526, expectedUnitVersion: version } },
  ]);
  expect(failures).toEqual([]);
});

test("Enter saves actual shipment counts, including a zero edit to a completed line", async ({ page }) => {
  const { state, failures } = await setup(page, { shipmentCase: true });
  await count(page).fill("525");
  await expect(page.getByTestId("btn-close-receipt")).toBeDisabled();
  await count(page).press("Enter");
  await expect(confirmedCount(page)).toHaveText("Count confirmed");
  await expect(control(page)).toContainText("Received: 525,000 pieces");
  await expect(page.getByTestId("btn-close-receipt")).toBeEnabled();
  await expect(done(page)).toHaveCount(0);
  expect(state.commands).toEqual([
    { path: "/api/receiving/lines/7", body: { receivedQty: 525, expectedUnitVersion: version } },
  ]);

  await count(page).fill("0");
  await expect(done(page)).toHaveText("Confirm count");
  await expect(confirmedCount(page)).toHaveCount(0);
  await expect(page.getByTestId("btn-close-receipt")).toBeDisabled();
  await count(page).press("Enter");
  await expect(control(page)).toContainText("Received: 0 pieces");
  await expect(page.getByText("Unsaved count", { exact: true })).toHaveCount(0);
  await expect(page.getByTestId("btn-close-receipt")).toBeEnabled();
  expect(state.commands).toEqual([
    { path: "/api/receiving/lines/7", body: { receivedQty: 525, expectedUnitVersion: version } },
    { path: "/api/receiving/lines/7", body: { receivedQty: 0, expectedUnitVersion: nextVersion } },
  ]);
  expect(state.line.receivedQty).toBe(0);
  expect(state.line.expectedQty).toBe(525);
  expect(failures).toEqual([]);
});

test("a failed edit hides the previous count confirmation until a verified receipt reload", async ({ page }) => {
  const { state, failures } = await setup(page, { shipmentCase: true });
  await count(page).fill("525");
  await done(page).click();
  await expect(confirmedCount(page)).toHaveText("Count confirmed");

  // Keep the recorded count at 525, but reject the next edit so the UI must
  // preserve its draft and verify the source before showing confirmation again.
  await page.route("**/api/receiving/lines/7", async (route) => {
    if (route.request().method() !== "PATCH") return route.fallback();
    return route.fulfill({ status: 409, json: { error: "The count changed. Load the latest receipt before continuing." } });
  });
  await count(page).fill("524");
  await expect(confirmedCount(page)).toHaveCount(0);
  await done(page).click();
  await expect(refreshLine(page)).toBeVisible();
  await expect(count(page)).toHaveValue("524");
  await expect(done(page)).toBeDisabled();
  await expect(page.getByTestId("btn-close-receipt")).toBeDisabled();
  await page.getByRole("button", { name: "Discard count draft", exact: true }).filter({ visible: true }).click();
  await expect(count(page)).toHaveValue("525");
  await expect(confirmedCount(page)).toHaveCount(0);
  await expect(page.getByTestId("btn-close-receipt")).toBeDisabled();

  await refreshLine(page).click();
  await expect(confirmedCount(page)).toHaveText("Count confirmed");
  await expect(page.getByTestId("btn-close-receipt")).toBeEnabled();
  expect(state.commands).toEqual([
    { path: "/api/receiving/lines/7", body: { receivedQty: 525, expectedUnitVersion: version } },
  ]);
  expect(state.line.receivedQty).toBe(525);
  expect(failures).toEqual([]);
});

test("starting a shipment receipt retains its version and saves 525 cases before finalizing", async ({ page }) => {
  const { state, failures } = await setup(page, { draft: true, shipmentCase: true });
  await page.getByTestId("btn-open-receipt").click();
  await expect(page.getByTestId("btn-complete-all")).toBeEnabled();
  await expect(control(page)).toContainText("Expected: 525,000 pieces / Received: 0 pieces");
  await count(page).fill("525"); await done(page).click();
  await expect(confirmedCount(page)).toHaveText("Count confirmed");
  expect(state.commands).toEqual([
    { path: "/api/receiving/31/open", body: {} },
    { path: "/api/receiving/lines/7", body: { receivedQty: 525, expectedUnitVersion: version } },
  ]);
  await expect(control(page)).toContainText("Received: 525,000 pieces");
  await expect(page.getByTestId("btn-close-receipt")).toBeEnabled();
  await postReviewedReceipt(page);
  await expect(page.getByText("Receipt closed — inventory updated", { exact: true })).toBeVisible();
  expect(state.commands.at(-1)?.path).toBe("/api/v1/receiving/orders/31/post");
  expect(failures).toEqual([]);
});

test("an unversioned open response offers a verified reload without sending an unsafe count", async ({ page }, testInfo) => {
  const { state, failures } = await setup(page, { draft: true, shipmentCase: true, unversionedOpen: true });
  await page.getByTestId("btn-open-receipt").click();
  await expect(refreshLine(page)).toBeVisible();
  await count(page).fill("525"); await done(page).click();
  await expect(page.getByTestId("btn-close-receipt")).toBeDisabled();
  expect(state.commands).toHaveLength(1);
  await expect(count(page)).toHaveValue("525");
  await page.screenshot({ path: testInfo.outputPath("missing-version-recovery.png"), fullPage: true, animations: "disabled" });
  await refreshLine(page).click();
  await expect(refreshLine(page)).toHaveCount(0);
  await expect(count(page)).toHaveValue("");
  expect(state.commands).toHaveLength(1);
  await count(page).fill("525"); await done(page).click();
  await expect(confirmedCount(page)).toHaveText("Count confirmed");
  expect(state.commands[1].body).toEqual({ receivedQty: 525, expectedUnitVersion: version });
  expect(failures).toEqual([]);
});

test("reopening the same receipt reloads the missing version through its detail endpoint", async ({ page }) => {
  const { state, failures } = await setup(page, { draft: true, shipmentCase: true, unversionedOpen: true });
  await page.getByTestId("btn-open-receipt").click();
  await expect(refreshLine(page)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.goto("/receiving?open=31");
  await expect(page.getByTestId("btn-complete-all")).toBeEnabled();
  await expect(refreshLine(page)).toHaveCount(0);
  expect(state.reads).toBe(2);
  expect(state.commands).toHaveLength(1);
  await count(page).fill("525"); await done(page).click();
  await expect(confirmedCount(page)).toHaveText("Count confirmed");
  expect(state.commands[1].body).toEqual({ receivedQty: 525, expectedUnitVersion: version });
  expect(failures).toEqual([]);
});

for (const failure of ["unavailable", "missing-version"] as const) {
  test(`${failure} refresh preserves the unsaved count and keeps posting blocked`, async ({ page }) => {
    const { state, failures } = await setup(page, { draft: true, shipmentCase: true, unversionedOpen: true,
      failRefresh: failure === "unavailable", missingRefreshVersion: failure === "missing-version" });
    await page.getByTestId("btn-open-receipt").click();
    await expect(refreshLine(page)).toBeVisible();
    await count(page).fill("525");
    await refreshLine(page).click();
    await expect(page.getByRole("alert").filter({ visible: true })).toContainText("draft is still preserved");
    await expect(count(page)).toHaveValue("525");
    await expect(page.getByTestId("btn-close-receipt")).toBeDisabled();
    await expect(page.getByTestId("btn-complete-all")).toBeDisabled();
    expect(state.commands).toHaveLength(1);
    expect(failures).toEqual([]);
  });
}

async function expectModalFits(page: Page, dialog: Locator) {
  await expect(dialog).toHaveCSS("opacity", "1");
  const box = await dialog.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  const horizontal = await dialog.evaluate((element) => ({ width: element.clientWidth, scrollWidth: element.scrollWidth, left: element.scrollLeft }));
  expect(horizontal.scrollWidth).toBeLessThanOrEqual(horizontal.width + 1);
  expect(horizontal.left).toBe(0);
  const heading = await dialog.getByRole("heading").first().boundingBox();
  expect(heading!.x).toBeGreaterThanOrEqual(box!.x);
  expect(heading!.x + heading!.width).toBeLessThanOrEqual(box!.x + box!.width);
}

test("opening a receipt does not mutate units; Confirm count preserves partial counts and saved zero", async ({ page }, testInfo) => {
  const { state, failures } = await setup(page);
  await expect(control(page)).toContainText("Expected: 501 pieces / Received: 401 pieces");
  await expect(control(page)).toContainText("Damaged: 3 receive units (3 pieces)");
  expect(state.commands).toEqual([]);
  await done(page).click(); await expect.poll(() => state.commands.length).toBe(1);
  expect(state.commands[0].body).toEqual({ receivedQty: 401, expectedUnitVersion: version });
  // The partial count was present on load. Wait for the save to unlock editing.
  await expect(count(page)).toBeEnabled();
  await expect(savedCount(page)).toHaveText("Count saved");
  await count(page).fill("0");
  await expect(savedCount(page)).toHaveCount(0);
  expect(state.commands).toHaveLength(1);
  await expect(page.getByTestId("btn-complete-all")).toBeDisabled();
  await expect(page.getByTestId("btn-close-receipt")).toBeDisabled();
  await done(page).click(); await expect.poll(() => state.commands.length).toBe(2);
  expect(state.commands[1].body).toEqual({ receivedQty: 0, expectedUnitVersion: nextVersion });
  await expect(control(page)).toContainText("Received: 0 pieces");
  await expect(count(page)).toHaveValue("0");
  await expect(confirmedCount(page)).toBeVisible();
  await expect(done(page)).toHaveCount(0);
  expect(state.commands).toHaveLength(2);
  const dialog = page.getByRole("dialog", { name: /Receipt TEST-RECEIPT-31/ });
  await expectModalFits(page, dialog);
  await page.screenshot({ path: testInfo.outputPath("receiving-unit-counts.png"), fullPage: true, animations: "disabled" });
  await dialog.evaluate((element) => { element.scrollTop = 0; });
  await page.screenshot({ path: testInfo.outputPath("receiving-unit-header.png"), fullPage: true, animations: "disabled" });
  expect(failures).toEqual([]);
});

test("legacy units require an explicit same-variant confirmation with counts unchanged", async ({ page }) => {
  const { state, failures } = await setup(page, { legacy: true });
  await expect(control(page)).toContainText("Confirm pack size");
  await expect(count(page)).toBeDisabled();
  await expect(page.getByTestId("btn-close-receipt")).toBeDisabled();
  expect(state.commands).toEqual([]);
  await control(page).getByRole("button", { name: /Confirm these counts are in Piece/ }).click();
  await expect(control(page)).toContainText("Expected: 501 pieces / Received: 401 pieces");
  expect(state.commands[0].body).toEqual({ productVariantId: 2, confirmLegacyUnit: true, expectedUnitVersion: version, expectedUnitsPerVariant: 1 });
  expect(state.line).toMatchObject({ expectedQty: 501, receivedQty: 401, damagedQty: 3 });
  expect(failures).toEqual([]);
});

test("server converts expected received and damaged counts exactly; an inexact change needs review", async ({ page }) => {
  const { state, failures } = await setup(page, { exact: true });
  await openReceivingPackSelector(page, 7);
  await control(page).getByRole("combobox", { name: "Receive variant for line 7" }).selectOption("3");
  await expect(control(page)).toContainText("Pack of 50");
  await expect(count(page)).toHaveValue("8");
  expect(state.commands[0].body).toEqual({ productVariantId: 3, expectedUnitVersion: version });
  expect(state.line).toMatchObject({ expectedQty: 10, receivedQty: 8, damagedQty: 1 });
  await count(page).fill("7"); await done(page).click();
  await expect(control(page)).toContainText("Received: 350 pieces");
  expect(failures).toEqual([]);
});

test("partial-carton conversion is rejected without resetting any count", async ({ page }) => {
  const { state, failures } = await setup(page);
  await openReceivingPackSelector(page, 7);
  await control(page).getByRole("combobox", { name: "Receive variant for line 7" }).selectOption("3");
  await expect(page.locator('[role="alert"]:visible').filter({ hasText: /cannot be represented/ }).first()).toBeVisible();
  await expect(control(page)).toContainText("Expected: 501 pieces / Received: 401 pieces");
  await expect(control(page)).toContainText("Damaged: 3 receive units (3 pieces)");
  expect(state.line.unitsPerVariantSnapshot).toBe(1);
  await expect(count(page)).toBeDisabled();
  expect(failures).toEqual([]);
});

test("conflict retains the draft until explicit refresh then uses the new version", async ({ page }) => {
  const { state, failures } = await setup(page, { conflict: true });
  await count(page).fill("399"); await done(page).click();
  await expect(count(page)).toHaveValue("399"); await expect(count(page)).toBeDisabled();
  await page.locator('button:visible').filter({ hasText: "Load latest line and discard count draft" }).click();
  await expect(count(page)).toHaveValue("402");
  await count(page).fill("400"); await done(page).click();
  await expect.poll(() => state.commands.length).toBe(2);
  expect(state.commands[1].body).toEqual({ receivedQty: 400, expectedUnitVersion: nextVersion });
  expect(failures).toEqual([]);
});

test("lost response and failed refresh preserve a blocked count draft", async ({ page }) => {
  const { state, failures } = await setup(page, { lost: true, failRefresh: true });
  await count(page).fill("399"); await done(page).click();
  await expect(count(page)).toBeDisabled();
  await page.locator('button:visible').filter({ hasText: "Load latest line and discard count draft" }).click();
  await expect(page.locator('[role="alert"]:visible').filter({ hasText: /still preserved/ }).first()).toBeVisible();
  await expect(count(page)).toHaveValue("399"); await expect(done(page)).toBeDisabled();
  expect(state.commands).toHaveLength(1); expect(failures).toEqual([]);
});

test("complete-all submits the exact receipt line versions", async ({ page }) => {
  const { state, failures } = await setup(page);
  await page.getByTestId("btn-complete-all").click();
  await expect.poll(() => state.commands.length).toBe(1);
  expect(state.commands[0].body).toEqual({ expectedUnitVersions: [{ lineId: 7, unitVersion: version }] });
  const confirmation = page.getByRole("status").filter({ hasText: "Review any partial quantities before closing." });
  await expect(confirmation).toBeVisible();
  await expectReviewReachable(page);
  expect(await page.getByText("Counts saved", { exact: true }).count()).toBe(0);
  await count(page).fill("400");
  await expect(confirmation).toHaveCount(0);
  expect(state.commands).toHaveLength(1);
  expect(state.line.receivedQty).toBe(401); expect(failures).toEqual([]);
});

test("late A response cannot overwrite a later A visit or the intervening receipt", async ({ page }) => {
  const { state, failures, release } = await setup(page, { delay: true });
  await count(page).fill("399"); await done(page).click();
  await expect.poll(() => state.commands.length).toBe(1);
  await page.evaluate(() => { history.pushState(null, "", "/receiving?open=32"); dispatchEvent(new PopStateEvent("popstate")); });
  await expect(page.getByRole("heading", { name: /Receipt TEST-RECEIPT-32/ })).toBeVisible();
  await page.evaluate(() => { history.pushState(null, "", "/receiving?open=31"); dispatchEvent(new PopStateEvent("popstate")); });
  await expect(page.getByRole("heading", { name: /Receipt TEST-RECEIPT-31/ })).toBeVisible();
  await expect(count(page)).toHaveValue("399");
  await page.getByRole("button", { name: "Discard count draft", exact: true }).click();
  await expect(count(page)).toHaveValue("401"); release();
  await expect.poll(() => state.committed).toBe(true);
  await expect(count(page)).toHaveValue("401"); expect(failures).toEqual([]);
});

test("catalog-factor drift requires an explicit server-owned rebase", async ({ page }) => {
  const { state, failures } = await setup(page, { drift: true });
  await expect(control(page)).toContainText("Expected: 500 pieces / Received: 400 pieces");
  await expect(page.getByTestId("btn-close-receipt")).toBeDisabled();
  await control(page).getByRole("button", { name: /Review and apply current catalog factor/ }).click();
  await expect(count(page)).toHaveValue("400");
  expect(state.commands[0].body).toEqual({ productVariantId: 2, expectedUnitVersion: version });
  expect(failures).toEqual([]);
});

test("creating a catalog variant leaves receipt counts untouched until explicit unit confirmation", async ({ page }) => {
  const { state, failures } = await setup(page, { legacy: true, unresolved: true, catalogCreate: true });
  await page.getByRole("button", { name: /^Link SKU$/ }).first().click();
  const dialog = page.getByRole("dialog", { name: "Resolve SKU" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Create catalog variant" }).click();
  await expect(dialog.getByRole("button", { name: /Confirm these counts are in Case/ })).toBeVisible();
  expect(state.commands).toHaveLength(1);
  expect(state.line).toMatchObject({ productVariantId: null, unitsPerVariantSnapshot: null, expectedQty: 501, receivedQty: 401, damagedQty: 3 });
  await dialog.getByRole("button", { name: /Confirm these counts are in Case/ }).click();
  await expect(dialog).toBeHidden();
  expect(state.commands[1].body).toEqual({ productVariantId: 3, confirmLegacyUnit: true, expectedUnitVersion: version, expectedUnitsPerVariant: 50 });
  expect(state.line).toMatchObject({ expectedQty: 501, receivedQty: 401, damagedQty: 3, unitsPerVariantSnapshot: 50 });
  expect(failures).toEqual([]);
});

test("existing variant search also requires explicit legacy count-basis confirmation", async ({ page }) => {
  const { state, failures } = await setup(page, { legacy: true, unresolved: true });
  await page.getByRole("button", { name: /^Link SKU$/ }).first().click();
  const dialog = page.getByRole("dialog", { name: "Resolve SKU" });
  await dialog.getByRole("button", { name: /TEST-PC1 Piece/ }).click();
  expect(state.commands).toEqual([]);
  await dialog.getByRole("button", { name: /Confirm these counts are in Piece/ }).click();
  await expect(dialog).toBeHidden();
  expect(state.commands[0].body).toEqual({ productVariantId: 2, confirmLegacyUnit: true, expectedUnitVersion: version, expectedUnitsPerVariant: 1 });
  expect(failures).toEqual([]);
});

test("partial-carton shipment preflight shows the exact piece receipt before creation", async ({ page }, testInfo) => {
  const failures = await installFixtures(page);
  const commands: Command[] = [];
  await page.route("**/api/**", async (route) => {
    const req = route.request(), path = new URL(req.url()).pathname;
    if (req.method() === "GET" && path === "/api/inbound-shipments/42") return route.fulfill({ json: {
      id: 42, shipmentNumber: "PARTIAL-SHIPMENT", status: "delivered", mode: "ocean", purchaseOrderId: 17, costs: [], statusHistory: [],
      lines: [{ id: 7, purchaseOrderId: 17, purchaseOrderLineId: 9, productVariantId: 3, sku: "TEST-C50", productName: "Partial carton product", qtyShipped: 501, cartonCount: 11 }],
    } });
    if (req.method() === "GET" && path === "/api/inbound-shipments/42/receipt-pack-resolution") return route.fulfill({ json: {
      shipmentId: 42, shipmentNumber: "PARTIAL-SHIPMENT", status: "delivered", purchaseOrderId: 17, poNumber: "TEST-PO-17", canCreateReceipt: true, unresolvedCount: 0, lineCount: 1, issue: null,
      lines: [{ shipmentLineId: 7, purchaseOrderLineId: 9, sku: "TEST-C50", productId: 10, productName: "Partial carton product", qtyShipped: 501, cartonCount: 11, unitsPerCarton: null,
        status: "resolved", blocking: false, issue: "501 pieces do not fill whole packs of 50. This receipt will be counted in pieces; recorded cartons remain packing information.",
        matchedVariant: { id: 2, sku: "TEST-PC1", name: "Piece", unitsPerVariant: 1 }, activeVariants: [],
        receivePlan: { productVariantId: 2, unitsPerVariant: 1, expectedQty: 501, countsAsPieces: true, preferredVariantId: 3, preferredUnitsPerVariant: 50 } }],
    } });
    if (req.method() === "POST" && path === "/api/inbound-shipments/42/create-receipt") {
      commands.push({ path, body: req.postDataJSON() });
      return route.fulfill({ json: { ...receipt(31), purchaseOrderId: 17 } });
    }
    return route.fallback();
  });
  await page.goto("/shipments/42?tab=lines");
  await page.getByRole("button", { name: "Create Receipt", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Receive shipment items" });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("501 pieces");
  await expect(dialog).toContainText("Cartons (reference)");
  await expect(dialog).not.toContainText("Units/Carton");
  expect(commands).toEqual([]);
  await expectModalFits(page, dialog);
  await page.screenshot({ path: testInfo.outputPath("partial-carton-preflight.png"), fullPage: true, animations: "disabled" });
  await dialog.getByRole("button", { name: "Create receipt", exact: true }).click();
  await expect(page).toHaveURL(/\/receiving\?/);
  expect(commands).toHaveLength(1); expect(commands[0].body).toEqual({ purchaseOrderId: 17 });
  expect(failures).toEqual([]);
});

test("legacy confirmation binds the visible factor and reloads catalog drift before retrying", async ({ page }) => {
  const { state, failures } = await setup(page, { legacy: true, legacyFactorDrift: true });
  await control(page).getByRole("button", { name: /Confirm these counts are in Piece \(1 pieces\)/ }).click();
  await expect(page.locator('[role="alert"]:visible').filter({ hasText: /catalog factor changed/ }).first()).toBeVisible();
  expect(state.commands[0].body.expectedUnitsPerVariant).toBe(1);
  expect(state.line.unitsPerVariantSnapshot).toBeNull();
  await page.locator('button:visible').filter({ hasText: "Load latest line and discard count draft" }).click();
  await control(page).getByRole("button", { name: /Confirm these counts are in Piece \(2 pieces\)/ }).click();
  await expect(control(page)).toContainText("Expected: 1,002 pieces / Received: 802 pieces");
  expect(state.commands[1].body).toEqual({ productVariantId: 2, confirmLegacyUnit: true, expectedUnitVersion: version, expectedUnitsPerVariant: 2 });
  expect(failures).toEqual([]);
});

test("manual add retains the selected factor and requires review after a stale catalog rejection", async ({ page }, testInfo) => {
  const { state, failures } = await setup(page, { manualConflict: true });
  await page.getByRole("button", { name: "Add Line", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Add Line", exact: true });
  await dialog.getByTestId("input-add-line-sku").fill("TEST-C50");
  await dialog.getByTestId("sku-option-TEST-C50").click();
  await expect(dialog).toContainText("one receive unit containing 50 pieces");
  await dialog.getByTestId("input-add-line-expected").fill("10");
  await dialog.getByRole("combobox", { name: "Put-away location", exact: true }).click();
  await page.getByRole("option", { name: /RCV-01/ }).click();
  await dialog.getByTestId("btn-confirm-add-line").click();
  await expect(dialog.getByRole("alert").filter({ hasText: "Refresh and reselect" })).toContainText("Refresh and reselect");
  expect(state.commands[0].body).toMatchObject({ expectedQty: 10, receivedQty: 0, productVariantId: 3, expectedUnitsPerVariant: 50 });
  expect(state.commands[0].body).not.toHaveProperty("status");
  await expect(dialog.getByTestId("btn-confirm-add-line")).toBeDisabled();
  await expect(dialog.getByTestId("input-add-line-expected")).toHaveValue("10");
  await dialog.getByRole("button", { name: "Refresh selected SKU", exact: true }).click();
  await dialog.getByTestId("sku-option-TEST-C50").click();
  await expect(dialog).toContainText("one receive unit containing 100 pieces");
  await expectModalFits(page, dialog);
  await page.screenshot({ path: testInfo.outputPath("manual-receive-unit-review.png"), fullPage: true, animations: "disabled" });
  await dialog.getByTestId("btn-confirm-add-line").click();
  await expect(dialog).toBeHidden();
  expect(state.commands[1].body.expectedUnitsPerVariant).toBe(100);
  expect(failures).toEqual([]);
});

test("unknown receipt coverage keeps existing receipts openable and other PO choices available", async ({ page }) => {
  const failures = await installFixtures(page);
  await page.route("**/api/**", async (route) => {
    const req = route.request(), path = new URL(req.url()).pathname;
    if (req.method() === "GET" && path === "/api/inbound-shipments/42") return route.fulfill({ json: {
      id: 42, shipmentNumber: "SHARED-SHIPMENT", status: "delivered", mode: "ocean", purchaseOrderId: null, costs: [], statusHistory: [],
      lines: [17, 99, 55].map((purchaseOrderId) => ({ id: purchaseOrderId, purchaseOrderId, purchaseOrderLineId: purchaseOrderId, sku: "SHARED", qtyShipped: 501, cartonCount: 11 })),
    } });
    if (req.method() === "GET" && path === "/api/inbound-shipments/42/po-receive-options") return route.fulfill({ json: { purchaseOrders: [
      { shipmentId: 42, purchaseOrderId: 17, poNumber: "PO-EXISTING", action: "open_existing_receipt", existingReceiptId: 31, receivable: true, qtyShipped: 501, lineCount: 1, receivedBaseQty: null, remainingBaseQty: null, reason: "Existing receipt available" },
      { shipmentId: 42, purchaseOrderId: 99, poNumber: "PO-BLOCKED", action: "blocked", receivable: false, qtyShipped: 501, lineCount: 1, receivedBaseQty: null, remainingBaseQty: null, reason: "Closed receipt coverage needs source review" },
      { shipmentId: 42, purchaseOrderId: 55, poNumber: "PO-READY", action: "create_receipt", receivable: true, qtyShipped: 501, lineCount: 1, receivedBaseQty: 0, remainingBaseQty: 501, reason: null },
    ] } });
    return route.fallback();
  });
  await page.goto("/shipments/42?tab=lines");
  await page.getByRole("button", { name: "Create Receipt", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: /Receive shipment/ });
  await expect(dialog).toContainText("Receipt coverage needs review");
  await expect(dialog).toContainText("Closed receipt coverage needs source review");
  await expect(dialog.getByRole("button", { name: "Receive", exact: true })).toHaveCount(2);
  await expect(dialog.getByRole("button", { name: "Receive", exact: true }).last()).toBeEnabled();
  await expect(dialog.getByRole("button", { name: "Open receipt", exact: true })).toBeEnabled();
  await dialog.getByRole("button", { name: "Open receipt", exact: true }).click();
  await expect(page).toHaveURL(/open=31/);
  expect(failures).toEqual([]);
});

for (const partial of [false, true]) {
  test(`PO-direct custody exclusions preserve the original receipt and ${partial ? "allow unrelated eligible lines" : "block all covered lines"}`, async ({ page }, testInfo) => {
    test.setTimeout(90_000);
    const failures = await installFixtures(page);
    const writes: Array<{ path: string; idempotencyKey: string | undefined }> = [];
    const warning = "PO-direct receiving excludes CUSTODY-SKU (line 1) because these lines have quarantine history. Use their shipment or original quarantine receipt."
      + (partial ? " Unrelated eligible lines remain available for PO-direct receiving." : "");
    const eligibleLine = { ...makeLine(), id: 8, receivingOrderId: 32,
      purchaseOrderLineId: 18, sku: "ELIGIBLE-SKU", productName: "Unrelated eligible product",
      expectedQty: 100, receivedQty: 0, damagedQty: 0, status: "pending" };
    const created = { ...receiptWithLines(32, [eligibleLine], "draft"),
      sourceType: "po", inboundShipmentId: null, purchaseOrderId: 17,
      lines: [{ ...eligibleLine, inboundShipmentLineId: null }] };
    await page.route("**/api/**", async route => {
      const request = route.request(), path = new URL(request.url()).pathname;
      if (request.method() === "GET") {
        if (path === "/api/purchase-orders/17") return route.fulfill({ json: { ...po(17), poNumber: "PO-DIRECT-CUSTODY" } });
        if (path === "/api/purchase-orders/17/receive-options") return route.fulfill({ json: {
          shipmentOptions: [{ shipmentId: 42, shipmentNumber: "CUSTODY-SHIPMENT", purchaseOrderId: 17,
            qtyShipped: partial ? 1100 : 1000, receivedBaseQty: 800, custodyBaseQty: 200,
            heldBaseQty: 200, returnedBaseQty: 0, excessBaseQty: 0, remainingBaseQty: partial ? 100 : 0,
            custodyReceiptIds: [31], lineCount: partial ? 2 : 1, status: "delivered", receivable: partial,
            action: partial ? "create_receipt" : "blocked", reason: partial ? null : "These shipped pieces are already accounted for in receipt custody." }],
          poDirect: { allowed: partial, warning, reason: partial ? null : "The remaining purchase lines have quarantine history.",
            blockedPurchaseOrderLineIds: [17], custodyReceiptIds: [31] },
        } });
        if (path === "/api/receiving/32") return route.fulfill({ json: created });
        return route.fallback();
      }
      if (path === "/api/purchase-orders/17/create-receipt" && request.method() === "POST") {
        writes.push({ path, idempotencyKey: request.headers()["idempotency-key"] });
        if (!partial) return route.fulfill({ status: 409, json: { error: "The remaining purchase lines have quarantine history." } });
        return route.fulfill({ json: created });
      }
      return route.fallback();
    });

    const openPicker = async () => {
      await page.goto("/purchase-orders/17?tab=lines");
      await page.getByRole("region", { name: "Purchase order actions", exact: true })
        .getByRole("button", { name: "Receive", exact: true }).click();
    };
    await openPicker();
    const dialog = page.getByRole("dialog", { name: "Receive PO-DIRECT-CUSTODY", exact: true });
    const direct = dialog.getByTestId("po-direct-receive-option");
    await expect(direct).toContainText(warning);
    const custodyLink = direct.getByRole("link", { name: "Review custody on receipt #31", exact: true });
    await expect(custodyLink).toHaveAttribute("href", /\/receiving\?open=31/);
    const create = direct.getByRole("button", { name: partial ? "Receive eligible PO lines" : "Receive against PO", exact: true });
    if (partial) await expect(create).toBeEnabled();
    else await expect(create).toBeDisabled();
    await expectModalFits(page, dialog);
    const box = (await dialog.boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(page.viewportSize()!.height);
    await page.screenshot({ path: testInfo.outputPath(`po-direct-${partial ? "partial" : "blocked"}.png`), animations: "disabled" });
    await custodyLink.click();
    await expect(page).toHaveURL(/\/receiving\?open=31/);
    expect(writes).toEqual([]);
    if (partial) {
      await openPicker();
      await page.getByTestId("po-direct-receive-option").getByRole("button", { name: "Receive eligible PO lines", exact: true }).click();
      await expect(page).toHaveURL(/\/receiving\?open=32/);
      expect(writes).toEqual([{ path: "/api/purchase-orders/17/create-receipt", idempotencyKey: expect.any(String) }]);
      expect(writes[0].idempotencyKey).not.toBe("");
      await expect(page.getByText("Unrelated eligible product", { exact: true }).filter({ visible: true })).toBeVisible();
      await expect(page.getByText("CUSTODY-SKU", { exact: true })).toHaveCount(0);
    }
    expect(failures).toEqual([]);
  });
}

for (const scenario of [
  { name: "all held", received: 0, held: 100, returned: 0, remaining: 0, excess: 0 },
  { name: "accepted and held", received: 60, held: 40, returned: 0, remaining: 0, excess: 0 },
  { name: "custody and fresh remainder", received: 20, held: 30, returned: 10, remaining: 40, excess: 0 },
  { name: "fully returned", received: 0, held: 0, returned: 100, remaining: 0, excess: 0 },
  { name: "mixed-line excess and fresh remainder", received: 20, held: 60, returned: 10, remaining: 40, excess: 30 },
] as const) {
  test(`shipment custody stays separate from inventory on PO and both shipment entry paths: ${scenario.name}`, async ({ page }, testInfo) => {
    test.setTimeout(90_000);
    const failures = await installFixtures(page);
    const state = { singlePo: false, writes: [] as Command[] };
    const coverage = {
      qtyShipped: 100, receivedBaseQty: scenario.received, heldBaseQty: scenario.held,
      returnedBaseQty: scenario.returned, custodyBaseQty: scenario.held + scenario.returned,
      remainingBaseQty: scenario.remaining, excessBaseQty: scenario.excess, custodyReceiptIds: [31],
    };
    const option = { ...coverage, shipmentId: 42, shipmentNumber: "CUSTODY-SHIPMENT", purchaseOrderId: 17,
      poNumber: "PO-CUSTODY", lineCount: scenario.excess ? 2 : 1, status: "delivered", receivable: scenario.remaining > 0,
      action: scenario.remaining > 0 ? "create_receipt" : "blocked",
      reason: scenario.remaining > 0 ? null : "These shipped pieces are already accounted for in receipt custody." };
    await page.route("**/api/**", async route => {
      const request = route.request(), path = new URL(request.url()).pathname;
      if (request.method() === "GET") {
        if (path === "/api/purchase-orders/17") return route.fulfill({ json: { ...po(17), poNumber: "PO-CUSTODY" } });
        if (path === "/api/purchase-orders/17/receive-options") return route.fulfill({ json: {
          shipmentOptions: [option], poDirect: { allowed: false, warning: "Use the linked shipment or its existing custody receipt." },
        } });
        if (path === "/api/inbound-shipments/42") return route.fulfill({ json: {
          id: 42, shipmentNumber: "CUSTODY-SHIPMENT", status: "delivered", mode: "sea_lcl", costs: [], statusHistory: [],
          // In the mixed case, line17 has 90 observed against 60 planned; line18 still has 40 unarrived.
          lines: (state.singlePo ? [17] : [17, 99]).flatMap(purchaseOrderId => purchaseOrderId === 17 && scenario.excess ? [
            { id: 17, purchaseOrderId, purchaseOrderLineId: 17, sku: "CUSTODY-SKU", qtyShipped: 60 },
            { id: 18, purchaseOrderId, purchaseOrderLineId: 18, sku: "FRESH-SKU", qtyShipped: 40 },
          ] : [{
            id: purchaseOrderId, purchaseOrderId, purchaseOrderLineId: purchaseOrderId, sku: "CUSTODY-SKU", qtyShipped: 100,
          }]),
        } });
        if (path === "/api/inbound-shipments/42/po-receive-options") return route.fulfill({ json: { purchaseOrders: [option,
          { shipmentId: 42, purchaseOrderId: 99, poNumber: "PO-POSTED", action: "blocked", receivable: false,
            qtyShipped: 100, lineCount: 1, receivedBaseQty: 100, remainingBaseQty: 0,
            custodyBaseQty: 0, heldBaseQty: 0, returnedBaseQty: 0, excessBaseQty: 0, custodyReceiptIds: [], reason: null },
        ] } });
        if (path === "/api/inbound-shipments/42/receipt-pack-resolution") return route.fulfill({ json: {
          ...coverage, shipmentId: 42, shipmentNumber: "CUSTODY-SHIPMENT", status: "delivered", purchaseOrderId: 17,
          poNumber: "PO-CUSTODY", canCreateReceipt: scenario.remaining > 0, unresolvedCount: 0,
          lineCount: scenario.remaining > 0 ? 1 : 0, issue: option.reason,
          lines: scenario.remaining > 0 ? [{ shipmentLineId: scenario.excess ? 18 : 17, purchaseOrderLineId: scenario.excess ? 18 : 17, sku: scenario.excess ? "FRESH-SKU" : "CUSTODY-SKU",
            productId: 10, productName: "Custody product", qtyShipped: scenario.remaining, cartonCount: null,
            unitsPerCarton: null, status: "resolved", blocking: false, issue: null, activeVariants: [],
            matchedVariant: { id: 2, sku: "TEST-PC1", name: "Piece", unitsPerVariant: 1 },
            receivePlan: { productVariantId: 2, unitsPerVariant: 1, expectedQty: scenario.remaining,
              countsAsPieces: true, preferredVariantId: 3, preferredUnitsPerVariant: 50 },
          }] : [],
        } });
        return route.fallback();
      }
      if (path === "/api/inbound-shipments/42/create-receipt" && request.method() === "POST") {
        state.writes.push({ path, body: request.postDataJSON() });
        if (scenario.remaining === 0) return route.fulfill({ status: 409, json: { error: "Custody source is already covered." } });
        return route.fulfill({ json: { ...receipt(32), purchaseOrderId: 17 } });
      }
      return route.fallback();
    });

    const assertCoverage = async (scope: Locator) => {
      await expect(scope).toContainText(`${scenario.received} pieces received into inventory`);
      if (scenario.held) await expect(scope).toContainText(`${scenario.held} held in quarantine`);
      if (scenario.returned) await expect(scope).toContainText(`${scenario.returned} returned to supplier`);
      await expect(scope).toContainText(`${scenario.remaining} pieces remaining to receive`);
      if (scenario.excess) await expect(scope).toContainText(`${scenario.excess} pieces above shipped quantity`);
      await expect(scope.getByText("Received", { exact: true })).toHaveCount(0);
      await expect(scope.getByRole("link", { name: "Review custody on receipt #31", exact: true }))
        .toHaveAttribute("href", /\/receiving\?open=31/);
    };
    await page.goto("/purchase-orders/17?tab=lines");
    await page.getByRole("region", { name: "Purchase order actions", exact: true })
      .getByRole("button", { name: "Receive", exact: true }).click();
    const poOption = page.getByTestId("po-receive-option-42");
    await assertCoverage(poOption);
    if (scenario.remaining) await expect(poOption.getByRole("button", { name: "Receive this shipment", exact: true })).toBeEnabled();
    else await expect(poOption.getByRole("button", { name: "Receive this shipment", exact: true })).toHaveCount(0);
    await poOption.getByRole("link", { name: "Review custody on receipt #31", exact: true }).click();
    await expect(page).toHaveURL(/\/receiving\?open=31/);

    await page.goto("/shipments/42");
    await page.getByRole("button", { name: "Create Receipt", exact: true }).click();
    const shipmentOption = page.getByTestId("shipment-receive-option-17");
    await assertCoverage(shipmentOption);
    if (scenario.remaining) await expect(shipmentOption.getByRole("button", { name: "Receive", exact: true })).toBeEnabled();
    else await expect(shipmentOption.getByRole("button", { name: "Receive", exact: true })).toBeDisabled();

    state.singlePo = true;
    await page.goto("/shipments/42");
    await page.getByRole("button", { name: "Create Receipt", exact: true }).click();
    const packDialog = page.getByRole("dialog", { name: "Receive shipment items", exact: true });
    await assertCoverage(packDialog);
    await expectModalFits(page, packDialog);
    await page.screenshot({ path: testInfo.outputPath(`custody-${scenario.name.replaceAll(" ", "-")}.png`), animations: "disabled" });
    const create = packDialog.getByRole("button", { name: "Create receipt", exact: true });
    if (scenario.remaining) {
      await expect(packDialog).toContainText("40");
      await expect(create).toBeEnabled();
      await create.click();
      await expect(page).toHaveURL(/\/receiving\?open=32/);
      expect(state.writes).toEqual([{ path: "/api/inbound-shipments/42/create-receipt", body: { purchaseOrderId: 17 } }]);
    } else {
      await expect(create).toBeDisabled();
      await expect(packDialog.getByRole("button", { name: "Open variants", exact: true })).toHaveCount(0);
      await packDialog.getByRole("link", { name: "Review custody on receipt #31", exact: true }).click();
      await expect(page).toHaveURL(/\/receiving\?open=31/);
      expect(state.writes).toEqual([]);
    }
    expect(failures).toEqual([]);
  });
}

test("a delayed receipt A reload cannot block receipt B or clear B's newer reload state", async ({ page }) => {
  const failures = await installFixtures(page);
  let releaseA!: () => void, releaseB!: () => void;
  const gateA = new Promise<void>((resolve) => { releaseA = resolve; });
  const gateB = new Promise<void>((resolve) => { releaseB = resolve; });
  const reads = { a: 0, b: 0 };
  const counts = { a: 401, b: 12 };
  await page.route("**/api/**", async (route) => {
    const request = route.request(), path = new URL(request.url()).pathname;
    if (request.method() === "GET" && path === "/api/product-variants") return route.fulfill({ json: variants });
    if (request.method() === "GET" && (path === "/api/receiving/31" || path === "/api/receiving/32")) {
      const isA = path.endsWith("/31"), key = isA ? "a" : "b";
      reads[key]++;
      const id = isA ? 31 : 32;
      const lines = [{ ...makeLine(), id: isA ? 7 : 8, receivingOrderId: id, receivedQty: counts[key] }];
      if (!isA) lines.push({ ...makeLine(), id: 9, receivingOrderId: 32, receivedQty: 21 });
      const snapshot = receiptWithLines(id, lines);
      if (reads[key] > 1) await (isA ? gateA : gateB);
      return route.fulfill({ json: snapshot });
    }
    if (request.method() === "PATCH" && (path === "/api/receiving/lines/7" || path === "/api/receiving/lines/8")) {
      counts[path.endsWith("/7") ? "a" : "b"]++;
      return route.fulfill({ status: 409, json: { error: "Count changed; reload this receipt." } });
    }
    return route.fallback();
  });
  await page.goto("/receiving?open=31");
  await expect(page.getByRole("heading", { name: /Receipt TEST-RECEIPT-31/ })).toBeVisible();
  await count(page).fill("399"); await done(page).click();
  const reload = () => page.locator("button:visible").filter({ hasText: "Load latest line and discard count draft" });
  await reload().click();
  await expect.poll(() => reads.a).toBe(2);
  // A change in purchase context is a new navigation visit even when the
  // receipt ID stays the same; it must not inherit an obsolete reload lock.
  await page.evaluate(() => { history.pushState(null, "", "/receiving?open=31&purchase=purchase%3A17%3Alifecycle"); dispatchEvent(new PopStateEvent("popstate")); });
  await expect(count(page)).toBeEnabled();
  await expect(count(page)).toHaveValue("399");
  await page.getByRole("button", { name: "Discard count draft", exact: true }).click();
  await expect(count(page)).toHaveValue("401");
  await page.evaluate(() => { history.pushState(null, "", "/receiving?open=32"); dispatchEvent(new PopStateEvent("popstate")); });
  await expect(page.getByRole("heading", { name: /Receipt TEST-RECEIPT-32/ })).toBeVisible();
  const bCount = page.locator('input[aria-label="Received count for line 8"]:visible');
  const healthyBCount = page.locator('input[aria-label="Received count for line 9"]:visible');
  await expect(bCount).toBeEnabled();
  await expect(healthyBCount).toBeEnabled();
  await bCount.fill("11");
  await page.locator('[data-testid="btn-complete-line-8"]:visible, [data-testid="btn-complete-line-mobile-8"]:visible').click();
  await reload().click();
  await expect.poll(() => reads.b).toBe(2);
  await expect(healthyBCount).toBeDisabled();
  const responseA = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/receiving/31");
  releaseA();
  await (await responseA).finished();
  // Let the completed A response and React's resulting paint settle while
  // B's response is deliberately withheld; no timeout is used as an outcome.
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(page.getByRole("heading", { name: /Receipt TEST-RECEIPT-32/ })).toBeVisible();
  await expect(bCount).toHaveValue("11");
  await expect(healthyBCount).toHaveValue("21");
  await expect(healthyBCount).toBeDisabled();
  await expect(reload()).toBeDisabled();
  releaseB();
  await expect(bCount).toHaveValue("13");
  await expect(healthyBCount).toBeEnabled();
  expect(failures).toEqual([]);
});

for (const sku of ["ZERO-C0", "TOO-LARGE-C2147483648"]) {
  test(`invalid catalog pack suffix ${sku} blocks creation without changing receipt counts`, async ({ page }) => {
    const { state, failures } = await setup(page, { unresolved: true, legacy: true, catalogCreate: true, catalogSku: sku });
    const before = { ...state.line };
    await page.getByRole("button", { name: /^Link SKU$/ }).click();
    const dialog = page.getByRole("dialog", { name: "Resolve SKU" });
    await expect(dialog.getByRole("alert")).toContainText("Verify the supplier SKU and pack size");
    await expect(dialog.getByRole("button", { name: "Create catalog variant", exact: true })).toBeDisabled();
    expect(state.commands).toEqual([]);
    expect(state.line).toEqual(before);
    expect(failures).toEqual([]);
  });
}
