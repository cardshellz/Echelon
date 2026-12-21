import { expect, test } from "@playwright/test";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { dropshipVendorOrderDetailResponseSchema } from "../../../shared/dropship/vendor-order-detail";
import { vendorRedactedWalletLedgerEntrySchema } from "../../../shared/dropship/vendor-portal-redaction";
import { makeDropshipOrderOpsDetail, ORDER_DETAIL_AMOUNTS } from "../../../server/modules/dropship/__tests__/fixtures/order-ops-detail.fixture";

const origin = "http://127.0.0.1";
const timestamp = "2026-10-03T15:00:00.000Z";
const orderIds = [102, 101];
const amount = ORDER_DETAIL_AMOUNTS.totalDebitCents;
const orders = orderIds.map(intakeId => makeDropshipOrderOpsDetail({ intakeId, externalOrderNumber: `SALE-${intakeId}` }));
const vendor = orders[0].vendor;
const card = {
  fundingMethodId: 10, rail: "stripe_card", status: "active", displayLabel: "Visa ending in 4242",
  isDefault: true, usdcWalletAddress: null, createdAt: timestamp, updatedAt: timestamp,
};

test("U08 | equal debits open the correct order even outside the first page", async ({ page }) => {
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL("../../../client/src/ops-main.tsx", import.meta.url))],
    bundle: true, write: false, jsx: "automatic", loader: { ".css": "empty" },
    define: { "import.meta.env": "{}", "process.env.NODE_ENV": JSON.stringify("production") },
  });
  const errors: string[] = [];
  const opened: number[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.clock.setFixedTime(new Date(timestamp));
  await page.context().route("**/*", async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin === origin && req.method() === "GET") {
      switch (url.pathname) {
        case "/dropship-portal/wallet":
          return route.fulfill({ contentType: "text/html", body: '<!doctype html><div id="root"></div><script src="/ops.js"></script>' });
        case "/ops.js":
          return route.fulfill({ contentType: "text/javascript", body: bundle.outputFiles[0].text });
        case "/api/dropship/auth/me":
          return route.fulfill({ json: { principal: { authIdentityId: 1, memberId: vendor.memberId, cardShellzEmail: vendor.email,
            hasPasskey: false, authMethod: "password", entitlementStatus: "active", authenticatedAt: timestamp }, sensitiveProofs: {} } });
        case "/api/dropship/onboarding/state":
          return route.fulfill({ json: { vendor } });
        case "/api/dropship/wallet":
          return route.fulfill({ json: { wallet: {
            account: { walletAccountId: 11, vendorId: vendor.vendorId, availableBalanceCents: 5000, pendingBalanceCents: 0,
              currency: "USD", status: "active", createdAt: timestamp, updatedAt: timestamp },
            autoReload: { autoReloadSettingId: 5, enabled: true, minimumBalanceCents: 25000, maxSingleReloadCents: 50000,
              paymentHoldTimeoutMinutes: 2880, fundingMethodId: 10, backstopFundingMethodId: 10, acknowledgedCardFeeBps: 300,
              acknowledgedAt: timestamp, updatedAt: timestamp },
            fundingMethods: [card], cardFundingFeeBps: 300, usdcBaseDepositAddress: null,
            recentLedger: orders.map((order, index) => vendorRedactedWalletLedgerEntrySchema.parse({
              ledgerEntryId: 502 - index, type: "order_debit", status: "settled", amountCents: -amount, currency: "USD",
              availableBalanceAfterCents: 5000 + amount * index, pendingBalanceAfterCents: 0, createdAt: timestamp, settledAt: timestamp,
              referenceType: "order_intake", referenceId: String(order.intakeId),
              orderLink: { intakeId: order.intakeId, orderNumber: order.externalOrderNumber },
            })),
          } } });
        case "/api/dropship/orders":
          return route.fulfill({ json: { items: [], total: 0, page: 1, limit: 50, summary: [] } });
        case "/api/dropship/orders/payment-hold-summary":
          return route.fulfill({ json: { summary: { heldCount: 0, earliestExpiresAt: null, availableBalanceCents: 5000,
            shortfallCents: 0, totalDebitCents: 0, currency: "USD" } } });
      }
      const order = orders.find(item => url.pathname === "/api/dropship/orders/" + item.intakeId);
      if (order) {
        opened.push(order.intakeId);
        return route.fulfill({ json: dropshipVendorOrderDetailResponseSchema.parse({ order }) });
      }
    }
    errors.push(req.method() + " " + url.pathname);
    return route.abort();
  });
  await page.goto(origin + "/dropship-portal/wallet");
  const activity = page.getByTestId("wallet-activity");
  await expect(activity.getByRole("link")).toHaveCount(2);
  for (const id of orderIds) {
    await expect(activity.getByRole("link", { name: "Order SALE-" + id }))
      .toHaveAttribute("href", "/dropship-portal/orders?intakeId=" + id);
  }
  await activity.getByRole("link", { name: "Order SALE-101" }).click();
  await expect(page.getByRole("dialog")).toContainText("SALE-101");
  expect(opened).toEqual([101]);
  expect(errors).toEqual([]);
});
