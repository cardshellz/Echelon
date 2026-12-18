import { test, expect, login, type Backend } from "./fixtures";

test.use({ connectedProfile: "invoice-revision" });

interface State {
  invoices: { id: number; invoiced_amount_cents: number; paid_amount_cents: number; balance_cents: number }[];
  payments: { id: number; total_amount_cents: number; status: string }[];
  freightCosts: { id: number; inbound_shipment_id: number; vendor_invoice_id: number; cost_type: string }[];
  freightAllocations: { shipment_cost_id: number; allocated_cents: number }[];
  lots: unknown[];
}
const state = (backend: Backend) => backend.control<State>("workflow-state");

test("review invoice #8, correct the payment record and retain the existing duty on one bill", async ({ page, backend }) => {
  const admin = backend.actors.find(actor => actor.id === "connected-admin");
  if (!admin) throw new Error("Missing connected approver");
  await login(page, backend, admin);
  const before = await state(backend);
  await page.goto(backend.url + "/ap-invoices/8?tab=lines");
  await page.getByRole("button", { name: "Revise invoice" }).click();
  const dialog = page.getByRole("dialog");
  for (const id of [6, 7, 8, 9, 10, 11]) {
    const cost = dialog.getByRole("region", { name: "Charge #" + id, exact: true });
    await cost.getByLabel("Original invoice line").selectOption(String(31 + id));
    if (id === 9 || id === 11) {
      await cost.getByText("Edit cost").click();
      if (id === 9) await cost.getByLabel("Type").selectOption("freight");
      else await cost.getByLabel("Amount (USD)").fill("76.15");
    }
  }
  await dialog.getByRole("button", { name: "Include charge #67" }).click();
  await dialog.getByRole("button", { name: "Add charge or reduction" }).click();
  const adjustment = dialog.getByRole("region", { name: /New adjustment/ });
  await adjustment.getByLabel("Description").fill("Reduced volume");
  await adjustment.getByLabel("Effect on bill").selectOption("reduce");
  await adjustment.getByLabel("Type").selectOption("dimensions_adjustment");
  await adjustment.getByLabel("Amount (USD)").fill("153.51");
  await adjustment.getByLabel("Charge date").fill("2026-04-10");
  await dialog.getByRole("button", { name: "Continue to payments" }).click();
  await dialog.getByRole("button", { name: "Correct UAT-WIRE-1", exact: true }).click();
  const wire = dialog.getByRole("region", { name: "UAT-WIRE-1", exact: true });
  await wire.getByLabel("Payment date").fill("2026-01-21");
  await wire.getByLabel("Amount (USD)").fill("4922.45");
  await dialog.getByRole("button", { name: "Add missing payment" }).click();
  const card = dialog.getByRole("region", { name: "Missing payment 1" });
  await card.getByLabel("Method").selectOption("credit_card");
  await card.getByLabel("Payment date").fill("2026-04-15");
  await card.getByLabel("Amount (USD)").fill("229.85");
  await card.getByLabel("Payment reference").fill("UAT-CARD-42");
  await dialog.getByLabel("Supporting reference").fill("UAT statement");
  await dialog.getByLabel("Reason for revision").fill("Reconcile carrier statement");
  await dialog.getByRole("button", { name: "Review changes" }).click();
  await expect(dialog.getByRole("row", { name: /Cash paid/ })).toContainText("$12,772.53");
  await expect(dialog.getByRole("row", { name: /Excess/ })).toContainText("$7,304.57");
  const detailBox = await dialog.getByRole("region", { name: "Revision details" }).boundingBox();
  const actionBox = await dialog.getByRole("group", { name: "Actions" }).boundingBox();
  if (!detailBox || !actionBox) throw new Error("Missing revision details or footer.");
  expect(detailBox.y + detailBox.height).toBeLessThanOrEqual(actionBox.y);
  expect((await state(backend)).payments).toEqual(before.payments);
  await dialog.getByRole("checkbox").check();
  await dialog.getByRole("button", { name: "Approve revision" }).click();
  await expect(dialog.getByRole("status")).toContainText(/Revision #\d+ saved/);
  await dialog.getByRole("button", { name: "Done" }).click();
  await page.reload();
  const history = page.getByRole("region", { name: "Invoice revision history" });
  await history.getByText(/Revision #/).click();
  await expect(history).toContainText("UAT statement");
  const after = await state(backend);
  expect(after.invoices.find(row => row.id === 8)).toMatchObject({
    invoiced_amount_cents: 1277253, paid_amount_cents: 1277253, balance_cents: 0,
  });
  expect(after.payments.filter(row => row.status === "completed").map(row => row.total_amount_cents).sort((a,b) => a-b))
    .toEqual([22985, 492245, 762023]);
  expect(after.payments.find(row => row.id === 5)?.status).toBe("voided");
  const costs = after.freightCosts.filter(row => row.inbound_shipment_id === 7);
  expect(costs).toHaveLength(8);
  expect(costs.filter(row => row.cost_type === "duty")).toMatchObject([{ id: 67, vendor_invoice_id: 8 }]);
  const splits = after.freightAllocations.filter(row => costs.some(cost => cost.id === row.shipment_cost_id));
  expect(splits).toHaveLength(8 * 23);
  expect(splits.reduce((sum, row) => sum + BigInt(row.allocated_cents), BigInt(0))).toBe(BigInt(1277253));
  expect(after.lots).toEqual(before.lots);
});

test("previewing a grouped replacement wire for the corrected bill posts no payment", async ({ page, backend }, info) => {
  const actor = backend.actors.find(row => row.id === "connected-admin");
  if (!actor) throw new Error("Missing connected administrator");
  const { invoiceId } = await backend.control<{ invoiceId: number }>("seed-invoice-line-comparison", { scenario: "stale_product_rate" });
  await login(page, backend, actor);
  const before = await state(backend);
  await page.goto(backend.url + "/ap-invoices/" + invoiceId + "?tab=lines");
  await page.getByRole("button", { name: "Correct ORIGINAL-WIRE", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Amount (USD)").fill("66,007.25");
  await dialog.getByLabel("Supporting reference").fill("Synthetic bank confirmation");
  await dialog.getByLabel("Reason for revision").fill("Verify exact grouped amount on the original wire");
  await expect(dialog.getByLabel("Payment reference")).toHaveValue("");
  await dialog.getByRole("button", { name: "Review changes" }).click();
  await expect(dialog.getByRole("alert")).toContainText("payment reference for the replacement payment");
  await expect(dialog.getByLabel("Amount (USD)")).toHaveValue("66,007.25");
  await dialog.getByLabel("Payment reference").fill("SYNTHETIC-WIRE-92");
  const response = page.waitForResponse(result => result.url().endsWith("/api/vendor-invoices/" + invoiceId + "/revisions/preview"));
  await dialog.getByRole("button", { name: "Review changes" }).click();
  const review = await response;
  expect(review.request().postDataJSON().paymentPlan).toMatchObject({
    replacePaymentId: 92, payments: [{ totalAmountCents: 6600725, referenceNumber: "SYNTHETIC-WIRE-92" }],
  });
  expect(review.status(), await review.text()).toBe(200);
  await expect(dialog.getByRole("row", { name: /Balance/ })).toContainText("$0.00");
  await dialog.screenshot({ path: info.outputPath("wire-review.png") });
  expect(await state(backend)).toEqual(before);
});
