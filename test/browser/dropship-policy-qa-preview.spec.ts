import { test, expect } from "@playwright/test";
import { resolve } from "node:path";

const vendors = "/api/dropship/admin/vendors";
const harness = resolve("test/browser/fixtures/dropship-qa-preview-harness.tsx").replaceAll("\\", "/");

function partner(vendorId: number, isQaTestAccount: boolean) {
  return {
    vendorId, memberId: vendorId, isQaTestAccount, status: "active", entitlementStatus: "active",
    refundableCashBalanceCents: 1200, rewardsBalanceCents: 50, pendingBalanceCents: 400,
    activeListingCount: 2, connectedStoreCount: 1, totalStoreCount: 1, selectedVariantCount: 2,
    inFlightOrderCount: 1, openRmaCount: 1, autoReloadEnabled: false,
  };
}

test("QA preview stays read-only, rejects stale or unsafe data and retries only on request", async ({ page }) => {
  const unexpected: string[] = [];
  const errors: string[] = [];
  const reads: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const first = {
    vendorId: 1, canReset: false,
    blockers: [{ code: "ORDERS", count: 1, message: "First partner has an order." }],
  };
  const second = {
    vendorId: 2, canReset: false,
    blockers: [{ code: "RETURNS", count: 2, message: "Check outstanding returns." }],
  };
  const responses = [
    { status: 200, json: first },
    { status: 200, json: { ...second, canReset: true } },
    { status: 403, json: {} },
    { status: 200, json: second },
  ];
  await page.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== "http://127.0.0.1:5187") return route.abort();
    if (url.pathname === "/dropship") {
      return route.fulfill({ contentType: "text/html", body: `<!doctype html><html><head>
        <meta name="viewport" content="width=device-width,initial-scale=1">
        <script type="module">import RefreshRuntime from '/@react-refresh'; RefreshRuntime.injectIntoGlobalHook(window); window.$RefreshReg$=()=>{}; window.$RefreshSig$=()=>type=>type; window.__vite_plugin_react_preamble_installed__=true;</script>
        </head><body><div id="root"></div><script type="module" src="/@fs/${harness}"></script></body></html>` });
    }
    if (!url.pathname.startsWith("/api/")) return route.continue();
    if (request.method() === "GET") {
      if (url.pathname === vendors) {
        return route.fulfill({ json: {
          items: [partner(1, true), partner(2, true), partner(3, false)], total: 3,
        } });
      }
      if (url.pathname === vendors + "/1/reset-test-preview") {
        reads.push("first");
        return route.fulfill({ json: first });
      }
      if (url.pathname === vendors + "/2/reset-test-preview" && responses.length) {
        reads.push("second");
        return route.fulfill(responses.shift()!);
      }
    }
    unexpected.push(request.method() + " " + url.pathname);
    return route.abort();
  });
  await page.goto("/dropship");
  await page.getByTestId("vendor-qa-preview-1").click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("First partner has an order.");
  await expect(dialog.locator("input, [role=checkbox]")).toHaveCount(0);
  await dialog.getByRole("button", { name: "Done" }).click();
  await expect(page.getByTestId("vendor-qa-preview-3")).toHaveCount(0);
  await page.getByTestId("vendor-qa-preview-2").click();
  for (const expectedReads of [2, 3, 4]) {
    await expect(dialog.getByRole("alert")).toContainText("Could not verify");
    await expect(dialog).not.toContainText("First partner");
    await expect(dialog).not.toContainText("Check outstanding returns.");
    expect(reads).toHaveLength(expectedReads);
    await dialog.getByRole("button", { name: "Try again" }).click();
  }
  await expect(dialog).toContainText("2 · Check outstanding returns.");
  await dialog.getByRole("button", { name: "Done" }).click();
  await expect(page.getByText(/reset test|wipe wallet/i)).toHaveCount(0);
  expect(reads).toEqual(["first", "second", "second", "second", "second"]);
  expect(unexpected).toEqual([]);
  expect(errors).toEqual([]);
});
