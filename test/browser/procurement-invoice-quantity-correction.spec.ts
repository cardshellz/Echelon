import { staffAuthorityFixture } from "./fixtures/staff-authority.fixture";
import { expect, test, type Page } from "@playwright/test";
import { invoiceAmountPerPiece, type InvoiceQuantityApprovalRequest, type InvoiceQuantityContext, type InvoiceQuantityPreview, type InvoiceQuantityResult, type InvoiceCorrectionCostComponents } from "../../shared/procurement/invoice-quantity-correction";
import type { InvoiceCostComponentEvidence } from "../../shared/procurement/invoice-cost-evidence";
import { installFixtures, po } from "./procurement-fixtures";
import { normalizePoLinePricing } from "@shared/utils/po-line-pricing";
import { poLineAmountCents, type PoQuantityAmendmentContext, type PoQuantityAmendmentPreview, type PoQuantityPreviewRequest, type PoQuantityApprovalRequest } from "@shared/procurement/po-quantity-amendment";

const initialVersion = "a".repeat(64), nextVersion = "b".repeat(64);
const poPreviewVersion = "c".repeat(64);
const invoicePreviewVersion = "d".repeat(64);
const receiptKey = "invoice-quantity-correction:quantity-admin:72";
async function setup(page: Page, options: { canApprove?: boolean; stale?: boolean; loss?: "once" | "untilReleased"; otherQuantity?: number; disagree?: boolean; openModal?: boolean; multiplePos?: boolean; closedPo?: boolean; poRate?: number; poAllocation?: number; alreadyCorrected?: boolean; skipInitialReview?: boolean; omitPoPreview?: "impact" | "previewVersion"; knownSupplierCosts?: boolean; omitInvoicePreview?: "costing" | "previewVersion" } = {}) {
  const failures = await installFixtures(page);
  let version = initialVersion, stale = options.stale ?? false, acknowledged = options.loss === undefined;
  const otherQuantity = options.otherQuantity ?? 0;
  const poRate = options.poRate ?? 5023;
  const poProductAmount = normalizePoLinePricing({ basis: "per_piece", quantityPieces: 25000, unitCostMills: poRate }).totalProductCostCents;
  const poPackaging = poRate === 5023 ? 83000 : 0;
  const poTotal = poLineAmountCents(poProductAmount, poPackaging, 0, 0);
  const line = { id: 72, lineNumber: 1, purchaseOrderLineId: 18, sku: "QUANTITY-SKU", productName: "Synthetic quantity correction",
    qtyInvoiced: options.alreadyCorrected ? 25000 : 12500, qtyOrdered: 12500, qtyReceived: 25000, unitCostCents: 50, unitCostMills: 5023, lineTotalCents: options.alreadyCorrected ? 1338750 : 669375,
    matchStatus: poRate === 5023 ? "qty_discrepancy" : "price_discrepancy", costComponentEvidence: (options.knownSupplierCosts
      ? { contractVersion: 1, packagingTreatment: "separate", productMills: 62787500, packagingMills: 4150000, adjustmentMills: 0, source: "operator_review" }
      : null) as InvoiceCostComponentEvidence | null,
    poQuantities: { status: "current", purchaseOrderId: 17, purchaseOrderLineId: 18, orderedQty: 25000, receivedQty: options.disagree ? 20000 : 25000 } };
  const invoice = { id: 71, invoiceNumber: "TEST-INV-71", vendorId: 2, vendorName: "Test vendor", status: (options.alreadyCorrected ? "partially_paid" : "paid") as NonNullable<InvoiceQuantityPreview["beforeInvoiceStatus"]>, currency: "USD",
    invoicedAmountCents: line.lineTotalCents, balanceCents: options.alreadyCorrected ? 669375 : 0, paidAmountCents: 669375, attachments: [], payments: [], lines: [line],
    poLinks: [{ id: 1, purchaseOrderId: 17, poNumber: "TEST-PO-17" }, ...(options.multiplePos ? [{ id: 2, purchaseOrderId: 99, poNumber: "TEST-PO-99" }] : [])] };
  const preview = (quantity: number, unitPrice = line.unitCostMills, amount = line.lineTotalCents): InvoiceQuantityPreview => {
    const match = (pieces: number, price = line.unitCostMills) => price !== poRate ? "price_discrepancy" as const
      : pieces + otherQuantity === line.poQuantities.receivedQty && pieces + otherQuantity === 25000 ? "matched" as const : "qty_discrepancy" as const;
    return { invoiceId: 71, invoiceLineId: 72, purchaseOrderId: 17, sourceVersion: version,
      beforeQuantity: line.qtyInvoiced, afterQuantity: quantity, orderedQuantity: 25000, receivedQuantity: line.poQuantities.receivedQty, otherInvoicedQuantity: otherQuantity,
      invoiceLineAmountCents: line.lineTotalCents, invoiceAmountCents: invoice.invoicedAmountCents, paidAmountCents: invoice.paidAmountCents, balanceCents: invoice.balanceCents, recordedUnitCostMills: line.unitCostMills,
      afterLineAmountCents: amount, afterInvoiceAmountCents: invoice.invoicedAmountCents - line.lineTotalCents + amount, afterBalanceCents: invoice.invoicedAmountCents - line.lineTotalCents + amount - invoice.paidAmountCents, afterUnitCostMills: unitPrice, beforeAllocatedToPoCents: options.poAllocation, afterAllocatedToPoCents: options.poAllocation === invoice.invoicedAmountCents ? invoice.invoicedAmountCents - line.lineTotalCents + amount : options.poAllocation, beforeInvoiceStatus: invoice.status, afterInvoiceStatus: amount > line.lineTotalCents ? "partially_paid" : invoice.status, closedPurchaseOrder: options.closedPo === true,
      beforeAmountPerPiece: invoiceAmountPerPiece(line.lineTotalCents, line.qtyInvoiced), afterAmountPerPiece: invoiceAmountPerPiece(amount, quantity),
      beforeMatch: match(line.qtyInvoiced), afterMatch: match(quantity, unitPrice),
      remainingIssues: match(quantity, unitPrice) === "matched" ? [] : [{ invoiceId: 71, lineId: 72, status: match(quantity, unitPrice) }],
      warnings: line.costComponentEvidence ? [] : ["Product and packaging amounts are not confirmed. Review them against the supplier invoice."],
      beforeCostComponents: line.costComponentEvidence, afterCostComponents: line.costComponentEvidence, costComponentsReviewed: false,
    };
  };
  function measuredPreview(quantity: number, unitPrice: number, amount: number, components?: InvoiceCorrectionCostComponents): InvoiceQuantityPreview {
    const result = preview(quantity, unitPrice, amount);
    const after: InvoiceCostComponentEvidence | null = components ? { ...components, contractVersion: 1, source: "operator_review" }
      : amount !== line.lineTotalCents || unitPrice !== line.unitCostMills ? null : line.costComponentEvidence;
    const needsReview = after === null || quantity + otherQuantity !== line.poQuantities.receivedQty;
    const issue = { code: "INVOICE_COMPONENT_REVIEW_REQUIRED", message: "Check the supplier quantity and amounts against the recorded receipt." };
    return { ...result, afterCostComponents: after, costComponentsReviewed: components !== undefined, previewVersion: invoicePreviewVersion,
      costing: { purchaseOrderLineId: 18, needsReview,
        reviewTasks: needsReview ? [{ id: "supplier:18:amounts", title: "Confirm the supplier amounts", explanation: "The invoice is saved. Confirm the product and packaging amounts before inventory costs can be updated." }] : [],
        lots: [], inventoryValues: [], orderCosts: [], historicalCosts: [],
        sourceAmounts: (["product", "packaging"] as const).map(component => ({ component,
          before: { totalMills: null, basePieces: 25000, evidence: "review_required" },
          after: { totalMills: needsReview ? null : after![component === "product" ? "productMills" : "packagingMills"], basePieces: 25000, evidence: needsReview ? "review_required" : "confirmed" },
        })),
        applications: (["product", "packaging"] as const).map(component => ({ component, purchaseOrderLineId: 18, shipmentId: null,
          status: needsReview ? "review_required" : "applied", lotsUpdated: 0, orderCostsUpdated: 0, orderCostDeltaCents: 0, issues: needsReview ? [issue] : [] })),
      } };
  }
  const context = (): InvoiceQuantityContext => ({
    invoiceId: 71, invoiceLineId: 72, purchaseOrderId: 17, lineNumber: 1, name: line.productName, currency: "USD", sourceVersion: version,
    canApprove: options.canApprove !== false, blockedReason: null, closedPurchaseOrder: options.closedPo === true, poUnitCostMills: poRate, poLineAmountCents: poTotal, current: preview(line.qtyInvoiced),
    suggestedQuantity: options.disagree ? null : 25000 - otherQuantity,
    suggestionReason: options.disagree ? "The PO and received quantities differ. Check the supplier invoice before choosing a quantity." : "Suggested from the matching PO and received quantities, after subtracting other invoice lines.",
    suggested: options.disagree ? null : preview(25000 - otherQuantity),
  });
  const commands: Array<{ key: string; body: InvoiceQuantityApprovalRequest }> = [];
  const previews: unknown[] = [], replay = new Map<string, InvoiceQuantityResult>();
  const poCommands: { purchaseOrderId: number; key: string; body: PoQuantityApprovalRequest }[] = [];
  const poPreviews: { purchaseOrderId: number; body: PoQuantityPreviewRequest }[] = [];
  const poContextReads: number[] = [];
  function poContext(purchaseOrderId: number): PoQuantityAmendmentContext {
    return { purchaseOrderId, currency: "USD", sourceVersion: initialVersion, canApprove: options.canApprove !== false,
      blockedReason: null, closedPurchaseOrder: options.closedPo === true,
      invoiceIssues: [{ invoiceId: 71, invoiceNumber: "TEST-INV-71", invoiceLineId: 72, lineNumber: 1, poLineId: 18, name: line.productName,
        status: "qty_discrepancy", invoiceQuantity: 12500, orderedQuantity: 25000, receivedQuantity: 25000, invoiceLineAmountCents: 669375, poLineAmountCents: poTotal, currency: "USD" }],
      lines: [{ id: purchaseOrderId === 17 ? 18 : 19, lineNumber: 1, name: `Synthetic PO ${purchaseOrderId} product`,
        orderQty: 25000, receivedQty: 25000, invoicedQty: 12500, unitCostMills: poRate, totalProductCostCents: poProductAmount,
        packagingCostCents: poPackaging, discountCents: 0, taxCents: 0, componentTotalCents: poTotal, lineType: "product",
        pricing: { basis: "per_piece", quantityPieces: 25000, unitCostMills: poRate }, lineTotalCents: poTotal, status: "received", blockedReason: null }],
    };
  }
  // New reviews require the measured impact and its fingerprint. The shared
  // response type also accepts historical approvals that predate these fields.
  function poPreview(purchaseOrderId: number, body: PoQuantityPreviewRequest): PoQuantityAmendmentPreview & Required<Pick<PoQuantityAmendmentPreview, "impact" | "previewVersion">> {
    const before = poContext(purchaseOrderId).lines[0], change = body.changes[0];
    const pricing = normalizePoLinePricing(change.pricing!);
    const lineTotalCents = poLineAmountCents(pricing.totalProductCostCents, change.packagingCostCents!, change.discountCents!, change.taxCents!);
    const after = { ...before, orderQty: change.quantityPieces, unitCostMills: pricing.unitCostMills,
      totalProductCostCents: pricing.totalProductCostCents, packagingCostCents: change.packagingCostCents!,
      discountCents: change.discountCents!, taxCents: change.taxCents!, componentTotalCents: lineTotalCents, lineTotalCents };
    return { purchaseOrderId, currency: "USD", sourceVersion: body.sourceVersion, reason: body.reason,
      previewVersion: poPreviewVersion,
      impact: {
        quantities: [{
          lineId: before.id, name: before.name,
          ordered: { before: before.orderQty, after: after.orderQty },
          received: before.receivedQty, shipped: 25000, invoiced: before.invoicedQty,
          remainingToReceive: { before: Math.max(0, before.orderQty - before.receivedQty), after: Math.max(0, after.orderQty - before.receivedQty) },
          remainingToShip: { before: Math.max(0, before.orderQty - 25000), after: Math.max(0, after.orderQty - 25000) },
          remainingToInvoice: { before: Math.max(0, before.orderQty - before.invoicedQty), after: Math.max(0, after.orderQty - before.invoicedQty) },
          shipmentCapacityReview: null,
        }],
        receipts: [], settlement: { invoiceCount: 0, paymentCount: 0, creditCount: 0, invoiceCents: 0, paidCents: 0, creditCents: 0, overpaymentCents: 0, openCents: 0, reviewRequired: false }, shipments: [], lots: [], orderCosts: [], historicalCosts: [], applications: [],
      },
      beforeTotalCents: before.lineTotalCents, afterTotalCents: lineTotalCents, beforeStatus: options.closedPo ? "closed" : "received", afterStatus: options.closedPo ? "closed" : "received", closedPurchaseOrder: options.closedPo === true,
      lines: [{ before, after, priceTreatment: change.priceTreatment }], warnings: [], invoiceMatches: [] };
  }
  await page.route("**/api/purchase-orders/**", route => {
    const request = route.request(), match = /^\/api\/purchase-orders\/(17|99)(\/quantity-amendment(?:\/preview)?)?$/.exec(new URL(request.url()).pathname);
    if (!match) return route.fallback();
    const purchaseOrderId = Number(match[1]);
    if (request.method() === "GET" && !match[2]) return route.fulfill({ json: { ...po(purchaseOrderId), status: options.closedPo ? "closed" : "received", physicalStatus: options.closedPo ? "closed" : "received", subtotalCents: poTotal, totalCents: poTotal } });
    if (request.method() === "GET" && match[2] === "/quantity-amendment") { poContextReads.push(purchaseOrderId); return route.fulfill({ json: poContext(purchaseOrderId) }); }
    if (request.method() === "POST" && match[2] === "/quantity-amendment/preview") {
      const body = request.postDataJSON() as PoQuantityPreviewRequest; poPreviews.push({ purchaseOrderId, body });
      const response: PoQuantityAmendmentPreview = poPreview(purchaseOrderId, body);
      if (options.omitPoPreview) delete response[options.omitPoPreview];
      return route.fulfill({ json: response });
    }
    if (request.method() === "POST" && match[2] === "/quantity-amendment") {
      const body = request.postDataJSON() as PoQuantityApprovalRequest;
      poCommands.push({ purchaseOrderId, key: request.headers()["idempotency-key"], body });
      return route.fulfill({ json: { purchaseOrderId, revisionNumber: 1, auditEventId: 610, preview: poPreview(purchaseOrderId, body) } });
    }
    return route.fallback();
  });
  await page.route("**/api/auth/me", (route) => route.fulfill({ json: staffAuthorityFixture({ user: { id: "quantity-admin", username: "test", role: "admin" }, permissions: options.canApprove === false ? ["purchasing:view"] : ["purchasing:view", "purchasing:approve"], systemRoles: ["admin"] }) }));
  await page.route("**/api/vendor-invoices/71", (route) => route.fulfill({ json: invoice }));
  await page.route("**/api/vendor-invoice-lines/72/quantity-correction/preview", (route) => {
    const body = route.request().postDataJSON(); previews.push(body);
    const response = measuredPreview(body.quantityPieces, body.unitCostMills, body.lineTotalCents, body.costComponents);
    if (options.omitInvoicePreview) delete response[options.omitInvoicePreview];
    return route.fulfill({ json: response });
  });
  await page.route("**/api/vendor-invoice-lines/72/quantity-correction", async (route) => {
    if (route.request().method() === "GET") return route.fulfill({ json: context() });
    const key = route.request().headers()["idempotency-key"], body = route.request().postDataJSON() as InvoiceQuantityApprovalRequest;
    commands.push({ key, body });
    if (stale) { stale = false; version = nextVersion; return route.fulfill({ status: 409, json: { error: "The invoice or PO changed. Reload and review the new values.", code: "INVOICE_QUANTITY_STALE" } }); }
    if (!replay.has(key)) {
      const result: InvoiceQuantityResult = { invoiceLineId: 72, auditEventId: 901, preview: measuredPreview(body.quantityPieces, body.unitCostMills!, body.lineTotalCents!, body.costComponents) };
      invoice.invoicedAmountCents = result.preview.afterInvoiceAmountCents!; invoice.balanceCents = result.preview.afterBalanceCents!; invoice.status = result.preview.afterInvoiceStatus!;
      line.lineTotalCents = result.preview.afterLineAmountCents!; line.unitCostMills = result.preview.afterUnitCostMills!;
      line.costComponentEvidence = result.preview.afterCostComponents ?? null;
      line.qtyInvoiced = body.quantityPieces; line.matchStatus = result.preview.afterMatch; version = nextVersion; replay.set(key, result);
    }
    if (!acknowledged) { if (options.loss === "once") acknowledged = true; return route.abort("connectionreset"); }
    return route.fulfill({ json: replay.get(key) });
  });
  await page.goto("/ap-invoices/71?tab=lines");
  if (options.openModal !== false) {
    await page.getByRole("button", { name: "Edit invoice line for line 1", exact: true }).click();
    await expect(page.getByRole("region", { name: /^Edit invoice line \d+$/ })).toBeVisible();
    await expect(page.getByLabel("Invoice quantity (pieces)")).toBeVisible();
    if (options.canApprove !== false && !options.alreadyCorrected && !options.disagree && !options.skipInitialReview) {
      await chooseSuggestedQuantity(page);
      await page.getByRole("button", { name: "Review changes", exact: true }).click();
    }
  }
  return { failures, invoice, commands, previews, poCommands, poPreviews, poContextReads, releaseAcknowledgement: () => { acknowledged = true; } };
}
async function chooseSuggestedQuantity(page: Page) {
  await page.getByRole("button", { name: /^Use [\d,]+ pieces$/ }).click();
}
async function confirmCorrection(page: Page) {
  await page.getByLabel("Why are you changing it?").fill("Checked quantity and pricing against the supplier invoice");
  await approval(page).check();
}
const approval = (page: Page) => page.getByRole("checkbox", { name: "I reviewed these invoice changes." });
const impactRow = (page: Page, name: string) => page.getByRole("table", { name: "Invoice changes" }).getByRole("row").filter({ has: page.getByRole("rowheader", { name, exact: true }) });

for (const recorded of [false, true]) {
  test(`invoice permission rejection ${recorded ? "with a stored receipt allows fresh review" : "without a receipt keeps the original confirmation"}`, async ({ page }) => {
    const proof = await setup(page);
    let denied = true;
    let originalKey: string | undefined;
    await page.route("**/api/vendor-invoice-lines/72/quantity-correction", route => {
      if (route.request().method() !== "POST" || !denied) return route.fallback();
      originalKey = route.request().headers()["idempotency-key"];
      return route.fulfill({ status: 403, ...(recorded ? { headers: { "Idempotency-Replayed": "false" } } : {}),
        json: { code: "INVOICE_QUANTITY_ADMIN_REQUIRED", error: "Current administrator approval is required" } });
    });
    await confirmCorrection(page);
    await page.getByRole("button", { name: "Approve & save invoice", exact: true }).click();
    const retry = page.getByRole("button", { name: "Retry saved confirmation", exact: true });
    const reload = page.getByRole("button", { name: "Reload invoice and review again", exact: true });
    if (recorded) { await expect(reload).toBeVisible(); await expect(retry).toHaveCount(0); }
    else { await expect(retry).toBeVisible(); await expect(reload).toHaveCount(0); }
    expect(proof.commands).toEqual([]);
    if (!recorded) {
      denied = false;
      await retry.click();
      await expect(retry).toHaveCount(0);
      await expect(reload).toHaveCount(0);
      expect(proof.commands).toHaveLength(1);
      expect(proof.commands[0].key).toBe(originalKey);
    }
    expect(proof.failures).toEqual([]);
  });
}

test("prefills the correction and clearly shows quantity and financial impact before approval", async ({ page }, testInfo) => {
  const proof = await setup(page, { skipInitialReview: true });
  await expect(page.getByLabel("Invoice quantity (pieces)")).toHaveValue("12500");
  await expect(page.getByRole("button", { name: "Review changes", exact: true })).toBeDisabled();
  expect(proof.previews).toEqual([]);
  await chooseSuggestedQuantity(page);
  await expect(page.getByLabel("Invoice quantity (pieces)")).toHaveValue("25000");
  await expect(page.getByLabel("Product unit price (USD)")).toHaveValue("0.5023");
  await page.getByRole("button", { name: "Review changes", exact: true }).click();
  await expect(impactRow(page, "Invoice quantity")).toHaveText("Invoice quantity12,50025,000");
  const changes = page.getByRole("table", { name: "Invoice changes", exact: true });
  await expect(changes.getByRole("columnheader", { name: "Current" })).toBeVisible();
  await expect(changes).toHaveCSS("display", "table");
  await expect(impactRow(page, "Line amount per piece")).toHaveText("Line amount per piece$0.535500$0.267750");
  await expect(impactRow(page, "Invoice line amount")).toHaveCount(0);
  await expect(page.getByLabel("Product unit price (USD)")).toHaveCount(0);
  await expect(page.getByRole("group", { name: "Invoice after changes", exact: true })).toContainText("Paid $6,693.75");
  await expect(page.getByRole("region", { name: /^Edit invoice line \d+$/ })).not.toContainText("Packaging treatment");
  await expect(page.getByRole("button", { name: "Approve & save invoice", exact: true })).toBeDisabled();
  expect(proof.commands).toEqual([]);
  await confirmCorrection(page);
  await expect(page.getByRole("button", { name: "Approve & save invoice", exact: true })).toBeEnabled();
  await page.screenshot({ path: testInfo.outputPath("invoice-quantity-before-after.png"), fullPage: true });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.getByRole("button", { name: "Approve & save invoice", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "Invoice correction approved and saved" })).toBeVisible();
  expect(proof.commands).toHaveLength(1);
  expect(proof.commands[0].body).toMatchObject({ sourceVersion: initialVersion, quantityPieces: 25000, approvalConfirmed: true });
  expect(proof.invoice).toMatchObject({ invoicedAmountCents: 669375, paidAmountCents: 669375, balanceCents: 0, lines: [{ qtyInvoiced: 25000, lineTotalCents: 669375, unitCostMills: 5023 }] });
  expect(await page.evaluate((key) => sessionStorage.getItem(key), receiptKey)).toBeNull();
  await page.reload();
  await expect(page.getByText("Qty Mismatch", { exact: true })).toHaveCount(0);
  expect(proof.failures).toEqual([]);
});

test("corrects the invoice and supplier amounts together with one approval on a mobile screen", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const proof = await setup(page, { knownSupplierCosts: true, skipInitialReview: true });
  await chooseSuggestedQuantity(page);
  await expect(page.getByRole("checkbox", { name: "Include product and packaging amounts in this correction" })).toBeChecked();
  await expect(page.getByLabel("Product total (USD)")).toHaveValue("6278.7500");
  await expect(page.getByLabel("Packaging total (USD)")).toHaveValue("415.0000");
  await page.getByLabel("Product total (USD)").fill("12557.50");
  await expect(page.getByLabel("Product unit price (USD)")).toHaveValue("0.5023");
  await page.getByLabel("Packaging total (USD)").fill("830.00");
  await expect(page.getByLabel("Invoice line amount (USD)")).toHaveValue("13387.50");
  await page.getByRole("button", { name: "Review changes", exact: true }).click();
  await expect(page.getByRole("table", { name: "Inventory cost changes", exact: true })).toContainText("12557.50 USD");
  await expect(page.getByRole("table", { name: "Inventory cost changes", exact: true })).toContainText("830.00 USD");
  await confirmCorrection(page);
  await page.getByRole("button", { name: "Approve & save invoice", exact: true }).click();
  await expect(page.getByText("Supplier costs are posted.", { exact: true })).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "Approval record #901" })).toBeVisible();
  expect(proof.commands).toHaveLength(1);
  expect(proof.commands[0].body).toMatchObject({ previewVersion: invoicePreviewVersion, quantityPieces: 25000, lineTotalCents: 1338750,
    costComponents: { packagingTreatment: "separate", productMills: 125575000, packagingMills: 8300000, adjustmentMills: 0 } });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.getByRole("region", { name: /^Edit invoice line \d+$/ }).screenshot({ path: testInfo.outputPath("invoice-and-inventory-costs-mobile.png") });
  expect(proof.failures).toEqual([]);
});

for (const omitted of ["costing", "previewVersion"] as const) {
  test(`refuses a document-only preview missing ${omitted}`, async ({ page }) => {
    const proof = await setup(page, { skipInitialReview: true, omitInvoicePreview: omitted });
    await chooseSuggestedQuantity(page);
    await page.getByRole("button", { name: "Review changes", exact: true }).click();
    await expect(page.getByRole("region", { name: /^Edit invoice line \d+$/ }).getByRole("alert")).toContainText("inventory cost preview is unavailable");
    await expect(page.getByRole("button", { name: "Approve & save invoice", exact: true })).toHaveCount(0);
    expect(proof.commands).toEqual([]);
  });
}

test("allows an override only after updating the preview and rechecking confirmation", async ({ page }) => {
  const proof = await setup(page);
  await confirmCorrection(page);
  await page.getByRole("button", { name: "Keep editing", exact: true }).click();
  await page.getByLabel("Invoice quantity (pieces)").fill("20000");
  await expect(page.getByRole("button", { name: "Approve & save invoice", exact: true })).toHaveCount(0);
  await expect(approval(page)).toHaveCount(0);
  await page.getByRole("button", { name: "Review changes", exact: true }).click();
  await expect(impactRow(page, "Invoice quantity")).toHaveText("Invoice quantity12,50020,000");
  await expect(approval(page)).not.toBeChecked();
  await expect(page.getByText("After this change, 1 invoice line(s) on this PO still need review.")).toBeVisible();
  await confirmCorrection(page);
  await page.getByRole("button", { name: "Approve & save invoice", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "Invoice correction approved and saved" })).toBeVisible();
  expect(proof.previews.at(-1)).toEqual({ sourceVersion: initialVersion, quantityPieces: 20000, unitCostMills: 5023, lineTotalCents: 669375 });
  expect(proof.commands[0].body.quantityPieces).toBe(20000); expect(proof.failures).toEqual([]);
});

test("keeps inspection available but prevents nonadmins from changing the quantity", async ({ page }) => {
  const proof = await setup(page, { canApprove: false });
  await expect(page.getByRole("region", { name: /^Edit invoice line \d+$/ }).getByRole("alert")).toContainText("An Administrator");
  await expect(page.getByLabel("Invoice quantity (pieces)")).toBeDisabled();
  await expect(page.getByRole("button", { name: "Approve & save invoice", exact: true })).toHaveCount(0);
  expect(proof.commands).toEqual([]); expect(proof.previews).toEqual([]); expect(proof.failures).toEqual([]);
});

test("retries a lost acknowledgement with the same exact confirmation", async ({ page }) => {
  const proof = await setup(page, { loss: "once" });
  await confirmCorrection(page); await page.getByRole("button", { name: "Approve & save invoice", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "Invoice correction approved and saved" })).toBeVisible();
  expect(proof.commands).toHaveLength(2); expect(proof.commands[0]).toEqual(proof.commands[1]); expect(proof.failures).toEqual([]);
});

test("recovers a saved confirmation after reload even when the committed change already cleared the mismatch", async ({ page }) => {
  const proof = await setup(page, { loss: "untilReleased" });
  await confirmCorrection(page); await page.getByRole("button", { name: "Approve & save invoice", exact: true }).click();
  await expect.poll(() => proof.commands.length).toBe(1);
  await page.reload(); proof.releaseAcknowledgement();
  await page.getByRole("button", { name: "Verify invoice correction for line 1" }).click();
  await expect(impactRow(page, "Invoice quantity")).toHaveText("Invoice quantity12,50025,000");
  await page.getByRole("button", { name: "Retry saved confirmation", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "Invoice correction approved and saved" })).toBeVisible();
  expect(proof.commands).toHaveLength(2); expect(proof.commands[0]).toEqual(proof.commands[1]); expect(proof.failures).toEqual([]);
});

test("requires explicit reload after a stale source response and keeps the reviewed values visible", async ({ page }) => {
  const proof = await setup(page, { stale: true });
  await confirmCorrection(page); await page.getByRole("button", { name: "Approve & save invoice", exact: true }).click();
  await expect(page.getByRole("region", { name: /^Edit invoice line \d+$/ }).getByRole("alert")).toContainText("Reload and review");
  await expect(impactRow(page, "Invoice quantity")).toHaveText("Invoice quantity12,50025,000");
  await expect(page.getByRole("button", { name: "Approve & save invoice", exact: true })).toBeDisabled();
  await page.getByRole("button", { name: "Reload invoice and review again" }).click();
  await page.getByRole("button", { name: "Edit invoice line for line 1", exact: true }).click();
  await chooseSuggestedQuantity(page);
  await page.getByRole("button", { name: "Review changes", exact: true }).click();
  await confirmCorrection(page); await page.getByRole("button", { name: "Approve & save invoice", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "Invoice correction approved and saved" })).toBeVisible();
  expect(proof.commands.map(({ body }) => body.sourceVersion)).toEqual([initialVersion, nextVersion]);
  expect(proof.commands[0].key).not.toBe(proof.commands[1].key); expect(proof.failures).toEqual([]);
});

test("subtracts other bill coverage from the suggested quantity", async ({ page }) => {
  const proof = await setup(page, { otherQuantity: 5000 });
  await expect(impactRow(page, "Invoice quantity")).toHaveText("Invoice quantity12,50020,000");
  await expect(page.getByText("Other invoice lines already cover 5,000 pieces.")).toBeVisible();
  expect(proof.commands).toEqual([]); expect(proof.failures).toEqual([]);
});

test("does not invent a default when the PO and receipt disagree", async ({ page }) => {
  const proof = await setup(page, { disagree: true });
  await expect(page.getByLabel("Invoice quantity (pieces)")).toHaveValue("12500");
  await expect(page.getByText("The PO and received quantities differ. Check the supplier invoice before choosing a quantity.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Approve & save invoice", exact: true })).toHaveCount(0);
  expect(proof.commands).toEqual([]); expect(proof.failures).toEqual([]);
});

test("keeps the confirmation action visible within a short screen while details scroll", async ({ page }) => {
  await page.setViewportSize({ width: page.viewportSize()!.width, height: 560 });
  const proof = await setup(page);
  const confirm = page.getByRole("button", { name: "Approve & save invoice", exact: true });
  // The reviewed values and confirmation controls must fit on short screens.
  await expect.poll(async () => (await confirm.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);
  const box = await confirm.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.y).toBeGreaterThanOrEqual(0); expect(box!.y + box!.height).toBeLessThanOrEqual(560);
  expect(box!.height).toBeGreaterThanOrEqual(44);
  const checkbox = await approval(page).boundingBox(), reason = await page.getByLabel("Why are you changing it?").boundingBox();
  expect(checkbox).not.toBeNull(); expect(checkbox!.y).toBeGreaterThanOrEqual(0); expect(checkbox!.y + checkbox!.height).toBeLessThanOrEqual(560);
  expect(reason).not.toBeNull(); expect(reason!.y).toBeGreaterThanOrEqual(0); expect(reason!.y + reason!.height).toBeLessThanOrEqual(560);
  await page.getByRole("button", { name: "Keep editing", exact: true }).click();
  await page.getByLabel("Invoice quantity (pieces)").fill("20000");
  await page.getByRole("button", { name: "Review changes", exact: true }).click();
  const after = await confirm.boundingBox();
  expect(after!.y + after!.height).toBeLessThanOrEqual(560); expect(proof.failures).toEqual([]);
});

test("blocks a corrupt browser confirmation receipt instead of silently creating another command", async ({ page }) => {
  const proof = await setup(page);
  await page.evaluate((key) => sessionStorage.setItem(key, "broken receipt"), receiptKey);
  await page.getByRole("button", { name: "Close invoice editor", exact: true }).click();
  await page.getByRole("button", { name: "Edit invoice line for line 1", exact: true }).click();
  await expect(page.getByRole("region", { name: /^Edit invoice line \d+$/ }).getByRole("alert")).toContainText("saved confirmation could not be read");
  await expect(page.getByRole("button", { name: "Approve & save invoice", exact: true })).toHaveCount(0);
  expect(proof.commands).toEqual([]); expect(proof.failures).toEqual([]);
});


test("edits and saves the linked PO directly from a paid invoice without changing its invoice quantity or amount", async ({ page }) => {
  const proof = await setup(page, { openModal: false, poRate: 5000 });
  await page.getByRole("link", { name: "Edit PO TEST-PO-17", exact: true }).click();
  const editor = page.getByRole("dialog");
  await expect(editor.getByRole("heading", { name: "Edit purchase order", exact: true })).toBeVisible();
  await expect(editor.getByLabel("Quantity (pieces)")).toHaveValue("25000");
  await expect(editor.getByLabel("Product price per piece (USD)")).toHaveValue("0.5000");
  expect(proof.commands).toEqual([]); expect(proof.poCommands).toEqual([]);
  await editor.getByLabel("Product price per piece (USD)").fill("0.5355");
  await editor.getByLabel("Reason for editing / supplier reference").fill("Supplier confirmed the corrected PO price");
  await editor.getByRole("button", { name: "Review changes", exact: true }).click();
  await expect(editor.getByText("PO total: 12500.00 → 13387.50 USD", { exact: true })).toBeVisible();
  await expect(editor.getByRole("region", { name: "Dependent quantity and cost changes" }))
    .toContainText("Actual quantities: 25,000 received · 25,000 shipped · 12,500 invoiced");
  expect(proof.poCommands).toEqual([]);
  await editor.getByLabel("I reviewed these changes and the new PO total.").check();
  await editor.getByRole("button", { name: "Approve & save PO", exact: true }).click();
  await expect(editor.getByRole("status")).toContainText("approved and saved as revision 1");
  expect(proof.poCommands).toHaveLength(1);
  expect(proof.poCommands[0]).toMatchObject({ purchaseOrderId: 17, body: { sourceVersion: initialVersion, previewVersion: poPreviewVersion, changes: [{ lineId: 18, quantityPieces: 25000, priceTreatment: "edit_line", pricing: { basis: "per_piece", unitCostMills: 5355 }, packagingCostCents: 0, discountCents: 0, taxCents: 0 }] } });
  expect(proof.commands).toEqual([]);
  expect(proof.invoice).toMatchObject({ invoicedAmountCents: 669375, paidAmountCents: 669375, balanceCents: 0, lines: [{ qtyInvoiced: 12500, lineTotalCents: 669375 }] });
  await editor.getByRole("button", { name: "Close", exact: true }).click();
  expect(new URL(page.url()).searchParams.has("editPo")).toBe(false);
  await page.getByRole("link", { name: "Back to invoice #71", exact: true }).click();
  await expect(page).toHaveURL(/\/ap-invoices\/71\?tab=lines$/);
  await expect(page.getByRole("link", { name: "Edit PO TEST-PO-17", exact: true })).toBeVisible();
  expect(proof.failures).toEqual([]);
});

for (const omitted of ["impact", "previewVersion"] as const) {
  test(`invoice-to-PO editing blocks approval when the preview omits ${omitted}`, async ({ page }) => {
    const proof = await setup(page, { openModal: false, omitPoPreview: omitted });
    await page.getByRole("link", { name: "Edit PO TEST-PO-17", exact: true }).click();
    const editor = page.getByRole("dialog");
    await editor.getByLabel("Product price per piece (USD)").fill("0.5355");
    await editor.getByLabel("Reason for editing / supplier reference").fill("Supplier confirmed the corrected purchase price");
    await editor.getByRole("button", { name: "Review changes", exact: true }).click();
    await expect(editor.getByRole("alert")).toHaveText("The complete quantity and cost preview could not be loaded. Reload the PO before approving.");
    await expect(editor.getByLabel("I reviewed these changes and the new PO total.")).toHaveCount(0);
    await expect(editor.getByRole("button", { name: "Approve & save PO", exact: true })).toHaveCount(0);
    expect(proof.poPreviews).toHaveLength(1);
    expect(proof.poCommands).toEqual([]); expect(proof.commands).toEqual([]);
    expect(proof.invoice).toMatchObject({ invoicedAmountCents: 669375, paidAmountCents: 669375, balanceCents: 0, lines: [{ qtyInvoiced: 12500, lineTotalCents: 669375 }] });
    expect(proof.failures).toEqual([]);
  });
}

test("switches the inline invoice editor straight to the PO editor with visible actions", async ({ page }, testInfo) => {
  const proof = await setup(page, { skipInitialReview: true });
  const editPo = page.getByRole("region", { name: /^Edit invoice line \d+$/ }).getByRole("button", { name: "Edit PO", exact: true });
  await expect(editPo).toBeVisible();
  await expect.poll(async () => (await editPo.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);
  await editPo.click();
  await expect(page.getByRole("heading", { name: "Edit invoice line · Line 1", exact: true })).toHaveCount(0);
  const editor = page.getByRole("dialog");
  await expect(editor.getByRole("heading", { name: "Edit purchase order", exact: true })).toBeVisible();
  await expect(editor.getByLabel("Product price per piece (USD)")).toBeEditable();
  await expect(editor.getByRole("button", { name: "Review changes", exact: true })).toBeVisible();
  await editor.screenshot({ path: testInfo.outputPath("edit-po-from-invoice.png") });
  expect(proof.poContextReads).toEqual([17]);
  expect(proof.commands).toEqual([]); expect(proof.poCommands).toEqual([]); expect(proof.poPreviews).toEqual([]);
  expect(proof.failures).toEqual([]);
});

test("opens the chosen PO on a multi-PO invoice rather than selecting the first linked PO", async ({ page }) => {
  const proof = await setup(page, { openModal: false, multiplePos: true });
  await page.getByRole("link", { name: "Edit PO TEST-PO-99", exact: true }).click();
  await expect(page.getByRole("dialog").getByText("Line 1 · Synthetic PO 99 product", { exact: true })).toBeVisible();
  expect(new URL(page.url()).pathname).toBe("/purchase-orders/99");
  expect(proof.poContextReads).toEqual([99]); expect(proof.poCommands).toEqual([]); expect(proof.commands).toEqual([]);
  expect(proof.failures).toEqual([]);
});

test("direct PO edit navigation keeps the administrator approval gate", async ({ page }) => {
  const proof = await setup(page, { openModal: false, canApprove: false });
  await page.getByRole("link", { name: "Edit PO TEST-PO-17", exact: true }).click();
  await expect(page.getByRole("dialog").getByRole("alert")).toContainText("current Administrator");
  await expect(page.getByRole("dialog").getByRole("button", { name: "Review changes", exact: true })).toHaveCount(0);
  expect(proof.poCommands).toEqual([]); expect(proof.poPreviews).toEqual([]); expect(proof.commands).toEqual([]);
  expect(proof.failures).toEqual([]);
});

test("direct PO edit navigation allows an audited edit to a closed PO", async ({ page }) => {
  const proof = await setup(page, { openModal: false, closedPo: true });
  await page.getByRole("link", { name: "Edit PO TEST-PO-17", exact: true }).click();
  const editor = page.getByRole("dialog");
  await expect(editor.getByText("Editing a closed PO. Saving keeps it closed and does not change receipts, invoices or payments.", { exact: true })).toBeVisible();
  await editor.getByLabel("Product price per piece (USD)").fill("0.5355");
  await editor.getByLabel("Reason for editing / supplier reference").fill("Supplier confirmed the corrected closed purchase price");
  await editor.getByRole("button", { name: "Review changes", exact: true }).click();
  await expect(editor.getByRole("region", { name: "Dependent quantity and cost changes" }))
    .toContainText("Actual quantities: 25,000 received · 25,000 shipped · 12,500 invoiced");
  expect(proof.poCommands).toEqual([]);
  await editor.getByLabel("I approve these changes to the closed PO and its total.").check();
  await editor.getByRole("button", { name: "Approve & save PO", exact: true }).click();
  await expect(editor.getByRole("status")).toContainText("approved and saved");
  expect(proof.poCommands[0].body).toMatchObject({
    closedPurchaseOrderConfirmed: true, sourceVersion: initialVersion, previewVersion: poPreviewVersion,
  });
  expect(proof.commands).toEqual([]);
  expect(proof.invoice.lines[0].qtyInvoiced).toBe(12500);
  expect(proof.poCommands).toHaveLength(1); expect(proof.poPreviews).toHaveLength(1); expect(proof.commands).toEqual([]);
  expect(proof.failures).toEqual([]);
});

test("rejects a mismatched invoice-line context before exposing its PO edit action", async ({ page }) => {
  const proof = await setup(page, { openModal: false });
  await page.route("**/api/vendor-invoice-lines/72/quantity-correction", route => route.fulfill({ json: {
    invoiceId: 71, invoiceLineId: 73, purchaseOrderId: 99, lineNumber: 2, name: "Incorrect line context", currency: "USD", sourceVersion: initialVersion,
    canApprove: true, blockedReason: null, suggestedQuantity: null, suggestionReason: "Check the supplier invoice.",
    current: { invoiceId: 71, invoiceLineId: 73, purchaseOrderId: 99, sourceVersion: initialVersion, beforeQuantity: 12500, afterQuantity: 12500,
      orderedQuantity: 25000, receivedQuantity: 25000, otherInvoicedQuantity: 0, invoiceLineAmountCents: 669375, invoiceAmountCents: 669375,
      paidAmountCents: 669375, balanceCents: 0, recordedUnitCostMills: 5023, beforeAmountPerPiece: "0.535500", afterAmountPerPiece: "0.535500",
      beforeMatch: "qty_discrepancy", afterMatch: "qty_discrepancy", remainingIssues: [], warnings: [] }, suggested: null,
  } }));
  await page.getByRole("button", { name: "Edit invoice line for line 1", exact: true }).click();
  await expect(page.getByRole("region", { name: /^Edit invoice line \d+$/ }).getByRole("alert")).toContainText("does not match this invoice line");
  await expect(page.getByRole("region", { name: /^Edit invoice line \d+$/ }).getByRole("button", { name: "Edit PO", exact: true })).toHaveCount(0);
  expect(proof.poContextReads).toEqual([]); expect(proof.poCommands).toEqual([]); expect(proof.commands).toEqual([]);
  expect(proof.failures).toEqual([]);
});

test("reviews a paid invoice amount correction on a closed PO and shows the resulting balance", async ({ page }, testInfo) => {
  const proof = await setup(page, { closedPo: true, poRate: 5000, poAllocation: 669375, skipInitialReview: true });
  await chooseSuggestedQuantity(page);
  await page.getByLabel("Product unit price (USD)").fill("0.5355");
  await page.getByLabel("Invoice line amount (USD)").fill("13387.50");
  await page.getByRole("button", { name: "Review changes", exact: true }).click();
  await expect(impactRow(page, "Invoice line amount")).toHaveText("Invoice line amount$6,693.75$13,387.50");
  await expect(impactRow(page, "Balance")).toHaveText("Balance$0.00$6,693.75");
  await expect(impactRow(page, "Match result")).toHaveText("Match resultPrice mismatchPrice mismatch");
  await expect(impactRow(page, "Allocated to this PO")).toHaveText("Allocated to this PO$6,693.75$13,387.50");
  await page.getByLabel("Why are you changing it?").fill("Confirmed the corrected amount on the supplier invoice");
  await page.getByRole("checkbox", { name: "I approve these invoice changes on the closed PO." }).check();
  await page.getByRole("region", { name: /^Edit invoice line \d+$/ }).screenshot({ path: testInfo.outputPath("invoice-amount-correction.png") });
  await page.getByRole("button", { name: "Approve & save invoice", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "Invoice correction approved and saved" })).toBeVisible();
  expect(proof.commands[0].body).toMatchObject({ quantityPieces: 25000, unitCostMills: 5355, lineTotalCents: 1338750, closedPurchaseOrderConfirmed: true });
  expect(proof.invoice).toMatchObject({ invoicedAmountCents: 1338750, paidAmountCents: 669375, balanceCents: 669375, status: "partially_paid" });
  expect(proof.failures).toEqual([]);
});

test("shows the invoice mismatch in the PO editor and links directly to that invoice line", async ({ page }) => {
  const proof = await setup(page, { openModal: false });
  await page.getByRole("link", { name: "Edit PO TEST-PO-17", exact: true }).click();
  const poEditor = page.getByRole("dialog");
  await expect(poEditor).toContainText("12,500"); await expect(poEditor).toContainText("25,000");
  await poEditor.getByRole("link", { name: "Correct invoice", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Edit invoice line · Line 1", exact: true })).toBeVisible();
  expect(new URL(page.url()).searchParams.get("correctLine")).toBe("72");
  expect(proof.commands).toEqual([]); expect(proof.poCommands).toEqual([]); expect(proof.failures).toEqual([]);
});

test("explains unchanged saved invoice values without submitting a no-op review", async ({ page }, testInfo) => {
  const proof = await setup(page, { alreadyCorrected: true, closedPo: true, poRate: 5000 });
  await expect(page.getByRole("status").filter({ hasText: "No changes to save" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Review changes", exact: true })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Approve & save invoice", exact: true })).toHaveCount(0);
  await page.getByLabel("Invoice line amount (USD)").fill("013387.5");
  await expect(page.getByRole("status").filter({ hasText: "No changes to save" })).toBeVisible();
  expect(proof.previews).toEqual([]); expect(proof.commands).toEqual([]);
  await page.getByRole("region", { name: /^Edit invoice line \d+$/ }).screenshot({ path: testInfo.outputPath("saved-invoice-no-changes.png") });
  expect(proof.failures).toEqual([]);
});

test("allows manual unit-price edits after quantity and billed amount were already corrected", async ({ page }, testInfo) => {
  const proof = await setup(page, { alreadyCorrected: true, closedPo: true, poRate: 5000 });
  await page.getByLabel("Product unit price (USD)").fill("0.5355");
  await expect(page.getByRole("status").filter({ hasText: "Review your changes before saving" })).toBeVisible();
  await page.getByRole("button", { name: "Review changes", exact: true }).click();
  await expect(impactRow(page, "Unit price")).toHaveText("Unit price0.5023 USD0.5355 USD");
  await expect(impactRow(page, "Unit price")).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole("group", { name: "Invoice after changes", exact: true })).toBeInViewport({ ratio: 1 });
  await expect(page.getByLabel("Product unit price (USD)")).toHaveCount(0);
  await expect(impactRow(page, "Invoice line amount")).toHaveCount(0);
  await expect(page.getByRole("table", { name: "Invoice changes" }).getByRole("row")).toHaveCount(3);
  await expect(page.getByRole("group", { name: "Invoice after changes", exact: true })).toContainText("Total $13,387.50");
  await expect(page.getByRole("checkbox", { name: "I approve these invoice changes on the closed PO." })).toBeInViewport();
  await page.getByLabel("Why are you changing it?").fill("Confirmed the corrected amount on the supplier invoice");
  await page.getByRole("checkbox", { name: "I approve these invoice changes on the closed PO." }).check();
  await expect(page.getByRole("button", { name: "Approve & save invoice", exact: true })).toBeEnabled();
  await page.getByRole("region", { name: /^Edit invoice line \d+$/ }).screenshot({ path: testInfo.outputPath("manual-invoice-edit-review.png") });
  await page.getByRole("button", { name: "Approve & save invoice", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "Invoice correction approved and saved" })).toBeVisible();
  expect(proof.commands).toHaveLength(1); expect(proof.commands[0].body).toMatchObject({ quantityPieces: 25000, unitCostMills: 5355, lineTotalCents: 1338750, closedPurchaseOrderConfirmed: true });
  expect(proof.invoice).toMatchObject({ invoicedAmountCents: 1338750, paidAmountCents: 669375, balanceCents: 669375 });
  expect(proof.failures).toEqual([]);
});

test("identifies invalid money and a missing reason before issuing a financial command", async ({ page }) => {
  const proof = await setup(page, { alreadyCorrected: true });
  await page.getByLabel("Invoice line amount (USD)").fill("13387.501");
  await expect(page.getByRole("status").filter({ hasText: "Line amount:" })).toContainText("at most 2 decimal places");
  await expect(page.getByRole("button", { name: "Review changes", exact: true })).toBeDisabled();
  expect(proof.previews).toEqual([]);
  await page.getByLabel("Invoice line amount (USD)").fill("13337.50");
  await expect(page.getByRole("button", { name: "Review changes", exact: true })).toBeDisabled();
  await expect(page.getByText(/include the supplier breakdown to explain/)).toBeVisible();
  expect(proof.previews).toEqual([]);
  await page.getByLabel("Product unit price (USD)").fill("0.5335");
  await page.getByRole("button", { name: "Review changes", exact: true }).click();
  await page.getByLabel("Why are you changing it?").fill("");
  await expect(page.getByRole("status").filter({ hasText: "Enter a reason" })).toBeVisible();
  await expect(approval(page)).toBeDisabled();
  await expect(page.getByRole("button", { name: "Approve & save invoice", exact: true })).toBeDisabled();
  expect(proof.commands).toEqual([]); expect(proof.failures).toEqual([]);
});
