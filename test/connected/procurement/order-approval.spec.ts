import { procurementWorkspaceSchema, workspaceApprovalReceipt, workspaceCommandError } from "../../../shared/procurement/workspace";
import { expect, login, test, type Backend } from "./fixtures";

type Row = Record<string, unknown>;
interface Workflow {
  purchaseOrders: Row[];
  purchaseLines: Row[];
  commands: Row[];
}
const read = (backend: Backend) => backend.control<Workflow>("workflow-state");

test("live grant revocation denies a reviewed order, then one approval survives lost delivery and a reload", async ({ page, backend }) => {
  const actor = backend.actors.find(candidate => candidate.id === "connected-financial");
  if (!actor) throw new Error("Missing connected financial operator");
  await login(page, backend, actor);
  const id = backend.navigation.draftPurchaseOrderId;
  const order = backend.url + "/api/v1/procurement/orders/" + id;
  const purchase = backend.url + "/api/purchase-orders/" + id;

  // Add a priced product through Purchasing to this test's empty draft. This
  // leaves the navigation fixture and every other test's starting state intact.
  const detail = await page.request.get(purchase);
  expect(detail.status(), await detail.text()).toBe(200);
  const line = await page.request.post(purchase + "/lines", {
    headers: { "Idempotency-Key": "connected-approval-setup-line" },
    data: {
      productId: 20, expectedReceiveVariantId: 101, expectedReceiveUnitsPerVariant: 5,
      expectedPoUpdatedAt: (await detail.json()).updatedAt, pricingSource: "manual",
      pricing: { basis: "per_piece", quantityPieces: 25, unitCostMills: 10000 },
    },
  });
  expect(line.status(), await line.text()).toBe(201);

  const current = await page.request.get(order);
  expect(current.status(), await current.text()).toBe(200);
  const terms = procurementWorkspaceSchema.parse(await current.json());
  expect(terms.approvalReview?.expectedTotalCents).toBe(2500);
  const etag = '"' + terms.version + '"';
  expect(current.headers().etag).toBe(etag);
  const before = await read(backend);
  const stock = await backend.state();

  await backend.control("financial-grant", { allowed: false });
  const deniedKey = "connected-approval-revoked";
  const denied = await page.request.post(order + "/approve", {
    data: terms.approvalReview, headers: { "Idempotency-Key": deniedKey, "If-Match": etag },
  });
  expect(denied.status(), await denied.text()).toBe(403);
  expect(workspaceCommandError.parse(await denied.json())).toMatchObject({ commandKey: deniedKey, outcome: "rejected" });
  const restricted = procurementWorkspaceSchema.parse(await (await page.request.get(order)).json());
  expect(restricted.approvalReview).toBeNull();
  expect(restricted.actions.some(item => item.id === "approve")).toBe(false);
  expect(await read(backend)).toEqual(before);
  expect(await backend.state()).toEqual(stock);
  await backend.control("financial-grant", { allowed: true });

  // A restored grant has a new identity. The browser must approve the
  // newly authorized version even though purchase economics are unchanged.
  const afterRestore = await page.request.get(order);
  expect(afterRestore.status(), await afterRestore.text()).toBe(200);
  const restored = procurementWorkspaceSchema.parse(await afterRestore.json());
  expect(restored.approvalReview).toEqual(terms.approvalReview);
  expect(restored.version).not.toBe(terms.version);
  const approvals: string[] = [];
  const writes: string[] = [];
  page.on("request", request => {
    if (request.url().startsWith(backend.url + "/api/") && !["GET", "HEAD", "OPTIONS"].includes(request.method())) writes.push(request.url());
  });
  // Only drop delivery to the browser after the real Purchasing owner returns
  // the committed receipt. Recovery must read that same durable result.
  await page.route(order + "/approve", async route => {
    const request = route.request();
    const key = request.headers()["idempotency-key"];
    approvals.push(key);
    expect(request.method()).toBe("POST");
    expect(request.headers()["if-match"]).toBe('"' + restored.version + '"');
    expect(request.postDataJSON()).toEqual(terms.approvalReview);
    const result = await route.fetch({ maxRetries: 0 });
    expect(result.status(), await result.text()).toBe(200);
    expect(workspaceApprovalReceipt.parse(await result.json())).toMatchObject({
      commandKey: key, orderId: String(id), approvedBy: actor.id, totalCents: 2500,
    });
    await route.abort("connectionreset");
  });

  await page.goto(backend.url + "/procurement/orders/" + id);
  await page.getByRole("link", { name: "Review approval", exact: true }).click();
  await expect(page.getByRole("heading", { name: "CONNECTED-DRAFT-PO", exact: true, level: 1 })).toBeVisible();
  await page.getByRole("button", { name: "Approve", exact: true }).click();
  const recover = page.getByRole("button", { name: "Recover purchase approval", exact: true });
  await expect(recover).toBeEnabled();
  expect(approvals).toHaveLength(1);
  const committed = await read(backend);
  expect(committed.purchaseOrders.find(row => row.id === id)).toMatchObject({ status: "approved", approved_by: actor.id, sent_to_vendor_at: null });
  expect(committed.commands.filter(row => row.command_name === "procurement.workspace.approve")).toEqual([
    expect.objectContaining({ status: "succeeded", result_id: String(id), idempotency_key: approvals[0], attempt_count: 1 }),
  ]);
  expect({ ...committed, purchaseOrders: before.purchaseOrders, commands: before.commands }).toEqual(before);
  await page.reload();
  const recovery = page.waitForResponse(backend.url + "/api/v1/procurement/commands/" + approvals[0]);
  await recover.click();
  expect((await recovery).request().method()).toBe("GET");
  await expect(page.getByText("Purchase approval confirmed", { exact: true })).toBeVisible();
  await expect(recover).toHaveCount(0);
  expect(writes).toEqual([order + "/approve"]);
  expect(await read(backend)).toEqual(committed);
  // This snapshot also carries the platform command log. Its only new entry
  // must be the one committed by Purchasing, with stock otherwise unchanged.
  expect(await backend.state()).toEqual({ ...stock, commands: committed.commands });
});
