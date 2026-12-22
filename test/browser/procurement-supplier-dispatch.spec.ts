import { purchaseEntryFixture, purchasingAuthFixture } from "./procurement-purchase-order-entry-fixtures";
import { staffAuthorityFixture } from "./fixtures/staff-authority.fixture";
import { expect, test, type Page } from "@playwright/test";
import { installFixtures, po } from "./procurement-fixtures";

const REVIEWED_AT = "2026-10-18T12:00:00.000Z";
const SAVED_AT = "2026-10-18T12:01:00.000Z";
const version = "a".repeat(64);
const revision = "b".repeat(64);
function review(id: number) {
  return { purchaseOrderId: id, reviewVersion: version, intent: "initial", entries: [], blocked: null, canSkipSending: true,
    document: { id: 21, sourceRevision: revision, revisionNumber: 1, approvedBy: "buyer",
      html: "<html><body>Approved supplier copy " + id + "</body></html>" } };
}
const queued = { id: 72, channel: "email", state: "queued", documentId: 21, sourceRevision: revision,
  actorId: "buyer", destination: "fictional@example.invalid", intent: "initial", requestedAt: SAVED_AT,
  sentAt: null, deliveredAt: null, reference: null, reason: null };
const result = (purchaseOrderId: number, commandKey: string, kind: string) => ({
  receipt: { id: 12, purchaseOrderId, commandKey, kind, recordedAt: SAVED_AT,
    emailId: kind === "email" ? queued.id : null, documentId: 21 }, replayed: false,
});
type Mode = "sent" | "pending" | "malformed" | "stale" | "delayed" | "prepare" | "prepare_delayed" | "approved_prepare" | "approved_send" | "skip";
async function setup(page: Page, mode: Mode, grant?: "view" | "edit" | "create" | "approver") {
  const authority = grant ? staffAuthorityFixture({
    user: { id: "test-user", username: "test", role: "picker" },
    permissions: grant === "approver" ? ["purchasing:view", "purchasing:edit", "purchasing:approve"] : grant === "view" ? ["purchasing:view"] : ["purchasing:view", `purchasing:${grant}`],
    systemRoles: ["picker"],
  }) : purchasingAuthFixture;
  const failures = await installFixtures(page);
  const purchases = new Map([17, 99].map((id) => [id, { ...po(id), status: mode.startsWith("prepare") ? "draft" : "approved", physicalStatus: "draft", updatedAt: REVIEWED_AT, sentToVendorAt: null as string | null,
    ...(mode === "skip" ? {
      lifecycle: { nextActions: [{ id: "send" }, { id: "skip_sending" }] },
      lines: [{ id: 8, purchaseOrderId: id, lineNumber: 1, lineType: "product", status: "open",
        productName: "Protective sleeves", sku: "SLEEVE", orderQty: 125000, receivedQty: 0,
        unitCostMills: 50, unitCostCents: 1, totalProductCostCents: 62500, packagingCostCents: 0,
        taxCents: 0, discountCents: 0, lineTotalCents: 62500 }],
      subtotalCents: 62500, totalCents: 62500,
    } : {}),
    ...(mode === "approved_send" ? { autoDraftActionPlan: {
      primaryAction: { id: "send", label: "Record external send", detail: "Confirm the supplier dispatch.", severity: "info" },
      checklist: [], context: { lineCount: 0, openExceptionCount: 0, availableLifecycleActionIds: ["send"] },
    } } : {}),
    ...(mode === "approved_prepare" ? { autoDraftActionPlan: {
      primaryAction: { id: "send_to_vendor", label: "Prepare for supplier", detail: "Review the approved supplier document.", severity: "info" },
      checklist: [], context: { lineCount: 0, openExceptionCount: 0, availableLifecycleActionIds: ["send_to_vendor"] },
    } } : {}),
  }]));
  const commands: Array<{ id: number; body: unknown }> = [];
  let release!: () => void;
  const gate = new Promise<void>((done) => { release = done; });
  await page.route("**/api/**", async (route) => {
    const request = route.request(), path = new URL(request.url()).pathname;
    if (path === "/api/auth/me") return route.fulfill({ json: authority });
    if (mode.startsWith("prepare") && path === "/api/settings/procurement") return route.fulfill({ json: { useNewPoEditor: false } });
    const match = /^\/api\/purchase-orders\/(17|99)(\/dispatches|\/send-to-vendor|\/workspace)?$/.exec(path);
    if (path === "/api/purchase-orders/17/document") return route.fulfill({ json: { html: "<html><body>Reviewed supplier PO TEST-PO-17</body></html>" } });
    if (!match) return route.fallback();
    const id = Number(match[1]), purchase = purchases.get(id)!;
    if (request.method() === "GET" && match[2] === "/workspace") return route.fulfill({ json: {
      purchase: { ...purchase, currency: "USD", vendorName: "Test vendor", invoicedTotalCents: 0, paidTotalCents: 0, outstandingCents: 0,
        expectedDeliveryDate: null, confirmedDeliveryDate: null, actualDeliveryDate: null }, shipments: [], receipts: [], invoices: [], edges: [], limitations: [],
    } });
    if (request.method() === "GET" && !match[2]) return route.fulfill({ json: purchase });
    if (request.method() === "GET" && match[2] === "/dispatches") return route.fulfill({ json: review(id) });
    if (request.method() !== "POST" || !["/dispatches", "/send-to-vendor"].includes(match[2])) return route.fallback();
    commands.push({ id, body: request.postData() ? request.postDataJSON() : null });
    if (mode === "delayed" || mode === "prepare_delayed") await gate;
    if (mode === "skip") {
      Object.assign(purchase, { status: "placed", physicalStatus: "placed", updatedAt: SAVED_AT,
        lifecycle: { nextActions: [{ id: "mark_shipped" }, { id: "create_receipt" }] } });
      const saved = result(id, request.headers()["idempotency-key"], "skip_sending");
      return route.fulfill({ json: { ...saved, receipt: { ...saved.receipt, documentId: null } } });
    }
    if (mode.startsWith("prepare")) {
      Object.assign(purchase, { status: "approved", physicalStatus: "draft", updatedAt: SAVED_AT });
      return route.fulfill({ json: purchaseEntryFixture(request, "prepare", id, purchase) });
    }
    if (mode === "malformed") return route.fulfill({ json: { ...purchase, status: "sent", physicalStatus: "sent", sentToVendorAt: null } });
    if (mode === "stale") return route.fulfill({ status: 409, json: {
      error: "The PO changed after it was reviewed. Reload and review the current document before recording supplier dispatch.", details: { code: "PO_DISPATCH_REVIEW_STALE" },
    } });
    if (mode === "pending") return route.fulfill({ status: 409, json: { error: "Review the approval decision before dispatching this document." } });
    Object.assign(purchase, { status: "sent", physicalStatus: "sent", sentToVendorAt: SAVED_AT, updatedAt: SAVED_AT });
    return route.fulfill({ json: result(id, request.headers()["idempotency-key"], "external") });
  });
  await page.goto(mode === "approved_prepare" ? "/purchase-orders/17?tab=lines" : "/purchase-orders/17");
  await expect(page.getByRole("heading", { name: "TEST-PO-17", level: 1, exact: true })).toBeVisible();
  return { failures, commands, release };
}
async function openExternalSend(page: Page) {
  await page.getByRole("button", { name: "More order actions" }).click();
  await page.getByRole("menuitem", { name: "Record external send", exact: true }).click();
}
async function openConfirm(page: Page) {
  await openExternalSend(page);
  const dialog = page.getByRole("dialog", { name: "Record an external supplier send" });
  await expect(dialog).toContainText("TEST-PO-17");
  await expect(dialog).toContainText("does not send an email");
  await expect(dialog.getByRole("button", { name: "Confirm external send" })).toBeDisabled();
  await dialog.getByLabel("Where did you send this copy?").fill("Portal receipt 217");
  return dialog;
}
async function navigate(page: Page, id: number) {
  await page.evaluate((target) => { history.pushState(null, "", `/purchase-orders/${target}`); dispatchEvent(new PopStateEvent("popstate")); }, id);
  await expect(page.getByRole("heading", { name: `TEST-PO-${id}`, level: 1, exact: true })).toBeVisible();
}

for (const grant of ["view", "edit", "create"] as const) {
  test(`external dispatch permission stays independent of email for purchasing:${grant}`, async ({ page }) => {
    const { commands, failures } = await setup(page, "approved_send", grant);
    const external = page.getByRole("menuitem", { name: "Record external send", exact: true });
    const email = page.getByRole("button", { name: "Email PO", exact: true });
    const skip = page.getByRole("button", { name: "Skip sending", exact: true });
    if (grant === "create") await expect(skip).toBeVisible();
    else await expect(skip).toHaveCount(0);
    await page.getByRole("button", { name: "More order actions" }).click();
    await expect(page.getByRole("menu", { name: "Order actions" })).toBeVisible();
    if (grant === "create") await expect(external).toBeVisible();
    else await expect(external).toHaveCount(0);
    await page.keyboard.press("Escape");
    if (grant === "edit") await expect(email).toBeVisible();
    else await expect(email).toHaveCount(0);
    await page.goto("/purchase-orders/17?tab=lines");
    const next = page.getByRole("region", { name: "Auto-draft next action" }).getByRole("button", { name: "Record external send" });
    if (grant === "create") await expect(next).toBeEnabled();
    else await expect(next).toBeDisabled();
    expect(commands).toEqual([]);
    expect(failures).toEqual([]);
  });
}

test("an order in progress can skip sending without a saved copy, email, or evidence", async ({ page }, info) => {
  const { commands, failures } = await setup(page, "skip");
  await page.route("**/api/purchase-orders/17/dispatches", route => route.request().method() === "GET"
    ? route.fulfill({ json: { ...review(17), document: { ...review(17).document, id: null, approvedBy: null } } })
    : route.fallback());
  const order = page.getByTestId("po-stage-order");
  const skip = order.getByRole("button", { name: "Skip sending" });
  await expect(skip).toBeVisible();
  await expect(order.getByRole("button", { name: "Email PO" })).toBeVisible();
  await order.screenshot({ path: info.outputPath("order-actions.png") });
  await skip.click();
  const dialog = page.getByRole("dialog", { name: "Skip sending this PO?" });
  const confirm = dialog.getByRole("button", { name: "Skip sending" });
  await expect(confirm).toBeEnabled();
  await expect(dialog).toContainText("TEST-PO-17");
  await expect(dialog.locator("input, textarea, iframe")).toHaveCount(0);
  await dialog.screenshot({ path: info.outputPath("skip-sending.png") });
  await dialog.getByRole("button", { name: "Cancel" }).click();
  expect(commands).toEqual([]);
  await skip.click();
  await expect(confirm).toBeEnabled();
  await confirm.evaluate((button: HTMLButtonElement) => { button.click(); button.click(); });
  await expect(dialog).toBeHidden();
  await expect(order).toContainText("Complete");
  await expect(skip).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Placed — completed/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /^(Sent|Ack'd) — completed/ })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Mark PO Shipped", exact: true }).first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Receive", exact: true }).first()).toBeVisible();
  expect(commands).toEqual([{ id: 17, body: { kind: "skip_sending", confirmed: true, reviewVersion: version } }]);
  expect(failures).toEqual([]);
});

test("leaving external send discards its reference and a lost skip reply replays the same decision", async ({ page }) => {
  const { failures } = await setup(page, "sent");
  const attempts: { key: string; body: unknown }[] = [];
  await page.route("**/api/purchase-orders/17/dispatches", async route => {
    const request = route.request();
    if (request.method() === "GET") return route.fulfill({ json: review(17) });
    const key = request.headers()["idempotency-key"];
    attempts.push({ key, body: request.postDataJSON() });
    if (attempts.length === 1) return route.fulfill({ status: 502, json: {} });
    return route.fulfill({ json: { ...result(17, key, "skip_sending"), replayed: true } });
  });
  const external = await openConfirm(page);
  await external.getByRole("button", { name: "Skip sending" }).click();
  const dialog = page.getByRole("dialog", { name: "Skip sending this PO?" });
  await expect(dialog.locator("input, iframe")).toHaveCount(0);
  await dialog.getByRole("button", { name: "Skip sending" }).click();
  await expect(dialog.getByRole("alert")).toContainText("could not be verified");
  await expect(dialog.getByRole("button", { name: "Skip sending" })).toHaveCount(0);
  await dialog.getByRole("button", { name: "Retry same request" }).click();
  await expect(dialog).toBeHidden();
  expect(attempts).toHaveLength(2);
  expect(attempts[0].key).toBeTruthy();
  expect(attempts[0].body).toEqual({ kind: "skip_sending", confirmed: true, reviewVersion: version });
  expect(attempts[1]).toEqual(attempts[0]);
  expect(failures).toEqual([]);
});

for (const verified of [true, false]) {
  test(`a failed email ${verified ? "allows" : "blocks"} skipping when the server ${verified ? "confirms" : "cannot confirm"} non-delivery`, async ({ page }) => {
    const { failures, commands } = await setup(page, "skip");
    const entries = [{ ...queued, state: "failed", reason: verified ? "SMTP_REJECTED" : "DOCUMENT_HOLD" }];
    await page.route("**/api/purchase-orders/17/dispatches/history", route => route.fulfill({ json: {
      purchaseOrderId: 17, entries, sendingSkipped: commands.length > 0,
    } }));
    await page.route("**/api/purchase-orders/17/dispatches", route => route.request().method() === "GET"
      ? route.fulfill({ json: { ...review(17), canSkipSending: verified, intent: "resend", entries } })
      : route.fallback());
    await page.reload();
    await expect(page.getByText("Failed", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Skip sending" }).click();
    const dialog = page.getByRole("dialog", { name: "Skip sending this PO?" });
    const confirm = dialog.getByRole("button", { name: "Skip sending" });
    if (verified) {
      await confirm.click();
      await expect(dialog).toBeHidden();
      await expect(page.getByRole("button", { name: /Placed — completed/ })).toBeVisible();
      expect(commands).toEqual([{ id: 17, body: { kind: "skip_sending", confirmed: true, reviewVersion: version } }]);
    } else {
      await expect(dialog).toContainText("Skipping is unavailable");
      await expect(confirm).toHaveCount(0);
      expect(commands).toEqual([]);
    }
    expect(failures).toEqual([]);
  });
}

for (const state of ["queued", "unknown", "ineligible", "blocked"] as const) {
  test(`a new ${state} review blocks skip even after an eligible history read`, async ({ page }) => {
    const { failures, commands } = await setup(page, "sent");
    await page.route("**/api/purchase-orders/17/dispatches", route => route.request().method() === "GET"
      ? route.fulfill({ json: { ...review(17), canSkipSending: state !== "ineligible",
        blocked: state === "blocked" ? "The order terms changed." : null,
        entries: state === "queued" || state === "unknown" ? [{ ...queued, state }] : [] } }) : route.fallback());
    await page.getByRole("button", { name: "Skip sending" }).click();
    const dialog = page.getByRole("dialog", { name: "Skip sending this PO?" });
    await expect(dialog).toContainText(state === "blocked" ? "The order terms changed." : "Skipping is unavailable");
    await expect(dialog.getByRole("button", { name: "Skip sending" })).toHaveCount(0);
    expect(commands).toEqual([]);
    expect(failures).toEqual([]);
  });
}

test("queue acceptance cannot attest external dispatch or turn pending approval into sent", async ({ page }) => {
  const { commands, failures } = await setup(page, "pending");
  await page.route("**/api/purchase-orders/17/dispatches", async route => {
    if (route.request().method() === "GET") return route.fulfill({ json: review(17) });
    expect(route.request().postDataJSON()).toEqual({
      kind: "email", confirmed: true, intent: "initial", documentId: 21, reviewVersion: version, toEmail: queued.destination,
    });
    await page.route("**/api/purchase-orders/17", read => read.fulfill({ json: {
      ...po(17), status: "pending_approval", physicalStatus: "draft", updatedAt: SAVED_AT,
    } }));
    await page.route("**/api/purchase-orders/17/dispatches/history", read => read.fulfill({ json: { purchaseOrderId: 17, entries: [queued] } }));
    await route.fulfill({ status: 202, json: result(17, route.request().headers()["idempotency-key"], "email") });
  });
  await page.getByRole("button", { name: /^Email PO/ }).click();
  await page.getByPlaceholder("vendor@example.com").fill(queued.destination);
  await page.getByRole("button", { name: "Queue Email", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Email PO to Vendor" })).toHaveCount(0);
  expect(commands).toEqual([]);
  await expect(page.getByText("Queued", { exact: true }).first()).toBeVisible();
  await expect(page.getByText(/Pending approval/i).first()).toBeVisible();
  await expect(page.getByText(/emailed & marked sent/i)).toHaveCount(0);
  await page.reload();
  await expect(page.getByText("Queued", { exact: true })).toBeVisible();
  await expect(page.getByText(/Pending approval/i).first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Email PO", exact: true })).toHaveCount(0);
  expect(commands).toEqual([]);
  expect(failures).toEqual([]);
});

test("uncertain supplier acceptance cannot be replayed or converted to dispatch", async ({ page }) => {
  const { commands, failures } = await setup(page, "sent");
  const entries = [{ ...queued, state: "unknown", reason: "SMTP_OUTCOME_UNCERTAIN" }];
  await page.route("**/api/purchase-orders/17/dispatches/history", route => route.fulfill({ json: { purchaseOrderId: 17, entries } }));
  await page.route("**/api/purchase-orders/17/dispatches", route => route.fulfill({ json: {
    ...review(17), blocked: "Verify the earlier provider outcome first.", entries,
  } }));
  await page.reload();
  await expect(page.getByText("Provider outcome uncertain", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Skip sending" })).toHaveCount(0);
  await page.getByRole("button", { name: "Email PO", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Email PO to Vendor" });
  await expect(dialog).toContainText("Provider outcome uncertain");
  await expect(dialog.getByRole("button", { name: "Replay delivery" })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Queue Email" })).toHaveCount(0);
  expect(commands).toEqual([]);
  expect(failures).toEqual([]);
});

for (const intent of ["resend", "amended"] as const) {
  test(`${intent} requires separate confirmation and preserves the previous copy`, async ({ page }) => {
    const { failures } = await setup(page, "sent");
    const entries = [{ ...queued, state: "sent", sentAt: SAVED_AT, documentId: intent === "amended" ? 20 : 21 }];
    const requests: unknown[] = [];
    await page.route("**/api/purchase-orders/17/dispatches/email/72/document", route => route.fulfill({
      json: { revision, hash: version, html: "<html><body>Earlier copy</body></html>" },
    }));
    await page.route("**/api/purchase-orders/17/dispatches", async route => {
      const request = route.request();
      if (request.method() === "GET") return route.fulfill({ json: { ...review(17), intent, entries } });
      requests.push(request.postDataJSON());
      return route.fulfill({ status: 202, json: result(17, request.headers()["idempotency-key"], "email") });
    });
    await page.getByRole("button", { name: /^Email PO/ }).click();
    const dialog = page.getByRole("dialog", { name: "Email PO to Vendor" });
    await dialog.getByRole("button", { name: "View saved copy" }).click();
    await expect(dialog.frameLocator("iframe[title='Saved email #72']").locator("body")).toContainText("Earlier copy");
    await dialog.getByLabel("Supplier email").fill(queued.destination);
    const submit = dialog.getByRole("button", { name: intent === "resend" ? "Queue resend" : "Queue amended order" });
    await expect(submit).toBeDisabled();
    await dialog.getByRole("checkbox").click();
    await submit.click();
    await expect(dialog).toBeHidden();
    expect(requests).toEqual([{ kind: "email", intent, documentId: 21, confirmed: true, toEmail: queued.destination, reviewVersion: version }]);
    expect(failures).toEqual([]);
  });
}

test("after a lost reply the retry submits only the original key and evidence", async ({ page }) => {
  const { failures } = await setup(page, "sent");
  const attempts: { key: string; body: string | null }[] = [];
  await page.route("**/api/purchase-orders/17/dispatches", async route => {
    const request = route.request();
    if (request.method() === "GET") return route.fulfill({ json: review(17) });
    const key = request.headers()["idempotency-key"];
    attempts.push({ key, body: request.postData() });
    if (attempts.length === 1) return route.fulfill({ status: 502, json: {} });
    return route.fulfill({ json: { ...result(17, key, "external"), replayed: true } });
  });
  const dialog = await openConfirm(page);
  await dialog.getByRole("button", { name: "Confirm external send" }).click();
  await expect(dialog.getByRole("alert")).toContainText("could not be verified");
  await expect(dialog.getByRole("button", { name: "Confirm external send" })).toHaveCount(0);
  await dialog.getByRole("button", { name: "Retry same request" }).click();
  await expect(dialog).toBeHidden();
  expect(attempts).toHaveLength(2);
  expect(attempts[0].key).toBeTruthy();
  expect(attempts[1]).toEqual(attempts[0]);
  expect(failures).toEqual([]);
});

test("a requested date needs a separate reviewed revision and recovery keeps the original date and key", async ({ page }) => {
  const { failures, commands } = await setup(page, "sent", "approver");
  const attempts: { key: string; body: unknown }[] = [];
  await page.route("**/api/purchase-orders/17/delivery-schedule", async route => {
    const request = route.request();
    attempts.push({ key: request.headers()["idempotency-key"], body: request.postDataJSON() });
    if (attempts.length === 1) return route.fulfill({ status: 502, json: { error: "Lost reply" } });
    await route.fulfill({ json: { id: 17, updatedAt: SAVED_AT, status: "approved", revisionNumber: 2,
      expectedDeliveryDate: "2099-01-02", confirmedDeliveryDate: null } });
  });
  await page.getByRole("button", { name: "Edit delivery schedule" }).click();
  const dialog = page.getByRole("dialog", { name: "Delivery Schedule" });
  await expect(dialog.getByLabel("Vendor Confirmed Delivery Date")).toBeDisabled();
  await dialog.getByLabel("Requested Delivery Date").fill("2099-01-02");
  const approve = dialog.getByRole("button", { name: "Approve revised date" });
  await expect(approve).toBeDisabled();
  await dialog.getByLabel("Reason for changing the requested date").fill("Supplier changed the window");
  await approve.click();
  await page.getByRole("button", { name: "Retry saved schedule" }).click();
  await expect(page.getByText("Schedule updated", { exact: true })).toBeVisible();
  expect(attempts).toHaveLength(2);
  expect(attempts[0].key).toBeTruthy();
  expect(attempts[0].body).toEqual({ expectedUpdatedAt: REVIEWED_AT, expectedDeliveryDate: "2099-01-02",
    approval: { approveRequestedDate: true, expectedTotalCents: 10000 }, notes: "Supplier changed the window" });
  expect(attempts[1]).toEqual(attempts[0]);
  expect(commands).toEqual([]);
  expect(failures).toEqual([]);
});

test("an editor cannot approve a change to the requested date", async ({ page }) => {
  const { failures, commands } = await setup(page, "sent", "edit");
  await page.getByRole("button", { name: "Edit delivery schedule" }).click();
  const dialog = page.getByRole("dialog", { name: "Delivery Schedule" });
  await expect(dialog.getByLabel("Requested Delivery Date")).toBeDisabled();
  await expect(dialog.getByText("A purchasing approver can change the requested date.")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Save Schedule" })).toBeDisabled();
  expect(commands).toEqual([]);
  expect(failures).toEqual([]);
});

test("external send requires a separate attestation bound to the displayed PO version", async ({ page }) => {
  const { failures, commands } = await setup(page, "sent");
  const dialog = await openConfirm(page);
  expect(commands).toHaveLength(0);
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  expect(commands).toHaveLength(0);
  await openConfirm(page);
  await dialog.getByRole("button", { name: "Confirm external send", exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText("External send recorded", { exact: true })).toBeVisible();
  expect(commands).toEqual([{ id: 17, body: { kind: "external", confirmed: true, intent: "initial",
    documentId: 21, reviewVersion: version, evidenceReference: "Portal receipt 217" } }]);
  expect(failures).toEqual([]);
});

test("renewed approval never reports supplier dispatch as recorded", async ({ page }) => {
  const { failures } = await setup(page, "pending");
  const dialog = await openConfirm(page);
  await dialog.getByRole("button", { name: "Confirm external send", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("Review the approval decision");
  await expect(page.getByText("External send recorded", { exact: true })).toHaveCount(0);
  expect(failures).toEqual([]);
});

for (const mode of ["malformed", "stale"] as const) {
  test(`external send ${mode} result keeps recovery visible and never claims success`, async ({ page }) => {
    const { failures } = await setup(page, mode);
    const dialog = await openConfirm(page);
    await dialog.getByRole("button", { name: "Confirm external send", exact: true }).click();
    await expect(dialog.getByRole("alert")).toContainText(mode === "malformed" ? "could not be verified" : "changed after it was reviewed");
    await expect(page.getByText("External send recorded", { exact: true })).toHaveCount(0);
    expect(failures).toEqual([]);
  });
}

test("navigation clears an unsubmitted send attestation instead of applying it to another PO", async ({ page }) => {
  const { commands, failures } = await setup(page, "sent");
  const dialog = await openConfirm(page);
  await navigate(page, 99);
  await expect(dialog).toBeHidden();
  expect(commands).toEqual([]);
  await openExternalSend(page);
  await expect(dialog).toContainText("TEST-PO-99");
  expect(failures).toEqual([]);
});

test("late external-send response cannot close or announce success on a different PO", async ({ page }) => {
  const { commands, failures, release } = await setup(page, "delayed");
  const dialog = await openConfirm(page);
  await dialog.getByRole("button", { name: "Confirm external send", exact: true }).click();
  await expect.poll(() => commands.length).toBe(1);
  await navigate(page, 99);
  await expect(dialog).toBeHidden();
  await openExternalSend(page);
  const response = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/purchase-orders/17/dispatches");
  release(); await (await response).finished();
  await expect(dialog).toContainText("TEST-PO-99");
  await expect(page.getByText("External send recorded", { exact: true })).toHaveCount(0);
  expect(commands.map((command) => command.id)).toEqual([17]);
  expect(failures).toEqual([]);
});

test("preparing supplier review opens the document without claiming or recording external dispatch", async ({ page }) => {
  const { commands, failures } = await setup(page, "prepare");
  await page.getByRole("button", { name: "Prepare for supplier", exact: true }).first().click();
  await expect(page.getByText("PO ready for supplier review", { exact: true })).toBeVisible();
  await expect(page.getByRole("dialog", { name: "Purchase Order — TEST-PO-17" })).toBeVisible();
  await expect(page.getByText("External send recorded", { exact: true })).toHaveCount(0);
  expect(commands).toEqual([{ id: 17, body: {} }]);
  expect(failures).toEqual([]);
});

test("approved PO preparation action reviews the existing document without recording external dispatch", async ({ page }) => {
  const { commands, failures } = await setup(page, "approved_prepare");
  const nextAction = page.getByRole("region", { name: "Auto-draft next action", exact: true });
  await nextAction.getByRole("button", { name: "Prepare for supplier", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Purchase Order — TEST-PO-17", exact: true })).toBeVisible();
  await expect(page.frameLocator("#po-doc-iframe").getByText("Reviewed supplier PO TEST-PO-17", { exact: true })).toBeVisible();
  await expect(page.getByRole("dialog", { name: "Record an external supplier send", exact: true })).toHaveCount(0);
  await expect(page.getByText("External send recorded", { exact: true })).toHaveCount(0);
  expect(commands).toEqual([]);
  expect(failures).toEqual([]);
});

test("late preparation response cannot open a document on another purchase", async ({ page }) => {
  const { commands, failures, release } = await setup(page, "prepare_delayed");
  await page.getByRole("button", { name: "Prepare for supplier", exact: true }).first().click();
  await expect.poll(() => commands.length).toBe(1);
  await navigate(page, 99);
  const response = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/purchase-orders/17/send-to-vendor");
  release(); await (await response).finished();
  await expect(page.getByRole("dialog", { name: /Purchase Order/ })).toHaveCount(0);
  await expect(page.getByText("PO ready for supplier review", { exact: true })).toHaveCount(0);
  expect(failures).toEqual([]);
});

test("editor Save and Review prepares the saved PO without an automatic send claim", async ({ page }) => {
  const failures = await installFixtures(page);
  let saved = false;
  const requests: Record<string, unknown>[] = [];
  const vendor = { id: 2, code: "TEST", name: "Test vendor", isActive: 1 };
  const draft = { ...po(17), status: "draft", physicalStatus: "draft", updatedAt: REVIEWED_AT, vendor,
    source: "manual", lines: [{ id: 9, purchaseOrderId: 17, lineType: "fee", status: "open", description: "Supplier handling fee",
      orderQty: 1, unitCostMills: 100000, unitCostCents: 1000, totalProductCostCents: 1000, packagingCostCents: 0, parentLineId: null }] };
  await page.route("**/api/**", async (route) => {
    const request = route.request(), path = new URL(request.url()).pathname;
    if (path === "/api/auth/me") return route.fulfill({ json: purchasingAuthFixture });
    if (request.method() === "GET" && path === "/api/vendors") return route.fulfill({ json: [vendor] });
    if (request.method() === "GET" && path === "/api/purchase-orders/17") return route.fulfill({ json: saved ? { ...draft, status: "approved", updatedAt: SAVED_AT } : draft });
    if (request.method() === "PUT" && path === "/api/purchase-orders/17/draft") {
      const body = request.postDataJSON(); requests.push(body); saved = true;
      return route.fulfill({ json: purchaseEntryFixture(request, "save-draft", 17, { po: { ...draft, status: "approved", updatedAt: SAVED_AT }, status: "approved", pdf: null, pending_approval: false, dispatch_recorded: false }) });
    }
    return route.fallback();
  });
  await page.goto("/purchase-orders/17/edit");
  await expect(page.getByRole("button", { name: "Save & Review", exact: true, includeHidden: true })).toHaveCount(2);
  await expect(page.getByRole("button", { name: "Save & Send PDF", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Save & (Mark )?Sent/, includeHidden: true })).toHaveCount(0);
  const save = page.getByRole("button", { name: "Save & Review", exact: true }).filter({ visible: true }).first();
  await expect(save).toBeEnabled();
  await save.click();
  await expect(page.getByRole("heading", { name: "TEST-PO-17", level: 1, exact: true })).toBeVisible();
  await expect(page.getByText("PO ready for supplier review", { exact: true })).toBeVisible();
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({ prepare_for_supplier: true, expected_updated_at: REVIEWED_AT });
  expect(requests[0]).not.toHaveProperty("advance_to_sent");
  await expect(page.getByText(/PO (created|updated) and sent to vendor/)).toHaveCount(0);
  expect(failures).toEqual([]);
});
