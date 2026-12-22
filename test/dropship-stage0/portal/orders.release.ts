import { expect, test, type Page } from "@playwright/test";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import type { DropshipOnboardingState } from "../../../client/src/lib/dropship-ops-surface";

const origin = "http://127.0.0.1";
const start = "2026-09-16T10:00:00.000Z";
const firstDeadline = "2026-09-17T13:30:00.000Z";
const secondDeadline = "2026-09-18T02:00:00.000Z";
const vendor = {
  vendorId: 1, memberId: "m-1", businessName: "Vendor", email: "vendor@example.invalid",
  status: "active", entitlementStatus: "active", standingReason: null,
};

function heldOrder(intakeId: number, expiresAt: string) {
  return {
    intakeId, vendor, platform: "ebay", externalOrderId: `EXT-${intakeId}`, externalOrderNumber: `10-0${intakeId}`,
    status: "payment_hold", paymentHoldExpiresAt: expiresAt,
    paymentHold: { totalDebitCents: 9_500, currency: "USD", expiresAt },
    rejectionReason: null, cancellationStatus: null, omsOrderId: null,
    receivedAt: start, acceptedAt: null, updatedAt: start, lineCount: 1, totalQuantity: 1,
    shipTo: { name: "Buyer", city: "Austin", region: "TX", postalCode: "78701", country: "US" },
    storeConnection: {
      storeConnectionId: 22, platform: "ebay", status: "connected", setupStatus: "ready",
      launchReady: true, externalDisplayName: "Vendor eBay", shopDomain: null,
    },
  };
}

const action = "high_risk_order_acceptance";
const emailProof = { method: "email_mfa", verifiedAt: start, expiresAt: "2026-09-16T10:30:00.000Z" };

async function openOrders(page: Page, options: { dashboard?: boolean; verified?: boolean; passkey?: boolean } = {}) {
  // The existing harness mounts the production page behind its real auth provider.
  // CSS is excluded, so these checks cover interaction and text, not visual layout.
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL("../../../test/browser/fixtures/dropship-orders-harness.tsx", import.meta.url))],
    bundle: true, write: false, jsx: "automatic", loader: { ".css": "empty" },
    define: { "import.meta.env": "{}", "process.env.NODE_ENV": JSON.stringify("production") },
  });
  const reads = { orders: 0, summary: 0 };
  const errors: string[] = [];
  const challenges: unknown[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.clock.install({ time: new Date(start) });
  await page.context().route("**/*", async route => {
    const request = route.request();
    const url = new URL(request.url());
    const key = request.method() + " " + url.pathname;
    if (url.origin === origin) {
      switch (key) {
        case "GET /dashboard":
        case "GET /orders":
          return route.fulfill({
            contentType: "text/html",
            body: '<!doctype html><div id="root"></div><script src="/orders.js"></script>',
          });
        case "GET /orders.js":
          return route.fulfill({ contentType: "text/javascript", body: bundle.outputFiles[0].text });
        case "GET /api/dropship/auth/me":
          return route.fulfill({ json: { principal: {
            authIdentityId: 1, memberId: vendor.memberId, cardShellzEmail: vendor.email, hasPasskey: options.passkey ?? false,
            authMethod: "password", entitlementStatus: "active", authenticatedAt: start,
          }, sensitiveProofs: options.verified ? { [action]: emailProof } : {} } });
        case "GET /api/dropship/onboarding/state":
          return route.fulfill({ json: {
            vendor, entitlement: { status: "active" }, steps: [], catalog: { adminCatalogAvailable: false },
            storeConnections: {
              activeCount: 0, connectedCount: 0, launchReadyConnectedCount: 0,
              credentialAttentionCount: 0, needsAttentionCount: 0, totalCount: 0,
              includedLimit: 2, canConnectStore: true, enabledPlatforms: ["ebay", "shopify"],
            } satisfies DropshipOnboardingState["storeConnections"],
            wallet: { availableBalanceCents: 4_000, walletReady: true },
          } });
        case "GET /api/dropship/settings":
          if (!options.dashboard) break;
          return route.fulfill({ json: { settings: { vendor, storeConnections: [], wallet: { availableBalanceCents: 4_000 } } } });
        case "GET /api/dropship/wallet":
          if (!options.dashboard) break;
          return route.fulfill({ json: { wallet: { account: { availableBalanceCents: 4_000 }, recentLedger: [] } } });
        case "GET /api/dropship/orders/payment-hold-summary":
          reads.summary++;
          return route.fulfill({ json: { summary: {
            heldCount: 2, totalDebitCents: 19_000, availableBalanceCents: 4_000,
            shortfallCents: 15_000, earliestExpiresAt: firstDeadline, currency: "USD",
          } } });
        case "GET /api/dropship/orders":
          reads.orders++;
          return route.fulfill({ json: {
            items: [heldOrder(1, firstDeadline), heldOrder(2, secondDeadline)],
            total: 2, page: 1, limit: 50, statuses: [], summary: [],
          } });
        case "POST /api/dropship/auth/sensitive-actions/challenge/start":
          challenges.push(request.postDataJSON().action);
          return route.fulfill({ status: 202, json: {
            method: "email_mfa", challengeId: challenges.length,
            expiresAt: challenges.length === 1 ? "2026-09-16T10:10:00.000Z" : "2026-09-16T10:20:00.000Z",
          } });
      }
    }
    errors.push("Unexpected request " + key);
    return route.abort();
  });
  await page.goto(origin + (options.dashboard ? "/dashboard" : "/orders"));
  await expect(page.getByTestId(options.dashboard ? "recent-order-hold-detail" : "order-hold-detail")).toHaveCount(2);
  expect(errors).toEqual([]);
  return { challenges, errors, reads };
}

test("U04 | a seller can enter the verification code without closing the rejection dialog", async ({ page }) => {
  const { challenges, errors } = await openOrders(page);
  await page.getByRole("button", { name: "Reject", exact: true }).first().click();
  const dialog = page.getByRole("dialog");
  const reason = dialog.getByLabel("Reason");
  await reason.fill("Inventory unavailable");
  const submit = dialog.getByRole("button", { name: "Reject order" });
  await submit.click();
  await expect(page.locator('input[maxlength="6"]')).toHaveCount(1);
  expect(challenges).toEqual(["high_risk_order_acceptance"]);
  expect(errors).toEqual([]);
  const code = dialog.locator('input[maxlength="6"]');
  await expect(code).toBeVisible();
  await code.click();
  await page.keyboard.type("123456");
  await expect(submit).toBeEnabled();
  await expect(reason).toHaveValue("Inventory unavailable");
  expect(challenges).toHaveLength(1);
  expect(errors).toEqual([]);
});

const reason = "Inventory unavailable";

async function openRejection(page: Page, index = 0) {
  await page.getByRole("button", { name: "Reject", exact: true }).nth(index).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Reason").fill(reason);
  return {
    dialog,
    submit: dialog.getByRole("button", { name: "Reject order" }),
    code: dialog.getByLabel("Verification code"),
  };
}

async function stubRejection(page: Page, failFirst = false) {
  const writes: { reason: string; idempotencyKey: string }[] = [];
  await page.route(origin + "/api/dropship/orders/1/reject", async route => {
    const request = route.request();
    expect(request.method()).toBe("POST");
    writes.push(request.postDataJSON());
    if (failFirst && writes.length === 1) return route.fulfill({ status: 503, json: {} });
    return route.fulfill({ status: 201, json: { result: {
      intakeId: 1, vendorId: 1, storeConnectionId: 22, externalOrderId: "EXT-1", externalOrderNumber: "10-01",
      rejectionReason: reason, previousStatus: "payment_hold", status: "rejected",
      cancellationStatus: "order_intake_rejected", rejectedAt: start, idempotentReplay: false,
    } } });
  });
  return writes;
}

test.describe("touch", () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 800 } });
  test("U04 | an expired code can be resent and verified once for the selected order", async ({ page }) => {
    const { challenges, errors } = await openOrders(page);
    const writes = await stubRejection(page);
    const attempts: string[] = [];
    await page.route(origin + "/api/dropship/auth/sensitive-actions/challenge/verify", async route => {
      const body = route.request().postDataJSON();
      expect(body.action).toBe(action);
      attempts.push(body.verificationCode);
      if (body.verificationCode !== "123456") {
        return route.fulfill({ status: 400, json: { error: { code: "DROPSHIP_INVALID_EMAIL_CHALLENGE" } } });
      }
      return route.fulfill({ json: { action, ...emailProof } });
    });
    const { dialog, code, submit } = await openRejection(page);
    await submit.tap();
    await code.tap();
    await page.keyboard.type("111111");
    await page.clock.fastForward("11:00");
    await expect(dialog).toContainText("That code expired");
    await expect(submit).toBeDisabled();
    await dialog.getByRole("button", { name: "Resend code" }).tap();
    await expect(code).toHaveValue("");
    await code.fill("222222");
    await submit.tap();
    await expect(dialog.getByRole("alert")).toContainText("That code isn't right");
    await expect(dialog.getByLabel("Reason")).toHaveValue(reason);
    await code.fill("123456");
    await submit.evaluate(button => {
      if (!(button instanceof HTMLButtonElement)) throw new Error("Expected rejection button");
      button.click();
      button.click();
    });
    await expect(dialog).toBeHidden();
    await expect(page.getByText("Order rejected. Cancellation requested on eBay.")).toBeVisible();
    expect(challenges).toEqual([action, action]);
    expect(attempts).toEqual(["222222", "123456"]);
    expect(writes).toEqual([{ reason, idempotencyKey: expect.stringMatching(/^order-reject:1:/) }]);
    expect(errors).toEqual([]);
  });
});

test("U04 | cancelling discards the reason and code before another order opens", async ({ page }) => {
  const { challenges, errors } = await openOrders(page);
  const { dialog, code, submit } = await openRejection(page);
  await submit.click();
  await code.fill("123456");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(page.locator('input[maxlength="6"]')).toHaveCount(0);
  await page.getByRole("button", { name: "Reject", exact: true }).nth(1).click();
  await expect(dialog).toContainText("10-02");
  await expect(dialog.getByLabel("Reason")).toHaveValue("");
  await expect(submit).toBeDisabled();
  await dialog.getByLabel("Reason").fill(reason);
  await submit.click();
  await expect(code).toHaveValue("");
  expect(challenges).toEqual([action, action]);
  expect(errors).toEqual([]);
});

test("U04 | an already verified seller retries an uncertain write with the same key", async ({ page }) => {
  const { challenges, errors } = await openOrders(page, { verified: true });
  const writes = await stubRejection(page, true);
  const { dialog, submit } = await openRejection(page);
  await submit.press("Enter");
  await expect(dialog.getByRole("alert")).toBeVisible();
  await expect(dialog.getByLabel("Reason")).toHaveValue(reason);
  await submit.press("Enter");
  await expect(dialog).toBeHidden();
  expect(writes).toHaveLength(2);
  expect(writes[0]).toEqual(writes[1]);
  expect(challenges).toEqual([]);
  expect(errors).toEqual([]);
});

test("U04 | a refreshed order that is no longer rejectable cannot be submitted", async ({ page }) => {
  const { errors } = await openOrders(page, { verified: true });
  const { dialog, submit } = await openRejection(page);
  await page.route(origin + "/api/dropship/orders?**", route => route.fulfill({ json: {
    items: [{ ...heldOrder(1, firstDeadline), status: "cancelled", cancellationStatus: "marketplace_cancellation_retrying" }],
    total: 1, page: 1, limit: 50, statuses: [], summary: [],
  } }));
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.locator("tbody")).toContainText("Retrying cancellation on eBay");
  await expect(page.locator("tbody")).not.toContainText("Cancelled");
  await submit.click();
  await expect(dialog.getByRole("alert")).toBeVisible();
  expect(errors).toEqual([]);
});

test("U06 | Dashboard catches up after a hidden tab resumes, then refreshes on focus", async ({ page }) => {
  const { reads, errors } = await openOrders(page, { dashboard: true });
  const panel = page.getByTestId("dashboard-payment-hold-panel");
  const row = page.getByTestId("recent-order-hold-detail").first();
  await expect(panel.locator("time")).toHaveAttribute("datetime", firstDeadline);
  await expect(row).toContainText("cancels in 1d 3h");
  const before = { ...reads };
  const setHidden = (hidden: boolean) => page.evaluate(value => {
    Object.defineProperty(document, "hidden", { configurable: true, value });
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);
  await setHidden(true);
  await page.clock.fastForward("29:00:00");
  expect(reads).toEqual(before);
  await setHidden(false);
  await expect(row).toContainText("past due");
  await expect(panel).toContainText("past its deadline");
  await expect.poll(() => reads.orders).toBe(before.orders + 1);
  await expect.poll(() => reads.summary).toBe(before.summary + 1);
  await page.clock.fastForward("01:00");
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect.poll(() => reads.orders).toBe(before.orders + 2);
  await expect.poll(() => reads.summary).toBe(before.summary + 2);
  expect(errors).toEqual([]);
});

test("U06 | the hold row and banner show an expired deadline after 29 hours", async ({ page }) => {
  const { errors, reads } = await openOrders(page);
  const row = page.getByTestId("order-hold-detail").first();
  const banner = page.getByTestId("orders-payment-hold-detail");
  await expect(row).toContainText("cancels in 1d 3h");
  await expect(banner).toContainText("cancelled in 1d 3h");
  const before = { ...reads };
  await page.clock.fastForward("29:00:00");
  await page.getByPlaceholder("Search orders").fill("10");
  expect(await page.evaluate(() => Date.now())).toBeGreaterThan(Date.parse(firstDeadline));
  expect(errors).toEqual([]);
  await expect.soft(row).toContainText("past due");
  await expect.soft(banner).toContainText("past its deadline");
  await expect.poll(() => reads.orders).toBe(before.orders + 1);
  await expect.poll(() => reads.summary).toBe(before.summary + 1);
  expect(errors).toEqual([]);
});

test("U04 | passkey verification proceeds directly to one rejection", async ({ page }) => {
  // The browser API and server are both synthetic. No OS authenticator is invoked.
  await page.addInitScript(() => {
    Object.defineProperty(navigator.credentials, "get", { value: async () => ({
      id: "local", rawId: new ArrayBuffer(1), type: "public-key", getClientExtensionResults: () => ({}),
      response: { authenticatorData: new ArrayBuffer(1), clientDataJSON: new ArrayBuffer(1), signature: new ArrayBuffer(1) },
    }) });
  });
  const { errors, challenges } = await openOrders(page, { passkey: true });
  const writes = await stubRejection(page);
  const passkeys: string[] = [];
  await page.route(origin + "/api/dropship/auth/sensitive-actions/passkey/start", route => {
    passkeys.push(route.request().postDataJSON().action);
    return route.fulfill({ json: { options: { challenge: "YWJj" } } });
  });
  await page.route(origin + "/api/dropship/auth/sensitive-actions/passkey/verify", route => {
    expect(route.request().postDataJSON().response.id).toBe("local");
    return route.fulfill({ json: { action, ...emailProof, method: "passkey" } });
  });
  const { dialog, submit } = await openRejection(page);
  await submit.click();
  await expect(dialog).toBeHidden();
  expect(writes).toHaveLength(1);
  expect(passkeys).toEqual([action]);
  expect(challenges).toEqual([]);
  expect(errors).toEqual([]);
});
