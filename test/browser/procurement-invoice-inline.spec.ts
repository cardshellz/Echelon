import { expect, test } from "@playwright/test";
import { invoiceComparisonLines } from "@shared/procurement/__tests__/invoice-line-comparison.fixture";
import { invoiceAmountPerPiece, type InvoiceQuantityContext } from "@shared/procurement/invoice-quantity-correction";
import { staffAuthorityFixture } from "./fixtures/staff-authority.fixture";
import { installFixtures } from "./procurement-fixtures";

test("a closed 11-line purchase suggests ten PO breakdowns and leaves only the holder discrepancy open", async ({ page }, info) => {
  const failures = await installFixtures(page);
  const writes: string[] = [];
  const reads: number[] = [];
  const sourceVersion = "c".repeat(64);
  const lines = invoiceComparisonLines.map(item => ({
    id: 100 + item.lineNumber, lineNumber: item.lineNumber, productName: item.productName, sku: null,
    purchaseOrderLineId: 200 + item.lineNumber, qtyInvoiced: item.qty, qtyOrdered: item.qty, qtyReceived: item.qty,
    unitCostMills: item.billedRateMills, lineTotalCents: item.billedCents, costComponentEvidence: null, costReviewVersion: sourceVersion,
    matchStatus: item.lineNumber === 8 ? "price_discrepancy" as const : "matched" as const,
    poQuantities: { status: "current", purchaseOrderId: 17, purchaseOrderLineId: 200 + item.lineNumber, orderedQty: item.qty, receivedQty: item.qty },
    poComparison: { sku: item.sku, productCents: item.productCents, packagingCents: item.packagingCents,
      unitCostMills: item.rateMills, lineTotalCents: item.totalCents,
      suggestedCosts: item.lineNumber === 8 ? null : { contractVersion: 1 as const, source: "purchase_order_import" as const,
        packagingTreatment: "separate" as const, productMills: item.productCents * 100, packagingMills: item.packagingCents * 100, adjustmentMills: 0 } },
  }));
  await page.route("**/api/auth/me", route => route.fulfill({ json: staffAuthorityFixture({
    user: { id: "line-editor", username: "test", role: "admin" }, systemRoles: ["admin"], permissions: ["purchasing:view", "purchasing:approve"],
  }) }));
  await page.route("**/api/vendor-invoices/71", route => route.fulfill({ json: {
    id: 71, invoiceNumber: "SAMPLE-71", vendorId: 2, vendorName: "Test supplier", currency: "USD", status: "partially_paid",
    invoicedAmountCents: 6689475, paidAmountCents: 6020100, creditedAmountCents: 0, balanceCents: 669375, lines, payments: [], attachments: [],
    poLinks: [{ id: 1, purchaseOrderId: 17, poNumber: "SAMPLE-PO" }],
  } }));
  await page.route("**/api/vendor-invoice-lines/**", route => {
    const path = new URL(route.request().url()).pathname;
    const line = lines.find(row => path === "/api/vendor-invoice-lines/" + row.id + "/quantity-correction");
    if (!line || route.request().method() !== "GET") {
      writes.push(path);
      return route.abort();
    }
    reads.push(line.id);
    const perPiece = invoiceAmountPerPiece(line.lineTotalCents, line.qtyInvoiced);
    const context: InvoiceQuantityContext = {
      invoiceId: 71, invoiceLineId: line.id, purchaseOrderId: 17, name: line.productName, lineNumber: line.lineNumber,
      sourceVersion, currency: "USD", canApprove: true, closedPurchaseOrder: true, blockedReason: null, suggestedQuantity: line.qtyInvoiced,
      suggestionReason: "The quantities agree.", suggested: null, poComparison: line.poComparison, poLineAmountCents: line.poComparison.lineTotalCents,
      poUnitCostMills: line.poComparison.unitCostMills, tax: { configuredTypeCount: 0, entries: [] },
      current: { invoiceId: 71, invoiceLineId: line.id, purchaseOrderId: 17, sourceVersion,
        beforeQuantity: line.qtyInvoiced, afterQuantity: line.qtyInvoiced, orderedQuantity: line.qtyOrdered, receivedQuantity: line.qtyReceived,
        otherInvoicedQuantity: 0, invoiceAmountCents: 6689475, afterInvoiceAmountCents: 6689475, paidAmountCents: 6020100,
        balanceCents: 669375, afterBalanceCents: 669375, invoiceLineAmountCents: line.lineTotalCents, afterLineAmountCents: line.lineTotalCents,
        recordedUnitCostMills: line.unitCostMills, beforeCostComponents: null, afterCostComponents: null,
        beforeAmountPerPiece: perPiece, afterAmountPerPiece: perPiece, beforeMatch: line.matchStatus, afterMatch: line.matchStatus, remainingIssues: [], warnings: [] },
    };
    return route.fulfill({ json: context });
  });
  await page.goto("/ap-invoices/71?tab=lines");
  const table = page.getByRole("table", { name: "Invoice lines" });
  await expect(table.getByRole("button")).toHaveCount(11);
  await expect(table.getByText("Edit line", { exact: true })).toHaveCount(11);
  await expect(table.getByText(/vs PO/)).toHaveCount(1);
  await expect(table.getByText("+$887.50 vs PO", { exact: true })).toBeVisible();
  await expect(table.getByText("2 · SAMPLE-2", { exact: true })).toBeVisible();
  expect(reads).toEqual([]);
  await table.screenshot({ path: info.outputPath("line-overview.png") });
  await table.getByRole("button", { name: "Edit invoice line for line 2", exact: true }).click();
  const editor = table.getByRole("region", { name: "Edit invoice line 2" });
  await expect(editor.getByText("Suggested from PO · Unconfirmed")).toBeVisible();
  await expect(editor.getByLabel("Product total (USD)")).toHaveValue("5800.0000");
  await expect(editor.getByLabel("Packaging total (USD)")).toHaveValue("585.0000");
  await expect(editor.getByRole("checkbox")).not.toBeChecked();
  await expect(editor.getByRole("button", { name: "Approve & save invoice" })).toHaveCount(0);
  await expect(editor.getByLabel("Why are you changing it?")).toHaveCount(0);
  await expect(editor.getByRole("button", {name: "Add tax"})).toHaveCount(0);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(editor.getByText("Matches billed total")).toBeVisible();
  await editor.scrollIntoViewIfNeeded();
  await page.screenshot({path: info.outputPath("po-suggestion.png")});
  await editor.getByRole("button", {name:"Close invoice editor"}).click();
  await table.getByRole("button", { name: "Edit invoice line for line 8", exact: true }).click();
  const holder = table.getByRole("region", { name: "Edit invoice line 8" });
  await expect(holder.getByLabel("Product total (USD)")).toHaveValue("12557.5000");
  await expect(holder.getByText("Calculated from invoice rate · Unconfirmed")).toBeVisible();
  await expect(holder.getByLabel("Packaging total (USD)")).toHaveValue("");
  await expect(holder.getByText("$830.00 unexplained")).toBeVisible();
  await expect(holder.getByText("The unit price explains $57.50 of the $887.50 difference.", { exact: false })).toBeVisible();
  await expect(holder.getByLabel("Invoice quantity (pieces)")).toHaveValue("25000");
  await expect(holder.getByLabel("Product unit price (USD)")).toHaveValue("0.5023");
  await expect(holder.getByLabel("Invoice line amount (USD)")).toHaveValue("13387.50");
  await holder.scrollIntoViewIfNeeded();
  await page.screenshot({path: info.outputPath("price-exception.png")});
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(reads).toEqual([102, 108]);
  // Selecting a treatment alone cannot erase the unclassified $830.
  const breakdown = holder.getByRole("checkbox", { name: "Include product and packaging amounts in this correction" });
  await breakdown.check();
  await holder.getByLabel("Is packaging included in the product price?", { exact: true }).click();
  await page.getByRole("option", { name: "Yes, packaging is included", exact: true }).click();
  await expect(holder.getByLabel("Invoice line amount (USD)")).toHaveValue("13387.50");
  await expect(holder.getByText("$830.00 unexplained")).toBeVisible();
  await expect(holder.getByRole("button", { name: "Review cost changes" })).toBeDisabled();
  await breakdown.uncheck();
  await holder.getByLabel("Packaging total (USD)").fill("830.00");
  const note = holder.getByLabel("Notes / supplier invoice reference");
  await note.fill("Check supplier invoice before approval");
  await holder.getByLabel("Invoice quantity (pieces)").fill("24000");
  await expect(note).toHaveCount(0);
  await holder.getByLabel("Invoice quantity (pieces)").fill("25000");
  await expect(note).toHaveValue("Check supplier invoice before approval");
  await page.goto("/ap-invoices/71?tab=lines&costLine=102");
  await expect(editor.getByLabel("Packaging total (USD)")).toHaveValue("585.0000");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await editor.getByRole("button", { name: "Close invoice editor" }).click();
  await expect(page).toHaveURL(/\?tab=lines$/);
  await page.goto("/ap-invoices/71?tab=lines&costLine=102&correctLine=108");
  await expect(table.getByText("Edit line", { exact: true })).toHaveCount(11);
  await expect(table.getByRole("region")).toHaveCount(0);
  expect(reads).toEqual([102, 108, 102]);
  expect(writes).toEqual([]);
  expect(failures).toEqual([]);
});
