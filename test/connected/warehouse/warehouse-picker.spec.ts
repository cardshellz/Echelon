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
  const pendingKey = "echelon.picking.pending.v1:pick:11";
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
