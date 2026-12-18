import { test, expect, type Locator, type Page } from "@playwright/test";
import {
  invoiceRevisionApprovalSchema, invoiceRevisionInputSchema,
  type InvoiceRevisionContext, type InvoiceRevisionInput, type InvoiceRevisionPreview, type InvoiceRevisionResult,
} from "../../shared/procurement/invoice-revision";
import type { ShipmentRevisionOption } from "../../shared/procurement/shipment-charge-revision";
import { installFixtures } from "./procurement-fixtures";
import { invoiceSourceFixture } from "../fixtures/invoice-source";

function option(chargeId: number, costType: ShipmentRevisionOption["costType"], description: string, amountCents: number): ShipmentRevisionOption {
  return {
    chargeId, invoiceLineId: null, linked: true, costType, description, amountCents, invoiceDate: null,
    vendorId: 2, vendorName: "Example Logistics", performedByName: null, allocationMethod: null,
  };
}

// A carrier added duty to a previously paid six-line bill. The bank confirms
// two wires and a card capture. All document and operator names are fictional.
function initialContext(): InvoiceRevisionContext {
  const charges: ShipmentRevisionOption[] = [
    option(6, "freight", "Transport", 465858),
    option(7, "insurance", "Coverage", 11112),
    option(8, "brokerage", "Brokerage", 17500),
    option(9, "dimensions_adjustment", "Rate increase", 37996),
    option(10, "other", "Promotion", -9500),
    option(11, "platform_fee", "Platform fee", 7845),
    { ...option(67, "duty", "Customs duty", 762023), linked: false, vendorId: 5, vendorName: "Example Customs", performedByName: "Example Customs" },
  ];
  return {
    invoiceId: 71, invoiceNumber: "TEST-71", vendorName: "Example Logistics", vendorId: 2, shipmentId: 42,
    status: "paid", amountCents: 530811, paidCents: 1261268, balanceCents: 0,
    sourceVersion: "a".repeat(64), charges, history: [],
    lines: charges.filter(row => row.linked).map(row => ({
      invoiceLineId: row.chargeId + 100, chargeId: null, description: row.description, amountCents: row.amountCents,
    })),
    payments: [
      { paymentId: 5, paymentNumber: "WIRE-5", paymentDate: "2026-03-04", paymentDateSource: "legacy_timestamp", paymentMethod: "wire",
        referenceNumber: "BANK-5", totalAmountCents: 499245, appliedAmountCents: 499245, canReplace: true, reason: null },
      { paymentId: 101, paymentNumber: "WIRE-101", paymentDate: "2026-03-27", paymentDateSource: "recorded_calendar_date", paymentMethod: "wire",
        referenceNumber: "BANK-101", totalAmountCents: 762023, appliedAmountCents: 762023, canReplace: true, reason: null },
    ],
    canReviseCharges: true, chargeReason: null, canCorrectPayments: true, paymentReason: null,
  };
}

type Options = { paymentsOnly?: boolean; costsOnly?: boolean; stale?: boolean; lost?: boolean; allowed?: boolean; blocked?: boolean; malformed?: boolean };

async function setup(page: Page, options: Options = {}) {
  const failures = await installFixtures(page, { permissions: [
    "purchasing:view", "purchasing:edit", ...(options.allowed === false ? [] : ["purchasing:approve"]),
  ] });
  const context = initialContext();
  if (options.paymentsOnly) {
    Object.assign(context, { shipmentId: null, lines: [], charges: [], amountCents: 1261268, canReviseCharges: false, chargeReason: "Ordinary invoice." });
  }
  if (options.costsOnly) {
    context.charges = [{ ...option(6, "freight", "Main transport", 10000), invoiceLineId: 106 }];
    context.lines = [{ invoiceLineId: 106, chargeId: 6, amountCents: 10000, description: "Main transport" }];
    context.payments = [{ ...context.payments[0], totalAmountCents: 10000, appliedAmountCents: 10000 }];
    context.amountCents = 10000;
    context.paidCents = 10000;
  }
  if (options.blocked) {
    Object.assign(context, { canReviseCharges: false, canCorrectPayments: false, paymentReason: "Review the open supplier credit." });
  }
  const previews: InvoiceRevisionInput[] = [];
  const approvals: Array<{ key: string; body: unknown }> = [];
  const receipts = new Map<string, InvoiceRevisionResult>();
  const paymentHistory = context.payments.map(row => ({ ...row, paymentStatus: "completed" }));
  let reads = 0;
  let preview: InvoiceRevisionPreview;
  const root = "**/api/vendor-invoices/71";
  await page.route(root, route => route.fulfill({ json: {
    id: context.invoiceId, invoiceNumber: context.invoiceNumber, vendorId: context.vendorId, vendorName: context.vendorName,
    status: context.status, currency: "USD", inboundShipmentId: context.shipmentId,
    invoicedAmountCents: context.amountCents, paidAmountCents: context.paidCents, creditedAmountCents: 0, balanceCents: context.balanceCents,
    sourceCapabilities: { ...invoiceSourceFixture(options.paymentsOnly ? "ordinary" : context.lines.some(line => !line.chargeId) ? "review" : "shipment"),
      freightSourceLineIds: context.lines.filter(line => line.chargeId !== null).map(line => line.invoiceLineId) },
    capabilities: { edit: { allowed: false, requiredPermission: "purchasing:edit", code: "AP_INVOICE_IMMUTABLE",
      reason: "The original invoice is locked after payment." } },
    hasSupplierCreditHistory: false, poLinks: [], attachments: [],
    lines: context.lines.map((line, index) => ({
      id: line.invoiceLineId, lineNumber: index + 1, productName: line.description, sku: null,
      unitCostCents: line.amountCents, unitCostMills: context.history.length ? line.amountCents * 100 : null, lineTotalCents: line.amountCents,
      qtyInvoiced: 1, matchStatus: "matched", purchaseOrderLineId: null, freightCostId: line.chargeId,
    })),
    payments: paymentHistory.map(row => ({ ...row, id: row.paymentId, apPaymentId: row.paymentId, paymentCalendarDate: row.paymentDate })),
  } }));
  await page.route(root + "/revisions", route => {
    reads++;
    return route.fulfill({ json: context });
  });
  await page.route(root + "/revisions/preview", route => {
    const input = invoiceRevisionInputSchema.parse(route.request().postDataJSON());
    previews.push(input);
    preview = {
      invoiceId: options.malformed ? 17 : context.invoiceId, invoiceNumber: context.invoiceNumber, vendorName: context.vendorName,
      previewVersion: (previews.length === 1 ? "b" : "c").repeat(64),
      before: { amountCents: context.amountCents, paidCents: context.paidCents, balanceCents: 0,
        overpaidCents: options.paymentsOnly || options.costsOnly ? 0 : 730457, status: "paid" },
      after: options.paymentsOnly
        ? { amountCents: 1261268, paidCents: 1254268, balanceCents: 7000, overpaidCents: 0, status: "partially_paid" }
        : { amountCents: 1277253, paidCents: 1277253, balanceCents: 0, overpaidCents: 0, status: "paid" },
      changes: input.charges ? ["Include the existing customs duty. Change biller from Example Customs to Example Logistics.",
        "Reduce shipment costs by USD 153.51.", "Correct the platform fee.", "Replace WIRE-5 and record the card capture."] : ["Correct payment WIRE-5."],
      impact: input.charges ? {
        previousTotalCents: 1292834, totalCents: 1277253, allocatedCents: 1277253, issues: [], state: "shipment_only",
        retainedChargeIds: [67], lineCount: 23,
      } : null,
    };
    if (options.costsOnly) {
      preview.after = { amountCents: 12000, paidCents: 10000, balanceCents: 2000, overpaidCents: 0, status: "partially_paid" };
      preview.changes = ["Increase the freight cost by USD 20.00."];
      preview.impact = { previousTotalCents: 10000, totalCents: 12000, allocatedCents: 12000, state: "review_required",
        issues: ["Review the provisional stock value."], lineCount: 2, retainedChargeIds: [] };
    }
    return route.fulfill({ json: preview });
  });
  await page.route(root + "/revisions/approve", route => {
    const key = route.request().headers()["idempotency-key"];
    const body = invoiceRevisionApprovalSchema.parse(route.request().postDataJSON());
    approvals.push({ key, body });
    if (options.stale && approvals.length === 1) {
      context.sourceVersion = "f".repeat(64);
      return route.fulfill({ status: 409, json: { code: "REVISION_STALE", error: "The invoice changed. Review it again." } });
    }
    if (!receipts.has(key)) {
      const receipt = { revisionId: "810", preview, recordedPaymentIds: body.paymentPlan.payments.map((_, i) => 200 + i) };
      receipts.set(key, receipt);
      context.history.push({
        ...receipt, approvedAt: "2026-06-01T12:00:00.000Z", actorId: "Accounts approver", retiredPaymentId: body.paymentPlan.replacePaymentId ?? null,
        reason: body.reason, evidenceReference: body.evidenceReference,
      });
      context.sourceVersion = "d".repeat(64);
      context.status = preview.after.status;
      context.amountCents = preview.after.amountCents;
      context.balanceCents = preview.after.balanceCents;
      context.paidCents = preview.after.paidCents;
      if (body.charges) {
        context.charges = body.charges.map((row, index) => ({
          ...row, linked: true, vendorId: context.vendorId, vendorName: context.vendorName,
          chargeId: row.chargeId ?? 500 + index, invoiceLineId: row.invoiceLineId ?? 400 + index,
        }));
        context.lines = context.charges.map(row => ({
          chargeId: row.chargeId, invoiceLineId: row.invoiceLineId!, amountCents: row.amountCents, description: row.description,
        }));
      }
      const original = paymentHistory.find(row => row.paymentId === body.paymentPlan.replacePaymentId);
      if (original) original.paymentStatus = "voided";
      body.paymentPlan.payments.forEach((row, index) => paymentHistory.push({
        ...row, paymentId: receipt.recordedPaymentIds[index], paymentNumber: "CORRECTED-" + receipt.recordedPaymentIds[index],
        paymentStatus: "completed", appliedAmountCents: row.totalAmountCents, paymentDateSource: "recorded_calendar_date",
        canReplace: true, reason: null,
      }));
      context.payments = paymentHistory.filter(row => row.paymentStatus === "completed").map(({ paymentStatus, ...row }) => row);
    }
    if (options.lost && approvals.length === 1) return route.abort("connectionreset");
    return route.fulfill({ json: receipts.get(key) });
  });
  await page.goto("/ap-invoices/71?tab=lines");
  await expect(page.getByRole("heading", { name: "Invoice #TEST-71" })).toBeVisible();
  return { failures, previews, approvals, context, reads: () => reads, dialog: page.getByRole("dialog") };
}

async function evidence(dialog: Locator) {
  await dialog.getByLabel("Supporting reference").fill("Carrier statement 42");
  await dialog.getByLabel("Reason for revision").fill("Matched against bank records");
  await dialog.getByRole("button", { name: "Review changes" }).click();
}

async function correctWire(dialog: Locator) {
  const wire = dialog.getByRole("region", { name: "WIRE-5", exact: true });
  await expect(wire).toContainText("Verify the bank date");
  await wire.getByLabel("Payment date").fill("2026-01-21");
  await wire.getByLabel("Amount (USD)").fill("4922.45");
}

async function approve(dialog: Locator) {
  const button = dialog.getByRole("button", { name: "Approve revision" });
  await expect(button).toBeDisabled();
  await dialog.getByRole("checkbox").check();
  await button.click();
}

test("a paid freight invoice retains confirmed cash, corrects a wire and includes duty only once", async ({ page }) => {
  const state = await setup(page);
  const { dialog } = state;
  await expect(page.getByText("-$95.0000", { exact: true })).toBeVisible();
  await expect(page.getByText("-$95.00", { exact: true })).toBeVisible();
  await expect(page.getByText("The original invoice is locked after payment.")).toHaveCount(0);
  await page.getByRole("button", { name: "Revise invoice" }).click();
  const next = dialog.getByRole("button", { name: "Continue to payments" });
  await next.click();
  await expect(dialog.getByRole("alert")).toContainText("Match each original invoice line");
  for (const id of [6, 7, 8, 9, 10, 11]) {
    const cost = dialog.getByRole("region", { name: "Charge #" + id, exact: true });
    const match = cost.getByLabel("Original invoice line");
    await expect(match).toHaveValue("");
    await match.selectOption(String(100 + id));
    if (id === 9 || id === 11) {
      await cost.getByText("Edit cost").click();
      if (id === 9) await cost.getByLabel("Type").selectOption("freight");
      else await cost.getByLabel("Amount (USD)").fill("76.15");
    }
  }
  await dialog.getByRole("button", { name: "Include charge #67" }).click();
  const duty = dialog.getByRole("region", { name: "Charge #67", exact: true });
  await expect(duty).toContainText("Billed by Example Customs");
  await expect(duty).toContainText("Performed by Example Customs");
  await expect(dialog.getByRole("button", { name: "Include charge #67" })).toHaveCount(0);
  await dialog.getByRole("button", { name: "Add charge or reduction" }).click();
  const adjustment = dialog.getByRole("region", { name: /New adjustment/ });
  await adjustment.getByLabel("Description").fill("Reduced volume");
  await adjustment.getByLabel("Effect on bill").selectOption("reduce");
  await adjustment.getByLabel("Type").selectOption("dimensions_adjustment");
  await adjustment.getByLabel("Amount (USD)").fill("153.51");
  await adjustment.getByLabel("Charge date").fill("2026-04-10");
  await next.click();
  await dialog.getByRole("button", { name: "Correct WIRE-5", exact: true }).click();
  await correctWire(dialog);
  await dialog.getByRole("button", { name: "Add missing payment" }).click();
  const card = dialog.getByRole("region", { name: "Missing payment 1" });
  await card.getByLabel("Method").selectOption("credit_card");
  await card.getByLabel("Payment date").fill("2026-04-15");
  await card.getByLabel("Amount (USD)").fill("229.85");
  await card.getByLabel("Payment reference").fill("CAPTURE-42");
  await evidence(dialog);
  await expect(dialog.getByRole("heading", { name: "Review revision" })).toBeVisible();
  await expect(dialog.getByRole("row", { name: /Cash paid/ })).toContainText("$12,772.53");
  await expect(dialog.getByRole("row", { name: /Excess/ })).toContainText("$7,304.57");
  await expect(dialog.getByRole("region", { name: "Shipment cost effect" })).toContainText("Splits kept for charges #67");
  const details = dialog.getByRole("region", { name: "Payment evidence" });
  for (const value of ["WIRE-101", "BANK-101", "2026-01-21", "BANK-5", "Credit card", "CAPTURE-42"]) await expect(details).toContainText(value);
  expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  expect(state.approvals).toHaveLength(0);
  const input = state.previews[0];
  expect(input.charges).toHaveLength(8);
  expect(input.charges?.map(row => [row.chargeId, row.invoiceLineId, row.amountCents])).toEqual([
    [6, 106, 465858], [7, 107, 11112], [8, 108, 17500], [9, 109, 37996], [10, 110, -9500], [11, 111, 7615], [67, null, 762023], [null, null, -15351],
  ]);
  expect(input.paymentPlan).toEqual({ replacePaymentId: 5, payments: [
    { totalAmountCents: 492245, paymentDate: "2026-01-21", paymentMethod: "wire", referenceNumber: "BANK-5" },
    { totalAmountCents: 22985, paymentDate: "2026-04-15", paymentMethod: "credit_card", referenceNumber: "CAPTURE-42" },
  ] });
  await approve(dialog);
  await expect(dialog.getByRole("status")).toContainText("Revision #810 saved");
  expect(state.approvals[0].body).toEqual({ ...input, previewVersion: "b".repeat(64), approvalConfirmed: true });
  await dialog.getByRole("button", { name: "Done" }).click();
  await page.reload();
  const history = page.getByRole("region", { name: "Invoice revision history" });
  await expect(page.getByText("-$153.5100", { exact: true })).toBeVisible();
  await expect(page.getByText("-$153.51", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Shipment costs", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Reload invoice ownership" })).toHaveCount(0);
  await expect(page.getByText("The original invoice is locked after payment.")).toHaveCount(0);
  await expect(page.getByRole("row", { name: /WIRE-5/ })).toContainText("voided");
  await expect(page.getByRole("row", { name: /WIRE-101/ })).toContainText("completed");
  await history.getByText(/Revision #810/).click();
  await expect(history).toContainText("Accounts approver");
  await expect(history).toContainText("Carrier statement 42");
  await expect(history).toContainText("Original payment #5 retired");
  expect(state.failures).toEqual([]);
});

test("a cost revision leaves paid cash intact and discloses a new balance and provisional stock", async ({ page }) => {
  const { dialog, approvals, previews, failures } = await setup(page, { costsOnly: true });
  await expect(page.getByRole("button", { name: "Shipment costs", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Revise invoice" }).click();
  await dialog.getByText("Edit cost").click();
  await dialog.getByLabel("Amount (USD)").fill("120.00");
  await dialog.getByRole("button", { name: "Continue to payments" }).click();
  await expect(dialog.getByRole("region", { name: "WIRE-5" })).toContainText("Keep");
  await evidence(dialog);
  await expect(dialog.getByRole("row", { name: /Balance/ })).toContainText("$20.00");
  await expect(dialog).toContainText("Review the provisional stock value.");
  expect(previews[0].paymentPlan).toEqual({ payments: [] });
  await approve(dialog);
  await expect(dialog.getByRole("status")).toContainText("Revision #810 saved");
  expect(approvals).toHaveLength(1);
  expect(failures).toEqual([]);
});

test("a grouped payment correction keeps exact cents and rejects a misplaced comma before preview", async ({ page }) => {
  const { dialog, approvals, previews, failures } = await setup(page, { paymentsOnly: true });
  await page.getByRole("button", { name: "Correct WIRE-5", exact: true }).click();
  const amount = dialog.getByLabel("Amount (USD)");
  await amount.fill("4,92.45");
  await evidence(dialog);
  await expect(dialog.getByRole("alert")).toContainText("1,000.00");
  expect(previews).toEqual([]);
  await amount.fill("4,922.45");
  await dialog.getByRole("button", { name: "Review changes" }).click();
  await expect(dialog.getByRole("row", { name: /Balance/ })).toContainText("$70.00");
  expect(previews).toHaveLength(1);
  expect(previews[0].paymentPlan).toMatchObject({ replacePaymentId: 5, payments: [{ totalAmountCents: 492245 }] });
  expect(approvals).toEqual([]);
  expect(failures).toEqual([]);
});

test("a payment-only correction keeps the draft after rejection and requires another review", async ({ page }) => {
  const { dialog, approvals, previews, failures } = await setup(page, { paymentsOnly: true, stale: true });
  await expect(page.getByRole("button", { name: "Revise invoice" })).toHaveCount(0);
  await page.getByRole("button", { name: "Correct WIRE-5", exact: true }).click();
  await correctWire(dialog);
  await evidence(dialog);
  await expect(dialog.getByRole("row", { name: /Balance/ })).toContainText("$70.00");
  await approve(dialog);
  await expect(dialog.getByRole("alert")).toContainText("Review it again");
  await expect(dialog.getByRole("button", { name: "Approve revision" })).toBeDisabled();
  await dialog.getByRole("button", { name: "Keep edits and review again" }).click();
  await expect(dialog.getByLabel("Amount (USD)")).toHaveValue("4922.45");
  await expect(dialog.getByLabel("Payment date")).toHaveValue("2026-01-21");
  await expect(dialog.getByLabel("Supporting reference")).toHaveValue("Carrier statement 42");
  await dialog.getByRole("button", { name: "Review changes" }).click();
  await approve(dialog);
  await expect(dialog.getByRole("status")).toContainText("Revision #810 saved");
  expect(approvals).toHaveLength(2);
  expect(approvals[0].key).not.toEqual(approvals[1].key);
  expect(previews[0].charges).toBeNull();
  expect(previews[1]).toEqual({ ...previews[0], sourceVersion: "f".repeat(64) });
  expect(failures).toEqual([]);
});

test("an unknown approval result survives reload and replays the same reviewed request", async ({ page }) => {
  const { dialog, approvals, failures, context } = await setup(page, { paymentsOnly: true, lost: true });
  await page.getByRole("button", { name: "Correct payments" }).click();
  await dialog.getByRole("button", { name: "Correct WIRE-5" }).click();
  await correctWire(dialog);
  await evidence(dialog);
  await approve(dialog);
  await expect(dialog).toContainText("outcome is uncertain");
  await page.reload();
  const recovery = page.getByRole("region", { name: "Recover approval" });
  await expect(recovery).toContainText("Carrier statement 42");
  await expect(page.getByRole("button", { name: "Correct payments" })).toHaveCount(0);
  await recovery.getByRole("button", { name: "Retry saved approval" }).click();
  await expect(page.getByText("Revision #810 confirmed.")).toBeVisible();
  expect(approvals).toHaveLength(2);
  expect(approvals[0].key).toBeTruthy();
  expect(approvals[0]).toEqual(approvals[1]);
  expect(context.history).toHaveLength(1);
  expect(failures).toEqual([]);
});

test("invalid currency, wrong-invoice previews and discarded drafts cannot post", async ({ page }) => {
  const { dialog, previews, approvals, failures } = await setup(page, { paymentsOnly: true, malformed: true });
  await page.getByRole("button", { name: "Correct WIRE-5" }).click();
  await dialog.getByLabel("Amount (USD)").fill("12.345");
  await evidence(dialog);
  await expect(dialog.getByRole("alert")).toContainText("two decimal places");
  expect(previews).toHaveLength(0);
  await correctWire(dialog);
  await dialog.getByRole("button", { name: "Review changes" }).click();
  await expect(dialog.getByRole("alert")).toContainText("differs from the original invoice");
  await expect(dialog.getByRole("button", { name: "Approve revision" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await dialog.getByRole("button", { name: "Keep editing" }).click();
  await expect(dialog.getByLabel("Payment date")).toHaveValue("2026-01-21");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await dialog.getByRole("button", { name: "Discard draft" }).click();
  await expect(dialog).toHaveCount(0);
  expect(approvals).toHaveLength(0);
  expect(failures).toEqual([]);
});

test("staff without approval cannot read privileged revision details or correct payments", async ({ page }) => {
  const state = await setup(page, { allowed: false });
  await expect(page.getByText("Payment History", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: /Correct|Revise invoice/ })).toHaveCount(0);
  expect(state.reads()).toBe(0);
  expect(state.failures).toEqual([]);
});

test("the server can withhold both actions on a paid invoice", async ({ page }) => {
  const state = await setup(page, { blocked: true });
  await expect(page.getByText("Review the open supplier credit.")).toBeVisible();
  await expect(page.getByRole("button", { name: /Correct|Revise invoice/ })).toHaveCount(0);
  expect(state.failures).toEqual([]);
});
