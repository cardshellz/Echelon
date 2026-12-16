import { selectFixtureReceivingLocation } from "./receiving-workflow";
import { test, expect, login, type Backend } from "./fixtures";
import { receiveShipmentPurchase } from "./receiving-workflow";

type Workflow = {
  purchaseLines: { id: number; order_qty: number; received_qty: number }[];
  receipts: { id: number; purchase_order_id: number; inbound_shipment_id: number; status: string }[];
  transactions: { receiving_order_id: number | null; variant_qty_delta: number }[];
  quantityCommands: { kind: string }[];
};
const read = (backend: Backend) => backend.control<Workflow>("workflow-state");

test("assigned pieces post once even when direct intake and a close replay use unrelated keys", async ({ page, backend }) => {
  await login(page, backend, backend.actors.find(actor => actor.id === "connected-admin")!);
  const options = await page.request.get(backend.url + "/api/purchase-orders/11/receive-options");
  expect(options.ok()).toBe(true);
  expect(await options.json()).toMatchObject({ poDirect: { allowed: false } });

  const direct = (key: string) => page.request.post(backend.url + "/api/purchase-orders/11/create-receipt", {
    headers: { "Idempotency-Key": key },
  });
  const blocked = await direct("phase-zero-direct-before-shipment");
  expect(blocked.status()).toBe(409);
  expect(await blocked.json()).toMatchObject({ details: { code: "PO_RECEIPT_ASSIGNED_TO_SHIPMENT", shipmentIds: [31] } });
  expect((await read(backend)).receipts.filter(row => row.purchase_order_id === 11)).toEqual([]);

  const id = await receiveShipmentPurchase(page, backend, 31);
  const replay = await page.request.post(backend.url + "/api/receiving/" + id + "/close", {
    headers: { "Idempotency-Key": "phase-zero-shipment-close-replay" }, data: {},
  });
  expect(replay.status()).toBe(200);
  expect(await replay.json()).toMatchObject({ success: true, replayed: true, order: { id, status: "closed" } });
  expect([400, 409]).toContain((await direct("phase-zero-direct-after-shipment")).status());
  const final = await read(backend);
  expect(final.purchaseLines.find(line => line.id === 21)).toMatchObject({ order_qty: 25, received_qty: 25 });
  expect(final.receipts.filter(row => row.purchase_order_id === 11)).toEqual([
    expect.objectContaining({ id, inbound_shipment_id: 31, status: "closed" }),
  ]);
  expect(final.transactions.filter(row => row.receiving_order_id === id)).toEqual([
    expect.objectContaining({ variant_qty_delta: 5 }),
  ]);
  expect(final.quantityCommands.filter(command => command.kind === "receive")).toHaveLength(1);
});

test("accepting extra pieces requires a new review after another count save", async ({ page, backend }) => {
  await login(page, backend, backend.actors.find(actor => actor.id === "connected-admin")!);
  const created = await page.request.post(backend.url + "/api/purchase-orders/14/create-receipt", {
    headers: { "Idempotency-Key": "connected-overage-create-14" },
  });
  expect(created.status()).toBe(201);
  const id = (await created.json()).id;
  const detail = backend.url + "/api/receiving/" + id;
  await page.goto(backend.url + "/receiving?open=" + id);
  await page.getByRole("button", { name: "Start receiving", exact: true }).click();
  await selectFixtureReceivingLocation(page);
  const [line] = (await (await page.request.get(detail)).json()).lines;
  const count = page.getByLabel("Received count for line " + line.id, { exact: true }).filter({ visible: true });
  await count.fill("21");
  await page.getByTestId("btn-complete-line-" + line.id).filter({ visible: true }).click();
  await expect.poll(async () => (await (await page.request.get(detail)).json()).lines[0].receivedQty).toBe(21);
  await page.getByTestId("btn-close-receipt").click();
  const dialog = page.getByTestId("dock-review");
  await expect(dialog).toContainText("105 received");
  const [saved] = (await (await page.request.get(detail)).json()).lines;
  const edit = await page.request.patch(backend.url + "/api/receiving/lines/" + saved.id, {
    data: { receivedQty: 22, expectedUnitVersion: saved.unitVersion },
  });
  expect(edit.ok()).toBe(true);
  const confirm = dialog.getByTestId("btn-post-receipt");
  await expect(confirm).toBeDisabled();
  await dialog.getByRole("checkbox").check();
  const [stale] = await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === "/api/v1/receiving/orders/" + id + "/post"),
    confirm.click(),
  ]);
  expect(stale.status()).toBe(412);
  await expect(dialog).toBeHidden();
  await page.getByTestId("btn-close-receipt").click();
  await expect(dialog).toContainText("110 received");
  await expect(confirm).toBeDisabled();
  expect((await read(backend)).purchaseLines.find(line => line.id === 23)?.received_qty).toBe(0);
  await dialog.getByRole("checkbox").check();
  await confirm.click();
  await expect.poll(async () => (await read(backend)).purchaseLines.find(line => line.id === 23)?.received_qty).toBe(110);
  expect((await read(backend)).transactions.filter(row => row.receiving_order_id === id)).toEqual([
    expect.objectContaining({ variant_qty_delta: 22 }),
  ]);
});
