import { randomUUID } from "node:crypto";
import { test, expect, login } from "../procurement/fixtures";

test.use({ connectedProfile: "warehouse" });

type PickerEvidence = {
  authority: string; picked: number; onhand: number; reserved: number;
  movements: number; costs: number; receipts: number; canonicalReceipts: number;
};

test("stocked picker restores the durable count after a committed reply is lost", async ({ page, backend }) => {
  const evidence = () => backend.control<PickerEvidence>("picker-state");
  await backend.control("seed-picker", {});
  const before = await evidence();
  expect(before).toMatchObject({ authority: "canonical", picked: 2, onhand: 20, reserved: 3, receipts: 0 });
  const actor = backend.actors.find(candidate => candidate.id === "connected-picker");
  expect(actor).toBeDefined();
  await login(page, backend, actor!);
  const queue = page.waitForResponse(r => new URL(r.url()).pathname === "/api/picking/queue");
  await page.goto(backend.url + "/picking");
  const queueResponse = await queue;
  expect(queueResponse.status(), await queueResponse.text()).toBe(200);

  // Freeze browser time before selecting work so the delayed autofocus can
  // be fired on demand, while a manual barcode is already being entered.
  await page.clock.install();
  await page.clock.pauseAt(new Date(Date.now() + 1_000));
  await page.getByTestId("card-order-1").evaluate((card: HTMLElement) => card.click());
  await page.getByRole("button", { name: "List View", exact: true }).evaluate((button: HTMLElement) => button.click());
  const scan = page.getByTestId("input-scan-sku-list");
  const row = page.getByTestId("list-item-11");
  await expect(row).toContainText("2/6");
  const pendingKey = "echelon.picking.pending.v2:connected-picker:pick:11";
  const attempts: Array<{ body: string | null }> = [];
  let firstStatus: number | undefined;
  let retainedCommandId: string | undefined;
  let provenCommit: PickerEvidence | undefined;
  await page.route("**/api/picking/items/11", async route => {
    if (route.request().method() !== "PATCH") { await route.continue(); return; }
    attempts.push({ body: route.request().postData() });
    if (attempts.length > 1) { await route.continue(); return; }
    const response = await route.fetch({ maxRetries: 0 });
    firstStatus = response.status();
    if (firstStatus !== 200) { await route.fulfill({ response }); return; }
    // Read durable state before aborting the browser's reply, never re-run the command to stage the fault.
    provenCommit = await evidence();
    const stored = await page.evaluate(key => localStorage.getItem(key), pendingKey);
    retainedCommandId = stored ? JSON.parse(stored).commandId : undefined;
    await route.abort("connectionreset");
  });

  await scan.evaluate((input: HTMLInputElement) => input.focus());
  await page.keyboard.insertText("901234");
  await expect(scan).toHaveValue("901234");
  await page.clock.runFor(125);
  await expect(scan).toBeFocused();
  await page.keyboard.insertText("567891");
  await expect(scan).toHaveValue("901234567891");
  await page.clock.resume();
  await page.keyboard.press("Enter");
  await expect.poll(() => firstStatus).toBe(200);
  await expect.poll(() => retainedCommandId).toBeTruthy();
  const first = JSON.parse(attempts[0].body ?? "{}");
  expect(first).toMatchObject({ commandId: retainedCommandId, pickedQuantity: 3, pickMethod: "scan" });
  expect(provenCommit).toMatchObject({ picked: 3, onhand: before.onhand - 1, reserved: before.reserved - 1,
    movements: before.movements + 1, costs: before.costs + 1, receipts: before.receipts + 1,
    canonicalReceipts: before.canonicalReceipts + 1 });

  await page.reload();
  await page.getByTestId("card-order-1").click();
  await expect(scan).toBeVisible();
  await expect(row).toContainText("3/6");
  await expect.poll(() => page.evaluate(key => localStorage.getItem(key), pendingKey)).toBeNull();
  expect(attempts).toHaveLength(1);
  expect(await evidence()).toEqual(provenCommit);

  // Recovery must leave the operator able to do new work, with a new command.
  await scan.fill("901234567891");
  await scan.press("Enter");
  await expect.poll(() => evidence()).toMatchObject({ picked: 4, onhand: before.onhand - 2, reserved: before.reserved - 2,
    movements: before.movements + 2, costs: before.costs + 2, receipts: before.receipts + 2,
    canonicalReceipts: before.canonicalReceipts + 2 });
  await expect(row).toContainText("4/6");
  expect(attempts).toHaveLength(2);
  const next = JSON.parse(attempts[1].body ?? "{}");
  expect(next.pickedQuantity).toBe(4);
  expect(next.commandId).not.toBe(first.commandId);
});

type ClaimRaceEvidence = {
  replacement: { previous: string; successor: string };
  attempts: Array<{ claim: string; key: string }>;
  command: { command_key: string; canonical_request: { claimId: string }; physical_receipt: unknown | null };
};

for (const scenario of ["same-work", "changed-demand", "changed-after-rebind", "released-then-reclaimed"] as const) {
  test("scanner reservation replacement: " + scenario, async ({ page, backend }) => {
    const evidence = () => backend.control<PickerEvidence>("picker-state");
    await backend.control("seed-picker", {});
    const before = await evidence();
    const actor = backend.actors.find(candidate => candidate.id === "connected-picker")!;
    await login(page, backend, actor);
    await page.goto(backend.url + "/picking");
    await page.getByTestId("card-order-1").click();
    await page.getByRole("button", { name: "List View", exact: true }).click();
    const scan = page.getByTestId("input-scan-sku-list");
    const row = page.getByTestId("list-item-11");
    await expect(row).toContainText("2/6");
    await backend.control("arm-picker-claim-race", { scenario });
    const saved = page.waitForResponse(r => r.request().method() === "PATCH" && new URL(r.url()).pathname === "/api/picking/items/11");
    await scan.evaluate((input: HTMLInputElement) => input.focus());
    await page.keyboard.insertText("901234567891");
    await page.keyboard.press("Enter");
    const response = await saved;
    const body = await response.text();
    const race = await backend.control<ClaimRaceEvidence>("picker-claim-race");
    if (scenario === "same-work") {
      expect(response.status(), body).toBe(200);
      await expect(row).toContainText("3/6");
      expect(await evidence()).toMatchObject({ picked: 3, onhand: before.onhand - 1, reserved: before.reserved - 1,
        receipts: before.receipts + 1, canonicalReceipts: before.canonicalReceipts + 1,
        movements: before.movements + 1, costs: before.costs + 1 });
      expect(race.command.physical_receipt).toMatchObject({
        canonicalResult: { claimId: race.replacement.successor, quantity: "1" },
      });
      const committed = await evidence();
      const request = response.request();
      const deviceType = await request.headerValue("x-device-type");
      const replay = await page.request.patch(response.url(), { data: request.postDataJSON(),
        headers: deviceType ? { "x-device-type": deviceType } : {} });
      expect(replay.status(), await replay.text()).toBe(200);
      expect(await evidence()).toEqual(committed);
      expect(await backend.control<ClaimRaceEvidence>("picker-claim-race")).toEqual(race);
    } else {
      expect(response.status(), body).toBe(409);
      expect(JSON.parse(body)).toMatchObject({ commandRejected: true });
      if (scenario !== "changed-after-rebind") expect(JSON.parse(body)).toMatchObject({ reason: "scan_reservation_changed" });
      expect(await evidence()).toMatchObject({ picked: before.picked, onhand: before.onhand, reserved: before.reserved,
        receipts: before.receipts, canonicalReceipts: before.canonicalReceipts, movements: before.movements, costs: before.costs });
      expect(race.command.physical_receipt).toBeNull();
    }
    const claims = scenario === "changed-demand" || scenario === "released-then-reclaimed"
      ? [race.replacement.previous] : [race.replacement.previous, race.replacement.successor];
    expect(race.attempts).toEqual(claims.map(claim => ({ claim, key: race.command.command_key })));
    expect(race.command.canonical_request.claimId).toBe(claims.at(-1));
  });
}

test("stocked unpick replays the retained undo after a lost committed response", async ({ page, backend }) => {
  const evidence = () => backend.control<PickerEvidence>("picker-state");
  await backend.control("seed-picker", {});
  const actor = backend.actors.find(candidate => candidate.id === "connected-picker")!;
  await login(page, backend, actor);
  await page.goto(backend.url + "/picking");
  await page.getByTestId("card-order-1").click();
  await page.getByRole("button", { name: "List View", exact: true }).click();
  const scan = page.getByTestId("input-scan-sku-list");
  const row = page.getByTestId("list-item-11");
  await expect(row).toContainText("2/6");
  const save = page.waitForResponse(r => r.request().method() === "PATCH" && new URL(r.url()).pathname === "/api/picking/items/11");
  await scan.evaluate((input: HTMLInputElement) => input.focus());
  await page.keyboard.insertText("901234567891");
  await page.keyboard.press("Enter");
  const pickResponse = await save;
  expect(pickResponse.status(), await pickResponse.text()).toBe(200);
  await expect(row).toContainText("3/6");
  const picked = await evidence();

  const pendingKey = "echelon.picking.pending.v2:connected-picker:unpick:11";
  const pending = () => page.evaluate(key => JSON.parse(localStorage.getItem(key) ?? "null"), pendingKey);
  const requests: unknown[] = [];
  let firstStatus: number | undefined;
  let committed: PickerEvidence | undefined;
  await page.route("**/api/picking/items/11/unpick", async route => {
    requests.push(route.request().postDataJSON());
    if (requests.length !== 1) { await route.continue(); return; }
    const response = await route.fetch({ maxRetries: 0 });
    firstStatus = response.status();
    if (firstStatus !== 200) { await route.fulfill({ response }); return; }
    committed = await evidence();
    await route.abort("connectionreset");
  });

  await page.getByTestId("button-more-11").click();
  await page.getByTestId("menu-minus-11").click();
  await expect.poll(() => firstStatus).toBe(200);
  const retry = page.getByRole("button", { name: "Retry previous unpick" });
  await expect(retry).toBeVisible();
  expect(committed).toMatchObject({
    picked: 2, onhand: picked.onhand + 1, reserved: picked.reserved + 1,
    movements: picked.movements + 1, costs: picked.costs + 1,
    canonicalReceipts: picked.canonicalReceipts + 1, receipts: picked.receipts + 1,
  });
  const retained = await pending();
  expect(retained?.payload).toMatchObject({ qty: 1 });

  await page.getByTestId("button-more-11").click();
  await page.getByTestId("menu-editqty-11").click();
  await page.getByTestId("input-edit-qty").fill("0");
  await page.getByRole("button", { name: "Set to 0", exact: true }).click();
  await expect(retry).toBeVisible();
  expect(await pending()).toEqual(retained);
  expect(requests).toHaveLength(1);
  expect(await evidence()).toEqual(committed);

  const replay = page.waitForResponse(r => new URL(r.url()).pathname === "/api/picking/items/11/unpick");
  await retry.click();
  const response = await replay;
  expect(response.status(), await response.text()).toBe(200);
  await expect.poll(pending).toBeNull();
  await expect(row).toContainText("2/6");
  expect(requests).toEqual([requests[0], requests[0]]);
  expect(await evidence()).toEqual(committed);
});

test("matching queue progress does not settle another scanner command", async ({ page, backend }) => {
  await backend.control("seed-picker", {});
  const before = await backend.control<PickerEvidence>("picker-state");
  const actor = backend.actors.find(candidate => candidate.id === "connected-picker")!;
  await login(page, backend, actor);
  await page.goto(backend.url + "/picking");
  await page.getByTestId("card-order-1").click();
  await page.getByRole("button", { name: "List View", exact: true }).click();
  const scan = page.getByTestId("input-scan-sku-list");
  const pendingKey = "echelon.picking.pending.v2:connected-picker:pick:11";
  await expect(page.getByTestId("list-item-11")).toContainText("2/6");

  await backend.control("arm-picker-claim-race", { scenario: "abort-before-pick" });
  const save = page.waitForResponse(r => r.request().method() === "PATCH" && new URL(r.url()).pathname === "/api/picking/items/11");
  await scan.evaluate((input: HTMLInputElement) => input.focus());
  await page.keyboard.insertText("901234567891");
  await page.keyboard.press("Enter");
  const a = await save;
  expect(a.status()).toBe(500);
  const intent = a.request().postDataJSON();
  const pending = () => page.evaluate(key => JSON.parse(localStorage.getItem(key) ?? "null"), pendingKey);
  await expect.poll(pending).toMatchObject({ commandId: intent.commandId });
  expect(await backend.control<PickerEvidence>("picker-state")).toEqual(before);

  // B records the exact same line count, but under a different command key.
  const bId = await page.evaluate(() => crypto.randomUUID());
  const deviceType = await a.request().headerValue("x-device-type");
  const b = await page.request.patch(a.url(), { data: { ...intent, commandId: bId },
    headers: deviceType ? { "x-device-type": deviceType } : {} });
  expect(b.status(), await b.text()).toBe(200);

  const receiptCheck = page.waitForResponse(r => new URL(r.url()).pathname === "/api/picking/commands/reconcile"
    && r.request().postDataJSON()?.checkOnly === true && r.request().postDataJSON()?.commandId === intent.commandId);
  await page.reload();
  await page.getByTestId("card-order-1").click();
  await expect(page.getByTestId("list-item-11")).toContainText("3/6");
  expect(await (await receiptCheck).json()).toMatchObject({ status: "uncommitted", canRelease: false });
  expect(await pending()).toMatchObject({ commandId: intent.commandId });

  const evidence = await backend.control<PickerEvidence>("picker-state");
  expect(evidence).toMatchObject({ picked: 3, onhand: before.onhand - 1, reserved: before.reserved - 1,
    canonicalReceipts: before.canonicalReceipts + 1, receipts: before.receipts + 1,
    movements: before.movements + 1, costs: before.costs + 1 });
  const { commands } = await backend.control<{ commands: Array<{ command_key: string; committed: boolean; last_error: string | null }> }>("picker-claim-race");
  expect(commands).toEqual([
    { command_key: "wms-pick:" + intent.commandId, committed: false, last_error: null },
    { command_key: "wms-pick:" + bId, committed: true, last_error: null },
  ]);

  const retried: string[] = [];
  page.on("request", request => {
    if (request.method() === "PATCH" && new URL(request.url()).pathname === "/api/picking/items/11") {
      retried.push(request.postDataJSON().commandId);
    }
  });
  await scan.evaluate((input: HTMLInputElement) => input.focus());
  await page.keyboard.insertText("901234567891");
  await page.keyboard.press("Enter");
  const retry = page.getByRole("button", { name: "Retry previous pick" });
  await expect(retry).toBeVisible();
  expect(retried).toEqual([]);
  expect(await pending()).toMatchObject({ commandId: intent.commandId });
  const definitive = page.waitForResponse(r => r.request().method() === "PATCH" && new URL(r.url()).pathname === "/api/picking/items/11");
  await retry.click();
  expect((await definitive).status()).toBe(409);
  expect(retried).toEqual([intent.commandId]);
  await expect.poll(pending).toBeNull();
  expect(await backend.control<PickerEvidence>("picker-state")).toEqual(evidence);
});

for (const delayed of ["committed", "prepared"] as const) {
  test(`shared browser picker handoff preserves the first picker's ${delayed} request`, async ({ page, backend }) => {
    const evidence = () => backend.control<PickerEvidence>("picker-state");
    await backend.control("seed-picker", {});
    const before = await evidence();
    const pickerA = backend.actors.find(actor => actor.id === "connected-picker")!;
    const pickerB = backend.actors.find(actor => actor.id === "connected-picker-relief")!;
    const orderRoute = backend.url + "/api/picking/orders/1";
    const scanRoute = "/api/picking/items/11";
    const openOrder = async () => {
      await page.goto(backend.url + "/picking");
      await page.getByTestId("card-order-1").click();
      const scan = page.getByTestId("input-scan-sku-list");
      if (!(await scan.isVisible())) await page.getByRole("button", { name: "List View", exact: true }).click();
      await expect(scan).toBeVisible();
    };
    const scanOnce = async () => {
      await page.getByTestId("input-scan-sku-list").evaluate((input: HTMLInputElement) => input.focus());
      await page.keyboard.insertText("901234567891");
      await page.keyboard.press("Enter");
    };

    await login(page, backend, pickerA);
    const claimA = await page.request.post(orderRoute + "/claim", { data: { claimSource: "order_card" } });
    expect(claimA.status(), await claimA.text()).toBe(200);
    const assignmentA = await claimA.json();
    expect(assignmentA.assignedPickerId).toBe(pickerA.id);
    await openOrder();
    let aCommand: string | undefined;
    let aStatus: number | undefined;
    let aBody: Record<string, unknown> | undefined;
    let suppressAReceipt = delayed === "committed";
    // Model the reply and its immediate receipt read both being unavailable on
    // A's device before logout. APIRequestContext below still checks real actor scope.
    await page.route("**/api/picking/commands/reconcile", async route => {
      if (suppressAReceipt && route.request().postDataJSON()?.commandId === aCommand) {
        await route.fulfill({ status: 503, json: { error: "Synthetic receipt transport interruption" } });
        return;
      }
      await route.continue();
    });
    if (delayed === "prepared") {
      await backend.control("arm-picker-claim-race", { scenario: "abort-before-pick" });
    }
    await page.route("**" + scanRoute, async route => {
      if (route.request().method() !== "PATCH" || aCommand) { await route.continue(); return; }
      aBody = route.request().postDataJSON();
      aCommand = String(aBody?.commandId);
      const raw = await route.fetch({ maxRetries: 0 });
      aStatus = raw.status();
      await route.abort("connectionreset");
    });
    await scanOnce();
    await expect.poll(() => aStatus).toBe(delayed === "committed" ? 200 : 500);
    const afterA = await evidence();
    const aMoves = delayed === "committed" ? 1 : 0;
    expect(afterA).toMatchObject({ picked: 2 + aMoves, movements: before.movements + aMoves,
      costs: before.costs + aMoves, receipts: before.receipts + aMoves });
    const retainedIds = () => page.evaluate(() =>
      Object.keys(localStorage).filter(k => k.startsWith("echelon.picking.pending."))
        .map(k => JSON.parse(localStorage.getItem(k) ?? "{}").commandId));
    await expect.poll(retainedIds).toContain(aCommand);

    const release = await page.request.post(orderRoute + "/release", {
      data: { expectedAssignment: { assignedPickerId: assignmentA.assignedPickerId, startedAt: assignmentA.startedAt } },
    });
    expect(release.status(), await release.text()).toBe(200);
    expect(await evidence()).toEqual(afterA);
    expect((await page.request.post(backend.url + "/api/auth/logout")).ok()).toBe(true);
    await login(page, backend, pickerB);
    const claimB = await page.request.post(orderRoute + "/claim", { data: { claimSource: "order_card" } });
    expect(claimB.status(), await claimB.text()).toBe(200);
    const assignmentB = await claimB.json();
    expect(assignmentB.assignedPickerId).toBe(pickerB.id);
    const foreignRead = await page.request.post(backend.url + "/api/picking/commands/reconcile",
      { data: { action: "pick", itemId: 11, commandId: aCommand, checkOnly: true } });
    expect(await foreignRead.json()).toMatchObject({ status: "missing", canRelease: false });
    // A stale retry control from the previous session cannot submit as B.
    const wrongSession = await page.request.patch(backend.url + scanRoute, { data: aBody });
    expect(wrongSession.status()).toBe(409);
    expect(await wrongSession.json()).toMatchObject({ code: "PICKER_SESSION_CHANGED", commandRejected: false });
    expect(await evidence()).toEqual(afterA);

    await openOrder();
    await expect(page.getByTestId("list-item-11")).toContainText(`${2 + aMoves}/6`);
    const sentByB: string[] = [];
    page.on("request", request => {
      if (request.method() === "PATCH" && new URL(request.url()).pathname === scanRoute) {
        sentByB.push(request.postDataJSON().commandId);
      }
    });
    await scanOnce();
    await expect.poll(async () => {
      const p = (await evidence()).picked;
      const foreignRetry = await page.getByRole("button", { name: "Retry previous pick" }).isVisible();
      return { p, foreignRetry };
    }, { timeout: 5_000 }).toEqual({ p: 3 + aMoves, foreignRetry: false });
    expect(sentByB).toHaveLength(1);
    expect(sentByB[0]).not.toBe(aCommand);

    await expect.poll(retainedIds).toContain(aCommand);
    const afterB = await evidence();
    expect(afterB).toMatchObject({ picked: 3 + aMoves, onhand: before.onhand - aMoves - 1,
      reserved: before.reserved - aMoves - 1, movements: before.movements + aMoves + 1,
      costs: before.costs + aMoves + 1, receipts: before.receipts + aMoves + 1 });
    expect((await page.request.post(orderRoute + "/release", {
      data: { expectedAssignment: { assignedPickerId: assignmentB.assignedPickerId, startedAt: assignmentB.startedAt } },
    })).ok()).toBe(true);
    expect((await page.request.post(backend.url + "/api/auth/logout")).ok()).toBe(true);
    await login(page, backend, pickerA);
    const reclaimA = await page.request.post(orderRoute + "/claim", { data: { claimSource: "order_card" } });
    expect(reclaimA.status(), await reclaimA.text()).toBe(200);
    suppressAReceipt = false;
    await openOrder();
    await expect(page.getByTestId("list-item-11")).toContainText(`${3 + aMoves}/6`);
    if (delayed === "committed") {
      await expect.poll(retainedIds).not.toContain(aCommand);
    } else {
      await expect.poll(retainedIds).toContain(aCommand);
    }
    expect(await evidence()).toEqual(afterB);
  });
}


for (const action of ["pick", "unpick"] as const) {
for (const reassignment of ["relief picker", "same picker"] as const) {
  test(`rejects an in-flight ${action} after reassignment to the ${reassignment}`, async ({ page, backend }) => {
    await backend.control("seed-picker", {});
    const picker = backend.actors.find(actor => actor.id === "connected-picker")!;
    const next = reassignment === "relief picker"
      ? backend.actors.find(actor => actor.id === "connected-picker-relief")! : picker;
    const order = backend.url + "/api/picking/orders/1";
    const count = () => backend.control<PickerEvidence>("picker-state");
    await login(page, backend, picker);
    const first = await page.request.post(order + "/claim", { data: { claimSource: "order_card" } });
    expect(first.status(), await first.text()).toBe(200);
    const original = await first.json();
    const scan = () => page.request.patch(backend.url + "/api/picking/items/11", { data: {
      commandId: randomUUID(), status: "in_progress", pickedQuantity: 3, pickMethod: "scan",
      expectedPickerId: picker.id,
    } });
    if (action === "unpick") {
      const seedPick = await scan();
      expect(seedPick.status(), await seedPick.text()).toBe(200);
    }
    const before = await count();
    if (action === "pick") await backend.control("arm-picker-claim-race", { scenario: "pause-before-pick" });
    else await backend.control("arm-picker-assignment-unpick", {});
    const pick = action === "pick" ? scan() : page.request.post(backend.url + "/api/picking/items/11/unpick", {
      data: { commandId: randomUUID(), qty: 1, reason: "Synthetic reversal", expectedPickerId: picker.id },
    });
    try {
      await expect.poll(async () =>
        (await backend.control<{ paused: boolean }>("picker-assignment-pause")).paused).toBe(true);
      const released = await page.request.post(order + "/release", {
        data: { expectedAssignment: { assignedPickerId: original.assignedPickerId, startedAt: original.startedAt } },
      });
      expect(released.status(), await released.text()).toBe(200);
      if (next.id !== picker.id) {
        expect((await page.request.post(backend.url + "/api/auth/logout")).ok()).toBe(true);
        await login(page, backend, next);
      }
      const claimed = await page.request.post(order + "/claim", { data: { claimSource: "order_card" } });
      expect(claimed.status(), await claimed.text()).toBe(200);
      expect(await claimed.json()).toMatchObject({ assignedPickerId: next.id });
      expect((await count()).picked).toBe(before.picked);
    } finally {
      await backend.control("resume-picker-assignment", {});
    }
    const outcome = await pick;
    const result = await count();
    expect.soft(result).toEqual(before);
    expect(outcome.status(), await outcome.text()).toBe(409);
    expect(await outcome.json()).toMatchObject({ reason: "picking_assignment_changed", commandRejected: true });

    const freshId = randomUUID();
    const fresh = () => action === "pick"
      ? page.request.patch(backend.url + "/api/picking/items/11", { data: {
        commandId: freshId, status: "in_progress", pickedQuantity: 3, pickMethod: "scan", expectedPickerId: next.id,
      } })
      : page.request.post(backend.url + "/api/picking/items/11/unpick", { data: {
        commandId: freshId, qty: 1, reason: "Synthetic reversal", expectedPickerId: next.id,
      } });
    const current = await fresh();
    expect(current.status(), await current.text()).toBe(200);
    const committed = await count();
    const delta = action === "pick" ? 1 : -1;
    expect(committed).toMatchObject({
      picked: before.picked + delta, onhand: before.onhand - delta, reserved: before.reserved - delta,
      movements: before.movements + 1, costs: before.costs + 1, receipts: before.receipts + 1,
    });
    const persisted = await backend.control<{ command: {
      request_payload: Record<string, unknown>; canonical_request: Record<string, unknown>;
      physical_receipt: { canonicalRequest: Record<string, unknown> }; assignment_revision: string;
    } }>("picker-claim-race");
    expect(persisted.command.assignment_revision).toMatch(/^[1-9][0-9]*$/);
    // v3694 strictly decodes the saved request and the canonical receipt.
    expect(Object.keys(persisted.command.request_payload).sort()).toEqual(["action", "actor", "itemId", "params"]);
    expect(persisted.command.canonical_request).not.toHaveProperty("pickingAssignmentRevision");
    expect(persisted.command.physical_receipt.canonicalRequest).not.toHaveProperty("pickingAssignmentRevision");
    expect((await fresh()).status()).toBe(200);
    expect(await count()).toEqual(committed);
  });
}
}


test("short reservation refresh cannot reserve stock for a released assignment", async ({ page, backend }) => {
  await backend.control("seed-picker", { short: true });
  const picker = backend.actors.find(actor => actor.id === "connected-picker")!;
  const relief = backend.actors.find(actor => actor.id === "connected-picker-relief")!;
  await login(page, backend, picker);
  const order = backend.url + "/api/picking/orders/2";
  const first = await page.request.post(order + "/claim", { data: { claimSource: "order_card" } });
  expect(first.status(), await first.text()).toBe(200);
  const original = await first.json();
  const evidence = () => backend.control<PickerEvidence & { claims: string[] }>("picker-state");
  const before = await evidence();
  expect(before).toMatchObject({ picked: 0, onhand: 20, reserved: 3 });
  const scan = (actor: string, commandId: string) => page.request.patch(backend.url + "/api/picking/items/12", {
    data: { commandId, status: "in_progress", pickedQuantity: 1, pickMethod: "scan", expectedPickerId: actor },
  });
  await backend.control("arm-picker-short-refresh", {});
  const stale = scan(picker.id, randomUUID());
  try {
    await expect.poll(async () =>
      (await backend.control<{ paused: boolean }>("picker-assignment-pause")).paused).toBe(true);
    const released = await page.request.post(order + "/release", {
      data: { expectedAssignment: { assignedPickerId: original.assignedPickerId, startedAt: original.startedAt } },
    });
    expect(released.status(), await released.text()).toBe(200);
    expect((await page.request.post(backend.url + "/api/auth/logout")).ok()).toBe(true);
    await login(page, backend, relief);
    const claimed = await page.request.post(order + "/claim", { data: { claimSource: "order_card" } });
    expect(claimed.status(), await claimed.text()).toBe(200);
    expect(await claimed.json()).toMatchObject({ assignedPickerId: relief.id });
  } finally {
    await backend.control("resume-picker-assignment", {});
  }
  const outcome = await stale;
  expect.soft(await evidence()).toEqual(before);
  expect(outcome.status(), await outcome.text()).toBe(409);
  expect(await outcome.json()).toMatchObject({ reason: "picking_assignment_changed", commandRejected: true });

  await page.goto(backend.url + "/picking");
  await page.getByTestId("card-order-2").click();
  await page.getByRole("button", { name: "List View", exact: true }).click();
  const input = page.getByTestId("input-scan-sku-list");
  const row = page.getByTestId("list-item-12");
  await expect(row).toContainText("0/6");
  const saved = page.waitForResponse(response => response.request().method() === "PATCH"
    && new URL(response.url()).pathname === "/api/picking/items/12");
  await input.evaluate((element: HTMLInputElement) => element.focus());
  await page.keyboard.insertText("901234567891");
  await page.keyboard.press("Enter");
  const current = await saved;
  expect(current.status(), await current.text()).toBe(200);
  const after = await evidence();
  expect(after.claims).toHaveLength(before.claims.length + 1);
  expect(after).toMatchObject({ picked: 1, onhand: before.onhand - 1, reserved: before.reserved + 5,
    movements: before.movements + 1, costs: before.costs + 1, canonicalReceipts: before.canonicalReceipts + 1 });
  await expect(row).toContainText("1/6");
  const request = current.request();
  const device = await request.headerValue("x-device-type");
  const replay = await page.request.patch(current.url(), {
    data: request.postDataJSON(), headers: device ? { "x-device-type": device } : {},
  });
  expect(replay.status(), await replay.text()).toBe(200);
  expect(await evidence()).toEqual(after);
});
