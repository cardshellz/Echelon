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
