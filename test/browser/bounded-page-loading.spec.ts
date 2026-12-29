import { staffAuthorityFixture } from "./fixtures/staff-authority.fixture";
import { test, expect, type Page } from "@playwright/test";
import { resolve } from "node:path";

async function setup(page: Page, mode = "wms", fail = false) {
  const state = { fail, handledFail: fail, total: 201, requests: [] as string[], writes: [] as string[], errors: [] as string[] };
  page.on("pageerror", error => state.errors.push(error.message));
  await page.route("**/api/**", async route => {
    const url = new URL(route.request().url());
    state.requests.push(url.pathname + url.search);
    if (route.request().method() !== "GET") state.writes.push(url.pathname);
    if (url.pathname === "/api/test/handled-data") {
      await route.fulfill(state.handledFail
        ? { status: 503, json: { error: "Temporarily unavailable" } }
        : { json: { ok: true } });
      return;
    }
    const lists = ["/api/wms/orders", "/api/oms/orders", "/api/orders/history", "/api/inventory/transactions", "/api/test/page-data", "/api/picking/queue", "/api/picking/history"];
    if (state.fail && lists.includes(url.pathname)) {
      await route.fulfill({ status: 503, json: { error: "Temporarily unavailable" } });
      return;
    }
    let body: unknown = [];
    if (url.pathname === "/api/auth/me") body = staffAuthorityFixture({ user: { id: "tester", username: "tester", role: "admin" }, permissions: ["orders:view"], systemRoles: ["admin"] });
    if (url.pathname === "/api/wms/orders") {
      const offset = Number(url.searchParams.get("offset") ?? 0);
      const searching = !!url.searchParams.get("search");
      const id = searching ? 900 : offset + 1;
      body = { orders: offset >= (searching ? 1 : state.total) ? [] : [{ id, orderNumber: searching ? "TARGET-62770" : `ORDER-${id}`, customerName: "Test Customer", warehouseStatus: "ready", createdAt: "2026-01-01T00:00:00Z", priority: 100, itemCount: 1, pickedCount: 0, source: "manual", onHold: 0 }],
        total: searching ? 1 : state.total, offset, limit: 100, buckets: { needsPick: searching ? 1 : state.total, picked: 0, issues: 0, shipped: 0, cancelled: 0, all: searching ? 1 : state.total } };
    }
    if (url.pathname === "/api/oms/orders" || url.pathname === "/api/orders/history") body = { orders: [], total: 0 };
    if (url.pathname === "/api/oms/orders/stats") body = {};
    if (url.pathname === "/api/test/page-data") body = { ok: true };
    if (url.pathname === "/api/picking/history") {
      const offset = Number(url.searchParams.get("offset") ?? 0);
      const searching = !!url.searchParams.get("search");
      const id = searching ? 900 : offset + 1;
      body = { orders: offset >= (searching ? 1 : state.total) ? [] : [{
        id, orderNumber: searching ? "#62770" : `OLD-ORDER-${id}`, customerName: "Historical Customer",
        warehouseStatus: "shipped", channelName: "Test store", warehouseId: 1,
        createdAt: "2020-01-01T00:00:00Z", completedAt: "2020-01-02T00:00:00Z",
        lastPickAt: "2020-01-02T00:00:00Z", lastPickerName: "Recorded picker",
        items: [{ id: 1, sku: "GLV-TOP-35PT-P50", name: "Glove-fit sleeves", quantity: 5, pickedQuantity: 5, status: "completed", pickedAt: "2020-01-02T00:00:00Z" }],
      }], total: searching ? 1 : state.total, limit: 50, offset };
    }
    await route.fulfill({ json: body });
  });
  await page.route("**/__bounded-page-loading**", route => route.fulfill({
    contentType: "text/html",
    body: `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1">
      <script type="module">import RefreshRuntime from '/@react-refresh'; RefreshRuntime.injectIntoGlobalHook(window); window.$RefreshReg$=()=>{}; window.$RefreshSig$=()=>type=>type; window.__vite_plugin_react_preamble_installed__=true;</script>
      </head><body><main id="root"></main><script type="module" src="/@fs/${resolve("test/browser/fixtures/bounded-page-loading-harness.tsx").replaceAll("\\", "/")}"></script></body></html>`,
  }));
  await page.goto(`/__bounded-page-loading?mode=${mode}`);
  return state;
}

test("WMS failure is not an empty warehouse and retry restores orders", async ({ page }) => {
  const state = await setup(page, "wms", true);
  await expect(page.getByRole("alert")).toContainText("Could not load orders");
  await expect(page.getByText("No orders need picking", { exact: true })).toHaveCount(0);
  await expect(page.getByTestId("tab-needs-pick")).not.toContainText("(0)");
  state.fail = false;
  await page.getByRole("button", { name: "Try again", exact: true }).click();
  await expect(page.getByTestId("card-order-1")).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(state.errors).toEqual([]);
});

test("WMS pagination and debounced search use bounded server requests", async ({ page }) => {
  const state = await setup(page);
  await expect(page.getByTestId("card-order-1")).toBeVisible();
  await page.getByRole("button", { name: "Next", exact: true }).click();
  await expect(page.getByTestId("card-order-101")).toBeVisible();
  await page.getByTestId("input-search-orders").pressSequentially("62770", { delay: 35 });
  await expect(page.getByTestId("card-order-900")).toBeVisible();
  const searches = state.requests.filter(path => path.startsWith("/api/wms/orders?") && path.includes("search="));
  expect(searches).toHaveLength(1);
  const query = new URL(searches[0], "http://test").searchParams;
  expect(query.get("offset")).toBe("0");
  expect(query.get("limit")).toBe("100");
  expect(query.get("search")).toBe("62770");
  expect(state.errors).toEqual([]);
});

test("WMS refresh failures identify stale data without hiding the last successful list", async ({ page }) => {
  const state = await setup(page);
  await expect(page.getByTestId("card-order-1")).toBeVisible();
  state.fail = true;
  await page.getByTestId("button-refresh-orders").click();
  await expect(page.getByRole("alert")).toContainText("last successful load");
  await expect(page.getByTestId("card-order-1")).toBeVisible();
  expect(state.errors).toEqual([]);
});

test("WMS returns to a valid page when operations shrink the result set", async ({ page }) => {
  const state = await setup(page);
  await page.getByRole("button", { name: "Next", exact: true }).click();
  await expect(page.getByTestId("card-order-101")).toBeVisible();
  state.total = 50;
  await page.getByTestId("button-refresh-orders").click();
  await expect(page.getByTestId("card-order-1")).toBeVisible();
  await expect(page.getByTestId("tab-needs-pick")).toContainText("(50)");
  await expect(page.getByRole("navigation", { name: "Order pages" })).toHaveCount(0);
  expect(new URL(state.requests.filter(path => path.startsWith("/api/wms/orders?")).at(-1)!, "http://test").searchParams.get("offset")).toBe("0");
  expect(state.errors).toEqual([]);
});

for (const mode of ["oms", "history", "inventory"]) {
  test(`${mode} read failure is visible instead of an empty list`, async ({ page }) => {
    const state = await setup(page, mode, true);
    await expect(page.getByRole("alert")).toContainText("Could not load");
    await expect(page.getByText(/^(No orders found|No transactions found)$/)).toHaveCount(0);
    state.fail = false;
    await page.getByRole("button", { name: "Try again", exact: true }).click();
    await expect(page.getByRole("alert")).toHaveCount(0);
    expect(state.errors).toEqual([]);
  });
}

test("app-wide fallback retries active failures and forgets an unmounted page", async ({ page }) => {
  const state = await setup(page, "health", true);
  await expect(page.getByRole("alert")).toContainText("Some data on this page could not be loaded");
  await page.getByRole("button", { name: "Leave page" }).click();
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(state.errors).toEqual([]);
});

test("app-wide fallback clears when its failed read succeeds", async ({ page }) => {
  const state = await setup(page, "health", true);
  await expect(page.getByRole("alert")).toBeVisible();
  state.fail = false;
  await page.getByRole("button", { name: "Retry failed loads" }).click();
  await expect(page.getByText("Page data loaded", { exact: true })).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(state.errors).toEqual([]);
});

test("an inline error owns its warning and retry without an app-wide duplicate", async ({ page }) => {
  const state = await setup(page, "health-handled", true);
  await expect(page.getByRole("alert")).toHaveCount(1);
  await expect(page.getByRole("alert")).toContainText("Could not load handled data");
  await expect(page.getByRole("button", { name: "Retry failed loads" })).toHaveCount(0);
  state.handledFail = false;
  await page.getByRole("button", { name: "Retry handled data" }).click();
  await expect(page.getByText("Handled data loaded", { exact: true })).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(state.requests.filter(path => path === "/api/test/handled-data")).toHaveLength(2);
  expect(state.writes).toEqual([]);
  expect(state.errors).toEqual([]);
});

test("an inline error does not hide another failed read or join its app-wide retry", async ({ page }) => {
  const state = await setup(page, "health-mixed", true);
  await expect(page.getByRole("alert")).toHaveCount(2);
  await expect(page.getByText("Some data on this page could not be loaded.", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Retry handled data" })).toBeVisible();
  state.fail = false;
  await page.getByRole("button", { name: "Retry failed loads" }).click();
  await expect(page.getByText("Page data loaded", { exact: true })).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(1);
  await expect(page.getByRole("alert")).toContainText("Could not load handled data");
  expect(state.requests.filter(path => path === "/api/test/page-data")).toHaveLength(2);
  expect(state.requests.filter(path => path === "/api/test/handled-data")).toHaveLength(1);
  state.handledFail = false;
  await page.getByRole("button", { name: "Retry handled data" }).click();
  await expect(page.getByText("Handled data loaded", { exact: true })).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(state.writes).toEqual([]);
  expect(state.errors).toEqual([]);
});

for (const mode of ["single", "batch"]) {
  test(`picking ${mode} history searches all dates without enabling picking actions`, async ({ page }) => {
    await page.addInitScript(pickingMode => localStorage.setItem("pickingMode", pickingMode), mode);
    const state = await setup(page, "picking");
    await expect(page.getByTestId("filter-done")).toHaveText("History");
    expect(state.requests.some(path => path.startsWith("/api/picking/history"))).toBe(false);
    await page.getByTestId("filter-done").click();
    await expect(page.getByTestId("history-order-1")).toContainText("2020");
    await expect(page.getByTestId("button-grab-next")).toHaveCount(0);
    await page.getByRole("navigation", { name: "Picking history pages" }).getByRole("button", { name: "Next", exact: true }).click();
    await expect(page.getByTestId("history-order-51")).toBeVisible();
    await page.getByTestId("input-search-queue").pressSequentially("62770", { delay: 30 });
    await expect(page.getByTestId("history-order-900")).toContainText("#62770");
    const searches = state.requests.filter(path => path.startsWith("/api/picking/history?") && path.includes("search="));
    expect(searches).toHaveLength(1);
    const query = new URL(searches[0], "http://test").searchParams;
    expect(query.get("offset")).toBe("0");
    expect(query.get("limit")).toBe("50");
    expect(query.has("startDate")).toBe(false);
    expect(query.has("endDate")).toBe(false);
    await page.getByTestId("history-order-900").click();
    await expect(page.getByRole("dialog")).toContainText("Picked now: 5 / 5 ordered");
    await expect(page.getByRole("dialog")).toContainText("Recorded picker");
    await expect(page.getByRole("dialog").getByRole("button", { name: /claim|release|unpick|ship/i })).toHaveCount(0);
    await page.getByRole("dialog").getByRole("button", { name: "Close", exact: true }).click();
    expect(state.writes).toEqual([]);
    expect(state.errors).toEqual([]);
  });
}

test("picking history failure is visible, retries, and marks a failed refresh stale", async ({ page }) => {
  const state = await setup(page, "picking", true);
  await page.getByTestId("filter-done").click();
  await expect(page.getByRole("alert")).toContainText("Could not load picking history");
  await expect(page.getByText("No picking history matches your search.")).toHaveCount(0);
  state.fail = false;
  await page.getByRole("button", { name: "Try again", exact: true }).click();
  await expect(page.getByTestId("history-order-1")).toBeVisible();
  state.fail = true;
  await page.getByRole("button", { name: "Refresh history" }).click();
  await expect(page.getByRole("alert")).toContainText("last successful load");
  await expect(page.getByTestId("history-order-1")).toBeVisible();
  expect(state.errors).toEqual([]);
});

test("picking history resets pages on store filters and corrects a shrinking last page", async ({ page }) => {
  const state = await setup(page, "picking");
  await page.getByTestId("filter-done").click();
  const next = () => page.getByRole("navigation", { name: "Picking history pages" }).getByRole("button", { name: "Next", exact: true }).click();
  await next();
  await expect(page.getByTestId("history-order-51")).toBeVisible();
  await page.getByLabel("Picking channel").selectOption("shopify");
  await expect(page.getByTestId("history-order-1")).toBeVisible();
  const scoped = new URL(state.requests.filter(path => path.startsWith("/api/picking/history?")).at(-1)!, "http://test").searchParams;
  expect(scoped.get("provider")).toBe("shopify");
  expect(scoped.get("offset")).toBe("0");
  await next();
  await expect(page.getByTestId("history-order-51")).toBeVisible();
  state.total = 1;
  await page.getByRole("button", { name: "Refresh history" }).click();
  await expect(page.getByTestId("history-order-1")).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Picking history pages" })).toHaveCount(0);
  expect(state.errors).toEqual([]);
});

test("browsing picking history pauses the active queue poll and resumes it on return", async ({ page }) => {
  await page.clock.install();
  const state = await setup(page, "picking");
  await expect.poll(() => state.requests.filter(path => path === "/api/picking/queue").length).toBe(1);
  await page.getByTestId("filter-done").click();
  await expect(page.getByTestId("history-order-1")).toBeVisible();
  const queueReads = state.requests.filter(path => path === "/api/picking/queue").length;
  await page.clock.fastForward(30_000);
  expect(state.requests.filter(path => path === "/api/picking/queue")).toHaveLength(queueReads);
  expect(state.requests.filter(path => path.startsWith("/api/picking/history?"))).toHaveLength(1);
  await page.getByTestId("filter-done").click();
  await expect.poll(() => state.requests.filter(path => path === "/api/picking/queue").length).toBeGreaterThan(queueReads);
  expect(state.errors).toEqual([]);
});


test("Orders requires a reviewed hold and release while preserving priority", async ({ page }) => {
  const item = { id: 202, sku: "BLUE-P1", name: "Blue pack", quantity: 2, pickedQuantity: 0,
    status: "pending", requiresShipping: 1, onHold: false };
  const order = { id: 101, orderNumber: "WMS-HOLD-TEST", customerName: "Test order",
    warehouseStatus: "ready", createdAt: "2026-12-01T00:00:00Z", source: "manual",
    priority: -1, onHold: 0, itemCount: 1, pickedCount: 0, items: [item] };
  const initialVersion = "a".repeat(64);
  const heldVersion = "b".repeat(64);
  const writes: { path: string; body: unknown }[] = [];
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/api/**", async route => {
    const url = new URL(route.request().url());
    if (route.request().method() !== "GET") {
      writes.push({ path: url.pathname, body: route.request().postDataJSON() });
      if (url.pathname === "/api/orders/101/hold") order.onHold = 1;
      else if (url.pathname === "/api/orders/101/release-hold") order.onHold = 0;
      else return route.fulfill({ status: 400, json: { error: "Unexpected write" } });
      return route.fulfill({ json: { orderId: order.id, itemId: null, action: order.onHold ? "place" : "release",
        sync: "none", replayed: false } });
    }
    if (url.pathname === "/api/auth/me") return route.fulfill({ json: staffAuthorityFixture({
      user: { id: "tester", username: "tester", role: "admin" },
      permissions: ["orders:view", "orders:hold", "orders:resolve_exception", "orders:priority"], systemRoles: ["admin"],
    }) });
    if (url.pathname === "/api/orders/101/holds") {
      const identity = { orderId: order.id, orderNumber: order.orderNumber };
      return route.fulfill({ json: {
        ...identity, version: order.onHold ? heldVersion : initialVersion, blocked: null,
        canReview: true, canOverride: true, wholeHeld: order.onHold === 1,
        items: [{ id: item.id, sku: item.sku, quantity: item.quantity, eligible: true }],
        holds: order.onHold ? [{
          ...identity, itemId: null, sku: null, kind: "manual", reason: "Address issue",
          owner: "service", placedBy: "Tester", placedAt: "2026-12-01T00:00:00Z",
          reviewAt: "2026-12-01T02:00:00Z", overdue: false, note: null, lastDecision: null, sync: "none",
        }] : [],
      } });
    }
    if (url.pathname === "/api/wms/orders/101") return route.fulfill({ json: order });
    if (url.pathname === "/api/wms/orders") {
      const bucket = url.searchParams.get("bucket");
      const show = bucket === "all" || (bucket === "issues" ? order.onHold === 1 : bucket === "needs_pick" && order.onHold === 0);
      return route.fulfill({ json: { orders: show ? [order] : [], total: show ? 1 : 0, offset: 0, limit: 100,
        buckets: { needsPick: 1 - order.onHold, picked: 0, issues: order.onHold, shipped: 0, cancelled: 0, all: 1 } } });
    }
    return route.fulfill({ json: [] });
  });
  await page.route("**/__bounded-page-loading**", route => route.fulfill({
    contentType: "text/html",
    body: `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1">
      <script type="module">import RefreshRuntime from '/@react-refresh'; RefreshRuntime.injectIntoGlobalHook(window); window.$RefreshReg$=()=>{}; window.$RefreshSig$=()=>type=>type; window.__vite_plugin_react_preamble_installed__=true;</script>
      </head><body><main id="root"></main><script type="module" src="/@fs/${resolve("test/browser/fixtures/bounded-page-loading-harness.tsx").replaceAll("\\", "/")}"></script></body></html>`,
  }));
  await page.goto("/__bounded-page-loading?mode=wms");
  await expect(page.getByTestId("card-order-101")).toBeVisible();
  await expect(page.getByText("HELD", { exact: true })).toHaveCount(0);
  await expect(page.getByText("ON HOLD", { exact: true })).toHaveCount(0);
  await page.getByTestId("card-order-101").click();
  const report = page.getByRole("button", { name: "Report a problem", exact: true });
  const review = page.getByRole("button", { name: "Review holds", exact: true });
  await report.click();
  await page.getByLabel("What needs to stop?").click();
  await page.getByRole("option", { name: /Entire order/ }).click();
  const hold = page.getByRole("button", { name: "Hold all 2 units" });
  await expect(hold).toBeDisabled();
  await page.getByLabel("Reason", { exact: true }).click();
  await page.getByRole("option", { name: "Address issue" }).click();
  await expect(page.getByText("BLUE-P1 × 2 · Line 202", { exact: true })).toBeVisible();
  expect(writes).toEqual([]);
  await hold.click();
  await expect(review).toBeVisible();
  await expect(page.getByText("ON HOLD", { exact: true })).toBeVisible();
  await expect(page.getByText("Score: -1", { exact: true })).toBeVisible();
  await review.click();
  await page.getByLabel("Which hold needs review?").click();
  await page.getByRole("option", { name: /Entire order.*Address issue/ }).click();
  await page.getByLabel("Decision", { exact: true }).click();
  await page.getByRole("option", { name: "Release selected hold" }).click();
  const release = page.getByRole("button", { name: "Release order hold" });
  await expect(release).toBeDisabled();
  await page.getByLabel("Resolution or next step").fill("Address verified");
  expect(writes).toHaveLength(1);
  await release.click();
  await expect(report).toBeVisible();
  await expect(page.getByText("ON HOLD", { exact: true })).toHaveCount(0);
  expect(writes).toEqual([
    { path: "/api/orders/101/hold", body: { commandId: expect.any(String), version: initialVersion, reason: "address" } },
    { path: "/api/orders/101/release-hold", body: {
      commandId: expect.any(String), version: heldVersion, action: "release", note: "Address verified",
    } },
  ]);
  expect(order.priority).toBe(-1);
  expect(errors).toEqual([]);
});
