import { expect, test, type Page } from "@playwright/test";
import { installFixtures, po } from "./procurement-fixtures";
import { purchaseEntryFixture } from "./procurement-purchase-order-entry-fixtures";

const reviewedAt = "2026-12-12T08:00:00.000Z";
const vendor = { id: 2, code: "TEST", name: "Test vendor", country: "US", isActive: 1 };
const purchase = (id: number) => ({
  ...po(id), vendor, status: id === 17 ? "approved" : "draft", physicalStatus: "draft",
  source: "manual", financialStatus: "unbilled", updatedAt: reviewedAt, lineCount: 1,
  lines: [{ id: id + 100, purchaseOrderId: id, lineNumber: 1, lineType: "fee", status: "open",
    description: "Handling fee", orderQty: 1, unitCostMills: 1_000_000, unitCostCents: 10_000,
    totalProductCostCents: 10_000, packagingCostCents: 0, lineTotalCents: 10_000, parentLineId: null }],
});
async function setup(page: Page, mode: "success" | "lost" | "read") {
  const permissions = mode === "read" ? ["purchasing:view"] : ["purchasing:view", "purchasing:create", "purchasing:edit"];
  const failures = await installFixtures(page, { permissions });
  const commands: Array<{ body: unknown; key: string; method: string }> = [];
  await page.route("**/api/vendors", route => route.fulfill({ json: [vendor] }));
  for (const id of [17, 99]) {
    const order = purchase(id);
    await page.route("**/api/purchase-orders/" + id, route => route.fulfill({ json: order }));
    await page.route("**/api/purchase-orders/" + id + "/workspace", route => route.fulfill({ json: {
      purchase: { ...order, currency: "USD", vendorName: vendor.name, invoicedTotalCents: 0,
        paidTotalCents: 0, outstandingCents: 0, expectedDeliveryDate: null, confirmedDeliveryDate: null, actualDeliveryDate: null },
      shipments: [], receipts: [], invoices: [], edges: [], limitations: [],
    } }));
  }
  await page.route("**/api/purchase-orders/17/duplicate", route => {
    const request = route.request();
    commands.push({ key: request.headers()["idempotency-key"], body: request.postDataJSON(), method: request.method() });
    if (mode === "lost" && commands.length === 1) return route.abort("failed");
    const draft = purchase(99);
    return route.fulfill({ json: purchaseEntryFixture(request, "duplicate", 17, {
      id: draft.id, po_number: draft.poNumber, po: draft, lines: draft.lines,
    }) });
  });
  await page.goto("/purchase-orders/17");
  return { commands, failures };
}

async function menu(page: Page) {
  const trigger = page.getByRole("button", { name: "More order actions" });
  await trigger.click();
  const actions = page.getByRole("menu", { name: "Order actions" });
  await expect(actions).toBeVisible();
  return actions;
}

test("secondary PO actions open an anchored menu that supports Escape and enforces read-only access", async ({ page }) => {
  const { commands, failures } = await setup(page, "read");
  const actions = await menu(page);
  const trigger = page.getByRole("button", { name: "More order actions", includeHidden: true });
  await expect(actions.getByRole("menuitem")).toHaveText(["View / Print PO", "Save as PDF"]);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect.poll(async () => {
    const [button, dropdown] = await Promise.all([trigger.boundingBox(), actions.boundingBox()]);
    return !!(button && dropdown && dropdown.y >= button.y + button.height && dropdown.y < button.y + button.height + 12);
  }).toBe(true);
  await page.keyboard.press("Escape");
  await expect(actions).toHaveCount(0);
  await expect(trigger).toBeFocused();
  expect(commands).toHaveLength(0);
  expect(failures).toEqual([]);
});

for (const mode of ["success", "lost"] as const) {
  test("duplicate creates a single reviewed draft and preserves the original request on " + mode, async ({ page }) => {
    const { commands, failures } = await setup(page, mode);
    const duplicate = async () => (await menu(page)).getByRole("menuitem", { name: "Duplicate PO" }).click();
    await duplicate();
    const dialog = page.getByRole("dialog", { name: "Duplicate PO?" });
    await expect(dialog).toContainText("TEST-PO-17");
    await expect(dialog).toContainText("1 active line");
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    expect(commands).toHaveLength(0);
    await duplicate();
    await dialog.getByRole("button", { name: "Create draft" }).evaluate(element => {
      (element as HTMLButtonElement).click();
      (element as HTMLButtonElement).click();
    });
    if (mode === "lost") {
      await expect(dialog).toContainText("check the saved purchase request");
      await expect(dialog.getByRole("button", { name: "Create draft" })).toBeDisabled();
      await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
      await page.reload();
      await page.getByRole("button", { name: "Recover saved purchase request" }).click();
      await expect(page).toHaveURL(/\/purchase-orders\/99\/edit(?:\?|$)/);
      expect(commands).toHaveLength(2);
      expect(commands[1]).toEqual(commands[0]);
    } else {
      await expect(page).toHaveURL(/\/purchase-orders\/99\/edit(?:\?|$)/);
      expect(commands).toHaveLength(1);
    }
    expect(commands[0]).toEqual({
      method: "POST", key: expect.stringMatching(/^purchase-order-/), body: { expected_updated_at: reviewedAt },
    });
    await expect(page.getByRole("alert", { name: "Purchase order recovery" })).toHaveCount(0);
    expect(failures).toEqual([]);
  });
}
