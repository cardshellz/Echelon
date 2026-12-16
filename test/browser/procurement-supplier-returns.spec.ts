import { staffAuthorityFixture } from "./fixtures/staff-authority.fixture";
import { expect, test, type Page } from "@playwright/test";
import { installFixtures } from "./procurement-fixtures";
import { returnOption, returnPreview, returnPreviewLine, returnResult } from "../fixtures/supplier-return";
import type { SupplierReturnCommandResult, SupplierReturnRecordInput, SupplierReturnPreviewInput } from "../../shared/procurement/supplier-return";

test.use({ timezoneId: "America/Los_Angeles" });
type Mode = "ok" | "lost" | "auth" | "mismatch" | "reject";
async function setup(page: Page) {
  const failures = await installFixtures(page);
  const state = { actor: "ap-reader", approve: true, mode: "ok" as Mode, optionsFailed: false, previewFailed: false, detailFailed: false, listFailed: false, previewMismatch: false,
    requests: [] as Array<{ key: string; body: SupplierReturnRecordInput }>, previews: [] as SupplierReturnPreviewInput[], optionsQueries: [] as URLSearchParams[], listQueries: [] as URLSearchParams[],
    records: new Map<string, SupplierReturnCommandResult>(), detail: returnResult().return };
  await page.route("**/api/auth/me", route => route.fulfill({ json: staffAuthorityFixture({ user: { id: state.actor, username: state.actor, role: "admin" }, permissions: ["purchasing:view", ...(state.approve ? ["purchasing:approve"] : [])], systemRoles: ["admin"] }) }));
  await page.route("**/api/vendors", route => route.fulfill({ json: [{ id: 2, name: "Test supplier" }, { id: 3, name: "Another supplier" }] }));
  await page.route("**/api/supplier-returns/options?*", route => {
    const query = new URL(route.request().url()).searchParams; state.optionsQueries.push(query);
    if (state.optionsFailed) return route.fulfill({ status: 503, json: { error: "Unavailable stock" } });
    const blocked = { ...returnOption(502), eligible: false, unitsPerVariant: null, issues: [{ code: "UNKNOWN_LINEAGE", message: "This lot has mixed source history; return ownership cannot be verified." }] };
    return route.fulfill({ json: query.has("afterLotId") ? { items: [returnOption(503)], nextAfterLotId: null } : { items: [returnOption(), blocked], nextAfterLotId: 502 } });
  });
  await page.route("**/api/supplier-returns/preview", route => {
    const input = route.request().postDataJSON() as SupplierReturnPreviewInput; state.previews.push(input);
    if (state.previewFailed) return route.fulfill({ status: 409, json: { error: "Stock availability changed. Review current lots." } });
    const value = returnPreview(input.lines.map(line => returnPreviewLine(line.inventoryLotId, line.quantity)));
    return route.fulfill({ json: state.previewMismatch ? { ...value, vendorId: 3 } : value });
  });
  await page.route("**/api/supplier-returns?*", route => {
    const query = new URL(route.request().url()).searchParams; state.listQueries.push(query);
    if (state.listFailed) return route.fulfill({ status: 503, json: { error: "Unavailable" } });
    const item = { id: state.detail.id, vendorId: 2, vendorName: "Test supplier", status: "recorded", supplierReference: state.detail.supplierReference, returnCalendarDate: state.detail.returnCalendarDate,
      evidenceReference: state.detail.evidenceReference, recordedBy: state.detail.recordedBy, recordedAt: state.detail.recordedAt, returnedBasePieces: 20,
      initialCosts: returnPreview().totals, currentCosts: returnPreview().totals, creditState: "unmatched" };
    return route.fulfill({ json: { items: query.has("afterId") ? [{ ...item, id: 8 }] : [item], nextAfterId: query.has("afterId") ? null : 9 } });
  });
  await page.route(/\/api\/supplier-returns\/\d+$/, route => state.detailFailed ? route.fulfill({ status: 503, json: { error: "Unavailable" } }) : route.fulfill({ json: state.detail }));
  await page.route("**/api/supplier-returns", route => {
    const body = route.request().postDataJSON() as SupplierReturnRecordInput; const key = route.request().headers()["idempotency-key"];
    state.requests.push({ key, body });
    if (state.mode === "auth") return route.fulfill({ status: 401, json: { error: "Session expired" } });
    if (state.mode === "reject") return route.fulfill({ status: 409, json: { error: "Stock changed after review", details: { supplierReturnCommandOutcome: "rejected", command: "record", actorId: state.actor, idempotencyKey: key } } });
    let result = state.records.get(key);
    if (!result) { result = returnResult(body, returnPreview(body.lines.map(line => returnPreviewLine(line.inventoryLotId, line.quantity))), state.actor, key); state.records.set(key, result); state.detail = result.return; }
    if (state.mode === "lost") return route.abort("failed");
    return route.fulfill({ json: state.mode === "mismatch" ? { ...result, returnId: 999 } : result });
  });
  return { state, failures };
}
async function selectStock(page: Page, quantity = "2") {
  await page.goto("/supplier-returns?new=1&vendorId=2&purchaseOrderId=17");
  await page.getByRole("checkbox", { name: "Return lot LOT-501", exact: true }).check();
  await page.locator("#return-501-quantity").fill(quantity);
}
async function review(page: Page) { await page.getByRole("button", { name: "Review return quantity and value", exact: true }).click(); await expect(page.getByRole("region", { name: "Reviewed physical return" })).toBeVisible(); }
async function fillCollection(page: Page) { await page.getByLabel("Collection date", { exact: true }).fill("2026-10-20"); await page.getByLabel("Collection evidence reference", { exact: true }).fill("COLLECT-17"); await page.getByLabel("Supplier return reference (optional)", { exact: true }).fill("RMA-17"); await page.getByLabel("Reason for return", { exact: true }).fill("Supplier collected damaged packaging"); await page.getByRole("checkbox", { name: /I verified the collected goods/ }).check(); }
async function record(page: Page) { await fillCollection(page); await page.getByRole("button", { name: "Record collected supplier return", exact: true }).click(); }

test("dispatching a replacement requires fresh confirmation and offers no credit action", async ({ page }) => {
  const { state, failures } = await setup(page);
  await selectStock(page); await review(page); await fillCollection(page);
  const submit = page.getByRole("button", { name: "Record collected supplier return", exact: true });
  await expect(submit).toBeEnabled();
  await page.getByRole("radio", { name: /Replacement/ }).click();
  await expect(submit).toBeDisabled();
  await page.getByRole("checkbox", { name: /I verified the collected goods/ }).check();
  await submit.click();
  await expect(page).toHaveURL(/supplier-returns\/9/);
  await expect(page.getByRole("heading", { name: /Replacement requested/ })).toBeVisible();
  await expect(page.getByRole("link", { name: /Record supplier credit/ })).toHaveCount(0);
  expect(state.requests).toHaveLength(1);
  expect(state.requests[0].body.resolution).toBe("replacement");
  expect(failures).toEqual([]);
});

test("reviews frozen receive units, records exact component values and retains source history", async ({ page }, info) => {
  const { state, failures } = await setup(page); await selectStock(page); await expect(page.getByText("20 pieces to return", { exact: false })).toBeVisible();
  await expect(page.getByRole("checkbox", { name: "Return lot LOT-502", exact: true })).toBeDisabled(); await expect(page.getByText(/mixed source history/)).toBeVisible();
  await review(page); await expect(page.getByLabel("Reason for return", { exact: true })).toHaveAttribute("maxlength", "1000"); const preview = page.getByRole("region", { name: "Reviewed physical return" }); await expect(preview).toContainText("$2.0002"); await expect(preview).toContainText("$0.0200"); await expect(preview).toContainText("$0.0100");
  await expect(preview).toContainText("provisional costs"); await fillCollection(page); await page.screenshot({ path: info.outputPath("supplier-return-review.png"), fullPage: true, animations: "disabled" });
  await page.getByRole("button", { name: "Record collected supplier return", exact: true }).click(); await expect(page).toHaveURL(/supplier-returns\/9/); await expect(page.getByRole("heading", { name: "Supplier return #9", exact: true })).toBeVisible();
  await expect(page.getByText("Physical inventory removal is recorded.", { exact: false })).toBeVisible(); await expect(page.getByText("Test supplier · Collected Oct 20, 2026", { exact: true })).toBeVisible();
  expect(state.requests).toHaveLength(1); expect(state.requests[0].body.lines).toEqual([{ inventoryLotId: 501, quantity: 2 }]); expect(state.requests[0].body).not.toHaveProperty("unitsPerVariant");
  await page.getByText("Stock and value history", { exact: true }).click(); await expect(page.getByText("Inventory transaction #291", { exact: false })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true); await page.screenshot({ path: info.outputPath("supplier-return-detail.png"), fullPage: true, animations: "disabled" }); expect(failures).toEqual([]);
});
test("piece conversion requires whole frozen stock units before preview", async ({ page }) => { const { state } = await setup(page); await selectStock(page); await page.getByLabel("Count unit return-501", { exact: true }).selectOption(""); await expect(page.locator("#return-501-quantity")).toHaveValue("20"); await page.locator("#return-501-quantity").fill("19"); await page.getByRole("button", { name: "Review return quantity and value", exact: true }).click(); await expect(page.getByRole("alert")).toBeVisible(); expect(state.previews).toEqual([]); await page.locator("#return-501-quantity").fill("20"); await review(page); expect(state.previews[0].lines).toEqual([{ inventoryLotId: 501, quantity: 2 }]); });
test("selects across source pages and sends one exact multi-lot collection", async ({ page }) => { const { state } = await setup(page); await selectStock(page, "1"); await page.getByRole("button", { name: "Load more return stock", exact: true }).click(); await page.getByRole("checkbox", { name: "Return lot LOT-503", exact: true }).check(); await page.locator("#return-503-quantity").fill("3"); await review(page); await record(page); await expect(page).toHaveURL(/supplier-returns\/9/); expect(state.requests[0].body.lines).toEqual([{ inventoryLotId: 501, quantity: 1 }, { inventoryLotId: 503, quantity: 3 }]); expect(state.optionsQueries.some(query => query.get("afterLotId") === "502")).toBe(true); });
test("quantity edits discard the prior physical preview and require another review", async ({ page }) => { const { state } = await setup(page); await selectStock(page); await review(page); await page.locator("#return-501-quantity").fill("3"); await expect(page.getByRole("region", { name: "Reviewed physical return" })).toHaveCount(0); await expect(page.getByRole("button", { name: "Record collected supplier return", exact: true })).toHaveCount(0); expect(state.requests).toEqual([]); await review(page); expect(state.previews.at(-1)?.lines[0].quantity).toBe(3); });
test("lost response survives reload, another operator and expired session without duplicate stock removal", async ({ page }) => { const { state } = await setup(page); state.mode = "lost"; await selectStock(page); await review(page); await record(page); await expect(page.getByRole("region", { name: "Saved supplier return request" })).toBeVisible(); state.actor = "other"; await page.goto("/supplier-returns"); await expect(page.getByRole("alert").filter({ hasText: "another operator" })).toBeVisible(); await expect(page.getByRole("button", { name: "Return accepted stock", exact: true })).toBeDisabled(); expect(state.requests).toHaveLength(1); state.actor = "ap-reader"; state.mode = "auth"; await page.reload(); await page.getByRole("button", { name: "Recover saved return request", exact: true }).click(); await expect(page.getByText("Session expired", { exact: true }).first()).toBeVisible(); state.mode = "ok"; await page.getByRole("button", { name: "Recover saved return request", exact: true }).click(); await expect(page.getByRole("region", { name: "Saved supplier return request" })).toHaveCount(0); expect(state.records.size).toBe(1); expect(state.requests).toHaveLength(3); expect(state.requests.every(row => row.key === state.requests[0].key && JSON.stringify(row.body) === JSON.stringify(state.requests[0].body))).toBe(true); await page.getByRole("button", { name: "Return accepted stock", exact: true }).click(); await expect(page.getByRole("heading", { name: "Return accepted stock to supplier", exact: true })).toBeVisible(); });
test("malformed success retains recovery and exact replay confirms the existing result", async ({ page }) => { const { state } = await setup(page); state.mode = "mismatch"; await selectStock(page); await review(page); await record(page); await expect(page.getByRole("region", { name: "Saved supplier return request" })).toContainText("could not be verified"); state.mode = "ok"; await page.getByRole("button", { name: "Recover saved return request", exact: true }).click(); await expect(page).toHaveURL(/supplier-returns\/9/); expect(state.records.size).toBe(1); expect(state.requests[0].key).toBe(state.requests[1].key); });
test("durable stale-source rejection requires a new preview before a fresh command", async ({ page }) => { const { state } = await setup(page); state.mode = "reject"; await selectStock(page); await review(page); await record(page); await expect(page.getByRole("alert").filter({ hasText: "Stock changed after review" }).first()).toBeVisible(); await expect(page.getByRole("region", { name: "Saved supplier return request" })).toHaveCount(0); await expect(page.getByRole("region", { name: "Reviewed physical return" })).toHaveCount(0); state.mode = "ok"; await review(page); await record(page); await expect(page).toHaveURL(/supplier-returns\/9/); expect(state.previews).toHaveLength(2); expect(state.requests[0].key).not.toBe(state.requests[1].key); });
test("failed storage prevents physical submission", async ({ page }) => { const { state } = await setup(page); await page.addInitScript(() => { const save = Storage.prototype.setItem; Storage.prototype.setItem = function(key, value) { if (key === "echelon:supplier-return:v1") throw Error("Storage unavailable"); return save.call(this, key, value); }; }); await selectStock(page); await review(page); await record(page); await expect(page.getByText(/return was not sent because its recovery could not be saved/).first()).toBeVisible(); expect(state.requests).toEqual([]); });
test("stock and preview failures remain reviewable without enabling a record", async ({ page }) => { const { state } = await setup(page); state.optionsFailed = true; await page.goto("/supplier-returns?new=1&vendorId=2"); await expect(page.getByRole("button", { name: "Retry return stock", exact: true })).toBeVisible(); state.optionsFailed = false; await page.getByRole("button", { name: "Retry return stock", exact: true }).click(); await page.getByRole("checkbox", { name: "Return lot LOT-501", exact: true }).check(); await page.locator("#return-501-quantity").fill("2"); state.previewFailed = true; await page.getByRole("button", { name: "Review return quantity and value", exact: true }).click(); await expect(page.getByText(/Stock availability changed/)).toBeVisible(); await expect(page.getByRole("button", { name: "Record collected supplier return", exact: true })).toHaveCount(0); state.previewFailed = false; await review(page); expect(state.requests).toEqual([]); });
test("rejects mismatched preview instead of showing another supplier's evidence", async ({ page }) => { const { state } = await setup(page); state.previewMismatch = true; await selectStock(page); await page.getByRole("button", { name: "Review return quantity and value", exact: true }).click(); await expect(page.getByRole("alert")).toBeVisible(); await expect(page.getByRole("region", { name: "Reviewed physical return" })).toHaveCount(0); expect(state.requests).toEqual([]); });
test("work list keeps filters in the URL and reports read failure without zero results", async ({ page }) => { const { state } = await setup(page); state.listFailed = true; await page.goto("/supplier-returns?vendorId=2&purchaseOrderId=17"); await expect(page.getByRole("button", { name: "Retry supplier returns", exact: true })).toBeVisible(); await expect(page.getByText("No supplier returns match these filters.")).toHaveCount(0); state.listFailed = false; await page.getByRole("button", { name: "Retry supplier returns", exact: true }).click(); await page.getByRole("button", { name: "Older returns", exact: true }).click(); await expect(page).toHaveURL(/afterId=9/); await page.reload(); await expect(page.getByRole("link", { name: "Supplier return #8", exact: true })).toBeVisible(); expect(state.listQueries.at(-1)?.get("purchaseOrderId")).toBe("17"); await page.getByRole("button", { name: "First returns", exact: true }).click(); await expect(page.getByRole("link", { name: "Supplier return #9", exact: true })).toBeVisible(); });
test("read-only operator can inspect returns but cannot record physical stock", async ({ page }) => { const { state } = await setup(page); state.approve = false; await page.goto("/supplier-returns"); await expect(page.getByRole("link", { name: "Supplier return #9", exact: true })).toBeVisible(); await expect(page.getByRole("button", { name: "Return accepted stock", exact: true })).toHaveCount(0); await page.goto("/supplier-returns?new=1&vendorId=2"); await expect(page.getByText(/Purchasing approval permission is required/)).toBeVisible(); expect(state.requests).toEqual([]); });
for (const source of ["purchase", "receipt"] as const) test(`${source} opens return list and preserves the source journey after reload`, async ({ page }) => { await setup(page); await page.goto(source === "purchase" ? "/purchase-orders/17?tab=invoices" : "/receiving?open=31"); await page.getByRole("link", { name: "Supplier returns", exact: true }).click(); await expect(page).toHaveURL(source === "purchase" ? /purchaseOrderId=17/ : /receivingOrderId=31/); await page.getByRole("link", { name: "Supplier return #9", exact: true }).click(); await page.reload(); await page.getByRole("link", { name: "Back to source document", exact: true }).click(); await expect(page).toHaveURL(source === "purchase" ? /purchase-orders\/17/ : /receiving\?open=31/); });
test("a recorded detail read failure retains truthful recovery guidance", async ({ page }) => { const { state } = await setup(page); state.detailFailed = true; await page.goto("/supplier-returns/9"); await expect(page.getByText(/inventory outcome must be verified/)).toBeVisible(); state.detailFailed = false; await page.getByRole("button", { name: "Retry supplier return", exact: true }).click(); await expect(page.getByRole("heading", { name: "Supplier return #9", exact: true })).toBeVisible(); });

test("recorded return links only verified invoice owners and retains its supplier credit history", async ({ page }) => {
 const { state } = await setup(page); state.detail.lines[0].creditLinks = [{ creditId: 19, creditLineId: 191, sourceInvoiceId: 71, supplierReference: "CN-RETURN", status: "approved", entitlementId: 111, quantity: 2, component: "product", amountCents: 200 }];
 await page.goto("/supplier-returns/9"); const credit = page.getByRole("region", { name: "Return line 91 credit matching" });
 await expect(credit.getByRole("link", { name: "CN-RETURN", exact: true })).toHaveAttribute("href", /supplier-credits\/19/);
 const create = credit.getByRole("link", { name: "Record supplier credit from INV-71 / line #701", exact: true }); await expect(create).toHaveAttribute("href", /sourceInvoiceId=71/); await expect(create).toHaveAttribute("href", /supplierReturnLineId=91/); await expect(create).toHaveAttribute("href", /new=1/);
});
