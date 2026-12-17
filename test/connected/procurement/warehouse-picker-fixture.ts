import { installWarehouseOperationMigration } from "../../../server/modules/orders/__tests__/fixtures/install-warehouse-operation-migration";
import { fixtureTable } from "../../../server/modules/procurement/__tests__/integration/shipment-line-fixture";
import { readFileSync } from "node:fs";
import type { Pool } from "pg";
import { createHash } from "node:crypto";
import { getTableConfig } from "drizzle-orm/pg-core";
import { claimPlanSchema } from "@shared/types/inventory-availability-planner";
import { canonicalJson } from "@shared/utils/canonical-json";
import * as schema from "../../../shared/schema";

export async function seedConnectedPicker(pool: Pool, short = false) {
  await installWarehouseOperationMigration(pool, [schema.warehouseLocations, schema.inventoryLevels,
    schema.replenRules, schema.replenTierDefaults]);
  for (const t of [schema.outboundShipments, schema.outboundShipmentItems,
      schema.productAssets, schema.locationReplenConfig]) {
    const c = getTableConfig(t);
    if (!(await pool.query("select to_regclass($1) as t", [c.schema+"."+c.name])).rows[0].t)
      await pool.query(fixtureTable(t));
  }
  await pool.query(readFileSync("migrations/0703_corrective_picking.sql","utf8"));
  await pool.query(readFileSync("migrations/900000091000022290001_online_picker_assignment_fence.sql","utf8"));
  await pool.query("DROP TABLE inventory.availability_claim_dispatch_movements; DROP TABLE inventory.availability_claim_dispatch_receipts");
  await pool.query(readFileSync("migrations/0662_inventory_availability_claim_dispatch.sql","utf8"));
  for (const table of ["availability_claim_dispatch_movements","availability_claim_dispatch_receipts"]) {
    await pool.query("CREATE TRIGGER aa_cutover_writer_admission BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON inventory."+table+" FOR EACH STATEMENT EXECUTE FUNCTION inventory.pin_cutover_writer_admission()");
  }
  // This fixture exercises the real local invalidation function for an unenrolled
  // product. External publication, workers, and provider credentials stay out.
  await pool.query("CREATE SCHEMA IF NOT EXISTS dropship; CREATE TABLE IF NOT EXISTS dropship.dropship_catalog_rules(starts_at timestamptz, ends_at timestamptz, is_active boolean)");
  const publicationSql = readFileSync("migrations/0743_publication_selection_work.sql", "utf8");
  const publicationEnd = publicationSql.indexOf("CREATE FUNCTION inventory.gate_publication_selection_change()");
  if (publicationEnd < 0) throw new Error("Unexpected selection migration boundary");
  await pool.query(publicationSql.slice(0, publicationEnd));
  await pool.query("UPDATE wms.orders SET order_number='#CONNECTED-PICK', customer_name='Synthetic Customer', warehouse_status='in_progress' WHERE id=1");
  await pool.query("UPDATE wms.order_items SET name='Synthetic pack of five', catalog_product_id=20, inventory_tracking=true, barcode='901234567891', unit_price_cents=299, paid_price_cents=299, total_price_cents=1794, zone='main', status='in_progress' WHERE id=11");
  const orderId = short ? 2 : 1;
  const itemId = short ? 12 : 11;
  const lineKey = "order-item:" + itemId;
  if (short) {
    for (const migration of ["0655_warehouse_work_configuration.sql", "0656_warehouse_assembly_work.sql"]) {
      await pool.query(readFileSync("migrations/" + migration, "utf8"));
    }
    // The ordinary picker fixture reads an existing claim only. The short
    // fixture also runs the planner, so it needs its reviewed active heads.
    await pool.query(`UPDATE inventory.transformation_model_versions
      SET inventory_behavior='physical_only' WHERE product_id=20 AND version=1;
      UPDATE inventory.transformation_model_versions SET lifecycle_status='sealed', sealed_by='operator', sealed_at=now()
      WHERE product_id=20 AND version=1;
      UPDATE inventory.transformation_model_heads SET active_model_id=draft_model_id,draft_model_id=NULL,revision=revision+1
      WHERE product_id=20;
      UPDATE inventory.promise_safety_policy_versions SET lifecycle_status='sealed',sealed_by='operator',sealed_at=now()
      WHERE scope_key='business' AND version=1;
      UPDATE inventory.promise_safety_policy_heads SET active_policy_id=draft_policy_id,draft_policy_id=NULL,revision=revision+1
      WHERE scope_key='business';`);
    // Keep the opening order and its original custody intact. The short
    // order is independent, with stocked pick-face units available to it.
    await pool.query(`INSERT INTO wms.orders(id,order_number,customer_name,warehouse_id,warehouse_status,on_hold)
      VALUES(2,'#CONNECTED-SHORT','Synthetic Short Customer',1,'ready',0);
      INSERT INTO wms.order_items(id,order_id,sku,name,location,product_id,catalog_product_id,inventory_tracking,
        barcode,quantity,picked_quantity,fulfilled_quantity,status,on_hold,requires_shipping,unit_price_cents,paid_price_cents,total_price_cents,zone)
      VALUES(12,2,'P5','Synthetic short pack','PICK',101,20,true,'901234567891',6,0,0,'pending',false,1,299,299,1794,'main');`);
  }
  const plan = claimPlanSchema.parse({
    requestKey: short ? "connected-short-pick" : "connected-stocked-pick", scope: {kind:"warehouse", warehouseId:1}, status:short ? "partial" : "satisfied",
    lines:[{lineKey, targetVariantId:101, requestedQty:short ? "6" : "5",plannedQty:short ? "0" : "5",shortfallQty:short ? "6" : "0"}],
    resourceClaims:short ? [] : [{lineKey,consumerOperationKey:null,warehouseId:1,warehouseLocationId:100,
      inventoryLevelId:10,sourceVariantId:101,claimedQty:"5"}],
    operations:[], fulfillmentGroups:short ? [] : [{groupKey:"connected-stocked-pick:warehouse:1",warehouseId:1,
      lineAllocations:[{lineKey,targetVariantId:101,plannedQty:"5"}]}],
    modelEvidence:[],blockers:[],snapshotFingerprint:"a".repeat(64),
  });
  // Reattach the opening fixture's reserved and picked units to the synthetic pick line.
  // It already owns two picked units and a cost row; neither is reseeded.
  await pool.query(`
    WITH claim AS (
      INSERT INTO inventory.availability_claims(claim_key,order_id,revision,status,plan_status,scope_kind,scope_warehouse_id,
        activation_run_id,runtime_authority_revision,request_hash,plan_hash,snapshot_fingerprint,request_payload,plan_payload,model_evidence,requested_by,reason,reserved_at)
      SELECT $7,$5,1,'active',$3,'warehouse',1,activation_run_id,revision,
        $2,$2,repeat('a',64),$1,$1,'[]','connected-picker','Synthetic opening fixture',now()
      FROM inventory.availability_runtime_authority WHERE singleton_key RETURNING id
    ), line AS (
      INSERT INTO inventory.availability_claim_lines(claim_id,line_key,order_item_id,target_variant_id,requested_qty,planned_qty,shortfall_qty,picked_target_qty)
      SELECT id,'order-item:' || $6::int,$6,101,CASE WHEN $4 THEN 6 ELSE 5 END,CASE WHEN $4 THEN 0 ELSE 5 END,CASE WHEN $4 THEN 6 ELSE 0 END,CASE WHEN $4 THEN 0 ELSE 2 END FROM claim RETURNING id,claim_id
    ), resource AS (
      INSERT INTO inventory.availability_claim_resources(claim_id,claim_line_id,consumer_operation_key,warehouse_id,warehouse_location_id,inventory_level_id,source_variant_id,claimed_qty,picked_qty)
      SELECT claim_id,id,NULL,1,100,10,101,5,2 FROM line WHERE NOT $4 RETURNING id,claim_id
    )
    INSERT INTO inventory.availability_claim_lot_allocations(claim_id,claim_resource_id,inventory_lot_id,claimed_qty,picked_qty,unit_cost_mills,po_unit_cost_mills,packaging_unit_cost_mills,landed_unit_cost_mills)
    SELECT resource.claim_id,resource.id,lot.id,5,2,lot.total_unit_cost_mills,lot.po_unit_cost_mills,lot.packaging_cost_mills,lot.landed_cost_mills
    FROM resource CROSS JOIN inventory.inventory_lots lot WHERE lot.id=4
  `, [JSON.stringify(plan), createHash("sha256").update(canonicalJson(plan)).digest("hex"), plan.status, short, orderId, itemId, plan.requestKey]);
  await pool.query("UPDATE warehouse.warehouse_locations SET is_active=1,is_pickable=1 WHERE id=100");

  await pool.query("UPDATE catalog.product_variants SET barcode='901234567891' WHERE id=101");
  await pool.query("INSERT INTO identity.auth_permissions(id,resource,action,category) VALUES (101,'picking','view','picking'),(102,'orders','claim','orders'),(103,'orders','pick','orders'),(104,'picking','perform','picking'),(105,'orders','edit','orders'); INSERT INTO identity.auth_role_permissions(role_id,permission_id) VALUES (4,101),(4,102),(4,103),(4,104),(4,105)");
}

export async function readConnectedPicker(pool: Pool, short = false) {
  return (await pool.query(`SELECT
    (SELECT authority FROM inventory.availability_runtime_authority) AS authority,
    (SELECT array_agg(id ORDER BY id) FROM inventory.availability_claims WHERE order_id=$1) AS claims,
    (SELECT picked_quantity FROM wms.order_items WHERE id=$2) AS picked,
    (SELECT qty_on_hand FROM inventory.inventory_lots WHERE id=4) AS onhand,
    (SELECT qty_reserved FROM inventory.inventory_lots WHERE id=4) AS reserved,
    (SELECT count(*)::int FROM inventory.availability_claim_pick_movements) AS movements,
    (SELECT count(*)::int FROM oms.order_item_costs WHERE order_item_id=$2) AS costs,
    (SELECT count(*)::int FROM wms.picking_commands WHERE order_item_id=$2 AND physical_receipt IS NOT NULL) AS receipts,
    (SELECT count(*)::int FROM wms.picking_commands WHERE order_item_id=$2 AND jsonb_typeof(physical_receipt->'canonicalRequest')='object') AS "canonicalReceipts"`, [short ? 2 : 1, short ? 12 : 11])).rows[0];
}

export type PickerClaimRace = "same-work" | "changed-demand" | "changed-after-rebind" | "released-then-reclaimed";

// Test-only fixture successor: no physical stock is moved. The scanner and
// transactional pick owner remain real. This stages the same reservation custody
// under a new claim id immediately after WMS has durably frozen the scan.
export async function replaceConnectedPickerClaim(pool: Pool, claimId: string, scenario: PickerClaimRace) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const seed = (await client.query(
      "SELECT id, plan_payload FROM inventory.availability_claims WHERE id=$1 AND order_id=1 AND status='active' FOR UPDATE",
      [claimId],
    )).rows[0];
    if (!seed) throw new Error("Expected the synthetic picker's active predecessor");
    const newPlan = claimPlanSchema.parse({
      ...seed.plan_payload,
      requestKey: "connected-stocked-pick-successor",
      lines: seed.plan_payload.lines.map((line: { requestedQty: string; plannedQty: string; shortfallQty: string }) =>
        scenario === "changed-demand" ? { ...line, requestedQty: "6", plannedQty: "5", shortfallQty: "1" } : line),
      status: scenario === "changed-demand" ? "partial" : "satisfied",
    });
    const plan = JSON.stringify(newPlan);
    const hash = createHash("sha256").update(canonicalJson(newPlan)).digest("hex");
    // New rows carry the original fixture's already-picked custody. No active
    // reader sees the predecessor and successor as owners simultaneously.
    const replaces = scenario !== "released-then-reclaimed";
    await client.query(replaces
      ? "UPDATE inventory.availability_claims SET status='superseded', superseded_at=now() WHERE id=$1"
      : "UPDATE inventory.availability_claims SET status='released', released_at=now() WHERE id=$1", [claimId]);
    const successor = (await client.query(`
      INSERT INTO inventory.availability_claims(claim_key,order_id,revision,status,plan_status,scope_kind,scope_warehouse_id,
        activation_run_id,runtime_authority_revision,request_hash,plan_hash,snapshot_fingerprint,request_payload,plan_payload,model_evidence,requested_by,reason,reserved_at,supersedes_claim_id)
      SELECT $2,order_id,revision+1,'active',$3,scope_kind,scope_warehouse_id,activation_run_id,runtime_authority_revision,
        $4,$4,snapshot_fingerprint,$5,$5,model_evidence,'connected-picker','Synthetic concurrent successor',now(),$6
      FROM inventory.availability_claims WHERE id=$1 RETURNING id::text
    `, [claimId, newPlan.requestKey, newPlan.status, hash, plan, replaces ? claimId : null])).rows[0].id as string;
    const line = (await client.query(`
      INSERT INTO inventory.availability_claim_lines(claim_id,line_key,order_item_id,target_variant_id,requested_qty,planned_qty,shortfall_qty,picked_target_qty)
      SELECT $2,line_key,order_item_id,target_variant_id,$3,planned_qty,$4,picked_target_qty
      FROM inventory.availability_claim_lines WHERE claim_id=$1 AND order_item_id=11 RETURNING id::text
    `, [claimId, successor, newPlan.lines[0].requestedQty, newPlan.lines[0].shortfallQty])).rows[0].id;
    const resource = (await client.query(`
      INSERT INTO inventory.availability_claim_resources(claim_id,claim_line_id,consumer_operation_key,warehouse_id,warehouse_location_id,
        inventory_level_id,source_variant_id,claimed_qty,picked_qty)
      SELECT $2,$3,NULL,warehouse_id,warehouse_location_id,inventory_level_id,source_variant_id,claimed_qty,picked_qty
      FROM inventory.availability_claim_resources WHERE claim_id=$1 RETURNING id::text
    `, [claimId, successor, line])).rows[0].id;
    await client.query(`
      INSERT INTO inventory.availability_claim_lot_allocations(claim_id,claim_resource_id,inventory_lot_id,claimed_qty,picked_qty,
        unit_cost_mills,po_unit_cost_mills,packaging_unit_cost_mills,landed_unit_cost_mills)
      SELECT $2,$3,inventory_lot_id,claimed_qty,picked_qty,unit_cost_mills,po_unit_cost_mills,packaging_unit_cost_mills,landed_unit_cost_mills
      FROM inventory.availability_claim_lot_allocations WHERE claim_id=$1
    `, [claimId, successor, resource]);
    await client.query("COMMIT");
    return successor;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally { client.release(); }
}

export async function readConnectedPickerCommand(pool: Pool) {
  return (await pool.query(`SELECT command_key, request_payload, canonical_request, physical_receipt, assignment_revision::text
    FROM wms.picking_commands WHERE order_item_id=11 ORDER BY created_at DESC LIMIT 1`)).rows[0] ?? null;
}
