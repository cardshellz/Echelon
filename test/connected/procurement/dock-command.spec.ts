import { test, expect, login, prepareCaseReceipt } from "./fixtures";
import { dockDestinations, dockReceipt, dockReview } from "../../../shared/procurement/dock-posting";

type Workflow = {
  purchaseLines: { id: number; order_qty: number; received_qty: number }[];
  receivingLines: { id: number; receiving_order_id: number; putaway_location_id: number | null; putaway_complete: number }[];
  receipts: { id: number; purchase_order_id: number; inbound_shipment_id: number | null; status: string }[];
  invoices: unknown[]; payments: unknown[];
};

test("find a simple order, count cases, stage at the default dock and verify directed putaway", async ({ page, backend }, info) => {
  await login(page, backend, backend.actors.find(actor => actor.id === "connected-admin")!);
  const state = () => backend.control<Workflow>("workflow-state");
  const before = await state();
  const snapshot = async (name: string) => {
    const path = info.outputPath(name + ".png");
    await page.screenshot({ path, animations: "disabled" });
    await info.attach(name, { path, contentType: "image/png" });
  };
  await page.goto(backend.url + "/receiving");
  await page.getByTestId("btn-new-receipt").click();
  const find = page.getByRole("dialog", { name: "Find delivery" });
  await find.getByRole("searchbox", { name: "Search orders" }).fill("CONNECTED-SETUP-PO");
  const option = find.getByRole("button", { name: /CONNECTED-SETUP-PO/ });
  await expect(option).toBeVisible();
  await snapshot("find-delivery");
  await option.click();
  await find.getByTestId("btn-create-receipt").click();
  await expect(page.getByTestId("btn-open-receipt")).toBeVisible();
  const started = await state();
  const receipt = started.receipts.find(row => row.purchase_order_id === 14)!;
  expect(receipt).toMatchObject({ inbound_shipment_id: null });
  const line = started.receivingLines.find(row => row.receiving_order_id === receipt.id)!;
  await page.getByTestId("btn-open-receipt").click();
  const count = page.getByLabel("Received count for line " + line.id, { exact: true }).filter({ visible: true });
  await count.fill("20");
  await page.getByTestId("btn-complete-line-" + line.id).filter({ visible: true }).click();
  await expect(page.getByLabel("Received count confirmed for line " + line.id, { exact: true }).filter({ visible: true })).toBeVisible();
  expect(await page.getByText("Count saved", { exact: true }).count()).toBe(0);
  await snapshot("count");
  await page.getByTestId("btn-close-receipt").click();
  const dialog = page.getByTestId("dock-review");
  await expect(dialog).toContainText("100 accepted");
  await expect(dialog).toContainText("CONNECTED-SETUP-PO");
  await expect(dialog).toContainText("Line 1");
  await expect(dialog).toContainText("RCV-DOCK");
  await snapshot("review");
  const [post] = await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === "/api/v1/receiving/orders/" + receipt.id + "/post"),
    dialog.getByRole("button", { name: "Post to dock", exact: true }).click(),
  ]);
  expect(post.status(), await post.text()).toBe(201);
  expect(dockReceipt.parse(await post.json())).toMatchObject({ acceptedPieces: 100, heldPieces: 0, dockStagedCount: 1 });
  const staged = await state();
  expect(staged.purchaseLines.find(row => row.id === 23)).toMatchObject({ order_qty: 100, received_qty: 100 });
  expect(staged.receivingLines.find(row => row.id === line.id)).toMatchObject({ putaway_location_id: 106, putaway_complete: 0 });
  expect(staged.invoices).toEqual(before.invoices);
  expect(staged.payments).toEqual(before.payments);
  expect(await backend.state()).toMatchObject({
    dockOnHandQty: 20, pickOnHandQty: 20, putawayAllocations: 0, putawayAllocatedQty: 0,
  });
  expect(await backend.pendingPutaway()).toMatchObject([
    { receivingLineId: line.id, receivingOrderId: receipt.id, suggestedLocationId: 100 },
  ]);
  await page.getByRole("button", { name: "Directed putaway", exact: true }).click();
  await expect(page.getByTestId("putaway-row-" + line.id)).toBeVisible();
  const move = page.getByTestId("btn-execute-putaway-" + line.id);
  if (!await move.isEnabled()) {
    await page.getByRole("combobox", { name: "Putaway destination for line " + line.id, exact: true }).click();
    await page.getByRole("option", { name: /PICK/ }).click();
  }
  await expect(move).toContainText("PICK");
  await expect(page.getByText("Receipt closed — inventory updated", { exact: true })).toBeHidden();
  await snapshot("directed-putaway");
  const [movement] = await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === "/api/receiving/v1/lines/" + line.id + "/putaway"),
    move.click(),
  ]);
  expect(movement.status(), await movement.text()).toBe(200);
  await expect(page.getByTestId("putaway-row-" + line.id)).toHaveCount(0);
  const final = await state();
  expect(final.receivingLines.find(row => row.id === line.id)).toMatchObject({ putaway_complete: 1 });
  expect(final.purchaseLines).toEqual(staged.purchaseLines);
  expect(await backend.pendingPutaway()).toEqual([]);
  expect(await backend.state()).toMatchObject({
    dockOnHandQty: 0, pickOnHandQty: 40, onHandBasePieces: 200, putawayAllocations: 1, putawayAllocatedQty: 20,
  });
});

test("an unidentified hold posts once without stock, purchase credit or a fabricated piece conversion", async ({ page, backend }) => {
  await login(page, backend);
  const id = backend.receivingOrderId;
  const path = backend.url + "/api/v1/receiving/orders/" + id;
  const lookup = backend.url + "/api/v1/receiving/commands/";
  const destinations = dockDestinations.parse(await (await page.request.get(path + "/destinations")).json());
  expect(destinations.defaultDock).toEqual({ id: 106, code: "RCV-DOCK" });
  expect(destinations.destinations.map(row => row.id)).not.toContain(107);
  expect(destinations.destinations.map(row => row.id)).not.toContain(108);
  expect((await page.request.get(path + "/review")).status()).toBe(409);
  const intake = await page.request.post(backend.url + "/api/receiving/" + id + "/quarantine", {
    data: { kind: "unidentified", holdingLocationId: 107, condition: "unexpected", quantity: 2, unitLabel: "pallets",
      observedSku: null, description: "Unlabeled pallets", reason: "No purchase reference", evidenceReference: "dock-log-42" },
    headers: { "Idempotency-Key": "dock-unknown-pallets" },
  });
  expect(intake.ok(), await intake.text()).toBeTruthy();
  const read = await page.request.get(path + "/review");
  expect(read.status(), await read.text()).toBe(200);
  const review = dockReview.parse(await read.json());
  expect(review).toMatchObject({ acceptedPieces: 0, heldPieces: 0, unconvertedHolds: [{ quantity: 2, unitLabel: "pallets" }] });
  const tag = '"' + review.reviewVersion + '"';
  expect(read.headers().etag).toBe(tag);
  const key = "dock-hold-only-post";
  const headers = { "Idempotency-Key": key, "If-Match": tag };
  const data = { allowOverReceipt: false };
  expect((await page.request.post(path + "/post", { data, headers: { "Idempotency-Key": key } })).status()).toBe(428);
  expect((await page.request.post(path + "/post", { headers, data: { ...data, approved: true } })).status()).toBe(400);
  expect((await page.request.get(lookup + key)).status()).toBe(404);
  const response = await page.request.post(path + "/post", { headers, data });
  expect(response.status(), await response.text()).toBe(201);
  const result = dockReceipt.parse(await response.json());
  expect(result).toMatchObject({ commandKey: key, linesProcessed: 0, acceptedPieces: 0, heldPieces: 0, unconvertedHolds: review.unconvertedHolds });
  const replay = await page.request.post(path + "/post", { headers, data });
  expect(replay.status()).toBe(201);
  expect(replay.headers()["idempotency-replayed"]).toBe("true");
  expect(await replay.json()).toEqual(result);
  expect((await page.request.post(path + "/post", { headers, data: { allowOverReceipt: true } })).status()).toBe(409);
  const grant = (allowed: boolean) => backend.control("receiving-grant", { actorId: "connected-receiver", allowed });
  await grant(false);
  expect((await page.request.get(lookup + key)).status()).toBe(403);
  expect((await page.request.post(path + "/post", { headers, data })).status()).toBe(403);
  await grant(true);
  const recovered = await page.request.get(lookup + key);
  expect(recovered.status()).toBe(200);
  expect(await recovered.json()).toEqual(result);
  const { receivingAudits } = await backend.state();
  const postings = receivingAudits.filter(entry => entry.action === "procurement.receiving.posted");
  expect(postings).toHaveLength(1);
  expect(postings[0].actor).toBe("connected-receiver");
  expect(await backend.state()).toMatchObject({ receiptStatus: "closed", lines: [], receiptTransactions: 0, quantityReceiptCommands: 0, onHandBasePieces: 100 });
});

test("fully returning unexpected goods allows closing custody history with no new inventory", async ({ page, backend }) => {
  await login(page, backend, backend.actors.find(actor => actor.id === "connected-admin")!);
  const id = backend.receivingOrderId;
  const path = backend.url + "/api/v1/receiving/orders/" + id;
  const intake = await page.request.post(backend.url + "/api/receiving/" + id + "/quarantine", {
    headers: { "Idempotency-Key": "unexpected-intake" },
    data: { kind: "unidentified", condition: "unexpected", holdingLocationId: 107, description: "Unknown carton",
      quantity: 1, unitLabel: "carton", observedSku: null, reason: "Wrong consignee", evidenceReference: "BOL-7" },
  });
  expect(intake.ok(), await intake.text()).toBeTruthy();
  const observationId = (await intake.json()).observation.id;
  const returned = await page.request.post(backend.url + "/api/receiving/quarantine/" + observationId + "/disposition", {
    headers: { "Idempotency-Key": "unexpected-return" },
    data: { kind: "unexpected_return", expectedVersion: 0, observationQty: 1, outcomeReviewed: true,
      reason: "Collected by carrier", evidenceReference: "pickup-7" },
  });
  expect(returned.ok(), await returned.text()).toBeTruthy();
  const review = await page.request.get(path + "/review");
  expect(review.status(), await review.text()).toBe(200);
  expect(await review.json()).toMatchObject({ acceptedPieces: 0, heldPieces: 0, unconvertedHolds: [], resolvedHoldIds: [observationId] });
  await page.goto(backend.url + "/receiving?open=" + id);
  await page.getByTestId("btn-close-receipt").click();
  await expect(page.getByTestId("dock-review")).toContainText("All holds have been resolved");
  await page.getByTestId("btn-post-receipt").click();
  await expect.poll(async () => (await backend.state()).receiptStatus).toBe("closed");
  expect(await backend.state()).toMatchObject({ receiptTransactions: 0, quantityReceiptCommands: 0, onHandBasePieces: 100 });
});

test("a stale operator review fails closed and two independent post attempts credit one delivery only once", async ({ page, backend }) => {
  await login(page, backend);
  await prepareCaseReceipt(page, backend);
  await page.getByTestId("btn-confirm-add-line").click();
  await expect.poll(async () => (await backend.state()).entryAudits).toBe(1);
  const path = backend.url + "/api/v1/receiving/orders/" + backend.receivingOrderId;
  const read = await page.request.get(path + "/review");
  expect(read.status(), await read.text()).toBe(200);
  const review = dockReview.parse(await read.json());
  expect(review.lines).toMatchObject([{ acceptedPieces: 25, staged: false, destinationId: 100 }]);
  const post = (key: string, version: string) => page.request.post(path + "/post", {
    headers: { "Idempotency-Key": key, "If-Match": '"' + version + '"' }, data: { allowOverReceipt: false },
  });
  const rejected = await post("dock-invalid-version", "0".repeat(64));
  expect(rejected.status(), await rejected.text()).toBe(412);
  const saved = await page.request.get(backend.url + "/api/v1/receiving/commands/dock-invalid-version");
  expect(saved.status()).toBe(412);
  expect(await saved.json()).toEqual(await rejected.json());
  expect(await backend.state()).toMatchObject({ receiptTransactions: 0, entryAudits: 1, receiptStatus: "open" });
  const race = await Promise.all([post("dock-first-device", review.reviewVersion), post("dock-second-device", review.reviewVersion)]);
  expect(race.filter(row => row.status() === 201)).toHaveLength(1);
  const failure = race.find(row => row.status() !== 201)!;
  expect([400, 409, 412]).toContain(failure.status());
  expect(await failure.json()).toMatchObject({ outcome: "rejected", retryable: false });
  expect(await backend.state()).toMatchObject({ receiptTransactions: 1, quantityReceiptCommands: 1,
    stockReceivedBasePieces: 25, onHandBasePieces: 125, receiptStatus: "closed" });
});
