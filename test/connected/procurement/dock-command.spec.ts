import { test, expect, login, prepareCaseReceipt } from "./fixtures";
import { dockDestinations, dockReceipt, dockReview } from "../../../shared/procurement/dock-posting";

test("an unidentified hold posts once without stock, purchase credit or a fabricated piece conversion", async ({ page, backend }) => {
  await login(page, backend);
  const id = backend.receivingOrderId;
  const path = backend.url + "/api/v1/receiving/orders/" + id;
  const lookup = backend.url + "/api/v1/receiving/commands/";
  const destinations = dockDestinations.parse(await (await page.request.get(path + "/destinations")).json());
  expect(destinations.defaultDock).toEqual({ id: 106, code: "RCV-DOCK" });
  expect(destinations.destinations.map(row => row.id)).not.toEqual(expect.arrayContaining([107]));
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
  expect(await backend.state()).toMatchObject({ receiptStatus: "closed", lines: [], receiptTransactions: 0, quantityReceiptCommands: 0, onHandBasePieces: 100 });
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
