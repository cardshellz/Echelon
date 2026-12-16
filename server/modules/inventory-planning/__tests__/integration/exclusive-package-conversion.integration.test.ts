import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createInventoryCutoverTestDatabase, type InventoryCutoverTestDatabase } from "../../../inventory/__tests__/fixtures/inventory-cutover-database";
import { countIncompatibleOpenConversionWork } from "../../infrastructure/inventory-product-definition.repository";

vi.mock("../../../../db", () => ({ pool: {} }));
const url = process.env.ECHELON_TEST_DATABASE_URL;
const disposable = process.env.ECHELON_TEST_DATABASE_DISPOSABLE === "true";

(url && disposable ? describe : describe.skip)("exclusive package output database guards", () => {
  let db: InventoryCutoverTestDatabase;
  beforeAll(async () => {
    db = await createInventoryCutoverTestDatabase(url, disposable, `
      CREATE SCHEMA catalog; CREATE SCHEMA inventory;
      CREATE TABLE catalog.product_variants(id int PRIMARY KEY,product_id int,is_active boolean);
      CREATE TABLE inventory.transformation_model_versions(id int PRIMARY KEY,product_id int,lifecycle_status text,inventory_behavior text);
      CREATE TABLE inventory.transformation_model_paths(
        id int PRIMARY KEY,model_id int,source_variant_id int,destination_variant_id int,authority_state text,
        operation_type text DEFAULT 'break_pack',validation_state text DEFAULT 'valid',input_qty int DEFAULT 1,
        output_qty int DEFAULT 50,source_units_per_variant int DEFAULT 5000,destination_units_per_variant int DEFAULT 100);
      CREATE TABLE inventory.availability_claims(id bigint PRIMARY KEY,status text);
      CREATE TABLE inventory.availability_claim_operations(claim_id bigint,authority_id int,operation_type text,
        status text,planned_executions bigint,executed_executions bigint,released_executions bigint);
      INSERT INTO catalog.product_variants VALUES(50,21,true),(100,21,true),(2500,21,true),(5000,21,true);
    `);
    await db.pool.query(readFileSync("migrations/900000085000022210001_exclusive_package_conversion_outputs.sql", "utf8"));
  });
  afterAll(async () => { await db?.close(); });

  it("rejects an indirect route at commit, and protects an approved limit against overwrite", async () => {
    const limits = JSON.stringify([{ sourceVariantId:5000, destinationVariantId:100 }]);
    await db.pool.query("INSERT INTO inventory.transformation_model_versions VALUES(1,21,'draft','package_hierarchy',$1)", [limits]);
    await db.pool.query(`INSERT INTO inventory.transformation_model_paths(id,model_id,source_variant_id,destination_variant_id,authority_state)
      VALUES(1,1,5000,100,'allowed'),(2,1,100,50,'allowed')`);
    await expect(db.pool.query("UPDATE inventory.transformation_model_versions SET lifecycle_status='sealed' WHERE id=1"))
      .rejects.toThrow(/violate an exclusive package output/);
    expect((await db.pool.query("SELECT lifecycle_status FROM inventory.transformation_model_versions WHERE id=1")).rows)
      .toEqual([{ lifecycle_status:"draft" }]);
    await db.pool.query("UPDATE inventory.transformation_model_paths SET authority_state='blocked' WHERE id=2");
    await db.pool.query("UPDATE inventory.transformation_model_versions SET lifecycle_status='sealed' WHERE id=1");
    await expect(db.pool.query("UPDATE inventory.transformation_model_versions SET exclusive_package_outputs='[]' WHERE id=1"))
      .rejects.toThrow(/require a new model version/);
  });

  it("counts only open work when its approved quantity or direction would change", async () => {
    await db.pool.query(`INSERT INTO inventory.transformation_model_versions VALUES(10,21,'sealed','package_hierarchy',NULL),
      (11,21,'draft','package_hierarchy',NULL);
      INSERT INTO inventory.transformation_model_paths(id,model_id,source_variant_id,destination_variant_id,authority_state)
      VALUES(10,10,5000,100,'allowed'),(11,11,5000,100,'allowed');
      INSERT INTO inventory.availability_claims VALUES(10,'active'),(11,'released');
      INSERT INTO inventory.availability_claim_operations VALUES
      (10,10,'break_pack','pending',1,0,0),
      (10,10,'break_pack','completed',1,1,0),
      (10,10,'break_pack','failed',1,0,1),
      (11,10,'break_pack','pending',1,0,0)`);
    const client = await db.pool.connect();
    try {
      expect(await countIncompatibleOpenConversionWork(client,21,11)).toBe(0);
      await client.query("UPDATE inventory.transformation_model_paths SET output_qty=51 WHERE id=11");
      expect(await countIncompatibleOpenConversionWork(client,21,11)).toBe(1);
      await client.query("UPDATE inventory.transformation_model_paths SET output_qty=50,authority_state='blocked' WHERE id=11");
      expect(await countIncompatibleOpenConversionWork(client,21,11)).toBe(1);
    } finally { client.release(); }
  });
});
