import { verifiedCustodyResultSchema } from "@shared/procurement/receiving-quarantine-command";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type ReceivingQuarantineCommandResult } from "@shared/procurement/receiving-quarantine";
import type { FinancialCommandDescriptor } from "../../../../platform/commands/transactional-command.service";
import { createFlowCostHarness, seedFlowMasterData, FLOW_AT, type FlowCostHarness } from "./procurement-flow-cost.fixture";
import { receivingUnitVersion } from "../../application/receiving-unit-contract";
import type { ReceivingCustodyCommand } from "../../application/receiving-quarantine.service";

const url = process.env.ECHELON_TEST_DATABASE_URL;
const run = url && process.env.ECHELON_TEST_DATABASE_DISPOSABLE === "true" ? describe : describe.skip;
const ACTOR = "custody-approver";
const REFERENCE = "Inspected physical goods, photo evidence 42";
run.sequential("real receiving custody commands and normal inventory recognition", () => {
  let harness: FlowCostHarness;
  let commands: ReturnType<typeof import("../../application/receiving-quarantine.commands").createReceivingCustodyCommands>;
  let identityHash: typeof import("../../application/receiving-quarantine.commands").hashCustodyCommandIdentity;
  let scope: typeof import("../../application/receiving-quarantine.commands").custodyCommandScope;
  let options: typeof import("../../infrastructure/receiving-quarantine-options.repository").readQuarantineAcceptanceOptions;
  let readView: typeof import("../../application/receiving-quarantine.service").readReceivingQuarantineView;
  beforeAll(async () => {
    harness = await createFlowCostHarness(url!);
    await seedFlowMasterData(harness);
    await harness.pool.query("UPDATE warehouse.warehouse_locations SET location_type='reserve' WHERE id=99");
    // The FLOW harness owns Identity DDL and cleanup. Custody grants use IDs
    // 10-12 so they remain separate from its RFQ editor role/permission (ID 1).
    await harness.pool.query(`INSERT INTO identity.users(id,username,password,role,active) VALUES
      ('custody-approver','custody-approver','unused','picker',1),('custody-inventory','custody-inventory','unused','admin',1),
      ('custody-inactive','custody-inactive','unused','admin',0),('custody-scoped','custody-scoped','unused','admin',1);
      INSERT INTO identity.auth_roles(id,name,is_system) VALUES(10,'Approver',0),(11,'Inventory',0),(12,'Scoped',0);
      INSERT INTO identity.auth_permissions(id,resource,action,category) VALUES(10,'inventory','adjust','inventory'),(11,'purchasing','approve','purchasing');
      INSERT INTO identity.auth_permissions(id,resource,action,category) VALUES(12,'purchasing','correct_receipts','purchasing');
      INSERT INTO identity.auth_role_permissions(role_id,permission_id) VALUES(10,12);
      INSERT INTO identity.auth_user_roles(user_id,role_id) VALUES('custody-approver',10),('custody-inventory',11),('custody-inactive',10),('custody-scoped',12);
      INSERT INTO identity.auth_role_permissions(role_id,permission_id,constraints) VALUES(10,10,NULL),(10,11,NULL),(11,10,NULL),(12,10,'{"warehouseId":1}'),(12,11,'{"warehouseId":1}')`);
    const commandModule = await import("../../application/receiving-quarantine.commands");
    const repository = await import("../../../../platform/commands/command-results.repository");
    commands = commandModule.createReceivingCustodyCommands(harness.receiving, repository.createDrizzleFinancialCommandRepository(harness.database), () => FLOW_AT);
    scope = commandModule.custodyCommandScope;
    identityHash = commandModule.hashCustodyCommandIdentity;
    options = (await import("../../infrastructure/receiving-quarantine-options.repository")).readQuarantineAcceptanceOptions;
    readView = (await import("../../application/receiving-quarantine.service")).readReceivingQuarantineView;
  });
  afterAll(async () => { await harness?.dispose(); });
  function descriptor(command: ReceivingCustodyCommand, id: number, body: unknown, key: string, actorId: string): FinancialCommandDescriptor {
    return { ...scope(), actorType: "service", actorId: "procurement.receiving-custody", idempotencyKey: key,
      requestHash: identityHash({ command, resourceId: id, body, actorId }), contractVersion: 1 };
  }
  async function execute(command: ReceivingCustodyCommand, id: number, body: unknown, key: string = randomUUID(), actorId = ACTOR) {
    return commands.execute(command, id, body, actorId, descriptor(command, id, body, key, actorId));
  }
  async function success(command: ReceivingCustodyCommand, id: number, body: unknown, key?: string): Promise<ReceivingQuarantineCommandResult> {
    const result = await execute(command, id, body, key);
    expect(result, JSON.stringify(result.body)).toMatchObject({ httpStatus: 200, terminalState: "succeeded" });
    return verifiedCustodyResultSchema.parse(result.body);
  }
  async function receipt() {
    const created = await harness.receiving.createOrder({ sourceType: "blind", warehouseId: 1 }, ACTOR);
    await harness.receiving.addLine(created.id, { productId: 100, productVariantId: 201, expectedUnitsPerVariant: 1,
      sku: "PROC-UAT-FLOW-A-EACH", productName: "A piece", expectedQty: 10, receivedQty: 10,
      damagedQty: 0, putawayLocationId: 99, unitCostMills: 12340, unitCost: 123 });
    const line = (await harness.storage.getReceivingLines(created.id, harness.database))[0];
    return { order: created, line };
  }
  const unknownBody = (quantity = 5) => ({ kind: "unidentified", quantity, unitLabel: "sealed bag",
    description: "Unidentified delivery", observedSku: null, condition: "unexpected", holdingLocationId: 100,
    reason: REFERENCE, evidenceReference: "photo-42" });
  async function linkPurchase(source: Awaited<ReturnType<typeof receipt>>, orderQty: number) {
    const purchase = (await harness.pool.query(`INSERT INTO procurement.purchase_orders(po_number,vendor_id,status,warehouse_id)
      VALUES($1,5,'sent',1) RETURNING id`, [`HOLD-${source.order.id}`])).rows[0];
    const line = (await harness.pool.query(`INSERT INTO procurement.purchase_order_lines
      (purchase_order_id,line_number,product_id,product_variant_id,sku,order_qty,unit_cost_cents,unit_cost_mills,status)
      VALUES($1,1,100,201,'PROC-UAT-FLOW-A-EACH',$2,123,12340,'open') RETURNING id`, [purchase.id, orderQty])).rows[0];
    await harness.pool.query("UPDATE procurement.receiving_orders SET source_type='po',purchase_order_id=$1 WHERE id=$2", [purchase.id, source.order.id]);
    await harness.pool.query("UPDATE procurement.receiving_lines SET purchase_order_line_id=$1 WHERE id=$2", [line.id, source.line.id]);
    return { purchaseOrderId: Number(purchase.id), purchaseOrderLineId: Number(line.id) };
  }
  async function unknown(assigned = true) {
    const source = await receipt();
    if (assigned) await linkPurchase(source, 100);
    const result = await success("intake", source.order.id, unknownBody());
    return { ...source, result };
  }
  async function acceptanceBody(receiptId: number, version = 0, observationQty = 2, acceptedVariantQty = 3,
    targetReceivingOrderId: number | null = null) {
    const source = await harness.database.transaction(tx => options(tx, receiptId, ACTOR, { q: "" }));
    const option = source.items.find(item => item.targetReceivingOrderId === targetReceivingOrderId)!;
    expect(option).toBeDefined();
    return { expectedVersion: version, observationQty, targetReceivingOrderId: option.targetReceivingOrderId,
      targetSourceReceivingLineId: option.receivingLineId, expectedTargetUnitVersion: option.unitVersion,
      productVariantId: option.productVariantId, expectedUnitsPerVariant: option.unitsPerVariant, acceptedVariantQty,
      purchaseOrderLineId: option.purchaseOrderLineId, inboundShipmentLineId: option.inboundShipmentLineId,
      putawayLocationId: 99, reason: REFERENCE, countConversionReviewed: true };
  }
  async function stock() {
    return (await harness.pool.query(`SELECT (SELECT count(*)::int FROM inventory.inventory_transactions) AS transactions,
      (SELECT count(*)::int FROM inventory.inventory_lots) AS lots,
      (SELECT coalesce(sum(variant_qty),0)::text FROM inventory.inventory_levels) AS quantity,
      (SELECT count(*)::int FROM procurement.ap_payments) AS payments`)).rows[0];
  }
  it("records explicit accepted/held counts, clears ambiguous legacy damage and posts only accepted goods", async () => {
    const source = await receipt();
    await harness.pool.query("UPDATE procurement.receiving_lines SET damaged_qty=2 WHERE id=$1", [source.line.id]);
    const before = (await harness.storage.getReceivingLines(source.order.id, harness.database))[0];
    const physicalBefore = await stock();
    const result = await success("intake", source.order.id, { kind: "receipt_line", receivingLineId: before.id,
      expectedUnitVersion: receivingUnitVersion(before), acceptedQty: 8, heldQty: 2, countsReviewed: true,
      condition: "damaged", holdingLocationId: 100, reason: REFERENCE, evidenceReference: "photo-42" });
    expect(result.observation).toMatchObject({ observedQty: 2, physicalHeldQty: 2, productId: 100, unitsPerVariant: 1 });
    expect(await stock()).toEqual(physicalBefore);
    expect((await harness.pool.query("SELECT received_qty,damaged_qty FROM procurement.receiving_lines WHERE id=$1", [before.id])).rows[0])
      .toEqual({ received_qty: 8, damaged_qty: 0 });
    await harness.receiving.close(source.order.id, ACTOR);
    const posted = (await harness.pool.query("SELECT variant_qty_delta FROM inventory.inventory_transactions WHERE receiving_order_id=$1 AND transaction_type='receipt'", [source.order.id])).rows;
    expect(posted).toEqual([{ variant_qty_delta: 8 }]);
    const view = await harness.database.transaction(tx => readView(tx, source.order.id, ACTOR));
    expect(view.observations[0].physicalHeldQty).toBe(2);
    await expect(harness.receiving.completeAllLines(source.order.id, {})).rejects.toThrow();
  });
  it("replays an intake once and refuses changed payload for its key", async () => {
    const source = await receipt(); const key = randomUUID(); const body = unknownBody();
    const first = await execute("intake", source.order.id, body, key);
    const replay = await execute("intake", source.order.id, body, key);
    expect(replay).toMatchObject({ replayed: true, body: first.body });
    await expect(execute("intake", source.order.id, unknownBody(6), key)).rejects.toMatchObject({ code: "FINANCIAL_COMMAND_IDEMPOTENCY_KEY_REUSED" });
    expect((await harness.pool.query("SELECT count(*)::int AS n FROM procurement.receiving_quarantine_observations WHERE receiving_order_id=$1", [source.order.id])).rows[0].n).toBe(1);
  });
  it("prevents another authorized actor from executing the same unidentified-intake key", async () => {
    const source = await receipt(); const key = randomUUID(); const body = unknownBody();
    const before = await stock();
    const first = await execute("intake", source.order.id, body, key, ACTOR);
    await expect(execute("intake", source.order.id, body, key, "custody-inventory")).rejects.toMatchObject({ code: "FINANCIAL_COMMAND_IDEMPOTENCY_KEY_REUSED" });
    expect(await execute("intake", source.order.id, body, key, ACTOR)).toMatchObject({ replayed: true, body: first.body });
    expect((await harness.pool.query("SELECT count(*)::int AS n FROM procurement.receiving_quarantine_observations WHERE receiving_order_id=$1", [source.order.id])).rows[0].n).toBe(1);
    expect(await stock()).toEqual(before);
  });
  it("rejects legacy observation evidence under a reused key without another intake", async () => {
    const source = await receipt(); const key = randomUUID(); const body = unknownBody();
    const { executeReceivingCustodyCommand } = await import("../../application/receiving-quarantine.service");
    await harness.database.transaction(tx => executeReceivingCustodyCommand(tx, harness.receiving, { command: "intake", resourceId: source.order.id, body,
      actorId: ACTOR, at: FLOW_AT, commandKey: key }));
    await expect(execute("intake", source.order.id, body, key, "custody-inventory")).rejects.toMatchObject({ code: "RECEIVING_CUSTODY_LEGACY_RECOVERY_REQUIRED" });
    expect((await harness.pool.query("SELECT count(*)::int AS n FROM procurement.receiving_quarantine_observations WHERE receiving_order_id=$1", [source.order.id])).rows[0].n).toBe(1);
  });
  it("requires an exact PO assignment for unexpected goods and never creates one or a payable", async () => {
    const source = await unknown(false);
    const before = await stock();
    const result = await execute("prepare-acceptance", source.result.observation.id, await acceptanceBody(source.order.id));
    expect(result).toMatchObject({ httpStatus: 409, body: { code: "RECEIVING_CUSTODY_PURCHASE_SOURCE_REQUIRED" } });
    const body = { expectedVersion: 0, observationQty: 5, outcomeReviewed: true, reason: "Unordered package", evidenceReference: "Carrier-12" };
    for (const kind of ["return_replacement", "return_credit", "scrap_credit", "scrap_loss"]) {
      expect(await execute("disposition", source.result.observation.id, { ...body, kind }))
        .toMatchObject({ httpStatus: 409, body: { code: "RECEIVING_CUSTODY_PURCHASE_SOURCE_REQUIRED" } });
    }
    const returned = await success("disposition", source.result.observation.id, { ...body, kind: "unexpected_return" });
    expect(returned.observation).toMatchObject({ physicalHeldQty: 0, returnedQty: 5, version: 1, purchaseOrderLineId: null });
    expect(await stock()).toEqual(before);
  });

  async function damagedOrder(acceptedQty: number, heldQty: number, costMills = 12340) {
    const source = await receipt();
    const order = await linkPurchase(source, acceptedQty + heldQty);
    if (costMills !== 12340) {
      await harness.pool.query("UPDATE procurement.purchase_order_lines SET unit_cost_mills=$1,unit_cost_cents=1 WHERE id=$2",
        [costMills, order.purchaseOrderLineId]);
    }
    const [line] = await harness.storage.getReceivingLines(source.order.id, harness.database);
    const held = await success("intake", source.order.id, { kind: "receipt_line", receivingLineId: line.id,
      expectedUnitVersion: receivingUnitVersion(line), acceptedQty, heldQty, countsReviewed: true, condition: "damaged",
      holdingLocationId: 100, reason: REFERENCE, evidenceReference: "INSPECTION-09" });
    await harness.receiving.close(source.order.id, ACTOR);
    return { ...order, receiptId: source.order.id, observationId: held.observation.id };
  }
  const departure = (kind: string, expectedVersion: number, observationQty: number) => ({
    kind, expectedVersion, observationQty, outcomeReviewed: true,
    evidenceReference: `DOC-${kind}-${expectedVersion}`, reason: "Reviewed with supplier",
  });
  async function obligation(id: number) {
    return (await harness.pool.query(`SELECT order_qty, received_qty, cancelled_qty,
      (SELECT count(*)::int FROM procurement.vendor_invoices) AS invoices,
      (SELECT count(*)::int FROM procurement.ap_payments) AS payments
      FROM procurement.purchase_order_lines WHERE id=$1`, [id])).rows[0];
  }

  it("splits 20 held pieces across five outcomes without billing, paying, or releasing stock twice", async () => {
    const { receiptId, observationId, purchaseOrderLineId, purchaseOrderId } = await damagedOrder(980, 20);
    const before = await stock();
    const opening = await obligation(purchaseOrderLineId);
    expect(opening).toMatchObject({ order_qty: 1000, received_qty: 980 });
    const legacy = { expectedVersion: 0, observationQty: 1, evidenceReference: "carrier", reason: "Damaged" };
    expect(await execute("return", observationId, legacy)).toMatchObject({ httpStatus: 409, body: { code: "RECEIVING_CUSTODY_DISPOSITION_REQUIRED" } });
    for (const actor of ["custody-inventory", "custody-scoped", "custody-inactive"]) {
      expect(await execute("disposition", observationId, departure("scrap_loss", 0, 1), randomUUID(), actor))
        .toMatchObject({ httpStatus: 403 });
    }
    const ids: number[] = [];
    const kinds = ["return_replacement", "return_credit", "scrap_credit", "scrap_loss"];
    for (const [version, kind] of kinds.entries()) {
      const key = randomUUID();
      const request = departure(kind, version, 4);
      const first = await success("disposition", observationId, request, key);
      expect(await execute("disposition", observationId, request, key)).toMatchObject({ replayed: true, body: first });
      await expect(execute("disposition", observationId, { ...request, observationQty: 3 }, key))
        .rejects.toMatchObject({ code: "FINANCIAL_COMMAND_IDEMPOTENCY_KEY_REUSED" });
      const event = first.observation.dispositions.at(-1)!;
      ids.push(event.id);
      expect(event).toMatchObject({ kind, actorId: ACTOR, observationQty: 4, reason: request.reason,
        settlement: version === 0 ? null : { purchaseOrderId, closedPieces: 4, unitCostMills: 12340,
          lossCents: kind === "scrap_loss" ? 494 : null, currency: "USD" } });
      expect(await stock()).toEqual(before);
    }
    const { readSupplierCreditReturns } = await import("../../infrastructure/supplier-credit-source.repository");
    const eligible = await harness.database.transaction(tx => readSupplierCreditReturns(tx,
      { purchase_order_line_id: purchaseOrderLineId, vendor_id: 5 }, false));
    expect(eligible.map(row => row.id)).toEqual([ids[1], ids[2]]);
    const inventoryView = await harness.database.transaction(tx => readView(tx, receiptId, "custody-inventory"));
    expect(inventoryView.observations[0].dispositions.map(event => event.settlement)).toEqual([null, null, null, null]);
    expect(await obligation(purchaseOrderLineId)).toEqual({ ...opening, cancelled_qty: 12 });
    const prepared = await success("prepare-acceptance", observationId, await acceptanceBody(receiptId, 4, 4, 4));
    expect(prepared.observation).toMatchObject({ physicalHeldQty: 4, unallocatedQty: 0, awaitingReceiptQty: 4 });
    await harness.receiving.close(prepared.acceptance!.receivingOrderId, ACTOR);
    await harness.receiving.close(prepared.acceptance!.receivingOrderId, ACTOR);
    expect(await obligation(purchaseOrderLineId)).toEqual({ ...opening, received_qty: 984, cancelled_qty: 12 });
    expect((await harness.database.transaction(tx => readView(tx, receiptId, ACTOR))).observations[0])
      .toMatchObject({ physicalHeldQty: 0, returnedQty: 16, receivedQty: 4, version: 6 });
    const history = await harness.pool.query(`SELECT id FROM public.audit_events
      WHERE action='procurement.purchasing.quarantine_closure' AND target=$1 ORDER BY id`, ["purchase-order:" + purchaseOrderId]);
    expect(history.rows).toHaveLength(3);
    const event = history.rows[0].id;
    await expect(harness.pool.query("UPDATE public.audit_events SET action='other' WHERE id=$1", [event]))
      .rejects.toMatchObject({ code: "23514" });
    await expect(harness.pool.query("DELETE FROM public.audit_events WHERE id=$1", [event]))
      .rejects.toMatchObject({ code: "23514" });
    await expect(harness.pool.query("TRUNCATE public.audit_events")).rejects.toMatchObject({ code: "23514" });
  });

  it("rounds cumulative scrap losses once and serializes competing approvals on the same version", async () => {
    const { observationId, purchaseOrderLineId } = await damagedOrder(0, 2, 50);
    const simultaneous = await Promise.all([execute("disposition", observationId, departure("scrap_loss", 0, 1)),
      execute("disposition", observationId, departure("scrap_loss", 0, 1))]);
    expect(simultaneous.map(r => r.httpStatus).sort()).toEqual([200, 409]);
    expect(simultaneous.find(r => r.httpStatus === 409)?.body).toMatchObject({ code: "RECEIVING_CUSTODY_STALE" });
    const result = await success("disposition", observationId, departure("scrap_loss", 1, 1));
    expect(result.observation.dispositions.map(event => event.settlement?.lossCents)).toEqual([1, 0]);
    expect(await obligation(purchaseOrderLineId)).toMatchObject({ cancelled_qty: 2, received_qty: 0 });
  });

  it("rechecks the original operator against live grants before returning disposition evidence", async () => {
    const { authorizeCustodyReplay } = await import("../../application/receiving-quarantine.service");
    const authorize = () => harness.database.transaction(tx => authorizeCustodyReplay(tx, ACTOR, "disposition"));
    await expect(authorize()).resolves.toBeUndefined();
    await harness.pool.query("DELETE FROM identity.auth_role_permissions WHERE role_id=10 AND permission_id=11");
    try {
      await expect(authorize()).rejects.toMatchObject({ statusCode: 403, code: "RECEIVING_CUSTODY_FORBIDDEN" });
    } finally {
      await harness.pool.query("INSERT INTO identity.auth_role_permissions(role_id,permission_id) VALUES(10,11)");
    }
  });

  it("rejects and replays a purchase conflict without releasing custody", async () => {
    const { observationId, purchaseOrderId, receiptId } = await damagedOrder(8, 2);
    await harness.pool.query("UPDATE procurement.purchase_orders SET physical_status='short_closed' WHERE id=$1", [purchaseOrderId]);
    const key = randomUUID();
    const request = departure("return_credit", 0, 1);
    const result = await execute("disposition", observationId, request, key);
    expect(result).toMatchObject({ httpStatus: 409, terminalState: "rejected", body: { code: "QUARANTINE_PURCHASE_CONFLICT" } });
    expect(await execute("disposition", observationId, request, key)).toMatchObject({ replayed: true, body: result.body });
    expect((await harness.database.transaction(tx => readView(tx, receiptId, ACTOR))).observations[0])
      .toMatchObject({ version: 0, physicalHeldQty: 2, dispositions: [] });
  });

  it("rolls back PO closure when immutable custody evidence fails and recovers on the same key", async () => {
    const { observationId, purchaseOrderLineId, receiptId } = await damagedOrder(8, 2);
    const before = await obligation(purchaseOrderLineId);
    const key = randomUUID();
    const body = departure("scrap_credit", 0, 1);
    await harness.pool.query("ALTER TABLE procurement.receiving_quarantine_dispositions ADD CONSTRAINT test_custody_failure CHECK (kind <> 'scrap_credit') NOT VALID");
    try {
      await expect(execute("disposition", observationId, body, key)).rejects.toThrow();
      expect(await obligation(purchaseOrderLineId)).toEqual(before);
      expect((await harness.database.transaction(tx => readView(tx, receiptId, ACTOR))).observations[0])
        .toMatchObject({ version: 0, physicalHeldQty: 2 });
    } finally {
      await harness.pool.query("ALTER TABLE procurement.receiving_quarantine_dispositions DROP CONSTRAINT test_custody_failure");
    }
    await expect.poll(async () => (await harness.pool.query(
      "SELECT next_attempt_at <= transaction_timestamp() AS due FROM public.financial_command_results WHERE idempotency_key=$1 AND status='retryable'",
      [key])).rows[0]?.due, { timeout: 6_000 }).toBe(true);
    await success("disposition", observationId, body, key);
    expect(await obligation(purchaseOrderLineId)).toEqual({ ...before, cancelled_qty: 1 });
  });

  it("assigns unexpected goods from a blind receipt to the reviewed open PO only, even with the same SKU on another PO", async () => {
    const source = await unknown(false);
    const other = await linkPurchase(await receipt(), 100);
    const target = await receipt();
    const assigned = await linkPurchase(target, 100);
    const original = await obligation(assigned.purchaseOrderLineId);
    const untouched = await obligation(other.purchaseOrderLineId);
    const before = await stock();
    const id = source.result.observation.id;
    const request = await acceptanceBody(source.order.id, 0, 2, 3, target.order.id);
    expect(request).toMatchObject({ purchaseOrderLineId: assigned.purchaseOrderLineId, targetSourceReceivingLineId: target.line.id });
    expect(await execute("prepare-acceptance", id, request, randomUUID(), "custody-inventory"))
      .toMatchObject({ httpStatus: 403 });
    expect(await execute("prepare-acceptance", id, { ...request, purchaseOrderLineId: other.purchaseOrderLineId }))
      .toMatchObject({ httpStatus: 409, body: { code: "RECEIVING_CUSTODY_TARGET_CHANGED" } });

    const key = randomUUID();
    const prepared = await success("prepare-acceptance", id, request, key);
    expect(await execute("prepare-acceptance", id, request, key)).toMatchObject({ replayed: true, body: prepared });
    expect(prepared.acceptance).toMatchObject({ receivingOrderId: target.order.id, acceptedVariantQty: 3 });
    expect(prepared.observation).toMatchObject({ physicalHeldQty: 5, awaitingReceiptQty: 2 });
    expect(await stock()).toEqual(before);
    expect(await obligation(assigned.purchaseOrderLineId)).toEqual(original);

    await harness.receiving.close(target.order.id, ACTOR);
    await harness.receiving.close(target.order.id, ACTOR);
    // The target receipt counted ten pieces before the reviewed three-piece conversion.
    expect(await obligation(assigned.purchaseOrderLineId)).toEqual({ ...original, received_qty: 13 });
    expect(await obligation(other.purchaseOrderLineId)).toEqual(untouched);
    expect((await harness.database.transaction(tx => readView(tx, source.order.id, ACTOR))).observations[0])
      .toMatchObject({ receivingOrderId: source.order.id, purchaseOrderLineId: null, physicalHeldQty: 3, receivedQty: 2 });
  });

  it("prepares partial unidentified acceptance without stock, then cancels it without deleting its source", async () => {
    const source = await unknown(); const before = await stock();
    const result = await success("prepare-acceptance", source.result.observation.id, await acceptanceBody(source.order.id));
    expect(result.observation).toMatchObject({ unallocatedQty: 3, awaitingReceiptQty: 2, physicalHeldQty: 5, receivedQty: 0 });
    expect(await stock()).toEqual(before);
    const cancelled = await success("cancel-acceptance", result.observation.id, { expectedVersion: 1, acceptanceId: result.acceptance!.id, reason: "Inspection needs another review" });
    expect(cancelled.observation).toMatchObject({ unallocatedQty: 5, awaitingReceiptQty: 0, physicalHeldQty: 5, version: 2 });
    expect((await harness.pool.query("SELECT received_qty,expected_qty FROM procurement.receiving_lines WHERE id=$1", [result.acceptance!.receivingLineId])).rows)
      .toEqual([{ received_qty: 0, expected_qty: 0 }]);
    await expect(harness.receiving.deleteLine(result.acceptance!.receivingLineId)).rejects.toThrow(/custody history/);
  });
  it("moves pending custody to received only with normal close and preserves reviewed purchase cost", async () => {
    const source = await unknown();
    const prepared = await success("prepare-acceptance", source.result.observation.id, await acceptanceBody(source.order.id));
    await harness.receiving.close(source.order.id, ACTOR);
    const view = await harness.database.transaction(tx => readView(tx, source.order.id, ACTOR));
    expect(view.observations[0]).toMatchObject({ awaitingReceiptQty: 0, receivedQty: 2, physicalHeldQty: 3, version: 2 });
    const transaction = (await harness.pool.query(`SELECT t.variant_qty_delta,l.total_unit_cost_mills::text AS cost
      FROM inventory.inventory_transactions t JOIN inventory.inventory_lots l ON l.id=t.inventory_lot_id
      WHERE t.receiving_line_id=$1 AND t.transaction_type='receipt'`, [prepared.acceptance!.receivingLineId])).rows;
    expect(transaction).toEqual([{ variant_qty_delta: 3, cost: "12340" }]);
    await harness.receiving.close(source.order.id, ACTOR);
    expect((await harness.database.transaction(tx => readView(tx, source.order.id, ACTOR))).observations[0].version).toBe(2);
  });
  it("keeps pending custody and inventory unchanged when receipt close fails", async () => {
    const source = await unknown();
    const prepared = await success("prepare-acceptance", source.result.observation.id, await acceptanceBody(source.order.id));
    const before = await stock();
    await harness.pool.query("UPDATE warehouse.warehouse_locations SET is_active=0 WHERE id=99");
    try { await expect(harness.receiving.close(source.order.id, ACTOR)).rejects.toThrow(); }
    finally { await harness.pool.query("UPDATE warehouse.warehouse_locations SET is_active=1 WHERE id=99"); }
    expect(await stock()).toEqual(before);
    expect((await harness.database.transaction(tx => readView(tx, source.order.id, ACTOR))).observations[0])
      .toMatchObject({ awaitingReceiptQty: 2, receivedQty: 0, physicalHeldQty: 5, version: 1 });
    await success("cancel-acceptance", prepared.observation.id, { expectedVersion: 1, acceptanceId: prepared.acceptance!.id, reason: "Release failed; retain custody" });
  });
  it("records physical return without stock, supplier payment or credit effects", async () => {
    const source = await unknown(); const before = await stock();
    const returned = await success("return", source.result.observation.id, { expectedVersion: 0, observationQty: 2, reason: "Collected by supplier", evidenceReference: "signed-collection-44" });
    expect(returned.observation).toMatchObject({ physicalHeldQty: 3, returnedQty: 2, unallocatedQty: 3, version: 1 });
    expect(await stock()).toEqual(before);
    const stale = await execute("return", returned.observation.id, { expectedVersion: 0, observationQty: 1, reason: "Stale return", evidenceReference: "collection" });
    expect(stale).toMatchObject({ httpStatus: 409, body: { code: "RECEIVING_CUSTODY_STALE" } });
  });
  it.each(["custody-inactive","custody-scoped"])("rejects intake for current inactive/scoped identity %s", async actor => {
    const source = await receipt(); const before = await stock();
    expect(await execute("intake", source.order.id, unknownBody(), randomUUID(), actor)).toMatchObject({ httpStatus: 403 });
    expect(await stock()).toEqual(before);
  });
  it("requires current purchasing approval authority for resolution", async () => {
    const source = await unknown();
    const result = await execute("return", source.result.observation.id, { expectedVersion: 0, observationQty: 1, reason: "Collected", evidenceReference: "collection" }, randomUUID(), "custody-inventory");
    expect(result).toMatchObject({ httpStatus: 403, body: { code: "RECEIVING_CUSTODY_FORBIDDEN" } });
  });
  it("serializes concurrent partial returns against the same custody revision", async () => {
    const source = await unknown();
    const body = { expectedVersion: 0, observationQty: 3, reason: "Collected", evidenceReference: "collection" };
    const results = await Promise.all([execute("return", source.result.observation.id, body), execute("return", source.result.observation.id, body)]);
    expect(results.map(result => result.httpStatus).sort()).toEqual([200,409]);
    expect((await harness.database.transaction(tx => readView(tx, source.order.id, ACTOR))).observations[0]).toMatchObject({ returnedQty: 3, physicalHeldQty: 2 });
  });
  it("rejects direct projection tampering and immutable evidence changes", async () => {
    const source = await unknown();
    await expect(harness.pool.query("UPDATE procurement.receiving_quarantine_observations SET returned_qty=1 WHERE id=$1", [source.result.observation.id])).rejects.toMatchObject({ code: "23514" });
    await expect(harness.pool.query("UPDATE procurement.receiving_quarantine_observations SET observed_qty=6 WHERE id=$1", [source.result.observation.id])).rejects.toMatchObject({ code: "23514" });
    await expect(harness.pool.query("DELETE FROM procurement.receiving_quarantine_observations WHERE id=$1", [source.result.observation.id])).rejects.toMatchObject({ code: "23514" });
  });
  it("keeps pending acceptances unavailable for a physical return", async () => {
    const source = await unknown();
    const prepared = await success("prepare-acceptance", source.result.observation.id, await acceptanceBody(source.order.id, 0, 4, 6));
    const result = await execute("return", prepared.observation.id, { expectedVersion: 1, observationQty: 2,
      reason: "Cannot return allocated units", evidenceReference: "collection" });
    expect(result).toMatchObject({ httpStatus: 409, body: { code: "RECEIVING_CUSTODY_QUANTITY_UNAVAILABLE" } });
    expect((await harness.database.transaction(tx => readView(tx, source.order.id, ACTOR))).observations[0])
      .toMatchObject({ physicalHeldQty: 5, unallocatedQty: 1, awaitingReceiptQty: 4, returnedQty: 0 });
  });
  it("retires only the generated acceptance receipt so a shipment hold can be prepared again", async () => {
    const source = await receipt();
    const purchase = await linkPurchase(source, 10);
    const db = harness.pool;
    const shipment = (await db.query(`INSERT INTO procurement.inbound_shipments(shipment_number,status)
      VALUES('CANCEL-ACCEPTANCE','delivered') RETURNING id`)).rows[0].id;
    const assignment = (await db.query(`INSERT INTO procurement.inbound_shipment_lines
      (inbound_shipment_id,purchase_order_id,purchase_order_line_id,qty_shipped)
      VALUES($1,$2,$3,10) RETURNING id`, [shipment, purchase.purchaseOrderId, purchase.purchaseOrderLineId])).rows[0].id;
    await db.query("UPDATE procurement.receiving_orders SET source_type='shipment',inbound_shipment_id=$1 WHERE id=$2",
      [shipment, source.order.id]);
    await db.query("UPDATE procurement.receiving_lines SET inbound_shipment_line_id=$1 WHERE id=$2", [assignment, source.line.id]);
    const [line] = await harness.storage.getReceivingLines(source.order.id, harness.database);
    const held = await success("intake", source.order.id, { kind: "receipt_line", receivingLineId: line.id,
      expectedUnitVersion: receivingUnitVersion(line), acceptedQty: 8, heldQty: 2, countsReviewed: true, condition: "damaged",
      holdingLocationId: 100, reason: REFERENCE, evidenceReference: "INSPECTION-CANCEL" });
    await harness.receiving.close(source.order.id, ACTOR);
    const before = await stock();
    const id = held.observation.id;
    const prepared = await success("prepare-acceptance", id, await acceptanceBody(source.order.id, 0, 2, 2));
    const targetId = prepared.acceptance!.receivingOrderId;
    const request = { expectedVersion: 1, acceptanceId: prepared.acceptance!.id, reason: "Inspect again" };
    const key = randomUUID();
    const cancelled = await success("cancel-acceptance", id, request, key);
    expect(await execute("cancel-acceptance", id, request, key)).toMatchObject({ replayed: true, body: cancelled });
    expect(cancelled.observation).toMatchObject({ awaitingReceiptQty: 0, unallocatedQty: 2, version: 2 });
    expect(await stock()).toEqual(before);
    expect((await db.query(`SELECT r.status,l.received_qty,l.expected_qty,a.status AS acceptance
      FROM procurement.receiving_orders r JOIN procurement.receiving_lines l ON l.receiving_order_id=r.id
      JOIN procurement.receiving_quarantine_acceptances a ON a.receiving_line_id=l.id WHERE r.id=$1`, [targetId])).rows)
      .toEqual([{ status: "cancelled", received_qty: 0, expected_qty: 0, acceptance: "cancelled" }]);
    const history = await db.query(`SELECT id FROM public.audit_events
      WHERE action='procurement.receiving.quarantine_receipt_cancelled' AND target=$1`, ["receiving-order:" + targetId]);
    expect(history.rows).toHaveLength(1);
    await expect(db.query("UPDATE public.audit_events SET action='other' WHERE id=$1", [history.rows[0].id]))
      .rejects.toMatchObject({ code: "23514" });
    await expect(db.query("DELETE FROM public.audit_events WHERE id=$1", [history.rows[0].id]))
      .rejects.toMatchObject({ code: "23514" });
    const replacement = await success("prepare-acceptance", id, await acceptanceBody(source.order.id, 2, 2, 2));
    expect(replacement.acceptance!.receivingOrderId).not.toBe(targetId);
    await harness.receiving.close(replacement.acceptance!.receivingOrderId, ACTOR);
    expect(await obligation(purchase.purchaseOrderLineId)).toMatchObject({ order_qty: 10, received_qty: 10 });
  });
  it("keeps the original draft editable after cancelling an acceptance on its own receipt", async () => {
    const source = await unknown();
    const id = source.result.observation.id;
    const prepared = await success("prepare-acceptance", id, await acceptanceBody(source.order.id));
    await success("cancel-acceptance", id, { expectedVersion: 1, acceptanceId: prepared.acceptance!.id, reason: "Inspect again" });
    expect(await harness.storage.getReceivingOrderById(source.order.id, harness.database)).toMatchObject({ status: "draft" });
    const next = await success("prepare-acceptance", id, await acceptanceBody(source.order.id, 2));
    expect(next.acceptance!.receivingOrderId).toBe(source.order.id);
  });
  it("disables Fill uncounted when raw damaged counts need quarantine review even without custody history", async () => {
    const source = await receipt();
    await harness.receiving.updateLine(source.line.id, { receivedQty: 0, damagedQty: 2,
      expectedUnitVersion: receivingUnitVersion(source.line) }, ACTOR);
    const view = await harness.database.transaction(tx => readView(tx, source.order.id, ACTOR));
    expect(view.observations).toHaveLength(0);
    expect(view.canAcceptAll).toEqual({ allowed:false, reason:"Review accepted and held quantities in quarantine before filling uncounted receipt lines." });
  });
  it("creates normal acceptance after source close and exposes its origin on the target receipt", async () => {
    const source = await unknown();
    await harness.receiving.close(source.order.id, ACTOR);
    const prepared = await success("prepare-acceptance", source.result.observation.id, await acceptanceBody(source.order.id));
    expect(prepared.acceptance!.receivingOrderId).not.toBe(source.order.id);
    const target = await harness.database.transaction(tx => readView(tx, prepared.acceptance!.receivingOrderId, ACTOR));
    expect(target.observations[0].receivingOrderId).toBe(source.order.id);
    expect(target.canAcceptAll.allowed).toBe(false);
    await harness.receiving.close(prepared.acceptance!.receivingOrderId, ACTOR);
    expect((await harness.database.transaction(tx => readView(tx, source.order.id, ACTOR))).observations[0])
      .toMatchObject({ physicalHeldQty: 3, receivedQty: 2 });
  });
  it("closes all-held known goods without creating a lot or voidable empty receipt", async () => {
    const source = await receipt(); const before = await stock();
    const result = await success("intake", source.order.id, { kind: "receipt_line", receivingLineId: source.line.id,
      expectedUnitVersion: receivingUnitVersion(source.line), acceptedQty: 0, heldQty: 10, countsReviewed: true,
      condition: "damaged", holdingLocationId: 100, reason: REFERENCE, evidenceReference: "photo-42" });
    await harness.receiving.close(source.order.id, ACTOR);
    expect(await stock()).toEqual(before);
    expect((await harness.database.transaction(tx => readView(tx, source.order.id, ACTOR))).observations[0].physicalHeldQty).toBe(10);
    await expect(harness.receiving.deleteOrder(source.order.id)).rejects.toThrow();
    expect(result.observation.receivingLineId).toBe(source.line.id);
  });
  it("rejects a cost edit after source selection even when updated_at is unchanged", async () => {
    const source = await unknown();
    const body = await acceptanceBody(source.order.id);
    await harness.pool.query("UPDATE procurement.receiving_lines SET unit_cost_mills=12440,unit_cost=124 WHERE id=$1", [source.line.id]);
    const result = await execute("prepare-acceptance", source.result.observation.id, body);
    expect(result).toMatchObject({ httpStatus: 409, body: { code: "RECEIVING_CUSTODY_TARGET_CHANGED" } });
    expect((await harness.database.transaction(tx => readView(tx, source.order.id, ACTOR))).observations[0].awaitingReceiptQty).toBe(0);
  });
  it("rolls back acceptance line creation when exact known-unit conversion fails", async () => {
    const source = await receipt();
    const held = await success("intake", source.order.id, { kind: "receipt_line", receivingLineId: source.line.id,
      expectedUnitVersion: receivingUnitVersion(source.line), acceptedQty: 8, heldQty: 2, countsReviewed: true,
      condition: "damaged", holdingLocationId: 100, reason: REFERENCE, evidenceReference: "photo-42" });
    const result = await execute("prepare-acceptance", held.observation.id, await acceptanceBody(source.order.id, 0, 2, 3));
    expect(result).toMatchObject({ httpStatus: 409, body: { code: "RECEIVING_CUSTODY_UNIT_MISMATCH" } });
    expect((await harness.storage.getReceivingLines(source.order.id, harness.database))).toHaveLength(1);
    expect((await harness.database.transaction(tx => readView(tx, source.order.id, ACTOR))).observations[0]).toMatchObject({ version: 0, physicalHeldQty: 2 });
  });
  it.each([0, 8])("pins the unique legacy purchase source before custody with %i accepted, then closes and resolves held goods", async acceptedQty => {
    const source = await receipt();
    const purchase = (await harness.pool.query(`INSERT INTO procurement.purchase_orders(po_number,vendor_id,status,warehouse_id)
      VALUES($1,5,'sent',1) RETURNING id`, [`CUSTODY-${source.order.id}-${acceptedQty}`])).rows[0];
    const purchaseLine = (await harness.pool.query(`INSERT INTO procurement.purchase_order_lines
      (purchase_order_id,line_number,product_id,product_variant_id,sku,order_qty,unit_cost_cents,unit_cost_mills,status)
      VALUES($1,1,100,201,'PROC-UAT-FLOW-A-EACH',100,123,12340,'open') RETURNING id`, [purchase.id])).rows[0];
    await harness.pool.query("UPDATE procurement.receiving_orders SET source_type='po',purchase_order_id=$1 WHERE id=$2", [purchase.id, source.order.id]);
    const held = await success("intake", source.order.id, { kind: "receipt_line", receivingLineId: source.line.id,
      expectedUnitVersion: receivingUnitVersion(source.line), acceptedQty, heldQty: 10 - acceptedQty, countsReviewed: true,
      condition: "damaged", holdingLocationId: 100, reason: REFERENCE, evidenceReference: "legacy-source-photo" });
    expect(held.observation.purchaseOrderLineId).toBe(purchaseLine.id);
    expect((await harness.pool.query("SELECT purchase_order_line_id FROM procurement.receiving_lines WHERE id=$1", [source.line.id])).rows)
      .toEqual([{ purchase_order_line_id: purchaseLine.id }]);
    await harness.receiving.close(source.order.id, ACTOR);
    const prepared = await success("prepare-acceptance", held.observation.id, await acceptanceBody(source.order.id, 0, 2, 2));
    await harness.receiving.close(prepared.acceptance!.receivingOrderId, ACTOR);
    expect((await harness.pool.query("SELECT received_qty FROM procurement.purchase_order_lines WHERE id=$1", [purchaseLine.id])).rows)
      .toEqual([{ received_qty: acceptedQty + 2 }]);
    expect((await harness.database.transaction(tx => readView(tx, source.order.id, ACTOR))).observations[0])
      .toMatchObject({ receivedQty: 2, physicalHeldQty: 8 - acceptedQty, purchaseOrderLineId: purchaseLine.id });
  });
  it("preserves accepted custody history through an exact-once normal receipt reversal", async () => {
    const source = await unknown();
    const prepared = await success("prepare-acceptance", source.result.observation.id, await acceptanceBody(source.order.id));
    await harness.receiving.close(source.order.id, ACTOR);
    const before = await harness.database.transaction(tx => readView(tx, source.order.id, ACTOR));
    const { ReceiptReversalService } = await import("../../application/receipt-reversal.service");
    const reversal = new ReceiptReversalService(harness.database, harness.inventory);
    const input = { receivingLineId: prepared.acceptance!.receivingLineId, qty: 1,
      reason: "Correct one previously accepted unit", idempotencyKey: `custody-reversal-${randomUUID()}`, userId: ACTOR };
    const first = await reversal.reverseReceivingLine(input);
    expect(first).toMatchObject({ qty: 1, baseUnitsReversed: 1, lotUnitCostMills: 12340, idempotentReplay: false });
    expect(await reversal.reverseReceivingLine(input)).toEqual({ ...first, idempotentReplay: true });
    expect((await harness.pool.query("SELECT received_qty,reversed_qty,putaway_complete FROM procurement.receiving_lines WHERE id=$1", [input.receivingLineId])).rows)
      .toEqual([{ received_qty: 3, reversed_qty: 1, putaway_complete: 1 }]);
    expect((await harness.pool.query(`SELECT transaction_type,variant_qty_delta FROM inventory.inventory_transactions
      WHERE receiving_line_id=$1 ORDER BY id`, [input.receivingLineId])).rows)
      .toEqual([{ transaction_type: "receipt", variant_qty_delta: 3 }, { transaction_type: "receipt_reversal", variant_qty_delta: -1 }]);
    expect(await harness.database.transaction(tx => readView(tx, source.order.id, ACTOR))).toEqual(before);
  });
  it("rejects direct reassignment of a prepared acceptance's receipt and product source", async () => {
    const source = await unknown(); const other = await receipt();
    const prepared = await success("prepare-acceptance", source.result.observation.id, await acceptanceBody(source.order.id));
    const lineId = prepared.acceptance!.receivingLineId;
    await expect(harness.pool.query("UPDATE procurement.receiving_lines SET receiving_order_id=$1 WHERE id=$2", [other.order.id, lineId]))
      .rejects.toMatchObject({ code: "23514" });
    await expect(harness.pool.query("UPDATE procurement.receiving_lines SET product_id=101,product_variant_id=203 WHERE id=$1", [lineId]))
      .rejects.toMatchObject({ code: "23514" });
    expect((await harness.pool.query("SELECT receiving_order_id,product_id,product_variant_id FROM procurement.receiving_lines WHERE id=$1", [lineId])).rows)
      .toEqual([{ receiving_order_id: source.order.id, product_id: 100, product_variant_id: 201 }]);
  });
});
