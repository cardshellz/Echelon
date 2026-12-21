import { expect, test, type Page } from "@playwright/test";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const origin = "http://127.0.0.1";
const timestamp = "2026-09-16T10:00:00.000Z";
const order = {
  intakeId: 17, externalOrderNumber: "ORDER-17", platform: "ebay", status: "accepted", receivedAt: timestamp,
};
// Both lines can satisfy one unit. Distinct quantities verify which one the picker selected.
const lines = [2, 3].map((quantity, lineIndex) => ({
  lineIndex, productVariantId: 83, title: "Sample sleeves", quantity, unitRetailPriceCents: 500,
}));
const replayedReturn = {
  rmaId: 11, rmaNumber: "RMA-11", intakeId: order.intakeId, platform: order.platform,
  vendorId: 2, vendorName: null, vendorEmail: null, storeConnectionId: 3, omsOrderId: 44,
  status: "requested", reasonCode: null, faultCategory: null, returnWindowDays: 30,
  returnTrackingNumber: null, labelSource: null, vendorNotes: null, policyVersionId: 4,
  requestedAt: timestamp, updatedAt: timestamp, receivedAt: null, inspectedAt: null, creditedAt: null,
  itemCount: 1, totalQuantity: 1, inspections: [], walletLedger: [],
  items: [{
    rmaItemId: 12, rmaId: 11, orderLineIndex: 1, productVariantId: 83, quantity: 1,
    source: "order", status: "requested", createdAt: timestamp, externalLineItemId: null,
    manualDescription: null, exceptionReason: null, requestedCreditCents: null, finalCreditCents: null, feeCents: null,
  }],
};
const reads = new Map<string, unknown>([
  ["/api/dropship/auth/me", {
    principal: {
      authIdentityId: 1, memberId: "member-1", cardShellzEmail: "vendor@example.invalid",
      hasPasskey: false, authMethod: "password", entitlementStatus: "active", authenticatedAt: timestamp,
    },
    sensitiveProofs: {},
  }],
  ["/api/dropship/onboarding/state", { vendor: { status: "active" } }],
  ["/api/dropship/returns?page=1&limit=50", {
    items: [{
      rmaId: 10, intakeId: order.intakeId, rmaNumber: "PRIOR-PARTIAL", status: "requested",
      itemCount: 1, totalQuantity: 1, updatedAt: timestamp,
    }],
    total: 1, page: 1, limit: 50,
  }],
  ["/api/dropship/orders?statuses=accepted&page=1&limit=50", { items: [order], total: 1, page: 1, limit: 50 }],
  ["/api/dropship/orders/17", { order: { ...order, lines } }],
  ["/api/dropship/returns/11", { rma: replayedReturn }],
]);

async function selectSecondLine(page: Page, retry: "reject" | "replay") {
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL("../../../client/src/ops-main.tsx", import.meta.url))],
    bundle: true, write: false, jsx: "automatic", loader: { ".css": "empty" },
    define: { "import.meta.env": "{}", "process.env.NODE_ENV": JSON.stringify("production") },
  });
  const submissions: unknown[] = [];
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.clock.setFixedTime(new Date(timestamp));
  await page.context().route("**/*", async route => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname + url.search;
    if (url.origin === origin && request.method() === "GET") {
      if (path === "/dropship-portal/returns") {
        return route.fulfill({
          contentType: "text/html",
          body: '<!doctype html><div id="root"></div><script src="/ops.js"></script>',
        });
      }
      if (path === "/ops.js") return route.fulfill({ contentType: "text/javascript", body: bundle.outputFiles[0].text });
      if (reads.has(path)) return route.fulfill({ json: reads.get(path) });
    }
    if (url.origin === origin && request.method() === "POST" && path === "/api/dropship/returns") {
      submissions.push(request.postDataJSON());
      // Simulate a lost response without claiming anything was persisted.
      if (submissions.length === 1) return route.abort("connectionreset");
      if (retry === "replay") {
        return route.fulfill({ status: 200, json: { rma: replayedReturn, idempotentReplay: true } });
      }
      return route.fulfill({
        status: 400, json: { error: { code: "DROPSHIP_RETURN_CREATE_INVALID_INPUT", message: "Invalid quantity" } },
      });
    }
    errors.push(request.method() + " " + path);
    return route.abort();
  });

  await page.goto(origin + "/dropship-portal/returns");
  await expect(page.getByText("PRIOR-PARTIAL")).toBeVisible();
  await page.getByRole("button", { name: "Start a return" }).click();
  await page.locator("#portal-rma-order").click();
  await page.getByRole("option", { name: /ORDER-17/ }).click();
  await page.locator('[id^="portal-rma-line-"]').click();
  const choices = page.getByRole("option", { name: /Sample sleeves/ });
  await expect(choices).toHaveCount(2);
  await choices.nth(1).click();
  const sheet = page.getByRole("dialog");
  const quantity = sheet.getByLabel("Qty");
  await expect(quantity).toHaveValue("3");
  await quantity.fill("1");
  const submit = sheet.getByRole("button", { name: "Submit return" });
  return { choices, errors, quantity, sheet, submissions, submit };
}

test("U07 | an unchanged return retry preserves the second matching line and request key", async ({ page }) => {
  const { choices, errors, quantity, sheet, submissions, submit } = await selectSecondLine(page, "reject");
  for (const attempt of [1, 2]) {
    await submit.click();
    await expect.poll(() => submissions.length).toBe(attempt);
    await expect(submit).toBeEnabled();
    if (attempt === 1) {
      await expect(sheet.getByRole("alert")).toContainText("couldn't confirm");
      await expect(quantity).toBeDisabled();
    }
  }

  expect(errors).toEqual([]);
  for (const submission of submissions) {
    expect(submission).toMatchObject({ intakeId: order.intakeId, idempotencyKey: expect.any(String) });
    expect.soft(submission, "Only the selected second line may be returned").toMatchObject({
      items: [{ orderLineIndex: 1, productVariantId: 83, quantity: 1 }],
    });
  }
  expect.soft(submissions[1], "Unchanged retry must reuse the original key and payload").toEqual(submissions[0]);
  await expect.soft(sheet.getByRole("alert"), "Show validation feedback in the open sheet").toBeVisible();
  await expect(sheet.getByRole("alert")).toContainText("Check the order and quantities");
  await expect(quantity).toBeEnabled();
  await expect(quantity).toHaveValue("1");

  // Switching to the other occurrence changes only the exact line.
  await page.locator('[id^="portal-rma-line-"]').click();
  await choices.nth(0).click();
  await quantity.fill("1");
  await submit.click();
  await expect.poll(() => submissions.length).toBe(3);
  await expect(submit).toBeEnabled();
  expect(submissions[2]).toMatchObject({
    items: [{ orderLineIndex: 0, productVariantId: 83, quantity: 1 }],
    idempotencyKey: expect.any(String),
  });
  expect(submissions[2]).not.toHaveProperty("idempotencyKey", (submissions[0] as { idempotencyKey: string }).idempotencyKey);
  await quantity.fill("01");
  await submit.click();
  await expect.poll(() => submissions.length).toBe(4);
  await expect(submit).toBeEnabled();
  expect(submissions[3]).toEqual(submissions[2]);
  expect(errors).toEqual([]);
});

test("U07 | reopening an unconfirmed draft replays the same request and shows the returned order line", async ({ page }) => {
  const { errors, quantity, sheet, submissions, submit } = await selectSecondLine(page, "replay");
  await submit.click();
  await expect(sheet.getByRole("alert")).toContainText("couldn't confirm");
  await sheet.getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("button", { name: "Start a return" }).click();
  await expect(quantity).toHaveValue("1");
  await expect(quantity).toBeDisabled();
  await submit.click();
  await expect(sheet.getByRole("heading", { name: "RMA-11" })).toBeVisible();
  await expect(sheet.getByText("Order line 2")).toBeVisible();
  expect(submissions).toHaveLength(2);
  expect(submissions[1]).toEqual(submissions[0]);
  expect(errors).toEqual([]);
});
