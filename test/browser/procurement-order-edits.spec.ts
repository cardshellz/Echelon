import { expect, test, type Page } from "@playwright/test";
import { canonicalJson } from "../../shared/utils/canonical-json";
import type { PoSupplierChangePreview } from "../../shared/procurement/po-supplier-change";
import type { ProcurementWorkspace } from "../../shared/procurement/workspace";
import { installFixtures, po } from "./procurement-fixtures";
import { purchaseEntryFixture, purchasingAuthFixture } from "./procurement-purchase-order-entry-fixtures";

const reviewed = "2026-12-10T12:00:00.000Z";
const saved = "2026-12-10T12:01:00.000Z";
const previewVersion = "b".repeat(64);
const reason = "Manufacturer moved this line to a new distributor";
const current = { id: 2, name: "Original supply", code: "ORIG", country: "US", active: 1, paymentTermsDays: 7 };
const proposed = { id: 3, name: "Coastal supply", code: "COAST", country: "US", active: 1 };
const product = {
  id: 8, purchaseOrderId: 17, productId: 10, productVariantId: 20, vendorProductId: 53,
  expectedReceiveVariantId: 20, expectedReceiveUnitsPerVariant: 1,
  lineNumber: 1, productName: "Protective sleeve", lineType: "product", status: "open",
  sku: "PCS-10", vendorSku: "SUP-777", notes: "Ship upright", description: "Retail sleeves",
  orderQty: 1000, pricingBasis: "per_piece", unitCostMills: 20000, quotedUnitCostMills: 20000,
  totalProductCostCents: 200000, packagingCostCents: 123, discountCents: 333, taxCents: 222, lineTotalCents: 200012, updatedAt: reviewed, unitCostCents: 200, pricingSource: "manual",
};
type Scenario = "success" | "stale" | "history" | "lost" | "invalid" | "noGrant" | "unified";
async function setup(page: Page, status: "draft" | "approved" | "sent", scenario: Scenario) {
  const failures = await installFixtures(page);
  const includeFee = status === "approved";
  const beforeTotalCents = includeFee ? 203200 : 201200;
  const afterTotalCents = includeFee ? 220373 : 218373;
  const fee = { id: 9, purchaseOrderId: 17, lineNumber: 2, lineType: "fee", description: "Pallet handling",
    lineTotalCents: 2000, orderQty: 1, unitCostMills: 200000, updatedAt: reviewed, status: "open" };
  const order = {
    ...po(17), status, physicalStatus: status === "sent" ? "sent" : "draft", currency: "USD", source: "manual",
    vendor: current, updatedAt: reviewed, paymentTermsDays: 45, paymentTermsType: "net", incoterms: "FOB",
    shippingCostCents: 1200, taxCents: 250, discountCents: 262, totalCents: beforeTotalCents, subtotalCents: includeFee ? 202012 : 200012,
    lineCount: includeFee ? 2 : 1, lines: includeFee ? [product, fee] : [product], internalNotes: "Move to rack 3", vendorNotes: "Call before shipping",
    expectedDeliveryDate: "2027-01-10T15:34:48.000Z",
  };
  const commands: Array<{ path: string; key: string | undefined; body: Record<string, unknown> }> = [];
  let openedDraft = false;
  await page.route("**/api/**", async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === "GET") {
      if (scenario === "unified" && path === "/api/v1/procurement/orders/17") {
        // The order owner returns the new draft immediately. The summary can
        // still carry the approved revision at that instant. Keep that race
        // deterministic by advancing the summary only on an actual return.
        const returned = order.status === "draft" && openedDraft;
        const version = (returned ? "d" : "a").repeat(64);
        const view: ProcurementWorkspace = {
          version, approvalReview: null,
          order: { id: "17", vendorId: "2", vendorName: current.name, poNumber: order.poNumber,
            status: returned ? "draft" : "approved", physicalStatus: "draft", financialStatus: "unbilled",
            currency: "USD", totalCents: order.totalCents,
            lines: [{ id: "8", sku: product.sku, productName: product.productName, orderedPieces: 1000, receivedPieces: 0,
              cancelledPieces: 0, openPieces: 1000, assignedPieces: 0 }] },
          balances: { orderedPieces: 1000, receivedPieces: 0, cancelledPieces: 0, openPieces: 1000, assignedPieces: 0,
            unassignedPieces: 1000, pendingPutawayPieces: 0, billedCents: 0, paidCents: 0, creditedCents: 0,
            outstandingCents: 0, advanceCents: 0, unappliedAdvanceCents: 0 },
          sources: { shipments: [], receipts: [], invoices: [], payments: [] },
          costing: { status: "no_requests", pendingCount: 0 }, exceptions: [],
          primaryActionId: returned ? "edit" : "review",
          actions: returned ? [{ id: "edit", owner: "purchasing", label: "Edit draft", href: "/purchase-orders/17/edit" }]
            : [{ id: "review", owner: "purchasing", label: "Order details", href: "/purchase-orders/17?tab=lifecycle" }],
          lineCosts: returned ? undefined : { adjustmentCents: 3188, landedIssue: null, lines: [{ lineId: "8", orderCents: 200012,
            unitMills: null, billing: null, landed: null, components: { source: "order", status: "review_required",
              pieces: 1000, productCents: 200000, packagingCents: 123, adjustmentCents: -111, inboundCents: null, landedCents: null } }] },
        };
        return route.fulfill({ json: view, headers: { ETag: '"' + version + '"', "Preference-Applied": 'include="line-cost-components"' } });
      }
      if (path === "/api/auth/me") return route.fulfill({ json: {
        ...purchasingAuthFixture, permissions: [...purchasingAuthFixture.permissions, ...(scenario === "noGrant" ? [] : ["purchasing:approve"])],
      } });
      if (path === "/api/settings/procurement") return route.fulfill({ json: { useNewPoEditor: true } });
      if (path === "/api/vendors") return route.fulfill({ json: [current, proposed, { ...proposed, active: 0, name: "Inactive supplier", id: 4 }] });
      if (path === "/api/products/10") return route.fulfill({ json: {
        id: 10, name: product.productName, sku: product.sku,
        variants: [{ id: 20, productId: 10, unitsPerVariant: 1, isActive: true, sku: product.sku, name: "Each" }],
      } });
      if (path === "/api/purchase-orders/17") {
        if (order.status === "draft" && page.url().includes("/purchase-orders/17/edit")) openedDraft = true;
        return route.fulfill({ json: order });
      }
      if (path === "/api/purchase-orders/17/quantity-amendment") return route.fulfill({ json: {
        purchaseOrderId: order.id, vendorId: order.vendorId, currency: "USD", sourceVersion: "a".repeat(64),
        canApprove: scenario !== "noGrant", blockedReason: null, totalCents: order.totalCents,
        lines: [{ ...product, name: product.productName, receivedQty: 0, invoicedQty: 0, blockedReason: null,
          pricing: { basis: "per_piece", quantityPieces: 1000, unitCostMills: 20000 } },
          { ...fee, name: fee.description, receivedQty: 0, invoicedQty: 0, blockedReason: null,
            pricing: null, packagingCostCents: 0, totalProductCostCents: 0, taxCents: 0, discountCents: 0 }],
      } });
      if (path === "/api/purchase-orders/17/workspace") return route.fulfill({ json: {
        purchase: { ...order, vendorName: order.vendor.name, invoicedTotalCents: 0, paidTotalCents: 0,
          outstandingCents: 0, confirmedDeliveryDate: null, actualDeliveryDate: null },
        shipments: [], receipts: [], invoices: [], edges: [], limitations: [],
      } });
      return route.fallback();
    }
    const body = request.postDataJSON(), key = request.headers()["idempotency-key"];
    commands.push({ path, key, body });
    if (path === "/api/purchase-orders/17/reopen/preview") {
      return route.fulfill({ json: { purchaseOrderId: 17, poNumber: order.poNumber, expectedUpdatedAt: reviewed,
        previewVersion, revisionNumber: 2, lineCount: 2, totalCents: order.totalCents, currency: "USD" } });
    }
    if (path === "/api/purchase-orders/17/reopen/apply") {
      Object.assign(order, { status: "draft", updatedAt: saved });
      if (scenario === "lost" && commands.length === 2) return route.abort("failed");
      return route.fulfill({ json: { purchaseOrderId: 17, status: "draft", revisionNumber: 2, previewVersion, updatedAt: saved } });
    }
    if (path === "/api/purchase-orders/17/draft") {
      order.updatedAt = saved;
      if (scenario === "stale") {
        order.internalNotes = "A colleague revised this order";
        const action = "save-draft", targetId = 17;
        return route.fulfill({ status: 409, json: { error: "This draft changed.", details: {
          code: "PO_DRAFT_EDIT_STALE", purchaseOrderEntryOutcome: "rejected", action, targetId,
          actorId: "test-user", idempotencyKey: key, requestCanonical: canonicalJson({ action, targetId, payload: body }),
        } } });
      }
      order.internalNotes = body.internal_notes;
      if (body.draftDetails) {
        const { expectedTotalCents, ...details } = body.draftDetails;
        Object.assign(order, details, { totalCents: expectedTotalCents });
      }
      return route.fulfill({ json: purchaseEntryFixture(request, "save-draft", 17, { po: order }) });
    }
    if (path === "/api/purchase-orders/17/supplier-change/preview") {
      if (scenario === "history") return route.fulfill({ status: 409, json: {
        error: "Supplier dispatch has already been recorded.", details: { code: "PO_SUPPLIER_HISTORY_EXISTS" },
      } });
      const preview: PoSupplierChangePreview = {
        purchaseOrderId: 17, currentVendorId: 2, vendorId: 3, expectedUpdatedAt: reviewed, previewVersion,
        beforeTotalCents, afterTotalCents, currency: "USD", requiresReapproval: status !== "draft",
        adjustments: includeFee ? [{ lineId: 9, lineNumber: 2, description: fee.description, amountCents: 2000 }] : [],
        lines: [{ lineId: 8, lineNumber: 1, name: product.productName, vendorSku: "CS-008", orderQty: 1000, oldTotalCents: 200012, newTotalCents: 217185 }],
      };
      return route.fulfill({ json: preview });
    }
    if (path === "/api/purchase-orders/17/supplier-change/apply") {
      Object.assign(order, { status: "draft", vendor: proposed, vendorId: 3, totalCents: afterTotalCents, updatedAt: saved });
      if (commands.length === 2 && scenario === "lost") return route.abort("failed");
      const purchaseOrderId = commands.length === 2 && scenario === "invalid" ? 18 : 17;
      return route.fulfill({ json: { purchaseOrderId, previewVersion, vendorId: 3, updatedAt: saved, status: "draft", revisionNumber: 2 } });
    }
    return route.fallback();
  });
  await page.goto(scenario === "unified" ? "/procurement/orders/17?tab=costs"
    : status === "draft" ? "/purchase-orders/17/edit" : "/purchase-orders/17?tab=lines");
  return { failures, commands };
}

test("delivery, terms, charges and notes travel together in one reviewed draft save", async ({ page }) => {
  const { commands, failures } = await setup(page, "draft", "success");
  const save = page.getByRole("button", { name: "Save draft", exact: true }).filter({ visible: true }).first();
  await page.getByRole("tab", { name: "Order details" }).click();
  await page.getByLabel("Delivery destination").fill("Dock 3");
  await page.locator("#po-payment-days").fill("60");
  await page.getByRole("tab", { name: "Charges & discounts" }).click();
  await page.getByLabel("Supplier freight (USD)").fill("13.00");
  await expect(save).toBeDisabled();
  await page.getByLabel("Supplier freight (USD)").fill("12.00");
  await page.getByLabel("Discount (USD)", { exact: true }).fill("3.62");
  await expect(page.getByLabel("Current draft amounts")).toContainText("$2,011.00");
  await page.getByRole("tab", { name: "Notes & references" }).click();
  await page.getByLabel("Supplier reference", { exact: true }).fill("Quote 301");
  await page.getByRole("tab", { name: "Line items" }).click();
  await expect(page.getByTestId("draft-total")).toHaveText("$2,011.00");
  expect(commands).toEqual([]);
  await save.click();
  await expect.poll(() => commands.length).toBe(1);
  expect(commands[0].body.draftDetails).toEqual({
    shipToAddress: "Dock 3", paymentTermsDays: 60, referenceNumber: "Quote 301",
    discountCents: 362, expectedTotalCents: 201100,
  });
  expect(failures).toEqual([]);
});

for (const scenario of ["success", "stale"] as const) {
  test(`draft preserves untouched line and header evidence on a note change (${scenario})`, async ({ page }) => {
    const { commands, failures } = await setup(page, "draft", scenario);
    const save = page.getByRole("button", { name: "Save draft", exact: true }).filter({ visible: true }).first();
    await expect(page.getByLabel("Saved order amounts")).toContainText("$12.00");
    await expect(page.getByTestId("draft-total")).toHaveText("$2,012.00");
    await expect(page.getByTestId("line-total-0")).toHaveText("$2,000.12");
    await expect(page.getByText(/Terms: net 45/)).toBeVisible();
    await page.getByRole("tab", { name: "Notes & references" }).click();
    const notes = page.getByPlaceholder("For internal reference (not printed)");
    await expect(notes).toHaveValue("Move to rack 3");
    await notes.fill("Move to rack 7");
    await expect(page.getByRole("button", { name: "Change supplier", exact: true })).toBeDisabled();
    await save.click();
    await expect.poll(() => commands.length).toBe(1);
    expect(commands[0]).toMatchObject({ path: "/api/purchase-orders/17/draft", body: {
      expected_updated_at: reviewed, vendor_id: 2, incoterms: "FOB", vendor_notes: "Call before shipping",
      internal_notes: "Move to rack 7", expected_delivery_date: "2027-01-10T15:34:48.000Z",
      lines: [expect.objectContaining({ line_id: 8, vendor_sku: "SUP-777", notes: "Ship upright", vendor_product_id: 53, packaging_cost_cents: 123 })],
    } });
    expect(commands[0].body).not.toHaveProperty("shipping_cost_cents");
    expect(commands[0].body).not.toHaveProperty("draftDetails");
    expect(commands[0].body).not.toHaveProperty("lines.0.catalogWrite");
    expect(commands[0].body).not.toHaveProperty("lines.0.discount_cents");
    expect(commands[0].body).not.toHaveProperty("lines.0.tax_cents");
    expect(commands[0].body).not.toHaveProperty("payment_terms_days");
    if (scenario === "stale") {
      const reload = page.getByRole("button", { name: "Discard edits and reload order" });
      await expect(reload).toBeVisible();
      await expect(notes).toHaveValue("Move to rack 7");
      await expect(save).toBeDisabled();
      await reload.click();
      await expect(notes).toHaveValue("A colleague revised this order");
    } else {
      await expect(page.getByText("PO saved as draft", { exact: true })).toBeVisible();
      await expect(notes).toHaveValue("Move to rack 7");
    }
    expect(commands).toHaveLength(1);
    expect(failures).toEqual([]);
  });
}

test("an unsaved order never carries a prior supplier quote into the new supplier catalog", async ({ page }) => {
  const { commands, failures } = await setup(page, "draft", "success");
  await page.route("**/api/purchase-orders/new-preload?duplicate_from=17", route => route.fulfill({
    json: { vendor: current, lines: [{ ...product, suggestedQty: 1000, catalogSource: "manual" }] },
  }));
  await page.goto("/purchase-orders/new?duplicate_from=17");
  const save = page.getByRole("button", { name: "Save draft", exact: true }).filter({ visible: true }).first();
  await expect(save).toBeEnabled();
  await page.getByRole("combobox", { name: "Vendor *" }).click();
  await page.getByRole("option", { name: /Coastal supply/ }).click();
  await expect(save).toBeDisabled();
  const price = page.getByLabel("Line 1 unit price");
  await expect(price).toHaveValue("");
  await price.fill("3.1250");
  await price.blur();
  await expect(save).toBeEnabled();
  expect(commands).toEqual([]);
  expect(failures).toEqual([]);
});

test("lost charge response requires an explicit same-key retry after reload", async ({ page }) => {
  const { failures } = await setup(page, "draft", "success");
  const requests: Array<{ key: string; body: unknown }> = [];
  await page.route("**/api/purchase-orders/17/incoterms-charges", route => {
    requests.push({ key: route.request().headers()["idempotency-key"], body: route.request().postDataJSON() });
    if (requests.length === 1) return route.abort("failed");
    return route.fulfill({ json: { id: 17, updatedAt: saved, status: "draft", discountCents: 1357 } });
  });
  await page.goto("/purchase-orders/17?tab=lines");
  await expect(page.getByTestId("po-freight-summary-card")).toContainText("Saved freight $12.00");
  await expect(page.getByTestId("po-duty-summary-card")).toContainText("Saved tax $2.50");
  await page.getByRole("button", { name: "Edit discount" }).click();
  await page.getByLabel("Discount", { exact: true }).fill("13.57");
  await page.getByRole("button", { name: "Save discount" }).click();
  const retry = page.getByRole("button", { name: "Retry saved header change" });
  await expect(retry).toBeVisible();
  await page.reload();
  await expect(retry).toBeVisible();
  await expect(page.getByRole("button", { name: "Edit discount" })).toHaveCount(0);
  expect(requests).toEqual([{ key: expect.any(String), body: { discountCents: 1357, expectedUpdatedAt: reviewed } }]);
  await retry.click();
  await expect(retry).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Edit discount" })).toBeVisible();
  expect(requests).toHaveLength(2);
  expect(requests[1]).toEqual(requests[0]);
  expect(failures).toEqual([]);
});

async function reviewSupplier(page: Page) {
  await page.getByRole("button", { name: "Change supplier", exact: true }).click();
  const form = page.getByRole("dialog", { name: "Change supplier" });
  await form.getByRole("combobox", { name: "New supplier" }).click();
  await expect(page.getByRole("option")).toHaveCount(1);
  await page.getByRole("option", { name: /Coastal supply/ }).click();
  const preview = form.getByRole("button", { name: "Review supplier change" });
  await expect(preview).toBeDisabled();
  await form.getByLabel("Reason for changing supplier").fill(reason);
  await preview.click();
  return form;
}

for (const status of ["draft", "approved"] as const) for (const scenario of ["success", "lost", "invalid"] as const) {
  test(`supplier changes only after explicit review (${status}, ${scenario})`, async ({ page }, testInfo) => {
    const { commands, failures } = await setup(page, status, scenario);
    const form = await reviewSupplier(page);
    const apply = form.getByRole("button", { name: status === "draft" ? "Apply supplier change" : "Change supplier and return to draft" });
    await expect(apply).toBeDisabled();
    await expect(form).toContainText("CS-008");
    await expect(form).toContainText(status === "approved" ? "$2,203.73" : "$2,183.73");
    if (status === "approved") {
      await expect(form).toContainText("Pallet handling");
      await expect(form).toContainText("$20.00");
    }
    await expect(form.getByText("New approval required")).toHaveCount(status === "draft" ? 0 : 1);
    expect(commands).toEqual([{ path: "/api/purchase-orders/17/supplier-change/preview", key: undefined,
      body: { reason, vendorId: 3, expectedUpdatedAt: reviewed } }]);
    if (status === "approved" && scenario === "success") {
      expect(await form.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBeTruthy();
      const screenshot = testInfo.outputPath(`reviewed-supplier-${testInfo.project.name}.png`);
      await page.screenshot({ path: screenshot });
      await testInfo.attach("Reviewed supplier terms", { path: screenshot, contentType: "image/png" });
    }
    await form.getByRole("checkbox").check();
    await apply.click();
    if (scenario !== "success") {
      await expect(form.getByRole("button", { name: "Retry saved supplier change" })).toBeVisible();
      await page.reload();
      if (status !== "draft") await page.getByRole("button", { name: "Check saved supplier change" }).click();
      await expect(form).toContainText("CS-008");
      expect(commands).toHaveLength(2);
      await form.getByRole("button", { name: "Retry saved supplier change" }).click();
    }
    await expect(form.getByRole("status")).toContainText("Revision 2 is a draft");
    expect(commands[1]).toEqual({ path: "/api/purchase-orders/17/supplier-change/apply", key: expect.any(String),
      body: { vendorId: 3, reason, expectedUpdatedAt: reviewed, previewVersion } });
    expect(commands).toHaveLength(scenario === "success" ? 2 : 3);
    if (scenario !== "success") expect(commands[2]).toEqual(commands[1]);
    expect(failures).toEqual([]);
  });
}

test("dispatch history directs a separate replacement with no implicit copy or write", async ({ page }) => {
  const { commands, failures } = await setup(page, "sent", "history");
  const form = await reviewSupplier(page);
  await expect(form.getByRole("alert")).toContainText("dispatch has already been recorded");
  await expect(form.getByRole("link", { name: "Draft replacement order" })).toHaveAttribute("href", "/purchase-orders/new?vendor_id=3");
  await expect(form.getByRole("link", { name: "Review original order" })).toHaveAttribute("href", /procurement\/orders\/17/);
  await expect(form.getByRole("checkbox")).toHaveCount(0);
  expect(commands).toHaveLength(1);
  expect(failures).toEqual([]);
});

test("approved order hides supplier changes and header edits without approval access", async ({ page }) => {
  const { commands, failures } = await setup(page, "approved", "noGrant");
  await expect(page.getByText("TEST-PO-17", { exact: true }).first()).toBeVisible();
  await expect(page.getByRole("button", { name: /Change supplier|Edit discount/ })).toHaveCount(0);
  expect(commands).toEqual([]);
  expect(failures).toEqual([]);
});

test("cancel returns to the originating order tab without writing", async ({ page }) => {
  const { commands, failures } = await setup(page, "draft", "success");
  await page.goto("/purchase-orders/17?tab=receipts");
  await page.getByRole("link", { name: "Edit PO", exact: true }).click();
  await page.getByRole("tab", { name: "Charges & discounts" }).click();
  await page.getByRole("button", { name: "Cancel", exact: true }).filter({ visible: true }).first().click();
  await expect(page).toHaveURL(/\/purchase-orders\/17\?tab=receipts(?:&|$)/);
  expect(commands).toEqual([]);
  expect(failures).toEqual([]);
});

for (const scenario of ["success", "lost", "unified"] as const) {
  test(`approved editor opens the full draft only after reviewed return to draft (${scenario})`, async ({ page }) => {
    const { commands, failures } = await setup(page, "approved", scenario);
    await page.getByRole("button", { name: "Edit PO", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Edit purchase order" });
    await expect(dialog.getByLabel("Line 1 costs per piece").locator("dd")).toHaveText(["$2.00000", "$0.00123", "$2.00012"]);
    const table = dialog.getByRole("table", { name: "Edit PO lines" });
    expect(await table.evaluate(node => node.parentElement!.scrollWidth <= node.parentElement!.clientWidth + 1)).toBe(true);
    await dialog.getByRole("tab", { name: "Order details" }).click();
    await expect(dialog.getByRole("button", { name: "Edit delivery dates" })).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Change supplier" })).toBeVisible();
    await dialog.getByRole("tab", { name: "Charges & discounts" }).click();
    await expect(dialog).toContainText("$12.00");
    await dialog.getByRole("tab", { name: "Notes & references" }).click();
    await expect(dialog).toContainText("Call before shipping");
    expect(commands).toEqual([]);
    const reason = "Supplier confirmed a revised destination";
    await dialog.getByLabel("Reason for reopening").fill(reason);
    await dialog.getByRole("button", { name: "Review reopening" }).click();
    await expect(dialog).toContainText("This removes approval");
    await expect(dialog).toContainText("$2,032.00");
    expect(commands).toHaveLength(1);
    expect(commands[0].body).toEqual({ reason, expectedUpdatedAt: reviewed });
    await dialog.getByRole("button", { name: "Return to draft", exact: true }).click();
    if (scenario === "lost") {
      await expect(dialog.getByRole("button", { name: "Retry saved return to draft" })).toBeVisible();
      await page.goto("/purchase-orders/17/edit");
      await page.getByRole("button", { name: "Retry saved return to draft" }).click();
      await expect.poll(() => commands.length).toBe(3);
      expect(commands[2]).toEqual(commands[1]);
    } else {
      await expect(page).toHaveURL(/\/purchase-orders\/17\/edit(?:\?|$)/);
      expect(commands).toHaveLength(2);
    }
    expect(commands[1].key).toBeTruthy();
    expect(commands[1].body).toEqual({ reason, expectedUpdatedAt: reviewed, previewVersion });
    await page.getByRole("tab", { name: "Order details" }).click();
    await expect(page.getByLabel("Delivery destination")).toBeEditable();
    if (scenario === "unified") {
      await page.getByRole("button", { name: "Cancel", exact: true }).filter({ visible: true }).first().click();
      await expect(page).toHaveURL(/\/procurement\/orders\/17\?tab=costs/);
      // A draft has no active cost comparison. Return to its own workspace
      // and its draft action, never to a stale approved comparison.
      await expect(page.getByRole("link", { name: "Edit draft", exact: true })).toBeVisible();
      await expect(page.getByRole("tab", { name: "Unit costs", exact: true })).toHaveCount(0);
      expect(commands).toHaveLength(2);
    }
    expect(failures).toEqual([]);
  });
}
