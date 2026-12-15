import type { ProcurementWorkspace } from "../../shared/procurement/workspace";
import { staffAuthorityFixture } from "./fixtures/staff-authority.fixture";
import { expect, test, type Page } from "@playwright/test";
import { installFixtures, po } from "./procurement-fixtures";

const REVIEWED_AT = "2026-10-23T12:00:00.000Z";
const SAVED_AT = "2026-10-23T12:01:00.000Z";
const LINES_FINGERPRINT = "a".repeat(64);
const VERSION = "b".repeat(64);
const NEW_VERSION = "c".repeat(64);
const KEY = "echelon:purchase-approval:v1:test-user";
type Mode = "success" | "lost" | "malformed" | "stale" | "delayed" | "mismatch" | "unavailable" | "draft";
async function setup(page: Page, mode: Mode) {
  const failures = await installFixtures(page);
  const purchases = new Map([17, 99].map(id => [id, {
    ...po(id), currency: "USD", status: mode === "draft" ? "draft" : "pending_approval",
    physicalStatus: "draft", updatedAt: REVIEWED_AT, approvalLinesFingerprint: LINES_FINGERPRINT,
    lines: [{ id: 44, lineType: "product", sku: "BOX", productName: "Box", orderQty: 100, lineTotalCents: 10000, unitCostCents: 100 }],
  }]));
  const commands: Array<{ id: number; key: string; etag: string; body: Record<string, unknown> }> = [];
  const results = new Map<string, unknown>();
  const checks: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(done => { release = done; });
  const state = { actor: "test-user", allowed: true, offline: false, detailFailure: 0, postings: 0 };
  await page.route("**/api/**", async route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    if (path === "/api/auth/me") return route.fulfill({ json: staffAuthorityFixture({ user: { id: state.actor, username: state.actor, role: "admin" }, systemRoles: ["admin"], permissions: ["purchasing:view", ...(state.allowed ? ["purchasing:approve"] : [])] }) });
    const check = /^\/api\/v1\/procurement\/commands\/([^/]+)$/.exec(path);
    if (check && request.method() === "GET") {
      const key = check[1];
      checks.push(key);
      if (results.has(key)) return route.fulfill({ json: results.get(key) });
      return route.fulfill({ status: 404, json: {
        commandKey: key, outcome: "rejected", retryable: false, code: "WORKSPACE_COMMAND_NOT_FOUND",
        message: "No saved command.", context: {}, correlationId: "fixture",
      } });
    }
    const match = /^\/api\/(v1\/procurement\/orders|purchase-orders)\/(17|99)(\/approve|\/workspace)?$/.exec(path);
    if (!match) return route.fallback();
    const v1 = match[1] === "v1/procurement/orders";
    const id = Number(match[2]), purchase = purchases.get(id)!;
    if (request.method() === "GET" && match[3] === "/workspace") return route.fulfill({ json: {
      purchase: { ...purchase, vendorName: "Test vendor", invoicedTotalCents: 0, paidTotalCents: 0, outstandingCents: 0, expectedDeliveryDate: null, confirmedDeliveryDate: null, actualDeliveryDate: null },
      shipments: [], receipts: [], invoices: [], edges: [], limitations: [],
    } });
    if (request.method() === "GET" && !match[3]) {
      if (!v1) return route.fulfill(state.detailFailure ? { status: state.detailFailure, json: { error: "Purchase detail unavailable" } } : { json: purchase });
      const enabled = mode !== "unavailable" && state.allowed && purchase.status !== "approved";
      const version = purchase.updatedAt === REVIEWED_AT ? VERSION : NEW_VERSION;
      const quantities = { orderedPieces: 100, cancelledPieces: 0, receivedPieces: 0, openPieces: 100, assignedPieces: 0 };
      const view: ProcurementWorkspace = {
        version,
        order: {
          id: String(id), poNumber: purchase.poNumber, vendorId: "2", vendorName: "Test vendor", status: purchase.status, physicalStatus: "draft",
          financialStatus: "unbilled", currency: "USD", totalCents: purchase.totalCents, lines: [{ id: "44", sku: "BOX", productName: "Box", ...quantities }],
        },
        balances: { ...quantities, pendingPutawayPieces: 0, unassignedPieces: 100, billedCents: 0, creditedCents: 0, outstandingCents: 0, advanceCents: 0, unappliedAdvanceCents: 0, paidCents: 0 },
        sources: { shipments: [], receipts: [], payments: [], invoices: [] },
        exceptions: [], costing: { status: "no_requests", pendingCount: 0 },
        actions: enabled ? [{ id: "approve", owner: "purchasing", label: "Review approval", href: "/purchase-orders/" + id + "?tab=lifecycle" }] : [],
        primaryActionId: enabled ? "approve" : null,
        approvalReview: enabled ? { expectedUpdatedAt: purchase.updatedAt, expectedTotalCents: purchase.totalCents,
          expectedLinesFingerprint: mode === "mismatch" ? "f".repeat(64) : LINES_FINGERPRINT } : null,
      };
      return route.fulfill({ headers: { ETag: '"' + version + '"' }, json: view });
    }
    if (!v1 || request.method() !== "POST" || match[3] !== "/approve") return route.fallback();
    const body = request.postDataJSON(), key = request.headers()["idempotency-key"];
    commands.push({ id, key, etag: request.headers()["if-match"], body });
    if (state.offline) return route.abort("internetdisconnected");
    const headers = { "Idempotency-Replayed": "false" };
    if (mode === "stale" && commands.length === 1) {
      Object.assign(purchase, { totalCents: 100000, subtotalCents: 100000, updatedAt: SAVED_AT });
      return route.fulfill({ status: 412, headers, json: { code: "WORKSPACE_REVIEW_CHANGED", outcome: "rejected", commandKey: key,
        context: { refresh: "/api/v1/procurement/orders/" + id }, retryable: false, correlationId: "fixture", message: "Review again." } });
    }
    Object.assign(purchase, { status: "approved", updatedAt: SAVED_AT });
    state.postings++;
    const result = { orderId: String(id), outcome: "succeeded", commandKey: key, status: "approved", currency: "USD",
      totalCents: body.expectedTotalCents, approvedBy: state.actor, approvedAt: SAVED_AT };
    results.set(key, result);
    if (mode === "delayed") await gate;
    if (mode === "lost" && commands.length === 1) return route.abort("failed");
    return route.fulfill({ headers, json: mode === "malformed" && commands.length === 1 ? { ...result, orderId: "999" } : result });
  });
  await page.goto("/purchase-orders/17?tab=lines");
  await expect(page.getByRole("heading", { name: "TEST-PO-17", exact: true })).toBeVisible();
  if (mode !== "mismatch" && mode !== "unavailable") await expect(approve(page)).toBeEnabled();
  return { failures, commands, checks, release, state, setActor: (value: string) => { state.actor = value; } };
}
const approve = (page: Page) => page.getByRole("button", { name: "Approve", exact: true }).first();
async function navigate(page: Page, id: number) {
  await page.evaluate(target => { history.pushState(null, "", `/purchase-orders/${target}?tab=lines`); dispatchEvent(new PopStateEvent("popstate")); }, id);
  await expect(page.getByRole("heading", { name: `TEST-PO-${id}`, exact: true })).toBeVisible();
}

test("approves the displayed version and total with a saved command identity", async ({ page }) => {
  const { commands, checks, failures } = await setup(page, "success");
  await approve(page).click();
  await expect(page.getByText("Purchase approval confirmed", { exact: true })).toBeVisible();
  expect(commands).toHaveLength(1);
  expect(commands[0]).toMatchObject({ id: 17, body: { expectedUpdatedAt: REVIEWED_AT, expectedTotalCents: 10000 } });
  expect(commands[0].key).toBeTruthy();
  expect(commands[0].etag).toBe('"' + VERSION + '"');
  expect(checks).toEqual([]);
  expect(failures).toEqual([]);
});

for (const mode of ["lost", "malformed"] as const) {
  test(`${mode} response recovers the original approval after reload even when the PO is now approved`, async ({ page }) => {
    const { commands, checks, failures } = await setup(page, mode);
    await approve(page).click();
    await expect(page.getByText("Purchase approval needs confirmation", { exact: true })).toBeVisible();
    await page.reload();
    await expect(page.getByText("Purchase approval needs confirmation", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Recover purchase approval", exact: true }).click();
    await expect(page.getByText("Purchase approval confirmed", { exact: true })).toBeVisible();
    await expect(page.getByText("Purchase approval needs confirmation", { exact: true })).toHaveCount(0);
    expect(checks).toEqual([commands[0].key]); expect(commands).toHaveLength(1);
    expect(failures).toEqual([]);
  });
}

test("stale review rejection requires refreshed visible terms and a new intentional approval", async ({ page }) => {
  const { commands, checks, failures } = await setup(page, "stale");
  await approve(page).click();
  await expect(page.getByText("Purchase approval was not confirmed", { exact: true })).toBeVisible();
  await expect(page.getByText("Purchase approval needs confirmation", { exact: true })).toHaveCount(0);
  await expect(page.getByText("$1,000.00", { exact: true }).first()).toBeVisible();
  await approve(page).click();
  await expect(page.getByText("Purchase approval confirmed", { exact: true })).toBeVisible();
  expect(commands[1].body).toEqual({ expectedUpdatedAt: SAVED_AT, expectedTotalCents: 100000, expectedLinesFingerprint: LINES_FINGERPRINT });
  expect(commands[1].key).not.toBe(commands[0].key);
  expect(commands[1].etag).toBe('"' + NEW_VERSION + '"');
  expect(checks).toEqual([]);
  expect(failures).toEqual([]);
});

test("unresolved approval blocks a different purchase while preserving recovery of the original", async ({ page }) => {
  const { commands, checks, failures } = await setup(page, "lost");
  await approve(page).click();
  await expect(page.getByText("Purchase approval needs confirmation", { exact: true })).toBeVisible();
  await navigate(page, 99);
  await expect(approve(page)).toBeDisabled();
  await expect(page.getByRole("alert").filter({ hasText: "Purchase approval needs confirmation" })).toContainText("purchase #17");
  await page.getByRole("button", { name: "Recover purchase approval", exact: true }).click();
  await expect(approve(page)).toBeEnabled();
  expect(commands.map(command => command.id)).toEqual([17]);
  expect(checks).toEqual([commands[0].key]); expect(commands).toHaveLength(1);
  expect(failures).toEqual([]);
});

test("late approval result cannot claim success for the newly selected purchase", async ({ page }) => {
  const { commands, failures, release } = await setup(page, "delayed");
  await approve(page).click();
  await expect.poll(() => commands.length).toBe(1);
  await navigate(page, 99);
  const response = page.waitForResponse(response => new URL(response.url()).pathname === "/api/v1/procurement/orders/17/approve");
  release(); await (await response).finished();
  await expect(page.getByText("Purchase approval confirmed", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "TEST-PO-99", exact: true })).toBeVisible();
  expect(commands).toHaveLength(1);
  expect(failures).toEqual([]);
});

test("a changed authenticated operator cannot submit the previous operator's recovery", async ({ page }) => {
  const { commands, checks, failures, setActor } = await setup(page, "lost");
  await approve(page).click();
  await expect(page.getByText("Purchase approval needs confirmation", { exact: true })).toBeVisible();
  setActor("other-operator"); await page.reload();
  await expect(page.getByRole("heading", { name: "TEST-PO-17", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Recover purchase approval", exact: true })).toHaveCount(0);
  setActor("test-user"); await page.reload();
  await page.getByRole("button", { name: "Recover purchase approval", exact: true }).click();
  await expect(page.getByText("Purchase approval confirmed", { exact: true })).toBeVisible();
  expect(checks).toEqual([commands[0].key]); expect(commands).toHaveLength(1);
  expect(failures).toEqual([]);
});

test("offline approval persists immediately and reconnecting never sends it without recovery", async ({ page }) => {
  const { commands, checks, failures, state } = await setup(page, "success");
  state.offline = true; await page.context().setOffline(true);
  await approve(page).click();
  await expect(page.getByRole("button", { name: "Recover purchase approval", exact: true })).toBeEnabled();
  const original = await page.evaluate(() => JSON.parse(sessionStorage.getItem("echelon:purchase-approval:v1:test-user")!));
  expect(original.body).toEqual({ purchaseOrderId: 17, workspaceVersion: VERSION, expectedUpdatedAt: REVIEWED_AT, expectedTotalCents: 10000, expectedLinesFingerprint: LINES_FINGERPRINT });
  expect(state.postings).toBe(0);
  state.offline = false; await page.context().setOffline(false); await page.waitForLoadState("networkidle");
  expect(state.postings).toBe(0);
  await page.getByRole("button", { name: "Recover purchase approval", exact: true }).click();
  const retry = page.getByRole("button", { name: "Retry saved approval" });
  await expect(retry).toBeEnabled();
  expect(checks).toEqual([original.key]);
  page.once("dialog", dialog => dialog.dismiss());
  await retry.click();
  expect(state.postings).toBe(0);
  page.once("dialog", dialog => dialog.accept());
  await retry.click();
  await expect(page.getByText("Purchase approval confirmed", { exact: true })).toBeVisible();
  expect(commands.at(-1)?.key).toBe(original.key);
  expect(state.postings).toBe(1); expect(failures).toEqual([]);
});

for (const detailFailure of [404, 503]) test(`saved approval can recover while purchase detail returns ${detailFailure}`, async ({ page }) => {
  const { commands, checks, failures, state } = await setup(page, "lost");
  await approve(page).click();
  await expect(page.getByRole("button", { name: "Recover purchase approval", exact: true })).toBeEnabled();
  state.detailFailure = detailFailure; await page.reload();
  await page.getByRole("button", { name: "Recover purchase approval", exact: true }).click();
  await expect(page.getByText("Purchase approval confirmed", { exact: true })).toBeVisible();
  expect(checks).toEqual([commands[0].key]); expect(commands).toHaveLength(1); expect(failures).toEqual([]);
});

test("revoked approval permission leaves recovery visible and disabled until restored", async ({ page }) => {
  const { commands, checks, failures, state } = await setup(page, "lost");
  await approve(page).click();
  await expect(page.getByRole("button", { name: "Recover purchase approval", exact: true })).toBeEnabled();
  state.allowed = false; await page.reload();
  await expect(page.getByRole("button", { name: "Recover purchase approval", exact: true })).toBeDisabled();
  await expect(page.getByText("Approval permission is required to recover this saved request.", { exact: true })).toBeVisible();
  expect(commands).toHaveLength(1);
  state.allowed = true; await page.reload();
  await page.getByRole("button", { name: "Recover purchase approval", exact: true }).click();
  await expect(page.getByText("Purchase approval confirmed", { exact: true })).toBeVisible();
  expect(checks).toEqual([commands[0].key]); expect(commands).toHaveLength(1); expect(failures).toEqual([]);
});

for (const mode of ["mismatch", "unavailable"] as const) test(`approval is blocked on ${mode} owner evidence`, async ({ page }) => {
  const { commands, failures } = await setup(page, mode);
  if (mode === "mismatch") await expect(page.getByRole("button", { name: "Reload approval details" })).toBeVisible();
  else await page.waitForLoadState("networkidle");
  await expect(approve(page)).toHaveCount(0);
  expect(commands).toHaveLength(0);
  expect(failures).toEqual([]);
});

test("an eligible draft uses the owner's grant without a hidden submit", async ({ page }) => {
  const { commands, failures } = await setup(page, "draft");
  await approve(page).click();
  await expect(page.getByText("Purchase approval confirmed", { exact: true })).toBeVisible();
  expect(commands).toHaveLength(1);
  expect(commands[0].etag).toBe('"' + VERSION + '"');
  expect(failures).toEqual([]);
});

test("previously saved legacy commands recover on their original route only", async ({ page }) => {
  const { commands, checks, failures } = await setup(page, "success");
  const key = "original-legacy-key";
  const body = { purchaseOrderId: 17, expectedUpdatedAt: REVIEWED_AT, expectedTotalCents: 10000, expectedLinesFingerprint: LINES_FINGERPRINT };
  await page.evaluate(({ storage, record }) => sessionStorage.setItem(storage, JSON.stringify(record)), {
    storage: KEY, record: { version: 1, userId: "test-user", key, body },
  });
  let legacyPosts = 0;
  await page.route("**/api/purchase-orders/17/approve", route => {
    legacyPosts++;
    expect(route.request().headers()["idempotency-key"]).toBe(key);
    expect(route.request().postDataJSON()).toEqual({ expectedUpdatedAt: REVIEWED_AT, expectedTotalCents: 10000, expectedLinesFingerprint: LINES_FINGERPRINT });
    return route.fulfill({ json: { id: 17, totalCents: 10000, status: "approved", approvedBy: "test-user", updatedAt: SAVED_AT,
      reviewedUpdatedAt: REVIEWED_AT, reviewedLinesFingerprint: LINES_FINGERPRINT,
      approvalCommand: { name: "procurement.purchase_order.approve", idempotencyKey: key } } });
  });
  await page.reload();
  await expect(approve(page)).toBeDisabled();
  await page.getByRole("button", { name: "Recover purchase approval", exact: true }).click();
  await expect(page.getByText("Purchase approval confirmed", { exact: true })).toBeVisible();
  expect(legacyPosts).toBe(1);
  expect(commands).toHaveLength(0);
  expect(checks).toEqual([]);
  expect(failures).toEqual([]);
});
