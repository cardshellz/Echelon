import { test, expect, type Page } from "@playwright/test";
import { installFixtures } from "./procurement-fixtures";
import { invoiceSourceFixture } from "../fixtures/invoice-source";
import { recordedPaymentReply } from "./procurement-payment-fixtures";
import type { InvoiceSettlement } from "../../shared/procurement/ap-invoice-settlement";
import type { ApInvoiceTransitionPreview } from "../../shared/procurement/ap-invoice-transition";

const version = "a".repeat(64);
const match: InvoiceSettlement = {
  approvedCents: 205800, payableCents: 205800, heldCents: 4200, version, hasPriceVariance: true,
  lines: [{ invoiceLineId: 72, lineNumber: 1, purchaseOrderId: 11, purchaseOrderLineId: 51, basis: "accepted",
    invoicedQty: 1000, acceptedQty: 980, matchedQty: 980, heldQty: 20, approvedCents: 205800, heldCents: 4200,
    invoiceUnitMills: 21000, orderUnitMills: 20000, differenceMills: 1000 }],
};

async function setup(page: Page, status: "received" | "approved", override = false, history = false, sourceIssue?: InvoiceSettlement["sourceIssue"]) {
  const failures = await installFixtures(page, { permissions: ["purchasing:view", "purchasing:approve",
    ...(override ? ["purchasing:override_disputed_payment"] : [])] });
  await page.route("**/api/vendor-invoices/71", route => route.fulfill({ json: {
    id: 71, invoiceNumber: "MATCH-71", vendorId: 2, vendorName: "Test supplier", status, currency: "USD",
    invoicedAmountCents: 210000, paidAmountCents: 0, creditedAmountCents: 0, balanceCents: 210000,
    match: sourceIssue
      ? { ...match, sourceIssue, approvedCents: 0, payableCents: 0, heldCents: 210000,
          ...(sourceIssue === "missing_order_lines" ? { lines: [], hasPriceVariance: false } : {}) }
      : { ...match, payableCents: status === "approved" ? 205800 : 0 },
    sourceCapabilities: invoiceSourceFixture("ordinary"), lines: [], poLinks: [], payments: [], attachments: [],
    ...(history ? { payments: [{ id: 1, apPaymentId: 5, paymentNumber: "PAY-5", appliedAmountCents: 4200,
      paymentDate: "2026-12-01T12:00:00.000Z", paymentStatus: "voided", paymentMethod: "wire" }],
      overrideHistory: [{ paymentId: 5, paymentNumber: "PAY-5", amountCents: 4200, actorId: "test-user",
        reason: "Supplier authorized early payment", recordedAt: "2026-12-01T12:00:00.000Z" }] } : {}),
  } }));
  await page.goto("/ap-invoices/71?tab=lines");
  const review = page.getByRole("region", { name: "Invoice matching" });
  await expect(review).toContainText(sourceIssue ? "Payment is on hold." : "980 of 1,000 matched");
  return failures;
}

for (const [issue, instruction] of [
  ["missing_order_lines", "Link the invoice lines to the purchase order"],
  ["unverified_header", "Reconcile the invoice total with its lines and charges"],
] as const) {
  test(`even an override approver cannot pay with ${issue}`, async ({ page }) => {
    const failures = await setup(page, "approved", true, false, issue);
    await expect(page.getByRole("region", { name: "Invoice matching" }).getByRole("alert")).toContainText(instruction);
    await expect(page.getByRole("button", { name: "Record Payment" })).toHaveCount(0);
    expect(failures).toEqual([]);
  });
}

test("billed goods awaiting delivery preserve the payment hold and invoice line editor without a mismatch alert", async ({ page }) => {
  const failures = await installFixtures(page, { permissions: ["purchasing:view", "purchasing:approve", "purchasing:edit"] });
  const deliveryMatch: InvoiceSettlement = {
    approvedCents: 0, payableCents: 0, heldCents: 147000, version, hasPriceVariance: false,
    lines: [{ ...match.lines[0], acceptedQty: 0, matchedQty: 0, heldQty: 1000, approvedCents: 0, heldCents: 210000,
      orderUnitMills: 21000, differenceMills: 0 }],
  };
  await page.route("**/api/vendor-invoices/71", route => route.fulfill({ json: {
    id: 71, invoiceNumber: "MATCH-71", vendorId: 2, vendorName: "Test supplier", status: "partially_paid", currency: "USD",
    invoicedAmountCents: 210000, paidAmountCents: 63000, creditedAmountCents: 0, balanceCents: 147000,
    match: deliveryMatch, sourceCapabilities: invoiceSourceFixture("ordinary"), payments: [], attachments: [],
    poLinks: [{ id: 15, purchaseOrderId: 11, poNumber: "TEST-PO-11" }],
    lines: [{ id: 72, lineNumber: 1, purchaseOrderLineId: 51, sku: "WAIT-01", productName: "Pending delivery",
      qtyInvoiced: 1000, qtyOrdered: 1000, qtyReceived: 0, unitCostCents: 210, unitCostMills: 21000,
      lineTotalCents: 210000, matchStatus: "over_billed", currentMatchStatus: "over_billed", awaitingReceipt: true,
      poQuantities: { status: "current", purchaseOrderId: 11, purchaseOrderLineId: 51, orderedQty: 1000, receivedQty: 0 } }],
  } }));
  await page.goto("/ap-invoices/71?tab=lines");
  const summary = page.getByRole("region", { name: "Invoice matching" });
  await expect(summary).toContainText("Awaiting delivery");
  await expect(summary).toContainText("Payable $0.00 · Held $1,470.00");
  await expect(summary.getByRole("listitem")).toHaveCount(0);
  const row = page.getByRole("row").filter({ hasText: "WAIT-01" });
  await expect(row.getByRole("button", { name: "Edit invoice line for line 1" })).toBeVisible();
  await expect(row).not.toContainText("Over-billed");
  await expect(page.getByRole("button", { name: "Record Payment" })).toHaveCount(0);
  expect(failures).toEqual([]);
});

test("invoice approval requires an explicit supplier price decision", async ({ page }) => {
  const failures = await setup(page, "received");
  const requests: unknown[] = [];
  let preview: ApInvoiceTransitionPreview;
  await page.route("**/api/vendor-invoices/71/approve/preview", route => {
    const document = { currency: "USD", amountCents: 210000, paidCents: 0, balanceCents: 210000 };
    preview = {
      invoiceId: 71, action: "approve", previewVersion: version, reason: route.request().postDataJSON().reason,
      before: { ...document, status: "received", approvedBy: null, approvedAt: null },
      after: { ...document, status: "approved", approvedBy: "test-user", approvedAt: "2026-12-01T12:00:00.000Z" },
      impact: { lots: [], orderCosts: [], historicalCosts: [] }, purchaseOrders: [], inventoryValues: [], costReviews: [],
      match, priceVarianceAccepted: false,
    };
    return route.fulfill({ json: preview });
  });
  await page.route("**/api/vendor-invoices/71/approve", route => {
    const body = route.request().postDataJSON();
    requests.push(body);
    return route.fulfill({ json: { transitionReview: {
      preview: { ...preview, priceVarianceAccepted: body.acceptPriceVariance }, actorId: "test-user",
      actorName: "Purchasing approver", approvedAt: "2026-12-01T12:00:00.000Z",
    } } });
  });
  await page.getByRole("button", { name: "Approve", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Review changes" }).click();
  await expect(dialog).toContainText("Product prices · Ordered $2.00 · Invoiced $2.10 · +$0.10 per unit");
  await expect(dialog).toContainText("20 unmatched · $42.00 held");
  const approve = dialog.getByRole("button", { name: "Approve invoice" });
  await expect(approve).toBeDisabled();
  expect(requests).toEqual([]);
  await dialog.getByRole("checkbox", { name: "I accept the supplier price differences shown above" }).check();
  await approve.click();
  await expect(dialog.getByRole("status")).toContainText("Saved by");
  expect(requests).toEqual([expect.objectContaining({ acceptPriceVariance: true, previewVersion: version })]);
  expect(failures).toEqual([]);
});

for (const override of [false, true]) {
  test(`held payment history requires current override permission (${override})`, async ({ page }) => {
    const failures = await setup(page, "approved", override, true);
    const review = page.getByRole("region", { name: "Held payment approval PAY-5" });
    if (override) {
      await expect(review).toContainText("$42.00 approved from hold");
      await expect(review).toContainText("Supplier authorized early payment");
    } else {
      await expect(review).toHaveCount(0);
      await expect(page.getByText("Supplier authorized early payment")).toHaveCount(0);
    }
    expect(failures).toEqual([]);
  });

  test(`invoice payments default to matched units and enforce override permission (${override})`, async ({ page }) => {
    const failures = await setup(page, "approved", override);
    const requests: unknown[] = [];
    await page.route("**/api/ap-payments", route => {
      const request = route.request(), body = request.postDataJSON();
      requests.push(body);
      const reply = recordedPaymentReply(body, request.headers()["idempotency-key"], "test-user");
      return route.fulfill({ json: { ...reply, applications: [{ allocationId: 1, vendorInvoiceId: 71, appliedAmountCents: 210000 }] } });
    });
    await page.getByRole("button", { name: "Record Payment", exact: true }).first().click();
    const dialog = page.getByRole("dialog");
    const amount = dialog.getByLabel("Amount ($)", { exact: false });
    await expect(amount).toHaveValue("2058.00");
    await amount.fill("2100.00");
    const reason = dialog.getByLabel("Reason for paying $42.00 on hold");
    if (!override) {
      await expect(reason).toHaveCount(0);
      await expect(dialog.getByText("Pay the matched amount or request a disputed payment override.")).toBeVisible();
      await expect(dialog.getByRole("button", { name: "Record Payment", exact: true })).toBeDisabled();
      expect(requests).toHaveLength(0);
    } else {
      const submit = dialog.getByRole("button", { name: "Override and record payment" });
      await expect(submit).toBeDisabled();
      await reason.fill("Supplier accommodation");
      await amount.fill("2099.00");
      await expect(submit).toBeDisabled();
      await amount.fill("2100.00");
      await reason.fill("Supplier accommodation");
      await submit.click();
      await expect(dialog).toHaveCount(0);
      expect(requests).toMatchObject([{ allocations: [{ vendorInvoiceId: 71, appliedAmountCents: 210000,
        disputeOverride: { amountCents: 4200, reason: "Supplier accommodation", settlementVersion: version } }] }]);
    }
    expect(failures).toEqual([]);
  });
}
