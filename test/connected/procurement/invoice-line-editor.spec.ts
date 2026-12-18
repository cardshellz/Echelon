import { test, expect, login } from "./fixtures";

test("one inline invoice editor reads the PO proposal and price exception without posting changes", async ({ page, backend }, info) => {
  const admin = backend.actors.find(actor => actor.id === "connected-admin");
  if (!admin) throw new Error("Missing connected administrator");
  const ids = await backend.control<{ invoiceId: number; matchedLineId: number; varianceLineId: number }>(
    "seed-invoice-line-comparison", {},
  );
  await login(page, backend, admin);
  const before = await backend.control("workflow-state");
  const requests: string[] = [];
  page.on("request", request => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith("/api/") && (request.method() !== "GET" || path.endsWith("/quantity-correction"))) {
      requests.push(request.method() + " " + path);
    }
  });
  await page.goto(backend.url + "/ap-invoices/" + ids.invoiceId + "?tab=lines");
  const table = page.getByRole("table", { name: "Invoice lines" });
  await expect(table.getByRole("button", { name: /^Edit invoice line for line / })).toHaveCount(11);
  await expect(table.getByText("+$887.50 vs PO", { exact: true })).toBeVisible();
  await expect(table.getByText(/vs PO/)).toHaveCount(1);
  expect(requests).toEqual([]);
  await table.screenshot({ path: info.outputPath("invoice-lines.png") });

  for (const lineNumber of [2, 8]) {
    await table.getByRole("button", { name: "Edit invoice line for line " + lineNumber, exact: true }).click();
    const editor = table.getByRole("region", { name: "Edit invoice line " + lineNumber, exact: true });
    const matched = lineNumber === 2;
    await expect(editor.getByLabel("Product total (USD)")).toHaveValue(matched ? "5800.0000" : "12557.5000");
    await expect(editor.getByLabel("Packaging total (USD)")).toHaveValue(matched ? "585.0000" : "");
    await expect(editor.getByText(matched ? "Suggested from PO · Unconfirmed" : "Calculated from invoice rate · Unconfirmed")).toBeVisible();
    await expect(editor.getByText(matched ? "Matches billed total" : "$830.00 unexplained")).toBeVisible();
    if (!matched) await expect(editor.getByText("The unit price explains $57.50 of the $887.50 difference.", { exact: false })).toBeVisible();
    await expect(editor.getByRole("checkbox")).not.toBeChecked();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await editor.screenshot({ path: info.outputPath("invoice-line-" + lineNumber + ".png") });
    await editor.getByRole("button", { name: "Close invoice editor" }).click();
    await expect(editor).toHaveCount(0);
  }
  expect(requests).toEqual([ids.matchedLineId, ids.varianceLineId].map(id => `GET /api/vendor-invoice-lines/${id}/quantity-correction`));
  expect(await backend.control("workflow-state")).toEqual(before);
});

type Row = Record<string, unknown>;
interface CorrectionState {
  invoiceLines: Row[]; invoices: Row[];
  payments: Row[]; paymentAllocations: Row[];
  purchaseLines: Row[]; receivingLines: Row[];
  lots: Row[]; transactions: Row[]; quantityCommands: Row[];
  commands: Row[];
}

test("a saved product total repairs the stale rate on line 8 with one reviewed correction", async ({ page, backend }, info) => {
  const actor = backend.actors.find(row => row.id === "connected-admin");
  if (!actor) throw new Error("Missing connected administrator");
  const ids = await backend.control<{ invoiceId: number; varianceLineId: number }>(
    "seed-invoice-line-comparison", { scenario: "stale_product_rate" },
  );
  await login(page, backend, actor);
  const read = () => backend.control<CorrectionState>("workflow-state");
  const before = await read();
  const line = (state: CorrectionState) => state.invoiceLines.find(row => row.id === ids.varianceLineId);
  const bill = (state: CorrectionState) => state.invoices.find(row => row.id === ids.invoiceId);
  const amounts = { invoiced_amount_cents: 6600725, paid_amount_cents: 6020100, balance_cents: 580625, status: "partially_paid" };
  const product = { qty_invoiced: 25000, line_total_cents: 1250000,
    cost_component_evidence: { productMills: 125000000, packagingMills: 0, adjustmentMills: 0, packagingTreatment: "included_in_product" } };
  expect(line(before)).toMatchObject({ ...product, unit_cost_mills: 5023, match_status: "price_discrepancy" });
  expect(bill(before)).toMatchObject(amounts);

  await page.goto(backend.url + "/ap-invoices/" + ids.invoiceId + "?tab=lines");
  const table = page.getByRole("table", { name: "Invoice lines", exact: true });
  const open = table.getByRole("button", { name: "Edit invoice line for line 8", exact: true });
  await expect(table.getByText("Product price $0.5023 vs PO $0.5000")).toBeVisible();
  await open.click();
  const editor = table.getByRole("region", { name: "Edit invoice line 8", exact: true });
  const rate = editor.getByLabel("Product unit price (USD)", { exact: true });
  const total = editor.getByLabel("Product total (USD)", { exact: true });
  const billed = editor.getByLabel("Invoice line amount (USD)", { exact: true });
  const repair = editor.getByRole("button", { name: "Use product total", exact: true });
  await expect(rate).toHaveValue("0.5023");
  await expect(total).toHaveValue("12500.0000");
  await expect(billed).toHaveValue("12500.00");
  await expect(repair).toBeVisible();
  await expect(editor.getByText("Check product price")).toBeVisible();
  await expect(editor.getByText("Matches billed total")).toHaveCount(0);
  await editor.screenshot({ path: info.outputPath("stale-product-rate.png") });

  // Change each input independently before discarding the draft. A single
  // ten-thousandth of a dollar must survive extension over 25,000 pieces.
  await billed.fill("");
  await billed.pressSequentially("12502.50");
  await expect(billed).toHaveValue("12502.50");
  await expect(rate).toHaveValue("0.5001");
  await expect(total).toHaveValue("12502.5000");
  await total.fill("12750.00");
  await expect(rate).toHaveValue("0.5100");
  await expect(billed).toHaveValue("12750.00");
  await rate.fill("0.5001");
  await expect(total).toHaveValue("12502.5000");
  await expect(billed).toHaveValue("12502.50");
  await editor.getByRole("button", { name: "Close invoice editor" }).click();
  await open.click();
  await expect(rate).toHaveValue("0.5023");
  await repair.click();
  await expect(rate).toHaveValue("0.5000");
  await expect(total).toHaveValue("12500.0000");
  await expect(billed).toHaveValue("12500.00");
  await editor.getByRole("button", { name: "Review changes", exact: true }).click();
  const changes = editor.getByRole("table", { name: "Invoice changes" });
  await expect(changes.getByRole("row", { name: /Unit price/i })).toContainText("0.5023 USD");
  await expect(changes.getByRole("row", { name: /Unit price/i })).toContainText("0.5000 USD");
  await expect(changes.getByRole("row", { name: /Match result/ })).toContainText("Matched");
  expect(await read()).toEqual(before);
  await editor.getByLabel("Why are you changing it?").fill("Verified product total and quantity against the supplier invoice.");
  await editor.getByRole("checkbox", { name: "I approve these invoice changes on the closed PO." }).check();
  await editor.screenshot({ path: info.outputPath("product-rate-approval.png") });
  await editor.getByRole("button", { name: "Approve & save invoice", exact: true }).click();
  await expect(editor.getByText(/Invoice correction approved and saved/)).toBeVisible();
  const after = await read();
  expect(line(after)).toMatchObject({ ...product, unit_cost_mills: 5000, unit_cost_cents: 50, match_status: "matched" });
  expect(bill(after)).toMatchObject(amounts);
  for (const key of ["payments", "paymentAllocations", "purchaseLines", "receivingLines", "lots", "transactions", "quantityCommands"] as const) {
    expect(after[key]).toEqual(before[key]);
  }
  expect(after.commands.filter(row => row.command_name === "ap.invoice.quantity_correction")).toEqual([
    expect.objectContaining({ status: "succeeded", attempt_count: 1 }),
  ]);
  await page.reload();
  await expect(open).toBeVisible();
  await expect(table.getByText(/Price Mismatch|vs PO/i)).toHaveCount(0);
  await open.click();
  await expect(rate).toHaveValue("0.5000");
  await expect(total).toHaveValue("12500.0000");
  await expect(repair).toHaveCount(0);
});
