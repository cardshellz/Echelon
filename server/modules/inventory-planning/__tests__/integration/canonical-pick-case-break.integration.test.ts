import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { drizzle } from "drizzle-orm/node-postgres";
import { sql } from "drizzle-orm";
import { getTableConfig } from "drizzle-orm/pg-core";
import { replenRules, replenTierDefaults, warehouseSettings } from "@shared/schema";
import { canonicalJson } from "@shared/utils/canonical-json";
import { claimPlanSchema } from "@shared/types/inventory-availability-planner";
import type { CanonicalAvailabilityClaimPickCommand } from "@shared/types/inventory-availability-claims";
import { createQuantityLedgerTestContext, prepareQuantityLotCreationMetadata,
  type QuantityLedgerTestContext } from "../../../inventory/__tests__/fixtures/quantity-ledger-database";
import { PostgresCanonicalClaimInventoryRepository } from "../../../inventory/infrastructure/canonical-claim-inventory.repository";
import { costEvidenceTransactionFromPg } from "../../../inventory/infrastructure/cost-evidence-pg";
import { ensureLotCostQuantityBasis } from "../../../inventory/infrastructure/cost-quantity.repository";
import { PostgresInventoryAvailabilityClaimRepository } from "../../infrastructure/inventory-availability-claim.repository";
import { PickCorrectionService } from "../../../orders/application/pick-correction.service";
import { FLOW_ISSUES, getFlowBucketSamples, getPickCorrectionBucketCounts } from "../../../oms/application/flow-waterfall.service";
import { observeMissingPick } from "../../../wms/infrastructure/pick-correction.repository";
import { PostgresCanonicalClaimDispatchRepository } from "../../infrastructure/inventory-availability-dispatch.repository";
import { WmsCanonicalClaimDispatchSourceOwner } from "../../../wms/infrastructure/canonical-claim-dispatch-source";
import { installWarehouseOperationMigration } from "../../../orders/__tests__/fixtures/install-warehouse-operation-migration";
import { freezeCanonicalPickingRequest, preparePickingCommand, pickingCommandKey, readPickingCommand, lockAndAssertCurrentShortPickReceipt } from "../../../wms/infrastructure/picking-command.repository";

vi.mock("../../../../db", () => ({ pool: {}, db: {} }));
const url = process.env.ECHELON_TEST_DATABASE_URL;
const disposable = process.env.ECHELON_TEST_DATABASE_DISPOSABLE === "true";
const suite = url && disposable ? describe : describe.skip;
const now = new Date("2026-09-30T14:00:00Z");
const hash = (value: unknown) => createHash("sha256").update(canonicalJson(value)).digest("hex");

suite.sequential("canonical picker case conversions with active quantity authority", () => {
  let context: QuantityLedgerTestContext;
  let owner: PostgresInventoryAvailabilityClaimRepository;
  let claimId: string;
  let packagingPathId: number;
  beforeEach(async ({ task }) => {
    context = await createQuantityLedgerTestContext(url, disposable);
    await prepareQuantityLotCreationMetadata(context.pool);
    // The admission fixture's SQL-only dispatch tables have no posting columns.
    // Replace those empty stubs with the real receipt/FK/deferred-journal schema.
    await context.pool.query("DROP TABLE inventory.availability_claim_dispatch_movements; DROP TABLE inventory.availability_claim_dispatch_receipts");
    await context.pool.query(readFileSync("migrations/0662_inventory_availability_claim_dispatch.sql","utf8"));
    for (const table of ["availability_claim_dispatch_movements","availability_claim_dispatch_receipts"]) {
      await context.pool.query(`CREATE TRIGGER aa_cutover_writer_admission BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON inventory.${table}
        FOR EACH STATEMENT EXECUTE FUNCTION inventory.pin_cutover_writer_admission()`);
    }
    await context.pool.query(readFileSync("migrations/0703_corrective_picking.sql", "utf8"));
    for (const table of [replenRules, replenTierDefaults, warehouseSettings]) {
      const definition = getTableConfig(table);
      // Policy reads need their actual schema columns, not substituted decisions.
      await context.pool.query(`CREATE TABLE IF NOT EXISTS inventory.${definition.name} (${definition.columns
        .map(column => `"${column.name}" ${column.getSQLType()}`).join(",")})`);
    }
    // Catalog/location configuration precedes opening; no new order demand yet.
    await context.pool.query(`INSERT INTO warehouse.warehouse_locations(id,warehouse_id,code) VALUES(200,1,'CASE');
      INSERT INTO catalog.product_variants(id,product_id,sku,units_per_variant,hierarchy_level) VALUES(102,20,'C200',200,2);
      INSERT INTO inventory.inventory_levels(id,warehouse_location_id,product_variant_id,variant_qty,reserved_qty,picked_qty,packed_qty)
        VALUES(20,200,102,0,0,0,0);
      INSERT INTO inventory.inventory_lots(id,warehouse_location_id,product_variant_id,qty_received,qty_on_hand,qty_reserved,qty_picked,qty_packed,
        status,received_at,unit_cost_mills,po_unit_cost_mills,packaging_cost_mills,landed_cost_mills,total_unit_cost_mills,cost_provisional,cost_source,qty_consumed)
        VALUES(5,200,102,2,0,0,0,0,'active','2026-09-29',4000,4000,0,0,4000,0,'purchase_order',0);
      INSERT INTO inventory.warehouse_settings(id,warehouse_id,warehouse_code,replen_mode,inline_replen_max_units)
        VALUES(1,1,'MAIN','inline',50);`);
    // Model a request that omitted the feeder without bypassing the fixture's
    // actual cutover configuration freeze. The feeder must be established
    // before canonical activation, never changed around active claim work.
    if (task.name === "rejects an omitted source when the configured feeder has no stock") {
      await context.pool.query("INSERT INTO warehouse.warehouse_locations(id,warehouse_id,code) VALUES(300,1,'OTHER-RESERVE') ON CONFLICT (id) DO NOTHING; UPDATE warehouse.warehouse_locations SET parent_location_id=300 WHERE id=100");
    } else if (task.name === "uses current configured source when the request omitted it") {
      await context.pool.query("UPDATE warehouse.warehouse_locations SET parent_location_id=200 WHERE id=100");
    }
    await seedRepackagingConfiguration();
    await context.open();
    await context.pool.query(`INSERT INTO wms.orders(id,order_number,warehouse_id,warehouse_status,on_hold) VALUES(2,'#CASE-PICK',1,'ready',0);
      INSERT INTO wms.order_items(id,order_id,sku,name,location,product_id,catalog_product_id,inventory_tracking,
        quantity,picked_quantity,fulfilled_quantity,status,on_hold,requires_shipping)
        VALUES(21,2,'P5','Pack of five','PICK',101,20,true,2,0,0,'pending',false,1);`);
    await context.transaction(async client => {
      for (const [kind, delta] of [
        ["receive", { onHand: 2, reserved: 0, picked: 0, packed: 0 }],
        ["reserve", { onHand: 0, reserved: 1, picked: 0, packed: 0 }],
      ] as const) await context.ledger.postInsideTransaction(client, {
        contractVersion: "inventory_quantity_v1", kind, idempotencyKey: `seed-case-${kind}`, actor: "fixture",
        reason: "Known physical case stock", occurredAt: now.toISOString(),
        reference: { type: "test", id: kind }, reversesCommandId: null,
        movements: [{ inventoryLotId: 5, inventoryLevelId: 20, warehouseLocationId: 200,
          warehouseId: 1, productVariantId: 102, delta }],
      });
    });
    const plan = claimPlanSchema.parse({ requestKey: "case-pick", scope: { kind: "warehouse", warehouseId: 1 }, status: "satisfied",
      lines: [{ lineKey: "order-item:21", targetVariantId: 101, requestedQty: "2", plannedQty: "2", shortfallQty: "0" }],
      resourceClaims: [{ lineKey: "order-item:21", consumerOperationKey: "case-pack", warehouseId: 1,
        warehouseLocationId: 200, inventoryLevelId: 20, sourceVariantId: 102, claimedQty: "1" }],
      operations: [{ lineKey: "order-item:21", warehouseId: 1, operationKey: "case-pack", parentOperationKey: null,
        operationType: "break_pack", authorityId: 1, sourceVariantIds: [102], inputs: [{ sourceVariantId: 102, requiredQty: "1" }],
        destinationVariantId: 101, plannedExecutions: "1", outputQty: "40", committedOutputQty: "2", outputLocationId: 100 }],
      fulfillmentGroups: [{ groupKey: "case-pick:warehouse:1", warehouseId: 1,
        lineAllocations: [{ lineKey: "order-item:21", targetVariantId: 101, plannedQty: "2" }] }], modelEvidence: [], blockers: [], snapshotFingerprint: "a".repeat(64) });
    await context.transaction(async client => {
      claimId = (await client.query(`INSERT INTO inventory.availability_claims(claim_key,order_id,revision,status,plan_status,scope_kind,scope_warehouse_id,
        activation_run_id,runtime_authority_revision,request_hash,plan_hash,snapshot_fingerprint,request_payload,plan_payload,model_evidence,requested_by,reason,reserved_at)
        SELECT 'case-pick',2,1,'active','satisfied','warehouse',1,activation_run_id,revision,$1,$1,$2,$3,$3,'[]','picker','Fixture claim',$4
        FROM inventory.availability_runtime_authority RETURNING id`, [hash(plan), plan.snapshotFingerprint, JSON.stringify(plan), now])).rows[0].id;
      const lineId = (await client.query(`INSERT INTO inventory.availability_claim_lines(claim_id,line_key,order_item_id,target_variant_id,requested_qty,planned_qty,shortfall_qty)
        VALUES($1,'order-item:21',21,101,2,2,0) RETURNING id`, [claimId])).rows[0].id;
      const operationId = (await client.query(`INSERT INTO inventory.availability_claim_operations(claim_id,claim_line_id,operation_key,warehouse_id,operation_type,authority_id,
        destination_variant_id,planned_executions,output_qty,committed_output_qty,output_location_id)
        VALUES($1,$2,'case-pack',1,'break_pack',1,101,1,40,2,100) RETURNING id`, [claimId,lineId])).rows[0].id;
      await client.query(`INSERT INTO inventory.availability_claim_operation_inputs(claim_operation_id,claim_id,source_variant_id,required_qty,input_ordinal)
        VALUES($1,$2,102,1,0)`, [operationId,claimId]);
      const resourceId = (await client.query(`INSERT INTO inventory.availability_claim_resources(claim_id,claim_line_id,consumer_operation_key,warehouse_id,
        warehouse_location_id,inventory_level_id,source_variant_id,claimed_qty) VALUES($1,$2,'case-pack',1,200,20,102,1) RETURNING id`, [claimId,lineId])).rows[0].id;
      await client.query(`INSERT INTO inventory.availability_claim_lot_allocations(claim_id,claim_resource_id,inventory_lot_id,claimed_qty,
        unit_cost_mills,po_unit_cost_mills,packaging_unit_cost_mills,landed_unit_cost_mills) VALUES($1,$2,5,1,4000,4000,0,0)`, [claimId,resourceId]);
    });
    owner = new PostgresInventoryAvailabilityClaimRepository(new PostgresCanonicalClaimInventoryRepository(), context.pool, () => now);
  }, 30_000);
  afterEach(async () => { await context?.close(); });

  const command = (overrides: Partial<CanonicalAvailabilityClaimPickCommand> = {}): CanonicalAvailabilityClaimPickCommand => ({
    claimId, orderItemId: 21, warehouseLocationId: 100, quantity: "2", locationStrategy: "strict",
    idempotencyKey: "case-pick-command", actor: "picker", reason: "Pick claimed packs from a case",
    wmsProgress: { expectedStatus: "pending", expectedPickedQuantity: 0, expectedFulfilledQuantity: 0, targetStatus: "completed", targetPickedQuantity: 2 },
    ...overrides,
  } as CanonicalAvailabilityClaimPickCommand);
  async function evidence() {
    return { quantity: await context.state(),
      operations: (await context.pool.query("SELECT * FROM inventory.availability_claim_operations ORDER BY id")).rows,
      resources: (await context.pool.query("SELECT * FROM inventory.availability_claim_resources ORDER BY id")).rows,
      receipts: (await context.pool.query("SELECT * FROM inventory.availability_claim_commands ORDER BY id")).rows,
      movements: (await context.pool.query("SELECT * FROM inventory.availability_claim_pick_movements ORDER BY id")).rows,
      costs: (await context.pool.query("SELECT * FROM oms.order_item_costs ORDER BY id")).rows,
      item: (await context.pool.query("SELECT * FROM wms.order_items ORDER BY id")).rows };
  }

  it("commits the current-short marker atomically with actual canonical partial pick custody",async()=>{
    await installWarehouseOperationMigration(context.pool);
    await context.pool.query(readFileSync("migrations/900000097000022670001_current_short_pick_receipts.sql","utf8"));
    await context.pool.query("UPDATE wms.order_items SET unit_price_cents=100,paid_price_cents=100,total_price_cents=200,zone='P' WHERE id=21");
    const key=pickingCommandKey("pick",randomUUID()), orm=drizzle(context.pool);
    await preparePickingCommand(orm as any,key,{action:"pick",itemId:21,actor:"picker",params:{status:"short",pickedQuantity:1,shortReason:"partial",warehouseLocationId:100}},()=>now);
    const input=command({quantity:"1",idempotencyKey:key,wmsProgress:{expectedStatus:"pending",expectedPickedQuantity:0,
      expectedFulfilledQuantity:0,targetStatus:"short",targetPickedQuantity:1,targetShortReason:"partial"}});
    await expect(owner.pickClaimLine(input)).resolves.toMatchObject({outcome:"picked",quantity:"1"});
    expect((await context.pool.query("SELECT command_key FROM wms.current_short_pick_receipts WHERE order_item_id=21")).rows[0].command_key).toBe(key);
    expect(await orm.transaction(tx=>lockAndAssertCurrentShortPickReceipt(tx as any,{commandKey:key,orderId:2,orderItemId:21})))
      .toMatchObject({warehouseId:1,sku:"P5",locationCode:"PICK",productVariantId:101,requestedLocationId:100});
    const committed=await evidence();
    await expect(owner.pickClaimLine(input)).resolves.toMatchObject({idempotentReplay:true});
    expect(await evidence()).toEqual(committed);
    await context.pool.query("UPDATE wms.order_items SET status='in_progress',short_reason=NULL WHERE id=21");
    await expect(orm.transaction(tx=>lockAndAssertCurrentShortPickReceipt(tx as any,{commandKey:key,orderId:2,orderItemId:21})))
      .rejects.toMatchObject({context:{reason:"short_pick_receipt_stale"}});
  });

  it("rejects a depleted designated conversion source without consuming the case reserved elsewhere", async () => {
    const before = await evidence();
    await expect(owner.pickClaimLine(command({preferredConversionSourceLocationId:300}))).rejects.toMatchObject({code:"CLAIM_PICK_REPLEN_SOURCE_CHANGED"});
    expect(await evidence()).toEqual(before);
    const exact = command({preferredConversionSourceLocationId:200});
    await expect(owner.pickClaimLine(exact)).resolves.toMatchObject({outcome:"picked",quantity:"2"});
    const committed = await evidence();
    await owner.pickClaimLine(exact);
    expect(await evidence()).toEqual(committed);
  });

  it("rejects an omitted source when the configured feeder has no stock", async () => {
    const before=await evidence();
    await expect(owner.pickClaimLine(command())).rejects.toMatchObject({code:"CLAIM_PICK_REPLEN_SOURCE_CHANGED"});
    expect(await evidence()).toEqual(before);
  });
  it("uses current configured source when the request omitted it", async () => {
    await expect(owner.pickClaimLine(command())).resolves.toMatchObject({outcome:"picked",quantity:"2"});
  });

  it("keeps exact case ownership while binding a changed price after the claim", async () => {
    await context.pool.query("UPDATE inventory.inventory_lots SET unit_cost_mills=5000,total_unit_cost_mills=5000,po_unit_cost_mills=5000 WHERE id=5");
    await expect(owner.pickClaimLine(command())).resolves.toMatchObject({ quantity: "2",outcome: "picked" });
    const costs = (await context.pool.query("SELECT unit_cost_mills,total_cost_mills FROM oms.order_item_costs WHERE order_item_id=21")).rows;
    expect(costs).toEqual([{ unit_cost_mills: "125",total_cost_mills: "250" }]);
    const committed = await evidence();
    // A later reprice does not cause a replayed physical command to post again.
    await owner.pickClaimLine(command());
    expect(await evidence()).toEqual(committed);
  });

  it.each(["reconcile_recorded_stock", "strict"] as const)("picks loose stock for a pooled follower without touching its donor or another picked line (%s)", async locationStrategy => {
    const donorClaimId = claimId;
    const donorOperationKey = "case-pack";
    const key = pickingCommandKey("pick", randomUUID());
    await installWarehouseOperationMigration(context.pool);
    await context.pool.query(`INSERT INTO wms.orders(id,order_number,warehouse_id,warehouse_status,on_hold)
      VALUES(3,'#POOLED-PICK',1,'in_progress',0);
      INSERT INTO wms.order_items(id,order_id,sku,name,location,product_id,catalog_product_id,inventory_tracking,
        quantity,picked_quantity,fulfilled_quantity,status,on_hold,requires_shipping,unit_price_cents,paid_price_cents,total_price_cents,zone)
        VALUES(31,3,'P5','Pooled pack','PICK',101,20,true,1,0,0,'pending',false,1,100,100,100,'P'),
              (32,3,'P5','Direct pack','PICK',101,20,true,1,0,0,'pending',false,1,100,100,100,'P')`);
    const plan = claimPlanSchema.parse({ requestKey: "pooled-pick", scope: { kind: "warehouse", warehouseId: 1 }, status: "satisfied",
      lines: [31, 32].map(id => ({ lineKey: `order-item:${id}`, targetVariantId: 101, requestedQty: "1", plannedQty: "1", shortfallQty: "0" })),
      resourceClaims: [{ lineKey: "order-item:32", consumerOperationKey: null, warehouseId: 1, warehouseLocationId: 100,
        inventoryLevelId: 10, sourceVariantId: 101, claimedQty: "1" }],
      operations: [], pooledOperations: [{ lineKey: "order-item:31", warehouseId: 1, donorClaimId, donorOperationKey,
        operationType: "break_pack", authorityId: 1, sourceVariantId: 102, destinationVariantId: 101,
        committedOutputQty: "1", outputLocationId: 100 }],
      fulfillmentGroups: [{ groupKey: "pooled-pick:warehouse:1", warehouseId: 1,
        lineAllocations: [31, 32].map(id => ({ lineKey: `order-item:${id}`, targetVariantId: 101, plannedQty: "1" })) }],
      modelEvidence: [], blockers: [], snapshotFingerprint: "b".repeat(64) });
    await context.transaction(async client => {
      claimId = (await client.query(`INSERT INTO inventory.availability_claims(claim_key,order_id,revision,status,plan_status,scope_kind,scope_warehouse_id,
        activation_run_id,runtime_authority_revision,request_hash,plan_hash,snapshot_fingerprint,request_payload,plan_payload,model_evidence,requested_by,reason,reserved_at)
        SELECT 'pooled-pick',3,1,'active','satisfied','warehouse',1,activation_run_id,revision,$1,$1,$2,$3,$3,'[]','picker','Fixture follower',$4
        FROM inventory.availability_runtime_authority RETURNING id`, [hash(plan), plan.snapshotFingerprint, JSON.stringify(plan), now])).rows[0].id;
      await client.query(`INSERT INTO inventory.availability_claim_lines(claim_id,line_key,order_item_id,target_variant_id,requested_qty,planned_qty,shortfall_qty)
        VALUES($1,'order-item:31',31,101,1,1,0)`, [claimId]);
      const lineId = (await client.query(`INSERT INTO inventory.availability_claim_lines(claim_id,line_key,order_item_id,target_variant_id,requested_qty,planned_qty,shortfall_qty)
        VALUES($1,'order-item:32',32,101,1,1,0) RETURNING id`, [claimId])).rows[0].id;
      const resourceId = (await client.query(`INSERT INTO inventory.availability_claim_resources(claim_id,claim_line_id,warehouse_id,
        warehouse_location_id,inventory_level_id,source_variant_id,claimed_qty) VALUES($1,$2,1,100,10,101,1) RETURNING id`, [claimId,lineId])).rows[0].id;
      const allocations = await new PostgresCanonicalClaimInventoryRepository().reserveResource({ client,
        commandKey: "pooled-sibling-reserve", claimId: BigInt(claimId), claimResourceId: BigInt(resourceId), inventoryLevelId: 10,
        warehouseLocationId: 100, sourceVariantId: 101, claimedQty: 1, orderId: 3, orderItemId: 32, consumerOperationKey: null,
        actor: "fixture", occurredAt: now });
      for (const lot of allocations) await client.query(`INSERT INTO inventory.availability_claim_lot_allocations
        (claim_id,claim_resource_id,inventory_lot_id,claimed_qty,unit_cost_mills,po_unit_cost_mills,packaging_unit_cost_mills,landed_unit_cost_mills)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8)`, [claimId,resourceId,lot.inventoryLotId,lot.qty,lot.unitCostMills.toString(),
        lot.poUnitCostMills.toString(),lot.packagingUnitCostMills.toString(),lot.landedUnitCostMills.toString()]);
    });
    const progress = { expectedStatus: "pending", expectedPickedQuantity: 0, targetStatus: "completed", targetPickedQuantity: 1 } as const;
    await owner.pickClaimLine(command({ orderItemId: 32, quantity: "1", idempotencyKey: "already-picked-sibling", wmsProgress: progress }));
    const donor = (await context.pool.query("SELECT * FROM inventory.availability_claim_operations WHERE claim_id=$1", [donorClaimId])).rows;
    const stock = (await context.pool.query("SELECT * FROM inventory.inventory_levels WHERE id IN (10,20) ORDER BY id")).rows;
    const sibling = (await context.pool.query("SELECT * FROM inventory.availability_claim_lines WHERE order_item_id=32")).rows;
    const adjustments = () => context.pool.query(`SELECT id FROM inventory.inventory_transactions
      WHERE transaction_type='adjustment' AND product_variant_id IN (101,102) ORDER BY id`);
    const previousAdjustments = (await adjustments()).rows;
    const orm = drizzle(context.pool);
    await preparePickingCommand(orm as any, key, { action: "pick", itemId: 31, actor: "picker", params: { pickedQuantity: 1, status: "completed" } }, () => now);
    const input = command({ orderItemId: 31, quantity: "1", idempotencyKey: key, wmsProgress: progress,
      locationStrategy, ...(locationStrategy === "reconcile_recorded_stock" ? { skipPackageConversions: true } : {}) });
    await expect(owner.pickClaimLine(input)).resolves.toMatchObject({ outcome: "picked", claimId, quantity: "1" });
    await expect(owner.pickClaimLine(input)).resolves.toMatchObject({ idempotentReplay: true });
    const latest = (await context.pool.query("SELECT * FROM inventory.inventory_levels WHERE id IN (10,20) ORDER BY id")).rows;
    expect(latest[0]).toMatchObject({ variant_qty: stock[0].variant_qty - 1, reserved_qty: stock[0].reserved_qty, picked_qty: stock[0].picked_qty + 1 });
    expect(latest[1]).toEqual(stock[1]);
    expect((await context.pool.query("SELECT * FROM inventory.availability_claim_operations WHERE claim_id=$1", [donorClaimId])).rows).toEqual(donor);
    expect((await context.pool.query("SELECT * FROM inventory.availability_claim_lines WHERE order_item_id=32")).rows).toEqual(sibling);
    expect((await adjustments()).rows).toEqual(previousAdjustments);
  });

  // Prod shape (#66505, 2026-12-08): the donor picked loose stock, which released
  // its case break, while a follower's frozen plan still pointed at it. The pick
  // bin then ran out of free stock and the follower's pick tried to execute the
  // released conversion ("The package transformation is not in an executable state").
  it.each([
    ["strict", "CLAIM_PICK_LOCATION_SHORTFALL"],
    ["reconcile_recorded_stock", "CLAIM_PICK_TARGET_STOCK_SHORTFALL"],
  ] as const)("never executes a donor conversion that was already released (%s)", async (locationStrategy, expectedCode) => {
    const donorClaimId = claimId;
    // More than the pick face has free, so loose stock cannot cover the line.
    const followerQty = 30;
    await context.pool.query(`INSERT INTO wms.orders(id,order_number,warehouse_id,warehouse_status,on_hold)
      VALUES(3,'#STRANDED-FOLLOWER',1,'in_progress',0);
      INSERT INTO wms.order_items(id,order_id,sku,name,location,product_id,catalog_product_id,inventory_tracking,
        quantity,picked_quantity,fulfilled_quantity,status,on_hold,requires_shipping)
        VALUES(31,3,'P5','Pooled pack','PICK',101,20,true,${followerQty},0,0,'pending',false,1)`);
    const plan = claimPlanSchema.parse({ requestKey: "stranded-follower", scope: { kind: "warehouse", warehouseId: 1 }, status: "satisfied",
      lines: [{ lineKey: "order-item:31", targetVariantId: 101, requestedQty: String(followerQty), plannedQty: String(followerQty), shortfallQty: "0" }],
      resourceClaims: [],
      operations: [], pooledOperations: [{ lineKey: "order-item:31", warehouseId: 1, donorClaimId, donorOperationKey: "case-pack",
        operationType: "break_pack", authorityId: 1, sourceVariantId: 102, destinationVariantId: 101,
        committedOutputQty: String(followerQty), outputLocationId: 100 }],
      fulfillmentGroups: [{ groupKey: "stranded-follower:warehouse:1", warehouseId: 1,
        lineAllocations: [{ lineKey: "order-item:31", targetVariantId: 101, plannedQty: String(followerQty) }] }],
      modelEvidence: [], blockers: [], snapshotFingerprint: "c".repeat(64) });
    let followerClaimId = "";
    await context.transaction(async client => {
      followerClaimId = (await client.query(`INSERT INTO inventory.availability_claims(claim_key,order_id,revision,status,plan_status,scope_kind,scope_warehouse_id,
        activation_run_id,runtime_authority_revision,request_hash,plan_hash,snapshot_fingerprint,request_payload,plan_payload,model_evidence,requested_by,reason,reserved_at)
        SELECT 'stranded-follower',3,1,'active','satisfied','warehouse',1,activation_run_id,revision,$1,$1,$2,$3,$3,'[]','picker','Fixture follower',$4
        FROM inventory.availability_runtime_authority RETURNING id`, [hash(plan), plan.snapshotFingerprint, JSON.stringify(plan), now])).rows[0].id;
      await client.query(`INSERT INTO inventory.availability_claim_lines(claim_id,line_key,order_item_id,target_variant_id,requested_qty,planned_qty,shortfall_qty)
        VALUES($1,'order-item:31',31,101,$2,$2,0)`, [followerClaimId, followerQty]);
      // What a donor's loose-stock pick leaves behind (claim_remote_conversion_replaced).
      await client.query(`UPDATE inventory.availability_claim_operations
        SET status='released', released_executions=planned_executions-executed_executions WHERE claim_id=$1`, [donorClaimId]);
    });
    const free = (await context.pool.query("SELECT variant_qty-reserved_qty AS free FROM inventory.inventory_levels WHERE id=10")).rows[0].free;
    expect(Number(free)).toBeLessThan(followerQty);
    const before = await evidence();

    const rejection = await owner.pickClaimLine(command({ claimId: followerClaimId, orderItemId: 31, quantity: String(followerQty),
      idempotencyKey: `stranded-follower-${locationStrategy}`, locationStrategy,
      wmsProgress: { expectedStatus: "pending", expectedPickedQuantity: 0, expectedFulfilledQuantity: 0,
        targetStatus: "completed", targetPickedQuantity: followerQty } })).then(() => null, (error: unknown) => error);

    expect(rejection).toMatchObject({ code: expectedCode });
    if (expectedCode === "CLAIM_PICK_TARGET_STOCK_SHORTFALL") {
      // The picker is told which bin to count or receive, with the real numbers.
      expect((rejection as Error).message).toContain(`needs ${followerQty}`);
      expect((rejection as Error).message).toContain("Count or receive");
    }
    // The refused pick wrote nothing: no conversion, stock, receipt or progress change.
    expect(await evidence()).toEqual(before);
  });

  it("posts inline case replenishment with missing history and retains accounting follow-up after commit", async () => {
    await context.pool.query("UPDATE inventory.inventory_lots SET qty_received=0 WHERE id=5");
    const results = await Promise.all([owner.pickClaimLine(command()),owner.pickClaimLine(command())]);
    expect(results.every(result=>result.quantity === "2")).toBe(true);
    expect((await context.pool.query("SELECT qty_received FROM inventory.inventory_lots WHERE id=5")).rows[0].qty_received).toBe(0);
    const followUps = (await context.pool.query("SELECT inventory_lot_id,issue_code FROM inventory.lot_cost_follow_ups ORDER BY id")).rows;
    expect(followUps.some(row=>row.inventory_lot_id === 5 && row.issue_code === "COST_HISTORICAL_BASIS_MISSING")).toBe(true);
    const outputs = (await context.pool.query("SELECT cost_provisional FROM inventory.inventory_lots WHERE id IN (SELECT output_lot_id FROM inventory.lot_cost_contributions WHERE source_lot_id=5)")).rows;
    expect(outputs.length).toBeGreaterThan(0);
    expect(outputs.every(row=>row.cost_provisional === 1)).toBe(true);
    const committed = await evidence();
    await owner.pickClaimLine(command());
    expect(await evidence()).toEqual(committed);
  });

  it("rolls back active-journal case work if durable costing evidence fails", async () => {
    await context.pool.query("UPDATE inventory.inventory_lots SET qty_received=0 WHERE id=5");
    await context.pool.query(`CREATE FUNCTION inventory.fail_cost_follow_up() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'cost follow-up persistence failed'; END $$;
      CREATE TRIGGER fail_cost_follow_up BEFORE INSERT ON inventory.lot_cost_follow_ups FOR EACH ROW EXECUTE FUNCTION inventory.fail_cost_follow_up()`);
    const before = await evidence();
    await expect(owner.pickClaimLine(command())).rejects.toThrow("cost follow-up persistence failed");
    expect(await evidence()).toEqual(before);
  });

  it("couples the WMS command receipt to exact canonical movement and replays concurrent requests once", async () => {
    await installWarehouseOperationMigration(context.pool);
    await context.pool.query("UPDATE wms.order_items SET unit_price_cents=100,paid_price_cents=100,total_price_cents=200,zone='P' WHERE id=21");
    const key=pickingCommandKey("pick",randomUUID());
    const orm=drizzle(context.pool);
    await preparePickingCommand(orm as any,key,{action:"pick",itemId:21,actor:"picker",params:{pickedQuantity:2,status:"completed"}},()=>now);
    const input=command({idempotencyKey:key});
    const attempts=await Promise.allSettled([owner.pickClaimLine(input),owner.pickClaimLine(input)]);
    expect(attempts.some(attempt=>attempt.status === "fulfilled")).toBe(true);
    const receipt=await readPickingCommand(orm as any,key);
    expect(receipt?.physical_receipt?.canonicalResult).toMatchObject({orderId:2,orderItemId:21,quantity:"2"});
    const beforeReplay=await evidence();
    await owner.pickClaimLine(input);
    expect(await evidence()).toEqual(beforeReplay);
    expect((await context.pool.query("SELECT picked_quantity FROM wms.order_items WHERE id=21")).rows[0].picked_quantity).toBe(2);
  });

  it("rolls conversion, lot costs, quantity journal and command receipt back if receipt persistence fails", async () => {
    await installWarehouseOperationMigration(context.pool);
    await context.pool.query("UPDATE wms.order_items SET unit_price_cents=100,paid_price_cents=100,total_price_cents=200,zone='P' WHERE id=21");
    const key=pickingCommandKey("pick",randomUUID());
    const orm=drizzle(context.pool);
    await preparePickingCommand(orm as any,key,{action:"pick",itemId:21,actor:"picker",params:{pickedQuantity:2,status:"completed"}},()=>now);
    await context.pool.query(`CREATE FUNCTION wms.fail_command_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.physical_receipt IS NOT NULL THEN RAISE EXCEPTION 'receipt commit failure'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER fail_command_receipt BEFORE UPDATE ON wms.picking_commands FOR EACH ROW EXECUTE FUNCTION wms.fail_command_receipt()`);
    const before=await evidence();
    const input=command({idempotencyKey:key});
    await expect(owner.pickClaimLine(input)).rejects.toThrow("receipt commit failure");
    expect(await evidence()).toEqual(before);
    expect((await readPickingCommand(orm as any,key))?.physical_receipt).toBeNull();
    await context.pool.query("DROP TRIGGER fail_command_receipt ON wms.picking_commands");
    await expect(owner.pickClaimLine(input)).resolves.toMatchObject({quantity:"2",outcome:"picked"});
    expect((await readPickingCommand(orm as any,key))?.physical_receipt).not.toBeNull();
  });

  async function seedRepackagingConfiguration() {
    await context.pool.query(`INSERT INTO catalog.product_variants(id,product_id,sku,units_per_variant,hierarchy_level)
        VALUES(103,20,'EA',1,0);
      INSERT INTO inventory.inventory_levels(id,warehouse_location_id,product_variant_id,variant_qty,reserved_qty,picked_qty,packed_qty)
        VALUES(30,100,103,0,0,0,0);
      INSERT INTO inventory.inventory_lots(id,warehouse_location_id,product_variant_id,qty_received,qty_on_hand,qty_reserved,qty_picked,qty_packed,
        status,received_at,unit_cost_mills,po_unit_cost_mills,packaging_cost_mills,landed_cost_mills,total_unit_cost_mills,cost_provisional,cost_source,qty_consumed)
        VALUES(6,100,103,25,0,0,0,0,'active','2026-09-29',31800,31800,0,0,31800,0,'purchase_order',0);`);
    // Define the conversion in the initial draft before opening freezes it.
    packagingPathId = (await context.pool.query(`INSERT INTO inventory.transformation_model_paths
      (model_id,source_variant_id,destination_variant_id,input_qty,output_qty,source_units_per_variant,destination_units_per_variant,
       operation_type,authority_state,validation_state)
      SELECT id,103,101,5,1,1,5,'directed_conversion','allowed','valid'
      FROM inventory.transformation_model_versions WHERE product_id=20 AND version=1 RETURNING id`)).rows[0].id;
    await context.pool.query("UPDATE inventory.transformation_model_versions SET validation_state='valid',validation_errors='[]' WHERE product_id=20 AND version=1");
  }

  async function repackagingScenario() {
    await context.pool.query(`INSERT INTO wms.orders(id,order_number,warehouse_id,warehouse_status,on_hold) VALUES(3,'#REPACK-PICK',1,'ready',0);
      INSERT INTO wms.order_items(id,order_id,sku,name,location,product_id,catalog_product_id,inventory_tracking,
        quantity,picked_quantity,fulfilled_quantity,status,on_hold,requires_shipping)
        VALUES(31,3,'P5','Pack of five','PICK',101,20,true,3,0,0,'pending',false,1);`);
    const authorityId = packagingPathId;
    const operationType = "directed_conversion";
    const plan = claimPlanSchema.parse({ requestKey:"repack-pick",scope:{ kind:"warehouse",warehouseId:1 },status:"satisfied",
      lines:[{ lineKey:"order-item:31",targetVariantId:101,requestedQty:"3",plannedQty:"3",shortfallQty:"0" }],
      resourceClaims:[
        { lineKey:"order-item:31",consumerOperationKey:null,warehouseId:1,warehouseLocationId:100,inventoryLevelId:10,sourceVariantId:101,claimedQty:"2" },
        { lineKey:"order-item:31",consumerOperationKey:"eaches-pack",warehouseId:1,warehouseLocationId:100,inventoryLevelId:30,sourceVariantId:103,claimedQty:"5" },
      ],operations:[{ lineKey:"order-item:31",warehouseId:1,operationKey:"eaches-pack",parentOperationKey:null,
        operationType,authorityId,sourceVariantIds:[103],inputs:[{ sourceVariantId:103,requiredQty:"5" }],
        destinationVariantId:101,plannedExecutions:"1",outputQty:"1",committedOutputQty:"1",outputLocationId:100 }],
      fulfillmentGroups:[{ groupKey:"repack:warehouse:1",warehouseId:1,lineAllocations:[{ lineKey:"order-item:31",targetVariantId:101,plannedQty:"3" }] }],
      modelEvidence:[],blockers:[],snapshotFingerprint:"b".repeat(64) });
    await context.transaction(async client => {
      await context.ledger.postInsideTransaction(client, {
        contractVersion:"inventory_quantity_v1",kind:"receive",idempotencyKey:"seed-eaches",actor:"fixture",
        reason:"Known physical eaches",occurredAt:now.toISOString(),reference:{ type:"test",id:"seed-eaches" },reversesCommandId:null,
        movements:[{ inventoryLotId:6,inventoryLevelId:30,warehouseLocationId:100,warehouseId:1,productVariantId:103,
          delta:{ onHand:25,reserved:0,picked:0,packed:0 } }],
      });
      claimId = (await client.query(`INSERT INTO inventory.availability_claims(claim_key,order_id,revision,status,plan_status,scope_kind,scope_warehouse_id,
        activation_run_id,runtime_authority_revision,request_hash,plan_hash,snapshot_fingerprint,request_payload,plan_payload,model_evidence,requested_by,reason,reserved_at)
        SELECT 'repack-pick',3,1,'active','satisfied','warehouse',1,activation_run_id,revision,$1,$1,$2,$3,$3,'[]','picker','Repack fixture',$4
        FROM inventory.availability_runtime_authority RETURNING id`,[hash(plan),plan.snapshotFingerprint,JSON.stringify(plan),now])).rows[0].id;
      const lineId = (await client.query(`INSERT INTO inventory.availability_claim_lines(claim_id,line_key,order_item_id,target_variant_id,requested_qty,planned_qty,shortfall_qty)
        VALUES($1,'order-item:31',31,101,3,3,0) RETURNING id`,[claimId])).rows[0].id;
      const operationId = (await client.query(`INSERT INTO inventory.availability_claim_operations(claim_id,claim_line_id,operation_key,warehouse_id,operation_type,authority_id,
        destination_variant_id,planned_executions,output_qty,committed_output_qty,output_location_id)
        VALUES($1,$2,'eaches-pack',1,$3,$4,101,1,1,1,100) RETURNING id`,[claimId,lineId,operationType,authorityId])).rows[0].id;
      await client.query(`INSERT INTO inventory.availability_claim_operation_inputs(claim_operation_id,claim_id,source_variant_id,required_qty,input_ordinal)
        VALUES($1,$2,103,5,0)`,[operationId,claimId]);
      const writer = new PostgresCanonicalClaimInventoryRepository();
      for (const resource of plan.resourceClaims) {
        const resourceId = (await client.query(`INSERT INTO inventory.availability_claim_resources(claim_id,claim_line_id,consumer_operation_key,warehouse_id,
          warehouse_location_id,inventory_level_id,source_variant_id,claimed_qty) VALUES($1,$2,$3,1,100,$4,$5,$6) RETURNING id`,
        [claimId,lineId,resource.consumerOperationKey,resource.inventoryLevelId,resource.sourceVariantId,resource.claimedQty])).rows[0].id;
        const allocations = await writer.reserveResource({ client,commandKey:`repack-reserve:${resource.sourceVariantId}`,
          claimId:BigInt(claimId),claimResourceId:BigInt(resourceId),inventoryLevelId:resource.inventoryLevelId,
          warehouseLocationId:100,sourceVariantId:resource.sourceVariantId,claimedQty:Number(resource.claimedQty),
          orderId:3,orderItemId:31,consumerOperationKey:resource.consumerOperationKey,actor:"fixture",occurredAt:now });
        for (const allocation of allocations) await client.query(`INSERT INTO inventory.availability_claim_lot_allocations
          (claim_id,claim_resource_id,inventory_lot_id,claimed_qty,unit_cost_mills,po_unit_cost_mills,packaging_unit_cost_mills,landed_unit_cost_mills)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,[claimId,resourceId,allocation.inventoryLotId,allocation.qty,
          allocation.unitCostMills.toString(),allocation.poUnitCostMills.toString(),allocation.packagingUnitCostMills.toString(),allocation.landedUnitCostMills.toString()]);
      }
    });
    await owner.pickClaimLine(command({ orderItemId:31,idempotencyKey:"repack-first-two",wmsProgress:{
      expectedStatus:"pending",expectedPickedQuantity:0,expectedFulfilledQuantity:0,targetStatus:"in_progress",targetPickedQuantity:2 } }));
    return command({ orderItemId:31,quantity:"1",idempotencyKey:"repack-third",reason:"Record the remaining P5 from five eaches",wmsProgress:{
      expectedStatus:"in_progress",expectedPickedQuantity:2,expectedFulfilledQuantity:0,targetStatus:"completed",targetPickedQuantity:3 } });
  }

  it("picks a third P5 from five reserved eaches through directed conversion exactly once", async () => {
    const remaining = await repackagingScenario();
    const earlierPicks = (await context.pool.query("SELECT * FROM inventory.availability_claim_pick_movements ORDER BY id")).rows;
    const earlierCosts = (await context.pool.query("SELECT * FROM oms.order_item_costs ORDER BY id")).rows;
    const results = await Promise.all([owner.pickClaimLine(remaining),owner.pickClaimLine(remaining)]);
    expect(results.map(result => result.idempotentReplay).sort()).toEqual([false,true]);
    expect((await context.pool.query("SELECT variant_qty,reserved_qty,picked_qty FROM inventory.inventory_levels WHERE id=30")).rows)
      .toEqual([{ variant_qty:20,reserved_qty:0,picked_qty:0 }]);
    expect((await context.pool.query("SELECT status,executed_executions::text FROM inventory.availability_claim_operations WHERE claim_id=$1",[claimId])).rows)
      .toEqual([{ status:"completed",executed_executions:"1" }]);
    expect((await context.pool.query("SELECT picked_quantity,fulfilled_quantity,status FROM wms.order_items WHERE id=31")).rows)
      .toEqual([{ picked_quantity:3,fulfilled_quantity:0,status:"completed" }]);
    const picks = (await context.pool.query("SELECT * FROM inventory.availability_claim_pick_movements ORDER BY id")).rows;
    expect(picks.slice(0,earlierPicks.length)).toEqual(earlierPicks);
    expect(picks.slice(earlierPicks.length).map(row => row.quantity)).toEqual(["1"]);
    const costs = (await context.pool.query("SELECT * FROM oms.order_item_costs ORDER BY id")).rows;
    expect(costs.slice(0,earlierCosts.length)).toEqual(earlierCosts);
    expect(costs.slice(earlierCosts.length)).toMatchObject([{ qty:1,total_cost_mills:"159000" }]);
    const beforeReplay = await evidence();
    await owner.pickClaimLine(remaining);
    expect(await evidence()).toEqual(beforeReplay);
  });

  it("preserves two already-dispatched P5 packs while converting and recording only the remaining one", async () => {
    const remaining = await repackagingScenario();
    // Reduced fixture columns for the real WMS dispatch-source reader.
    await context.pool.query(`ALTER TABLE wms.orders ADD COLUMN IF NOT EXISTS cancelled_at timestamptz;
      ALTER TABLE wms.outbound_shipments ADD COLUMN IF NOT EXISTS shipment_purpose text DEFAULT 'customer_fulfillment',
        ADD COLUMN IF NOT EXISTS replaces_shipment_id integer, ADD COLUMN IF NOT EXISTS cancelled_at timestamptz,
        ADD COLUMN IF NOT EXISTS voided_at timestamptz;
      ALTER TABLE wms.outbound_shipment_items ADD COLUMN IF NOT EXISTS provider_membership_state text DEFAULT 'authoritative';
      ALTER TABLE wms.physical_shipment_items ADD COLUMN IF NOT EXISTS label_replacement_source_item_id integer;
      -- Ordinary source with no allocated physical rows still queries the actual
      -- allocation provenance read shape; these relations are empty in this
      -- quantity-ledger test (the dedicated dispatch suite seeds allocation facts).
      CREATE TABLE IF NOT EXISTS wms.package_allocation_source_lines(id bigint PRIMARY KEY,source_wms_shipment_item_id integer);
      CREATE TABLE IF NOT EXISTS wms.package_allocation_group_source_lines(package_allocation_group_id bigint,package_allocation_source_line_id bigint PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS wms.package_allocation_plans(id bigint PRIMARY KEY,package_allocation_group_id bigint);
      CREATE TABLE IF NOT EXISTS wms.package_allocation_entries(id bigint PRIMARY KEY,package_allocation_plan_id bigint,package_allocation_source_line_id bigint);
      INSERT INTO wms.outbound_shipments(id,order_id,status,held,requires_review,shipment_purpose)
        VALUES(31,3,'shipped',false,false,'customer_fulfillment');
      INSERT INTO wms.outbound_shipment_items(id,shipment_id,order_item_id,product_variant_id,qty,from_location_id,shipment_item_purpose,provider_membership_state)
        VALUES(31,31,31,101,2,100,'customer_fulfillment','authoritative');`);
    const dispatch = new PostgresCanonicalClaimDispatchRepository(context.pool,new WmsCanonicalClaimDispatchSourceOwner(),
      new PostgresCanonicalClaimInventoryRepository(),async ({ client }) => {
        await client.query("UPDATE wms.order_items SET fulfilled_quantity=2 WHERE id=31");
      },() => now);
    await dispatch.dispatch({ claimId,orderId:3,orderItemId:31,warehouseId:1,warehouseLocationId:100,productVariantId:101,
      outboundShipmentId:31,sourceShipmentItemId:31,physicalShipmentId:null,physicalShipmentItemId:null,quantity:"2",
      idempotencyKey:"dispatch-first-two",actor:"shipping",reason:"Provider-declared first two packs" });
    const beforeCosts = (await context.pool.query("SELECT * FROM oms.order_item_costs ORDER BY id")).rows;
    const beforeShipments = (await context.pool.query("SELECT * FROM wms.outbound_shipment_items ORDER BY id")).rows;
    await owner.pickClaimLine({ ...remaining,wmsProgress:{ ...remaining.wmsProgress!,expectedFulfilledQuantity:2 } });
    expect((await context.pool.query("SELECT consumed_target_qty::text,picked_target_qty::text FROM inventory.availability_claim_lines WHERE claim_id=$1",[claimId])).rows)
      .toEqual([{ consumed_target_qty:"2",picked_target_qty:"1" }]);
    expect((await context.pool.query("SELECT picked_quantity,fulfilled_quantity FROM wms.order_items WHERE id=31")).rows)
      .toEqual([{ picked_quantity:3,fulfilled_quantity:2 }]);
    expect((await context.pool.query("SELECT * FROM oms.order_item_costs ORDER BY id")).rows.slice(0,beforeCosts.length)).toEqual(beforeCosts);
    expect((await context.pool.query("SELECT * FROM wms.outbound_shipment_items ORDER BY id")).rows).toEqual(beforeShipments);
  });

  it("rolls repackaging, source consumption and cost lineage back if final pick progress fails", async () => {
    const remaining = await repackagingScenario();
    const before = await evidence();
    await context.pool.query(`CREATE FUNCTION wms.fail_repack_pick() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'injected repack pick failure'; END $$;
      CREATE TRIGGER fail_repack_pick BEFORE UPDATE ON wms.order_items FOR EACH ROW EXECUTE FUNCTION wms.fail_repack_pick()`);
    await expect(owner.pickClaimLine(remaining)).rejects.toThrow("injected repack pick failure");
    expect(await evidence()).toEqual(before);
    await context.pool.query("DROP TRIGGER fail_repack_pick ON wms.order_items");
    await expect(owner.pickClaimLine(remaining)).resolves.toMatchObject({ outcome:"picked",quantity:"1" });
  });

  it("keeps a manual or queued repackaging choice authoritative without falling through to bin rebinding", async () => {
    const remaining = await repackagingScenario();
    await context.pool.query("INSERT INTO inventory.replen_rules(id,pick_product_variant_id,is_active,auto_replen) VALUES(1,101,1,2)");
    const before = await evidence();
    await expect(owner.pickClaimLine(remaining)).rejects.toMatchObject({ code:"CLAIM_PICK_REPLENISHMENT_REQUIRED" });
    expect(await evidence()).toEqual(before);
  });

  it.each(["missing_path","component_build"] as const)("does not turn %s into an implicit packaging pick", async fault => {
    const remaining = await repackagingScenario();
    // Corrupt only this synthetic claim, not an immutable live model. The claim
    // hash and operation row agree, so the packaging/work guard must reject it.
    const row = (await context.pool.query("SELECT plan_payload FROM inventory.availability_claims WHERE id=$1",[claimId])).rows[0];
    const plan = claimPlanSchema.parse(row.plan_payload);
    const operation = plan.operations[0];
    if (fault === "missing_path") operation.authorityId = 2147483647;
    else operation.operationType = "component_build";
    await context.pool.query("UPDATE inventory.availability_claims SET plan_payload=$2,plan_hash=$3 WHERE id=$1",[claimId,JSON.stringify(plan),hash(plan)]);
    await context.pool.query("UPDATE inventory.availability_claim_operations SET authority_id=$2,operation_type=$3 WHERE claim_id=$1",
      [claimId,operation.authorityId,operation.operationType]);
    const before = await evidence();
    // A component build now assembles at pick (#64366) through the build owner,
    // never through the packaging writer. This owner has no build port, so the
    // build path must fail closed and leave zero postings.
    await expect(owner.pickClaimLine(remaining)).rejects.toMatchObject({ code: fault === "missing_path"
      ? "CLAIM_PICK_OPERATION_REQUIRES_WORK" : "CLAIM_BUILD_EXECUTION_NOT_CONFIGURED" });
    expect(await evidence()).toEqual(before);
  });

  it("prevents two distinct pick commands from spending the remaining repackaging inputs twice", async () => {
    const remaining = await repackagingScenario();
    const results = await Promise.allSettled([owner.pickClaimLine(remaining),
      owner.pickClaimLine({ ...remaining,idempotencyKey:"competing-repack-pick" })]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter(result => result.status === "rejected")).toHaveLength(1);
    expect((await context.pool.query("SELECT variant_qty,reserved_qty FROM inventory.inventory_levels WHERE id=30")).rows)
      .toEqual([{ variant_qty:20,reserved_qty:0 }]);
    expect((await context.pool.query("SELECT count(*)::int AS n FROM inventory.availability_claim_commands WHERE claim_id=$1 AND command_type='execute'",[claimId])).rows[0].n).toBe(1);
  });
  it("atomically opens one case, picks two packs, retains 38 surplus packs and replays exactly once", async () => {
    const results = await Promise.all([owner.pickClaimLine(command()), owner.pickClaimLine(command())]);
    expect(results.map(result => result.idempotentReplay).sort()).toEqual([false,true]);
    expect((await context.pool.query("SELECT id,variant_qty,reserved_qty,picked_qty FROM inventory.inventory_levels ORDER BY id")).rows)
      .toEqual([{ id:10,variant_qty:58,reserved_qty:3,picked_qty:4 }, { id:20,variant_qty:1,reserved_qty:0,picked_qty:0 },
        { id:30,variant_qty:0,reserved_qty:0,picked_qty:0 }]);
    expect((await context.pool.query("SELECT status,executed_executions::text FROM inventory.availability_claim_operations")).rows)
      .toEqual([{ status:"completed",executed_executions:"1" }]);
    expect((await context.pool.query("SELECT qty,total_cost_mills::text FROM oms.order_item_costs WHERE order_item_id=21")).rows)
      .toEqual([{ qty:2,total_cost_mills:"200" }]);
    const before = await evidence();
    await expect(owner.pickClaimLine(command())).resolves.toMatchObject({ idempotentReplay:true });
    expect(await evidence()).toEqual(before);
    // The actual ledger's denormalized views can be rebuilt from its entries.
    expect((await context.pool.query(`SELECT count(*)::int AS bad FROM inventory.quantity_lot_balances balance
      JOIN inventory.inventory_lots lot ON lot.id=balance.inventory_lot_id
      WHERE lot.qty_on_hand<>balance.on_hand OR lot.qty_reserved<>balance.reserved OR lot.qty_picked<>balance.picked`)).rows[0].bad).toBe(0);
  });
  it("rolls conversion, lot/cost lineage and journals back when final WMS progress fails", async () => {
    const before = await evidence();
    await context.pool.query(`CREATE FUNCTION wms.fail_case_pick() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'injected final pick failure'; END $$;
      CREATE TRIGGER fail_case_pick BEFORE UPDATE ON wms.order_items FOR EACH ROW EXECUTE FUNCTION wms.fail_case_pick()`);
    await expect(owner.pickClaimLine(command())).rejects.toThrow("injected final pick failure");
    expect(await evidence()).toEqual(before);
    await context.pool.query("DROP TRIGGER fail_case_pick ON wms.order_items");
    await expect(owner.pickClaimLine(command())).resolves.toMatchObject({ outcome:"picked" });
  });
  async function pickFirstPackFromCase() {
    await owner.pickClaimLine(command({ quantity:"1", wmsProgress:{ expectedStatus:"pending",expectedPickedQuantity:0,
      targetStatus:"in_progress",targetPickedQuantity:1 } }));
    return command({ quantity:"1",idempotencyKey:"second-pack",wmsProgress:{ expectedStatus:"in_progress",expectedPickedQuantity:1,
      targetStatus:"completed",targetPickedQuantity:2 } });
  }

  async function exactCostForOwnedPack() {
    await context.pool.query(readFileSync("migrations/0751_exact_inventory_cost_totals.sql", "utf8"));
    const input = await pickFirstPackFromCase();
    const sourceLotId = await context.transaction(async client => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('inventory.cost_graph'),hashtext('version_1'))");
      const { rows: [lot] } = await client.query(`UPDATE inventory.inventory_lots lot SET cost_basis_qty=qty_received,
        product_total_cost_mills=qty_received::bigint*po_unit_cost_mills,packaging_total_cost_mills=qty_received::bigint*packaging_cost_mills,
        landed_total_cost_mills=qty_received::bigint*landed_cost_mills
        FROM inventory.availability_claim_pick_movements movement WHERE movement.inventory_lot_id=lot.id RETURNING lot.*`);
      await ensureLotCostQuantityBasis(costEvidenceTransactionFromPg(client), lot, "fixture", now);
      return Number(lot.id);
    });
    return { input, sourceLotId };
  }

  it("records an exact lot cost while unrelated costing holds the graph lock", async () => {
    const { input } = await exactCostForOwnedPack();
    const blocker = await context.pool.connect();
    let pick: Promise<void> | undefined;
    let result: Awaited<ReturnType<typeof owner.pickClaimLine>> | undefined;
    let failure: unknown;
    try {
      await blocker.query("BEGIN");
      await blocker.query("SELECT pg_advisory_xact_lock(hashtext('inventory.cost_graph'),hashtext('version_1'))");
      await blocker.query("UPDATE inventory.inventory_lots SET landed_cost_mills=1 WHERE id=6");
      pick = owner.pickClaimLine(input).then(value => { result = value; }, error => { failure = error; });
      await vi.waitFor(() => {
        if (failure) throw failure;
        expect(result?.outcome).toBe("picked");
      }, { timeout: 3000 });
    } finally {
      await blocker.query("ROLLBACK");
      blocker.release();
      await pick;
    }
    expect((await context.pool.query("SELECT count(*)::int AS n FROM inventory.availability_claim_commands WHERE command_type='execute'")).rows[0].n).toBe(1);
    expect((await context.pool.query(`SELECT count(*)::int AS n FROM oms.order_item_costs WHERE order_item_id=21
      AND cost_quantity_allocation_id IS NOT NULL`)).rows[0].n).toBe(2);
    await expect(owner.pickClaimLine(input)).resolves.toMatchObject({ idempotentReplay: true });
    expect((await context.pool.query("SELECT picked_quantity FROM wms.order_items WHERE id=21")).rows[0].picked_quantity).toBe(2);
  });

  it("waits for a reprice of its own lot and binds the newly committed cost", async () => {
    const { input, sourceLotId } = await exactCostForOwnedPack();
    const blocker = await context.pool.connect();
    let pick: Promise<PromiseSettledResult<Awaited<ReturnType<typeof owner.pickClaimLine>>>> | undefined;
    try {
      await blocker.query("BEGIN");
      await blocker.query("SELECT pg_advisory_xact_lock(hashtext('inventory.cost_graph'),hashtext('version_1'))");
      await blocker.query(`UPDATE inventory.inventory_lots SET unit_cost_mills=175,po_unit_cost_mills=175,total_unit_cost_mills=175,
        product_total_cost_mills=cost_basis_qty::bigint*175 WHERE id=$1`, [sourceLotId]);
      pick = owner.pickClaimLine(input).then(value => ({ status: "fulfilled" as const, value }), reason => ({ status: "rejected" as const, reason }));
      const pid = (await blocker.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      await vi.waitFor(async () => {
        const { rows } = await context.pool.query<{ wait_event: string }>(
          "SELECT wait_event FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))", [pid]);
        expect(rows.some(row => row.wait_event === "transactionid" || row.wait_event === "tuple")).toBe(true);
      }, { timeout: 3000 });
      await blocker.query("COMMIT");
    } finally {
      await blocker.query("ROLLBACK");
      blocker.release();
      await pick;
    }
    expect(await pick).toMatchObject({ status: "fulfilled", value: { totalCostMills: "175" } });
  });
  it("rejects a competing new command after one picker consumes the claim", async () => {
    const results = await Promise.allSettled([owner.pickClaimLine(command()), owner.pickClaimLine(command({ idempotencyKey:"competing-pick" }))]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter(result => result.status === "rejected")).toHaveLength(1);
    expect((await context.pool.query("SELECT count(*)::int AS n FROM inventory.availability_claim_commands WHERE command_type='execute'")).rows[0].n).toBe(1);
    expect((await context.pool.query("SELECT picked_quantity FROM wms.order_items WHERE id=21")).rows[0].picked_quantity).toBe(2);
  });
  it("preserves twelve existing picks and materializes only the remaining case-backed two", async () => {
    // Seed a reviewed mixed claim: twelve ready packs plus two from a case.
    // The physical reservation and both picks still use the real owners.
    await context.transaction(async client => {
      const stored = (await client.query("SELECT plan_payload FROM inventory.availability_claims WHERE id=$1", [claimId])).rows[0];
      const plan = claimPlanSchema.parse(stored.plan_payload);
      plan.lines[0] = { ...plan.lines[0], requestedQty:"14",plannedQty:"14" };
      plan.fulfillmentGroups[0].lineAllocations[0].plannedQty = "14";
      plan.resourceClaims.push({ lineKey:"order-item:21",consumerOperationKey:null,warehouseId:1,
        warehouseLocationId:100,inventoryLevelId:10,sourceVariantId:101,claimedQty:"12" });
      await client.query("UPDATE inventory.availability_claims SET plan_payload=$2,plan_hash=$3 WHERE id=$1", [claimId,JSON.stringify(plan),hash(plan)]);
      await client.query("UPDATE inventory.availability_claim_lines SET requested_qty=14,planned_qty=14 WHERE claim_id=$1", [claimId]);
      await client.query("UPDATE wms.order_items SET quantity=14 WHERE id=21");
      const resource = (await client.query(`INSERT INTO inventory.availability_claim_resources(claim_id,claim_line_id,warehouse_id,
        warehouse_location_id,inventory_level_id,source_variant_id,claimed_qty)
        SELECT claim_id,id,1,100,10,101,12 FROM inventory.availability_claim_lines WHERE claim_id=$1 RETURNING id`, [claimId])).rows[0];
      const allocations = await new PostgresCanonicalClaimInventoryRepository().reserveResource({
        client,commandKey:"seed-ready-packs",claimId:BigInt(claimId),claimResourceId:BigInt(resource.id),
        inventoryLevelId:10,warehouseLocationId:100,sourceVariantId:101,claimedQty:12,orderId:2,orderItemId:21,
        consumerOperationKey:null,actor:"fixture",occurredAt:now,
      });
      for (const allocation of allocations) await client.query(`INSERT INTO inventory.availability_claim_lot_allocations
        (claim_id,claim_resource_id,inventory_lot_id,claimed_qty,unit_cost_mills,po_unit_cost_mills,packaging_unit_cost_mills,landed_unit_cost_mills)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8)`, [claimId,resource.id,allocation.inventoryLotId,allocation.qty,
        allocation.unitCostMills.toString(),allocation.poUnitCostMills.toString(),allocation.packagingUnitCostMills.toString(),allocation.landedUnitCostMills.toString()]);
    });
    await owner.pickClaimLine(command({ quantity:"12",idempotencyKey:"twelve-ready-packs",wmsProgress:{
      expectedStatus:"pending",expectedPickedQuantity:0,targetStatus:"in_progress",targetPickedQuantity:12 } }));
    expect((await context.pool.query("SELECT status FROM inventory.availability_claim_operations")).rows[0].status).toBe("pending");
    const earlier = (await context.pool.query("SELECT * FROM inventory.availability_claim_pick_movements ORDER BY id")).rows;
    await owner.pickClaimLine(command({ wmsProgress:{ expectedStatus:"in_progress",expectedPickedQuantity:12,
      targetStatus:"completed",targetPickedQuantity:14 } }));
    expect((await context.pool.query("SELECT picked_quantity FROM wms.order_items WHERE id=21")).rows[0].picked_quantity).toBe(14);
    const movements = (await context.pool.query("SELECT * FROM inventory.availability_claim_pick_movements ORDER BY id")).rows;
    expect(movements.slice(0,earlier.length)).toEqual(earlier);
    expect(movements.slice(earlier.length).map(row => row.quantity)).toEqual(["2"]);
  });
  it.each(["shipped","cancelled","held"])("does not convert stock for an unauthorized %s order", async status => {
    await context.pool.query("UPDATE wms.orders SET warehouse_status=$1,on_hold=$2 WHERE id=2", [status === "held" ? "ready" : status, status === "held" ? 1 : 0]);
    const before = await evidence();
    await expect(owner.pickClaimLine(command())).rejects.toMatchObject({ code:"CLAIM_ORDER_NOT_PICKABLE" });
    expect(await evidence()).toEqual(before);
  });
  it("honors queued replenishment instead of auto-opening cases", async () => {
    await context.pool.query("UPDATE inventory.warehouse_settings SET replen_mode='queue'");
    const before = await evidence();
    await expect(owner.pickClaimLine(command())).rejects.toMatchObject({ code:"CLAIM_PICK_REPLENISHMENT_REQUIRED" });
    expect(await evidence()).toEqual(before);
  });
  it("uses warehouse-code and DEFAULT fallback but respects the SKU manual override", async () => {
    await context.pool.query("UPDATE inventory.warehouse_settings SET warehouse_id=NULL");
    await context.pool.query("INSERT INTO inventory.replen_rules(id,pick_product_variant_id,is_active,auto_replen) VALUES(1,101,1,2)");
    const before = await evidence();
    await expect(owner.pickClaimLine(command())).rejects.toMatchObject({ code:"CLAIM_PICK_REPLENISHMENT_REQUIRED" });
    expect(await evidence()).toEqual(before);
    await context.pool.query("UPDATE inventory.replen_rules SET auto_replen=0; UPDATE inventory.warehouse_settings SET warehouse_code='DEFAULT'");
    await expect(owner.pickClaimLine(command())).resolves.toMatchObject({ outcome:"picked" });
  });
  it.each(["ready","shipped","completed"])("retains an existing missing-pick reservation on %s instead of releasing or re-reserving it", async warehouseStatus => {
    await context.pool.query("UPDATE wms.orders SET warehouse_status=$1 WHERE id=2", [warehouseStatus]);
    await context.pool.query("UPDATE wms.order_items SET fulfilled_quantity=2 WHERE id=21");
    const before = await evidence();
    await expect(owner.replaceOrderClaim({orderId:2,expectedClaimId:claimId,idempotencyKey:"ordinary-debt-replace",actor:"oms",reason:"Demand reconciliation"}))
      .rejects.toMatchObject({code:"ORDER_MISSING_PICK_CUSTODY_REVIEW_REQUIRED",context:{orderItemIds:[21]}});
    await expect(owner.releaseOrderClaim({orderId:2,expectedClaimId:claimId,expectedWarehouseStatus:warehouseStatus,requireNoClaimableDemand:true,
      disposition:"release",idempotencyKey:"guarded-debt-release",actor:"oms",reason:"No current demand"}))
      .rejects.toMatchObject({code:"ORDER_MISSING_PICK_CUSTODY_REVIEW_REQUIRED"});
    await expect(owner.releaseOrderClaim({orderId:2,expectedClaimId:claimId,disposition:"release",
      idempotencyKey:"unconditional-debt-release",actor:"oms",reason:"Release historical reservation"}))
      .rejects.toMatchObject({code:"ORDER_MISSING_PICK_CUSTODY_REVIEW_REQUIRED"});
    expect(await evidence()).toEqual(before);
  });

  it("does not release a partially fulfilled claim merely because the WMS header says shipped", async () => {
    await context.pool.query("UPDATE wms.orders SET warehouse_status='shipped' WHERE id=2");
    await context.pool.query("UPDATE wms.order_items SET fulfilled_quantity=1,picked_quantity=1 WHERE id=21");
    const before = await evidence();
    await expect(owner.releaseOrderClaim({orderId:2,expectedClaimId:claimId,expectedWarehouseStatus:"shipped",requireNoClaimableDemand:true,
      disposition:"release",idempotencyKey:"terminal-partial-release",actor:"oms",reason:"Check terminal contradiction"}))
      .rejects.toMatchObject({code:"ORDER_TERMINAL_DEMAND_REVIEW_REQUIRED",context:{orderItemIds:[21]}});
    expect(await evidence()).toEqual(before);
  });

  it("shows every unresolved missed pick in exactly one supervisor queue without holding or replaying shipments", async () => {
    await context.pool.query(`UPDATE wms.orders SET warehouse_status='shipped' WHERE id=2;
      UPDATE wms.order_items SET fulfilled_quantity=2 WHERE id=21;
      INSERT INTO wms.physical_shipments(id,provider,provider_physical_shipment_id,status) VALUES(20,'shipstation','missed-pick-visibility','shipped');`);
    const db=drizzle(context.pool);
    await observeMissingPick(db,{orderItemId:21,physicalShipmentId:20,declaredQuantity:2,pickedQuantity:0,occurredAt:now});
    const id=(await context.pool.query("SELECT id FROM wms.pick_corrections WHERE order_item_id=21")).rows[0].id;
    const codes=["PICK_CORRECTION_PICKER_ACTION_REQUIRED","PICK_CORRECTION_INVENTORY_BLOCKED","PICK_CORRECTION_CANCELLED_ORDER_REVIEW"];
    const check=async(expected:number|null,action?:string)=>{
      const before=await evidence();
      const results=await Promise.all(codes.map(code=>getFlowBucketSamples(db,code)));
      expect(results.map(r=>r.rows.length)).toEqual(codes.map((_code,index)=>Number(index===expected)));
      if(expected!==null)expect(results[expected].rows[0]).toMatchObject({
        correction_id:id,order_item_id:21,physical_shipment_id:"20",missing_pick_quantity:2,
        reserved_source_qty:"1",action_owner:expected===0?"warehouse_picker":"inventory_control",evidence_required:action});
      if(expected!==null)expect(results[expected].rows[0]).toHaveProperty("first_flagged_at");
      expect(await evidence()).toEqual(before);
    };
    await check(0,"PICKER_CONFIRMATION_REQUIRED");
    await context.pool.query("UPDATE wms.pick_corrections SET state='picking_required',answer='no',assigned_picker_id='picker',updated_at=NOW() WHERE id=$1",[id]);
    await check(0,"CORRECTIVE_SCAN_REQUIRED");
    await context.pool.query("UPDATE wms.pick_corrections SET answer='yes',updated_at=NOW() WHERE id=$1",[id]);
    await check(1,"HISTORICAL_CONVERSION_EVIDENCE_REQUIRED");
    await context.pool.query("UPDATE wms.orders SET warehouse_status='cancelled' WHERE id=2");
    await check(2,"CANCELLED_ORDER_CUSTODY_REVIEW");
    await context.pool.query("UPDATE wms.pick_corrections SET state='resolved' WHERE id=$1",[id]);
    await check(null);
  });
  it("counts missed-pick buckets atomically across READ COMMITTED ownership transitions", async () => {
    await context.pool.query(`UPDATE wms.orders SET warehouse_status='shipped' WHERE id=2;
      UPDATE wms.order_items SET fulfilled_quantity=2 WHERE id=21;
      INSERT INTO wms.physical_shipments(id,provider,provider_physical_shipment_id,status) VALUES(20,'shipstation','missed-pick-count-race','shipped');`);
    await observeMissingPick(drizzle(context.pool),{orderItemId:21,physicalShipmentId:20,declaredQuantity:2,pickedQuantity:0,occurredAt:now});
    const id=(await context.pool.query("SELECT id FROM wms.pick_corrections WHERE order_item_id=21")).rows[0].id;
    const picker="PICK_CORRECTION_PICKER_ACTION_REQUIRED";
    const inventory="PICK_CORRECTION_INVENTORY_BLOCKED";
    const cancelled="PICK_CORRECTION_CANCELLED_ORDER_REVIEW";
    const reader=await context.pool.connect();
    try {
      // Reader uses default READ COMMITTED, as the actual waterfall does.
      // Independent writer commits on the pool between the old separate statements.
      await reader.query("BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY");
      const db=drizzle(reader);
      const legacyCount=async(code:string)=>{
        const def=FLOW_ISSUES.find(issue=>issue.code===code)!;
        const result=await db.execute(def.count(sql`NOW()`));
        return Number(result.rows[0]?.count);
      };
      expect(await getPickCorrectionBucketCounts(db)).toEqual({[picker]:1,[inventory]:0,[cancelled]:0});
      const beforePicker=await legacyCount(picker);
      await context.pool.query("UPDATE wms.pick_corrections SET state='picking_required',answer='yes',assigned_picker_id='picker' WHERE id=$1",[id]);
      const afterInventory=await legacyCount(inventory);
      // Counterexample: two individually correct old counts report one correction twice.
      expect(beforePicker+afterInventory).toBe(2);
      expect(await getPickCorrectionBucketCounts(db)).toEqual({[picker]:0,[inventory]:1,[cancelled]:0});
      const beforeCancelled=await legacyCount(cancelled);
      await context.pool.query("UPDATE wms.orders SET warehouse_status='cancelled' WHERE id=2");
      const afterInventoryCancellation=await legacyCount(inventory);
      // Counterexample: a cancellation between independent reads can lose the row.
      expect(beforeCancelled+afterInventoryCancellation).toBe(0);
      const before=await evidence();
      expect(await getPickCorrectionBucketCounts(db)).toEqual({[picker]:0,[inventory]:0,[cancelled]:1});
      expect(await evidence()).toEqual(before);
    } finally {
      await reader.query("ROLLBACK").catch(()=>{});
      reader.release();
    }
  });

  it("exposes exact correction source quantities and blockers without changing inventory", async () => {
    await context.pool.query(`UPDATE wms.orders SET warehouse_status='shipped' WHERE id=2;
      UPDATE wms.order_items SET fulfilled_quantity=2 WHERE id=21;
      INSERT INTO wms.physical_shipments(id,provider,provider_physical_shipment_id,status) VALUES(20,'shipstation','review-shipment','shipped');`);
    const db = drizzle(context.pool);
    await observeMissingPick(db, {orderItemId:21,physicalShipmentId:20,declaredQuantity:2,pickedQuantity:0,occurredAt:now});
    const id = (await context.pool.query("SELECT id FROM wms.pick_corrections")).rows[0].id;
    await context.pool.query("UPDATE wms.pick_corrections SET state='picking_required',answer='yes',assigned_picker_id='picker' WHERE id=$1",[id]);
    const before = await evidence();
    const result = await getFlowBucketSamples(db,"PICK_CORRECTION_INVENTORY_BLOCKED");
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({
      correction_id:id,order_item_id:21,physical_shipment_id:"20",current_unpicked_demand:0,
      reserved_source_qty:"1",resources_truncated:false,evidence_required:"HISTORICAL_CONVERSION_EVIDENCE_REQUIRED",
      reservation_evidence:[{claimId,sourceVariantId:102,locationId:200,levelId:20,reservedSourceQty:"1",
        operationType:"break_pack",lotAllocations:[{lotId:5,reservedSourceQty:"1"}],lotsTruncated:false}],
    });
    expect(await evidence()).toEqual(before);
    await context.pool.query("UPDATE wms.order_items SET location='U' WHERE id=21");
    const missing = await getFlowBucketSamples(db,"PICK_CORRECTION_INVENTORY_BLOCKED");
    expect(missing.rows[0]).toMatchObject({evidence_required:"ORIGINAL_SOURCE_BIN_REQUIRED"});
    await context.pool.query("UPDATE wms.order_items SET picked_quantity=1 WHERE id=21");
    const partial = await getFlowBucketSamples(db,"PICK_CORRECTION_INVENTORY_BLOCKED");
    expect(partial.rows[0]).toMatchObject({evidence_required:"PARTIAL_OR_QUANTITY_CONFLICT"});
  });

  it.each(["already-debited","order-level","voided","return"])("blocks a canonical correction with %s prior shipment evidence", async kind => {
    await context.pool.query(`UPDATE wms.orders SET warehouse_status='shipped' WHERE id=2;
      UPDATE wms.order_items SET fulfilled_quantity=2 WHERE id=21;
      INSERT INTO wms.physical_shipments(id,provider,provider_physical_shipment_id,status) VALUES(20,'shipstation','prior-debit-shipment','shipped');
      INSERT INTO inventory.inventory_transactions(order_id,order_item_id,product_variant_id,from_location_id,transaction_type,
        variant_qty_delta,variant_qty_before,variant_qty_after,reserved_qty_delta,source_state,target_state,reference_type,voided_at)
      VALUES(2,${kind==='order-level'?'NULL':'21'},101,100,${kind==='return'?"'return'":"'ship'"},-2,17,15,0,'on_hand','shipped','legacy_shipment',${kind==='voided'?'now()':'NULL'});`);
    const db = drizzle(context.pool);
    await observeMissingPick(db,{orderItemId:21,physicalShipmentId:20,declaredQuantity:2,pickedQuantity:0,occurredAt:now});
    const id = (await context.pool.query("SELECT id FROM wms.pick_corrections")).rows[0].id;
    await context.pool.query("UPDATE wms.pick_corrections SET state='picking_required',answer='yes',assigned_picker_id='picker',revision=2 WHERE id=$1",[id]);
    const before = await evidence();
    await expect(owner.pickClaimLine(command({wmsProgress:{expectedStatus:"pending",expectedPickedQuantity:0,
      expectedFulfilledQuantity:2,pickCorrectionId:id,pickCorrectionRevision:2,targetStatus:"completed",targetPickedQuantity:2}})))
      .rejects.toMatchObject({code:"POSTED_INVENTORY_REVIEW_REQUIRED",context:{orderItemId:21}});
    await expect(owner.replaceOrderClaim({orderId:2,expectedClaimId:claimId,idempotencyKey:"legacy-debit-refresh",actor:"picker",reason:"Historical correction",
      refreshSupply:true,recordConfirmedShipment:true,confirmedShipmentOrderItemId:21,
      confirmedShipmentCorrection:{correctionId:id,correctionRevision:2,targetPickedQuantity:2}}))
      .rejects.toMatchObject({code:"POSTED_INVENTORY_REVIEW_REQUIRED"});
    expect(await evidence()).toEqual(before);
  });

  it("uses locked claim target instead of a legacy base-product hint when prior shipment units are already accounted for", async () => {
    await owner.pickClaimLine(command({quantity:"1",idempotencyKey:"one-earlier-pick",wmsProgress:{
      expectedStatus:"pending",expectedPickedQuantity:0,expectedFulfilledQuantity:0,targetStatus:"in_progress",targetPickedQuantity:1,
    }}));
    await context.pool.query(`UPDATE wms.orders SET warehouse_status='shipped' WHERE id=2;
      UPDATE wms.order_items SET fulfilled_quantity=2, product_id=20,catalog_product_id=NULL WHERE id=21;
      INSERT INTO wms.physical_shipments(id,provider,provider_physical_shipment_id,status) VALUES(20,'shipstation','old-hint-shipment','shipped');
      INSERT INTO inventory.inventory_transactions(order_id,order_item_id,product_variant_id,from_location_id,transaction_type,
        variant_qty_delta,variant_qty_before,variant_qty_after,reserved_qty_delta,source_state,target_state,reference_type)
      VALUES(2,21,101,100,'ship',-1,17,17,0,'picked','shipped','legacy_shipment');`);
    const db = drizzle(context.pool);
    await observeMissingPick(db,{orderItemId:21,physicalShipmentId:20,declaredQuantity:2,pickedQuantity:1,occurredAt:now});
    const id=(await context.pool.query("SELECT id FROM wms.pick_corrections")).rows[0].id;
    await context.pool.query("UPDATE wms.pick_corrections SET state='picking_required',answer='yes',assigned_picker_id='picker',revision=2");
    const correction=command({quantity:"1",idempotencyKey:"exact-hint-correction",wmsProgress:{
      expectedStatus:"in_progress",expectedPickedQuantity:1,expectedFulfilledQuantity:2,pickCorrectionId:id,pickCorrectionRevision:2,
      targetStatus:"completed",targetPickedQuantity:2,
    }});
    await context.pool.query("UPDATE wms.physical_shipments SET status='voided' WHERE id=20");
    const before=await evidence();
    await expect(owner.pickClaimLine(correction)).rejects.toMatchObject({code:"CORRECTION_CHANGED"});
    expect(await evidence()).toEqual(before);
    await context.pool.query("UPDATE wms.physical_shipments SET status='shipped' WHERE id=20");
    await expect(owner.pickClaimLine(correction)).resolves.toMatchObject({outcome:"picked",quantity:"1"});
    expect((await context.pool.query("SELECT picked_quantity,product_id FROM wms.order_items WHERE id=21")).rows[0]).toEqual({picked_quantity:2,product_id:20});
  });

  it("fences immutable physical quantity adjustment before historical claim or stock movement", async () => {
    await context.pool.query(`UPDATE wms.orders SET warehouse_status='shipped' WHERE id=2;
      UPDATE wms.order_items SET fulfilled_quantity=2 WHERE id=21;
      INSERT INTO wms.physical_shipments(id,provider,provider_physical_shipment_id,status) VALUES(20,'shipstation','adjusted-shipment','shipped');
      INSERT INTO wms.physical_shipment_items(id,physical_shipment_id,wms_order_item_id,product_variant_id,sku,quantity_shipped)
      VALUES(21,20,21,101,'P5',2);`);
    // The cutover fixture retains the physical adjustment identity and delta
    // columns used by this real owner query; migration 182's append-only writer
    // is verified separately in the physical source integration suite.
    await context.pool.query(`INSERT INTO wms.physical_shipment_item_quantity_adjustments
      (physical_shipment_item_id,quantity_delta) VALUES(21,-1);`);
    const db=drizzle(context.pool);
    await observeMissingPick(db,{orderItemId:21,physicalShipmentId:20,declaredQuantity:2,pickedQuantity:0,occurredAt:now});
    const id=(await context.pool.query("SELECT id FROM wms.pick_corrections")).rows[0].id;
    await context.pool.query("UPDATE wms.pick_corrections SET state='picking_required',answer='yes',assigned_picker_id='picker',revision=2");
    const before=await evidence();
    await expect(owner.pickClaimLine(command({wmsProgress:{expectedStatus:"pending",expectedPickedQuantity:0,
      expectedFulfilledQuantity:2,pickCorrectionId:id,pickCorrectionRevision:2,targetStatus:"completed",targetPickedQuantity:2}})))
      .rejects.toMatchObject({code:"CORRECTION_SOURCE_REVIEW_REQUIRED"});
    await expect(owner.replaceOrderClaim({orderId:2,expectedClaimId:claimId,idempotencyKey:"adjusted-refresh",actor:"picker",reason:"Historical correction",
      refreshSupply:true,recordConfirmedShipment:true,confirmedShipmentOrderItemId:21,
      confirmedShipmentCorrection:{correctionId:id,correctionRevision:2,targetPickedQuantity:2}}))
      .rejects.toMatchObject({code:"CORRECTION_SOURCE_REVIEW_REQUIRED"});
    expect(await evidence()).toEqual(before);
  });

  it("recovers an already-confirmed Yes on a shipped order through the real correction and inventory owners", async () => {
    await context.pool.query(`UPDATE wms.orders SET warehouse_status='shipped' WHERE id=2;
      UPDATE wms.order_items SET fulfilled_quantity=2 WHERE id=21;
      INSERT INTO wms.physical_shipments(id,provider,provider_physical_shipment_id,status) VALUES(20,'shipstation','test-case-shipment','shipped');`);
    const db = drizzle(context.pool);
    await observeMissingPick(db, { orderItemId:21,physicalShipmentId:20,declaredQuantity:2,pickedQuantity:0,occurredAt:now });
    const id = (await context.pool.query("SELECT id FROM wms.pick_corrections")).rows[0].id;
    const service = new PickCorrectionService(db, async ({ correction, actor, targetQuantity, backgroundRetry }) => {
      await owner.pickClaimLine(command({ actor, ...(backgroundRetry ? {skipPackageConversions:true,locationStrategy:"strict"} : {}), wmsProgress: { expectedStatus:"pending", expectedPickedQuantity:0,
        expectedFulfilledQuantity:2,pickCorrectionId:id,pickCorrectionRevision:correction.revision,
        targetStatus:"completed",targetPickedQuantity:targetQuantity } }));
    }, () => now);
    const accepted = { commandId:"526b2451-c6c1-464f-bf55-d4e144c12c69",expectedRevision:1,answer:"yes" };
    await context.pool.query("UPDATE inventory.warehouse_settings SET replen_mode='queue'");
    await expect(service.answer(id, accepted, "picker")).rejects.toMatchObject({ code:"CLAIM_PICK_REPLENISHMENT_REQUIRED" });
    await context.pool.query("UPDATE inventory.warehouse_settings SET replen_mode='inline'");
    const blockedEvidence = await evidence();
    const [retry,release] = await Promise.allSettled([
      service.retryConfirmedPick(id),
      owner.releaseOrderClaim({orderId:2,expectedClaimId:claimId,disposition:"release",
        idempotencyKey:"overlapping-correction-release",actor:"oms",reason:"Guarded repair safety",
        expectedWarehouseStatus:"shipped",requireNoClaimableDemand:true}),
    ]);
    expect(retry).toMatchObject({status:"rejected",reason:{code:"CLAIM_PICK_LOCATION_SHORTFALL"}});
    expect(release).toMatchObject({status:"rejected",reason:{code:"ORDER_MISSING_PICK_CUSTODY_REVIEW_REQUIRED"}});
    expect(await evidence()).toEqual(blockedEvidence);
    await context.pool.query("UPDATE inventory.warehouse_settings SET replen_mode='inline'");
    await expect(service.answer(id, accepted, "picker")).resolves.toMatchObject({ state:"resolved",pickedQuantity:2,answer:"yes" });
    const before = await evidence();
    await service.answer(id, accepted, "picker");
    expect(await evidence()).toEqual(before);
    expect((await context.pool.query("SELECT warehouse_status FROM wms.orders WHERE id=2")).rows[0].warehouse_status).toBe("shipped");
    expect((await context.pool.query("SELECT fulfilled_quantity FROM wms.order_items WHERE id=21")).rows[0].fulfilled_quantity).toBe(2);
  });
});

suite.sequential("canonical pooled conversion in-place promotion, transitive cascade, and stranded repair (#66505, #66614)", () => {
  let context: QuantityLedgerTestContext;
  let owner: PostgresInventoryAvailabilityClaimRepository;
  let donorClaimId: string;
  let breakPathId: number;

  beforeEach(async () => {
    context = await createQuantityLedgerTestContext(url, disposable);
    await prepareQuantityLotCreationMetadata(context.pool);
    await context.pool.query("DROP TABLE inventory.availability_claim_dispatch_movements; DROP TABLE inventory.availability_claim_dispatch_receipts");
    await context.pool.query(readFileSync("migrations/0662_inventory_availability_claim_dispatch.sql", "utf8"));
    for (const table of ["availability_claim_dispatch_movements", "availability_claim_dispatch_receipts"]) {
      await context.pool.query(`CREATE TRIGGER aa_cutover_writer_admission BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON inventory.${table}
        FOR EACH STATEMENT EXECUTE FUNCTION inventory.pin_cutover_writer_admission()`);
    }
    await context.pool.query(readFileSync("migrations/0703_corrective_picking.sql", "utf8"));
    for (const table of [replenRules, replenTierDefaults, warehouseSettings]) {
      const definition = getTableConfig(table);
      await context.pool.query(`CREATE TABLE IF NOT EXISTS inventory.${definition.name} (${definition.columns
        .map((column) => `"${column.name}" ${column.getSQLType()}`).join(",")})`);
    }

    // Seed case variant 102->101 AND second pack/case pair 105->104 on product 20 BEFORE cutover opening freezes configuration!
    await context.pool.query(`
      INSERT INTO warehouse.warehouse_locations(id, warehouse_id, code) VALUES (200, 1, 'CASE');
      INSERT INTO warehouse.product_locations(id, product_variant_id, warehouse_location_id, is_primary, status)
        VALUES (101, 101, 100, 1, 'active');
      INSERT INTO catalog.product_variants(id, product_id, sku, units_per_variant, hierarchy_level)
        VALUES (102, 20, 'C200', 200, 2),
               (104, 20, 'P10', 10, 1),
               (105, 20, 'C400', 400, 2);
      INSERT INTO warehouse.product_locations(id, product_variant_id, warehouse_location_id, is_primary, status)
        VALUES (104, 104, 100, 1, 'active');
      INSERT INTO inventory.inventory_levels(id, warehouse_location_id, product_variant_id, variant_qty, reserved_qty, picked_qty, packed_qty)
        VALUES (20, 200, 102, 0, 0, 0, 0),
               (40, 100, 104, 0, 0, 0, 0),
               (50, 200, 105, 0, 0, 0, 0);
      INSERT INTO inventory.inventory_lots(id, warehouse_location_id, product_variant_id, qty_received, qty_on_hand, qty_reserved, qty_picked, qty_packed,
        status, received_at, unit_cost_mills, po_unit_cost_mills, packaging_cost_mills, landed_cost_mills, total_unit_cost_mills, cost_provisional, cost_source, qty_consumed)
        VALUES (5, 200, 102, 3, 0, 0, 0, 0, 'active', '2026-09-29', 4000, 4000, 0, 0, 4000, 0, 'purchase_order', 0),
               (7, 200, 105, 3, 0, 0, 0, 0, 'active', '2026-09-29', 8000, 8000, 0, 0, 8000, 0, 'purchase_order', 0);
      INSERT INTO inventory.warehouse_settings(id, warehouse_id, warehouse_code, replen_mode, inline_replen_max_units)
        VALUES (1, 1, 'MAIN', 'inline', 50);
    `);

    const insertedPaths = await context.pool.query(
      `INSERT INTO inventory.transformation_model_paths
         (model_id, source_variant_id, destination_variant_id, input_qty, output_qty,
          source_units_per_variant, destination_units_per_variant,
          operation_type, authority_state, validation_state)
       SELECT m.id, v.src, v.dst, 1, 40, v.src_u, v.dst_u, 'break_pack', 'allowed', 'valid'
       FROM inventory.transformation_model_versions AS m
       CROSS JOIN (VALUES (102, 101, 200, 5), (105, 104, 400, 10)) AS v(src, dst, src_u, dst_u)
       WHERE m.product_id = 20 AND m.version = 1
       ORDER BY v.src ASC
       RETURNING id`,
    );
    breakPathId = Number(insertedPaths.rows[0].id);
    await context.pool.query(
      `UPDATE inventory.transformation_model_versions
       SET inventory_behavior = 'package_hierarchy',
           validation_state = 'valid',
           validation_errors = '[]'
       WHERE product_id = 20 AND version = 1;
       UPDATE inventory.transformation_model_versions
       SET lifecycle_status = 'sealed',
           sealed_by = 'operator',
           sealed_at = now()
       WHERE product_id = 20 AND version = 1;
       UPDATE inventory.transformation_model_heads
       SET active_model_id = draft_model_id, draft_model_id = NULL, revision = revision + 1
       WHERE product_id = 20;
       UPDATE inventory.promise_safety_policy_versions
       SET lifecycle_status = 'sealed', sealed_by = 'operator', sealed_at = now()
       WHERE scope_key = 'business' AND version = 1;
       UPDATE inventory.promise_safety_policy_heads
       SET active_policy_id = draft_policy_id, draft_policy_id = NULL, revision = revision + 1
       WHERE scope_key = 'business';`,
    );

    await context.open();

    await context.transaction(async (client) => {
      // Receive 3 cases of C200 (102) and 3 cases of C400 (105), and reserve all 17 remaining loose P5 packs in PICK (level 10)
      // so level 10 has 0 free loose packs while CASE (level 20 & level 50) has plenty of bulk cases.
      await context.ledger.postInsideTransaction(client, {
        contractVersion: "inventory_quantity_v1",
        kind: "receive",
        idempotencyKey: "seed-c200-cases",
        actor: "fixture",
        reason: "Receive 3 cases of C200",
        occurredAt: now.toISOString(),
        reference: { type: "test", id: "seed-c200" },
        reversesCommandId: null,
        movements: [{ inventoryLotId: 5, inventoryLevelId: 20, warehouseLocationId: 200, warehouseId: 1, productVariantId: 102, delta: { onHand: 3, reserved: 0, picked: 0, packed: 0 } }],
      });
      await context.ledger.postInsideTransaction(client, {
        contractVersion: "inventory_quantity_v1",
        kind: "receive",
        idempotencyKey: "seed-c400-cases",
        actor: "fixture",
        reason: "Receive 3 cases of C400",
        occurredAt: now.toISOString(),
        reference: { type: "test", id: "seed-c400" },
        reversesCommandId: null,
        movements: [{ inventoryLotId: 7, inventoryLevelId: 50, warehouseLocationId: 200, warehouseId: 1, productVariantId: 105, delta: { onHand: 3, reserved: 0, picked: 0, packed: 0 } }],
      });
      await context.ledger.postInsideTransaction(client, {
        contractVersion: "inventory_quantity_v1",
        kind: "reserve",
        idempotencyKey: "drain-free-p5",
        actor: "fixture",
        reason: "Reserve remaining loose P5 packs",
        occurredAt: now.toISOString(),
        reference: { type: "test", id: "drain-p5" },
        reversesCommandId: null,
        movements: [{ inventoryLotId: 4, inventoryLevelId: 10, warehouseLocationId: 100, warehouseId: 1, productVariantId: 101, delta: { onHand: 0, reserved: 17, picked: 0, packed: 0 } }],
      });
    });

    owner = new PostgresInventoryAvailabilityClaimRepository(
      new PostgresCanonicalClaimInventoryRepository(),
      context.pool,
      () => now,
    );

    // Order A (#2): claims 2 packs of P5 -> reserves 1 case of C200 (outputQty=40, committedOutputQty=2 -> 38 surplus).
    await context.pool.query(`
      INSERT INTO wms.orders(id, order_number, warehouse_id, warehouse_status, on_hold)
      VALUES (2, '#DONOR-A', 1, 'ready', 0);
      INSERT INTO wms.order_items(id, order_id, sku, name, location, product_id, catalog_product_id, inventory_tracking,
        quantity, picked_quantity, fulfilled_quantity, status, on_hold, requires_shipping)
      VALUES (21, 2, 'P5', 'Pack of five', 'PICK', 101, 20, true, 2, 0, 0, 'pending', false, 1);
    `);
    const donorClaimResult = await owner.claimOrder({
      orderId: 2,
      idempotencyKey: "claim-donor-A",
      actor: "oms",
      reason: "Claim donor A",
    });
    if (donorClaimResult.outcome !== "claimed") {
      throw new Error(`Expected donor A to be claimed, got ${donorClaimResult.outcome}`);
    }
    donorClaimId = donorClaimResult.claimId;
  }, 30_000);

  afterEach(async () => {
    await context?.close();
  });

  it("does not reserve a fulfilled line on a nonterminal order, but reserves unrelated and partially shipped current demand", async () => {
    await context.pool.query(`INSERT INTO wms.orders(id,order_number,warehouse_id,warehouse_status,on_hold)
      VALUES(3,'#STALE-READY',1,'ready',0),(4,'#MIXED',1,'partially_shipped',0);
      INSERT INTO wms.order_items(id,order_id,sku,name,location,product_id,catalog_product_id,inventory_tracking,
        quantity,picked_quantity,fulfilled_quantity,status,on_hold,requires_shipping)
      VALUES(31,3,'P5','Pack of five','PICK',101,20,true,2,0,2,'pending',false,1),
      (41,4,'P5','Pack of five','PICK',101,20,true,2,0,2,'pending',false,1),
      (42,4,'P5','Pack of five','PICK',101,20,true,3,0,0,'pending',false,1),
      (43,4,'P5','Pack of five','PICK',101,20,true,5,2,2,'in_progress',false,1)`);
    const before = await context.state();
    await expect(owner.claimOrder({ orderId:3, idempotencyKey:"stale-ready", actor:"oms", reason:"Reconcile current demand" }))
      .resolves.toMatchObject({ outcome:"no_claim_required" });
    expect(await context.state()).toEqual(before);
    const mixed = await owner.claimOrder({ orderId:4,idempotencyKey:"mixed-current",actor:"oms",reason:"Reconcile current demand" });
    expect(mixed.outcome).toBe("claimed");
    if (mixed.outcome !== "claimed") throw new Error("Expected mixed current claim");
    expect(mixed.plan.lines.map(line => ({ lineKey:line.lineKey, requestedQty:line.requestedQty }))).toEqual([
      {lineKey:"order-item:42",requestedQty:"3"},
      {lineKey:"order-item:43",requestedQty:"3"},
    ]);
    expect(mixed.plan.resourceClaims.every(resource => resource.lineKey !== "order-item:41")).toBe(true);
  });


  it("fences correction claims to one exact saved Yes and preserves separate current demand under concurrent claims", async () => {
    await context.pool.query(`INSERT INTO wms.orders(id,order_number,warehouse_id,warehouse_status,on_hold)
      VALUES(5,'#CONCURRENT-CORRECTIONS',1,'partially_shipped',0);
      INSERT INTO wms.order_items(id,order_id,sku,name,location,product_id,catalog_product_id,inventory_tracking,
        quantity,picked_quantity,fulfilled_quantity,status,on_hold,requires_shipping)
      VALUES(51,5,'P5','Pack of five','PICK',101,20,true,2,0,2,'pending',false,1),
      (52,5,'P5','Pack of five','PICK',101,20,true,2,0,2,'pending',false,1),
      (53,5,'P5','Pack of five','PICK',101,20,true,3,0,0,'pending',false,1);
      INSERT INTO wms.physical_shipments(id,provider,provider_physical_shipment_id,status)
        VALUES(52,'shipstation','concurrent-correction-shipment','shipped');`);
    const db = drizzle(context.pool);
    for (const itemId of [51,52]) await observeMissingPick(db,
      { orderItemId:itemId,physicalShipmentId:52,declaredQuantity:2,pickedQuantity:0,occurredAt:now });
    const corrections = (await context.pool.query("SELECT id,order_item_id FROM wms.pick_corrections ORDER BY order_item_id")).rows;
    const make = (idx:number, rev:number) => ({
      orderId:5,idempotencyKey:`confirmed-gap-${idx}-${rev}`,actor:"picker",reason:"Confirm exact historical gap",
      recordConfirmedShipment:true as const,confirmedShipmentOrderItemId:corrections[idx].order_item_id,
      confirmedShipmentCorrection:{correctionId:corrections[idx].id,correctionRevision:rev,targetPickedQuantity:2},
    });
    const before = await context.state();
    await expect(owner.claimOrder(make(0,1))).rejects.toMatchObject({code:"CORRECTION_CHANGED"});
    await context.pool.query("UPDATE wms.pick_corrections SET state='picking_required',answer='yes',assigned_picker_id='picker',revision=2");
    await expect(owner.claimOrder({...make(0,1),idempotencyKey:"stale-confirmed-gap"})).rejects.toMatchObject({code:"CORRECTION_CHANGED"});
    await expect(owner.claimOrder({...make(0,2),idempotencyKey:"wrong-confirmed-gap",confirmedShipmentOrderItemId:52}))
      .rejects.toMatchObject({code:"CORRECTION_CHANGED"});
    expect(await context.state()).toEqual(before);
    const outcomes = await Promise.allSettled([owner.claimOrder(make(0,2)),owner.claimOrder(make(1,2))]);
    expect(outcomes.filter(outcome=>outcome.status==="fulfilled")).toHaveLength(1);
    expect(outcomes.filter(outcome=>outcome.status==="rejected")).toHaveLength(1);
    const index = outcomes.findIndex(outcome=>outcome.status==="fulfilled");
    const rejected = outcomes.find(outcome=>outcome.status==="rejected");
    expect(rejected).toMatchObject({reason:{code:"ORDER_MISSING_PICK_CUSTODY_REVIEW_REQUIRED"}});
    const result = outcomes[index];
    if (result.status!=="fulfilled" || result.value.outcome!=="claimed") throw new Error("Expected one confirmed claim");
    expect(result.value.plan.lines.map(line=>line.lineKey)).toEqual([`order-item:${51+index}`,"order-item:53"]);
    const committed = await context.state();
    await expect(owner.claimOrder(make(index,2))).resolves.toMatchObject({idempotentReplay:true,claimId:result.value.claimId});
    expect(await context.state()).toEqual(committed);
  });

  it("does not orphan a fulfilled pooled follower while releasing its donor", async () => {
    await context.pool.query(`INSERT INTO wms.orders(id,order_number,warehouse_id,warehouse_status,on_hold)
      VALUES (6,'#HISTORICAL-FOLLOWER',1,'ready',0);
      INSERT INTO wms.order_items(id,order_id,sku,name,location,product_id,catalog_product_id,inventory_tracking,
        quantity,picked_quantity,fulfilled_quantity,status,on_hold,requires_shipping)
      VALUES(61,6,'P5','Pack of five','PICK',101,20,true,2,0,0,'pending',false,1)`);
    const follower = await owner.claimOrder({orderId:6,idempotencyKey:"claim-historical-follower",actor:"oms",reason:"Original accepted order"});
    if (follower.outcome !== "claimed") throw new Error("Expected follower");
    expect(follower.plan.pooledOperations?.[0]?.donorClaimId).toBe(donorClaimId);
    await context.pool.query(`UPDATE wms.orders SET warehouse_status='shipped' WHERE id=6;
      UPDATE wms.order_items SET fulfilled_quantity=2 WHERE id=61;
      UPDATE wms.orders SET warehouse_status='cancelled' WHERE id=2;`);
    const state = await context.state();
    const activeBefore = (await context.pool.query("SELECT id,status,plan_payload FROM inventory.availability_claims ORDER BY id")).rows;
    await expect(owner.releaseOrderClaim({orderId:2,expectedClaimId:donorClaimId,disposition:"cancel",
      idempotencyKey:"cancel-donor-historical-follower",actor:"oms",reason:"Denied orphaning historical follower"}))
      .rejects.toMatchObject({code:"ORDER_MISSING_PICK_CUSTODY_REVIEW_REQUIRED",context:{orderItemIds:[61]}});
    expect(await context.state()).toEqual(state);
    expect((await context.pool.query("SELECT id,status,plan_payload FROM inventory.availability_claims ORDER BY id")).rows).toEqual(activeBefore);
  });

  const command = (overrides: Partial<CanonicalAvailabilityClaimPickCommand> = {}): CanonicalAvailabilityClaimPickCommand => ({
    claimId: donorClaimId,
    orderItemId: 21,
    warehouseLocationId: 100,
    quantity: "1",
    locationStrategy: "strict",
    idempotencyKey: "pooled-pick-cmd",
    actor: "picker",
    reason: "Pick pooled pack",
    wmsProgress: {
      expectedStatus: "pending",
      expectedPickedQuantity: 0,
      expectedFulfilledQuantity: 0,
      targetStatus: "in_progress",
      targetPickedQuantity: 1,
    },
    ...overrides,
  } as CanonicalAvailabilityClaimPickCommand);

  it("binds a pooled follower's full remaining line demand on scan #1 and promotes an in-place case break when partially picked with 0 free bin stock (#66505)", async () => {
    const donorOpKey = (await context.pool.query(
      `SELECT operation_key FROM inventory.availability_claim_operations WHERE claim_id = $1`,
      [donorClaimId],
    )).rows[0].operation_key as string;

    // Part 1: Verify scan #1 on a multi-unit pooled follower binds ALL 6 packs of free loose stock in-place
    // (not 1 pack at a time!), keeping the remaining 5 packs reserved on the same claimId.
    await context.transaction(async (client) => {
      await context.ledger.postInsideTransaction(client, {
        contractVersion: "inventory_quantity_v1",
        kind: "receive",
        idempotencyKey: "receive-6-loose-packs",
        actor: "fixture",
        reason: "6 free loose packs arrive in C-10",
        occurredAt: now.toISOString(),
        reference: { type: "test", id: "loose-6" },
        reversesCommandId: null,
        movements: [{ inventoryLotId: 4, inventoryLevelId: 10, warehouseLocationId: 100, warehouseId: 1, productVariantId: 101, delta: { onHand: 6, reserved: 0, picked: 0, packed: 0 } }],
      });
    });
    await context.pool.query("UPDATE inventory.inventory_lots SET qty_received = qty_received + 6 WHERE id = 4");

    await context.pool.query(`
      INSERT INTO wms.orders(id, order_number, warehouse_id, warehouse_status, on_hold)
      VALUES (66504, '#66504', 1, 'ready', 0);
      INSERT INTO wms.order_items(id, order_id, sku, name, location, product_id, catalog_product_id, inventory_tracking,
        quantity, picked_quantity, fulfilled_quantity, status, on_hold, requires_shipping)
      VALUES (330700, 66504, 'P5', 'Full-bind follower', 'PICK', 101, 20, true, 6, 0, 0, 'pending', false, 1);
    `);
    const fullBindPlan = claimPlanSchema.parse({
      requestKey: "order-66504-rev-1",
      scope: { kind: "warehouse", warehouseId: 1 },
      status: "satisfied",
      lines: [{ lineKey: "order-item:330700", targetVariantId: 101, requestedQty: "6", plannedQty: "6", shortfallQty: "0" }],
      resourceClaims: [],
      operations: [],
      pooledOperations: [{
        lineKey: "order-item:330700",
        warehouseId: 1,
        donorClaimId,
        donorOperationKey: donorOpKey,
        operationType: "break_pack",
        authorityId: breakPathId,
        sourceVariantId: 102,
        destinationVariantId: 101,
        committedOutputQty: "6",
        outputLocationId: 100,
      }],
      fulfillmentGroups: [{
        groupKey: "order-66504:warehouse:1",
        warehouseId: 1,
        lineAllocations: [{ lineKey: "order-item:330700", targetVariantId: 101, plannedQty: "6" }],
      }],
      modelEvidence: [],
      blockers: [],
      snapshotFingerprint: "f".repeat(64),
    });
    let fullBindClaimId = "";
    await context.transaction(async (client) => {
      fullBindClaimId = (await client.query(
        `INSERT INTO inventory.availability_claims(
           claim_key, order_id, revision, status, plan_status, scope_kind, scope_warehouse_id,
           activation_run_id, runtime_authority_revision, request_hash, plan_hash,
           snapshot_fingerprint, request_payload, plan_payload, model_evidence, requested_by, reason, reserved_at
         )
         SELECT 'order-66504-rev-1', 66504, 1, 'active', 'satisfied', 'warehouse', 1,
                activation_run_id, revision, $1, $1, $2, $3, $3, '[]', 'picker', 'Pooled follower', $4
         FROM inventory.availability_runtime_authority
         RETURNING id`,
        [hash(fullBindPlan), fullBindPlan.snapshotFingerprint, JSON.stringify(fullBindPlan), now],
      )).rows[0].id;
      await client.query(
        `INSERT INTO inventory.availability_claim_lines(claim_id, line_key, order_item_id, target_variant_id, requested_qty, planned_qty, shortfall_qty)
         VALUES ($1, 'order-item:330700', 330700, 101, 6, 6, 0)`,
        [fullBindClaimId],
      );
    });

    // Scan #1 of 1 unit on #66504: binds ALL 6 free packs onto fullBindClaimId (1 picked, 5 stay reserved -> 0 free left!).
    const scan1 = await owner.pickClaimLine(command({
      claimId: fullBindClaimId,
      orderItemId: 330700,
      quantity: "1",
      idempotencyKey: "66504-scan-1",
      wmsProgress: { expectedStatus: "pending", expectedPickedQuantity: 0, expectedFulfilledQuantity: 0, targetStatus: "in_progress", targetPickedQuantity: 1 },
    }));
    expect(scan1).toMatchObject({ outcome: "picked", claimId: fullBindClaimId, quantity: "1" });
    expect((await context.pool.query("SELECT variant_qty - reserved_qty AS free FROM inventory.inventory_levels WHERE id = 10")).rows[0].free).toBe(0);
    expect((await context.pool.query("SELECT claimed_qty::text, picked_qty::text FROM inventory.availability_claim_resources WHERE claim_id = $1", [fullBindClaimId])).rows[0])
      .toEqual({ claimed_qty: "6", picked_qty: "1" });

    // Part 2: Exact production shape of Order #66505:
    // - Pick bin C-10 (level 10) has 0 free packs.
    // - Order #66505 has 1/6 already picked on 330730 + completed sibling 330731 (2/2 picked),
    //   and 5 remaining packs pointing at a RELEASED donor conversion!
    await context.pool.query(`
      INSERT INTO wms.orders(id, order_number, warehouse_id, warehouse_status, on_hold)
      VALUES (66505, '#66505', 1, 'in_progress', 0);
      INSERT INTO wms.order_items(id, order_id, sku, name, location, product_id, catalog_product_id, inventory_tracking,
        quantity, picked_quantity, fulfilled_quantity, status, on_hold, requires_shipping)
      VALUES (330730, 66505, 'P5', 'Thick sleeves P50', 'PICK', 101, 20, true, 6, 1, 0, 'in_progress', false, 1),
             (330731, 66505, 'P5', 'Completed sibling', 'PICK', 101, 20, true, 2, 2, 0, 'completed', false, 1);
    `);

    const strandedPlan = claimPlanSchema.parse({
      requestKey: "order-66505-rev-4",
      scope: { kind: "warehouse", warehouseId: 1 },
      status: "satisfied",
      lines: [
        { lineKey: "order-item:330730", targetVariantId: 101, requestedQty: "6", plannedQty: "6", shortfallQty: "0" },
        { lineKey: "order-item:330731", targetVariantId: 101, requestedQty: "2", plannedQty: "2", shortfallQty: "0" },
      ],
      resourceClaims: [
        { lineKey: "order-item:330730", consumerOperationKey: null, warehouseId: 1, warehouseLocationId: 100, inventoryLevelId: 10, sourceVariantId: 101, claimedQty: "1" },
      ],
      operations: [],
      pooledOperations: [{
        lineKey: "order-item:330730",
        warehouseId: 1,
        donorClaimId,
        donorOperationKey: donorOpKey,
        operationType: "break_pack",
        authorityId: breakPathId,
        sourceVariantId: 102,
        destinationVariantId: 101,
        committedOutputQty: "5",
        outputLocationId: 100,
      }],
      fulfillmentGroups: [{
        groupKey: "order-66505:warehouse:1",
        warehouseId: 1,
        lineAllocations: [
          { lineKey: "order-item:330730", targetVariantId: 101, plannedQty: "6" },
          { lineKey: "order-item:330731", targetVariantId: 101, plannedQty: "2" },
        ],
      }],
      modelEvidence: [],
      blockers: [],
      snapshotFingerprint: "d".repeat(64),
    });

    let followerClaimId = "";
    await context.transaction(async (client) => {
      // Donor released its case break earlier when picking loose stock.
      await client.query(
        `UPDATE inventory.availability_claim_operations
         SET status = 'released', released_executions = planned_executions - executed_executions
         WHERE claim_id = $1`,
        [donorClaimId],
      );
      followerClaimId = (await client.query(
        `INSERT INTO inventory.availability_claims(
           claim_key, order_id, revision, status, plan_status, scope_kind, scope_warehouse_id,
           activation_run_id, runtime_authority_revision, request_hash, plan_hash,
           snapshot_fingerprint, request_payload, plan_payload, model_evidence, requested_by, reason, reserved_at
         )
         SELECT 'order-66505-rev-4', 66505, 4, 'active', 'satisfied', 'warehouse', 1,
                activation_run_id, revision, $1, $1, $2, $3, $3, '[]', 'picker', 'Partially picked stranded follower', $4
         FROM inventory.availability_runtime_authority
         RETURNING id`,
        [hash(strandedPlan), strandedPlan.snapshotFingerprint, JSON.stringify(strandedPlan), now],
      )).rows[0].id;
      const lineId = (await client.query(
        `INSERT INTO inventory.availability_claim_lines(
           claim_id, line_key, order_item_id, target_variant_id,
           requested_qty, planned_qty, shortfall_qty, picked_target_qty
         ) VALUES ($1, 'order-item:330730', 330730, 101, 6, 6, 0, 1)
         RETURNING id`,
        [followerClaimId],
      )).rows[0].id;
      await client.query(
        `INSERT INTO inventory.availability_claim_lines(
           claim_id, line_key, order_item_id, target_variant_id,
           requested_qty, planned_qty, shortfall_qty, picked_target_qty
         ) VALUES ($1, 'order-item:330731', 330731, 101, 2, 2, 0, 2)`,
        [followerClaimId],
      );
      const resId = (await client.query(
        `INSERT INTO inventory.availability_claim_resources(
           claim_id, claim_line_id, warehouse_id, warehouse_location_id,
           inventory_level_id, source_variant_id, claimed_qty, picked_qty
         ) VALUES ($1, $2, 1, 100, 10, 101, 1, 1)
         RETURNING id`,
        [followerClaimId, lineId],
      )).rows[0].id;
      await client.query(
        `INSERT INTO inventory.availability_claim_lot_allocations(
           claim_id, claim_resource_id, inventory_lot_id, claimed_qty, picked_qty,
           unit_cost_mills, po_unit_cost_mills, packaging_unit_cost_mills, landed_unit_cost_mills
         ) VALUES ($1, $2, 4, 1, 1, 100, 100, 0, 0)`,
        [followerClaimId, resId],
      );
    });

    expect((await context.pool.query("SELECT variant_qty - reserved_qty AS free FROM inventory.inventory_levels WHERE id = 10")).rows[0].free).toBe(0);

    // Scan pack #2 (1 -> 2, strict mode, single barcode scan): promotes case break in-place onto followerClaimId,
    // breaks 1 case (40 packs), picks 1 pack, and keeps the remaining 4 packs reserved on followerClaimId!
    const secondScan = await owner.pickClaimLine(command({
      claimId: followerClaimId,
      orderItemId: 330730,
      quantity: "1",
      locationStrategy: "strict",
      idempotencyKey: "66505-scan-pack-2",
      wmsProgress: {
        expectedStatus: "in_progress",
        expectedPickedQuantity: 1,
        expectedFulfilledQuantity: 0,
        targetStatus: "in_progress",
        targetPickedQuantity: 2,
      },
    }));
    expect(secondScan).toMatchObject({
      outcome: "picked",
      claimId: followerClaimId,
      quantity: "1",
    });

    // 1 free case at CASE (level 20: 3 -> 2 on-hand, 1 still reserved by donorClaimId) was broken into 40 packs!
    expect((await context.pool.query("SELECT variant_qty, reserved_qty FROM inventory.inventory_levels WHERE id = 20")).rows[0])
      .toEqual({ variant_qty: 2, reserved_qty: 1 });
    expect((await context.pool.query("SELECT status FROM inventory.availability_claim_pooled_shares WHERE follower_claim_id = $1", [followerClaimId])).rows[0].status)
      .toBe("promoted");

    // Pick remaining 4 packs (2 -> 6) on the exact same claimId without breaking another case!
    const finishPick = await owner.pickClaimLine(command({
      claimId: followerClaimId,
      orderItemId: 330730,
      quantity: "4",
      locationStrategy: "strict",
      idempotencyKey: "66505-pick-remaining-4",
      wmsProgress: {
        expectedStatus: "in_progress",
        expectedPickedQuantity: 2,
        expectedFulfilledQuantity: 0,
        targetStatus: "completed",
        targetPickedQuantity: 6,
      },
    }));
    expect(finishPick).toMatchObject({
      outcome: "picked",
      claimId: followerClaimId,
      quantity: "4",
    });
    expect((await context.pool.query("SELECT picked_quantity, status FROM wms.order_items WHERE id = 330730")).rows[0])
      .toEqual({ picked_quantity: 6, status: "completed" });
    expect((await context.pool.query("SELECT variant_qty FROM inventory.inventory_levels WHERE id = 20")).rows[0].variant_qty)
      .toBe(2);
  });

  it.each(["donor first", "follower first", "follower uses a prepared claim after donor commits"] as const)(
    "shares one physical case across competing order claims and replays a lost scan without more custody writes (%s)", async launchOrder => {
    await installWarehouseOperationMigration(context.pool);
    await context.pool.query(
      "UPDATE wms.order_items SET unit_price_cents=100,paid_price_cents=100,total_price_cents=200,zone='P' WHERE id=21",
    );
    await context.pool.query(`
      INSERT INTO wms.orders(id,order_number,warehouse_id,warehouse_status,on_hold)
      VALUES (3,'#SHARED-CASE-FOLLOWER',1,'ready',0),(4,'#PROTECTED-CASE',1,'ready',0);
      INSERT INTO wms.order_items(id,order_id,sku,name,location,product_id,catalog_product_id,inventory_tracking,
        quantity,picked_quantity,fulfilled_quantity,status,on_hold,requires_shipping,unit_price_cents,paid_price_cents,total_price_cents,zone)
      VALUES (31,3,'P5','Pooled pack','PICK',101,20,true,3,0,0,'pending',false,1,100,100,300,'P'),
             (41,4,'C200','Protected case','CASE',102,20,true,1,0,0,'pending',false,1,4000,4000,4000,'P');
    `);
    const follower = await owner.claimOrder({ orderId: 3, idempotencyKey: "shared-case-follower", actor: "oms", reason: "Reserve shared output" });
    const protectedCase = await owner.claimOrder({ orderId: 4, idempotencyKey: "protected-case", actor: "oms", reason: "Reserve intact case" });
    if (follower.outcome !== "claimed" || protectedCase.outcome !== "claimed") throw new Error("Both synthetic orders must be claimed");
    expect(follower.plan.pooledOperations).toEqual([
      expect.objectContaining({ donorClaimId, sourceVariantId: 102, destinationVariantId: 101, committedOutputQty: "3" }),
    ]);
    expect(protectedCase.plan.resourceClaims).toEqual([
      expect.objectContaining({ sourceVariantId: 102, claimedQty: "1", consumerOperationKey: null }),
    ]);

    const protectedEvidence = async () => (await context.pool.query(`
      SELECT r.id::text, r.claimed_qty::text, r.picked_qty::text, r.released_qty::text,
             a.inventory_lot_id, a.claimed_qty::text AS lot_claimed, a.picked_qty::text AS lot_picked,
             a.released_qty::text AS lot_released
      FROM inventory.availability_claim_resources r
      JOIN inventory.availability_claim_lot_allocations a ON a.claim_resource_id=r.id
      WHERE r.claim_id=$1 ORDER BY r.id,a.inventory_lot_id
    `, [protectedCase.claimId])).rows;
    const read = async () => ({
      stock: (await context.pool.query("SELECT id,variant_qty,reserved_qty,picked_qty FROM inventory.inventory_levels WHERE id IN (10,20) ORDER BY id")).rows,
      protected: await protectedEvidence(),
      originals: (await context.pool.query("SELECT qty_on_hand,qty_reserved,qty_picked FROM inventory.inventory_lots WHERE id=4")).rows,
      operations: (await context.pool.query("SELECT op.claim_id::text,op.operation_type,op.executed_executions::text FROM inventory.availability_claim_operations op JOIN inventory.availability_claims c ON c.id=op.claim_id WHERE c.order_id IN (2,3) ORDER BY op.id")).rows,
      items: (await context.pool.query("SELECT id,picked_quantity FROM wms.order_items WHERE id IN (21,31,41) ORDER BY id")).rows,
      movements: (await context.pool.query("SELECT l.order_item_id,m.quantity::text AS qty FROM inventory.availability_claim_pick_movements m JOIN inventory.availability_claim_lines l ON l.id=m.claim_line_id WHERE l.order_item_id IN (21,31,41) ORDER BY l.order_item_id,m.id")).rows,
      costs: (await context.pool.query("SELECT order_item_id,qty,total_cost_mills::text FROM oms.order_item_costs WHERE order_item_id IN (21,31,41) ORDER BY order_item_id,id")).rows,
    });
    const before = await read();
    expect(before.stock).toMatchObject([{ id: 10, variant_qty: 20, reserved_qty: 20 }, { id: 20, variant_qty: 3, reserved_qty: 2 }]);
    expect(before.protected).toEqual([expect.objectContaining({ claimed_qty: "1", picked_qty: "0", released_qty: "0" })]);

    const orm = drizzle(context.pool);
    const inputs = [{ id: 21, claimId: donorClaimId }, { id: 31, claimId: follower.claimId }];
    const scans = await Promise.all(inputs.map(async ({ id, claimId }) => {
      const actor = "picker:" + id;
      const key = pickingCommandKey("pick", randomUUID());
      await preparePickingCommand(orm as any, key, { action: "pick", itemId: id, actor,
        params: { pickedQuantity: 1, status: "in_progress" } }, () => now);
      return await freezeCanonicalPickingRequest(orm as any, key, command({ orderItemId: id, claimId, actor, idempotencyKey: key })) as CanonicalAvailabilityClaimPickCommand;
    }));
    // Start two scanner commands for two actual order-bound claims. Do not depend on which transaction wins.
    // Treat the first command's response as lost once both writes have settled.
    const launches = launchOrder === "follower first" ? [1, 0] : [0, 1];
    const staleFollower = launchOrder === "follower uses a prepared claim after donor commits";
    const settled = staleFollower
      ? [...await Promise.allSettled([owner.pickClaimLine(scans[0])]),
        ...await Promise.allSettled([owner.pickClaimLine(scans[1])])]
      : await Promise.allSettled(launches.map(i => owner.pickClaimLine(scans[i])));
    const attempts = launchOrder === "follower first" ? settled.reverse() : settled;
    expect(attempts.filter(attempt => attempt.status === "rejected").length).toBeLessThanOrEqual(1);
    if (staleFollower) expect(attempts[1]).toMatchObject({ status: "rejected",
      reason: { code: "ACTIVE_CLAIM_NOT_FOUND" } });
    for (let i = 0; i < attempts.length; i++) {
      const attempt = attempts[i];
      if (attempt.status !== "rejected") continue;
      expect(attempt.reason).toMatchObject({ code: "ACTIVE_CLAIM_NOT_FOUND" });
      const stale = scans[i];
      expect((await readPickingCommand(orm as any, stale.idempotencyKey))?.physical_receipt).toBeNull();
      const rejectedState = await read();
      expect(rejectedState.items[i].picked_quantity).toBe(0);
      expect(rejectedState.movements.some(m => m.order_item_id === stale.orderItemId)).toBe(false);
      expect(rejectedState.costs.some(c => c.order_item_id === stale.orderItemId)).toBe(false);
      // Exercise the existing audited strict rebind primitive, not a second
      // scan or a new command. The WMS caller must opt into this recovery.
      const active = (await context.pool.query("SELECT id::text FROM inventory.availability_claims WHERE order_id=$1 AND status='active'", [i+2])).rows[0];
      expect(active.id).not.toBe(stale.claimId);
      const next = await freezeCanonicalPickingRequest(orm as any, stale.idempotencyKey,
        { ...stale, claimId: active.id }, { fromClaimId: stale.claimId, toClaimId: active.id, occurredAt: now });
      scans[i] = next as CanonicalAvailabilityClaimPickCommand;
      attempts[i] = { status: "fulfilled", value: await owner.pickClaimLine(scans[i]) };
    }
    expect(attempts).toEqual([2, 3].map((orderId, i) => ({ status: "fulfilled",
      value: expect.objectContaining({ quantity: "1", outcome: "picked", orderId, orderItemId: scans[i].orderItemId }) })));
    // Consuming pooled output can advance a claim revision. Check ownership on
    // the committed claim, not that the obsolete plan id survived the race.
    const committedClaims = attempts.map(attempt => attempt.status === "fulfilled" ? attempt.value.claimId : null);
    expect((await context.pool.query("SELECT id::text,order_id FROM inventory.availability_claims WHERE id=ANY($1::bigint[]) ORDER BY order_id",
      [committedClaims])).rows).toEqual([{ id: committedClaims[0], order_id: 2 }, { id: committedClaims[1], order_id: 3 }]);
    const after = await read();
    expect(after.stock).toMatchObject([{ id: 10, variant_qty: 58, picked_qty: before.stock[0].picked_qty + 2 },
      { id: 20, variant_qty: 2, reserved_qty: 1 }]);
    expect(after.protected).toEqual(before.protected);
    expect(after.originals).toEqual(before.originals);
    expect(after.operations.reduce((sum, op) => sum + Number(op.executed_executions), 0)).toBe(1);
    expect(after.items).toEqual([{ id: 21, picked_quantity: 1 }, { id: 31, picked_quantity: 1 }, { id: 41, picked_quantity: 0 }]);
    expect(after.movements).toEqual([{ order_item_id: 21, qty: "1" }, { order_item_id: 31, qty: "1" }]);
    expect(after.costs).toEqual([{ order_item_id: 21, qty: 1, total_cost_mills: "100" },
      { order_item_id: 31, qty: 1, total_cost_mills: "100" }]);

    const receipts = await Promise.all(scans.map(scan => readPickingCommand(orm as any, scan.idempotencyKey)));
    expect(receipts.map(receipt => receipt?.physical_receipt?.canonicalResult)).toEqual([
      expect.objectContaining({ orderId: 2, orderItemId: 21, quantity: "1" }),
      expect.objectContaining({ orderId: 3, orderItemId: 31, quantity: "1" }),
    ]);
    const discarded = launches[0];
    await expect(owner.pickClaimLine(scans[discarded])).resolves.toMatchObject({ idempotentReplay: true, quantity: "1" });
    expect(await read()).toEqual(after);
    expect(await readPickingCommand(orm as any, scans[discarded].idempotencyKey)).toEqual(receipts[discarded]);
  });

  it("transitively cascades pooled follower replanning when a superseded follower is itself a donor on another line (#66614) and heals stranded claims via repairStrandedPooledClaims", async () => {
    // Order B (id=66500): pools onto Order A (id=2, donorClaimId) for P5 (variant 101) AND breaks a case of C400 -> P10 (variant 105 -> 104).
    // Order C (id=66614): pools onto Order B for P10 (variant 104).
    await context.pool.query(`
      INSERT INTO wms.orders(id, order_number, warehouse_id, warehouse_status, on_hold)
      VALUES (66500, '#66500', 1, 'ready', 0), (66614, '#66614', 1, 'ready', 0);
      INSERT INTO wms.order_items(id, order_id, sku, name, location, product_id, catalog_product_id, inventory_tracking,
        quantity, picked_quantity, fulfilled_quantity, status, on_hold, requires_shipping)
      VALUES (665001, 66500, 'P5', 'P5 pack', 'PICK', 101, 20, true, 3, 0, 0, 'pending', false, 1),
             (665002, 66500, 'P10', 'P10 pack', 'PICK', 104, 20, true, 4, 0, 0, 'pending', false, 1),
             (666141, 66614, 'P10', 'P10 follower', 'PICK', 104, 20, true, 5, 0, 0, 'pending', false, 1);
    `);

    const claimB = await owner.claimOrder({
      orderId: 66500,
      idempotencyKey: "claim-order-B",
      actor: "oms",
      reason: "Initial claim B",
    });
    expect(claimB.outcome).toBe("claimed");
    if (claimB.outcome !== "claimed") throw new Error("expected claimed");

    const claimC = await owner.claimOrder({
      orderId: 66614,
      idempotencyKey: "claim-order-C",
      actor: "oms",
      reason: "Initial claim C",
    });
    expect(claimC.outcome).toBe("claimed");
    if (claimC.outcome !== "claimed") throw new Error("expected claimed");

    // Verify Order C pooled onto Order B's initial claimId!
    expect(claimC.plan.pooledOperations?.[0]?.donorClaimId).toBe(claimB.claimId);

    // Cancel Order A (id=2) and release its claim -> supersedes Order B AND transitively cascades to Order C!
    await context.pool.query(`UPDATE wms.orders SET warehouse_status = 'cancelled' WHERE id = 2`);
    await owner.releaseOrderClaim({
      orderId: 2,
      expectedClaimId: donorClaimId,
      disposition: "cancel",
      idempotencyKey: "cancel-donor-A",
      actor: "oms",
      reason: "Donor A cancelled",
    });

    const activeB = (await context.pool.query(
      `SELECT id::text, plan_payload FROM inventory.availability_claims WHERE order_id = 66500 AND status = 'active'`,
    )).rows[0];
    const activeC = (await context.pool.query(
      `SELECT id::text, plan_payload FROM inventory.availability_claims WHERE order_id = 66614 AND status = 'active'`,
    )).rows[0];
    expect(activeB.id).not.toBe(claimB.claimId);
    expect(activeC.id).not.toBe(claimC.claimId);
    // Order C now points to Order B's NEW active claim, never stranded on superseded claimB!
    expect(activeC.plan_payload.pooledOperations[0].donorClaimId).toBe(activeB.id);

    // Also verify repairStrandedPooledClaims heals historical stranded claims (#66614) if pointing at superseded claimB.claimId!
    const oldDonorOpKey = claimC.plan.pooledOperations?.[0]?.donorOperationKey!;
    const brokenPlanC = structuredClone(activeC.plan_payload);
    brokenPlanC.pooledOperations[0].donorClaimId = claimB.claimId;
    brokenPlanC.pooledOperations[0].donorOperationKey = oldDonorOpKey;
    await context.pool.query(
      `UPDATE inventory.availability_claims SET plan_payload = $2::jsonb, plan_hash = $3 WHERE id = $1`,
      [activeC.id, JSON.stringify(brokenPlanC), hash(brokenPlanC)],
    );
    await context.pool.query(
      `UPDATE inventory.availability_claim_pooled_shares SET donor_claim_id = $2, donor_operation_key = $3 WHERE follower_claim_id = $1`,
      [activeC.id, claimB.claimId, oldDonorOpKey],
    );

    const repairResult = await owner.repairStrandedPooledClaims({
      actor: "sweeper",
      reason: "Repair historical stranded pooled claims",
    });
    expect(repairResult.repaired).toEqual([
      expect.objectContaining({
        orderId: 66614,
        previousClaimId: activeC.id,
        strategy: "whole_claim_replan",
      }),
    ]);
    const healedC = (await context.pool.query(
      `SELECT id::text, plan_payload FROM inventory.availability_claims WHERE order_id = 66614 AND status = 'active'`,
    )).rows[0];
    expect(healedC.plan_payload.pooledOperations[0].donorClaimId).toBe(activeB.id);
  });
});
