import * as databaseSchema from "@shared/schema";
import { PostgresInventoryQuantityLedger } from "../../../inventory/infrastructure/quantity-ledger.repository";
import { drizzle } from "drizzle-orm/node-postgres";
import { InventoryAvailabilityMasterDataService } from "../../application/inventory-availability-master-data.service";
import { PostgresTransformationExecutionAuthorityRepository } from "../../infrastructure/transformation-execution-authority.repository";
import { syncProductPackagingTransformationModel } from "../../infrastructure/catalog-packaging-model-sync.repository";
import type { PoolClient } from "pg";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createInventoryCutoverTestDatabase, type InventoryCutoverTestDatabase } from "../../../inventory/__tests__/fixtures/inventory-cutover-database";
import { cutoverCompositionBaseSql, cutoverCompositionSeedSql, cutoverCompositionChannelSeedSql, cutoverCompositionChannelSeed, cutoverCompositionObserveOnlySeedSql, installCutoverCompositionMigrations, seedCompositionReviewedDryRun } from "../fixtures/inventory-cutover-composition-database.fixture";
import { installLotCostAdmissionFixture } from "../../../inventory/__tests__/fixtures/lot-cost-admission.fixture";
import { PostgresInventoryCutoverReconstructionRepository } from "../../infrastructure/inventory-cutover-reconstruction.repository";
import { captureProposedClaimSupplySnapshotInsideTransaction } from "../../infrastructure/inventory-availability-shadow.repository";
import { planFreshCutoverClaims } from "../../domain/inventory-cutover-reconstruction-planning";
import { installCutoverAdmissionFixturePrerequisites } from "../fixtures/inventory-cutover-admission.fixture";
import { InventoryAvailabilityActivationService } from "../../application/inventory-availability-activation.service";
import { PostgresInventoryAvailabilityActivationRepository } from "../../infrastructure/inventory-availability-activation.repository";
import { PostgresInventoryCutoverCommitRepository } from "../../infrastructure/inventory-cutover-commit.repository";
import { InventoryCutoverCommitService } from "../../application/inventory-cutover-commit.service";
import type { InventoryActivationDryRun, InventoryActivationCommandResult } from "@shared/types/inventory-availability-phase4";
import { acquireInventoryCutoverFenceInsideTransaction } from "../../infrastructure/inventory-cutover-admission-fence.repository";
import { promoteInventoryCutoverDefinitionsInsideTransaction } from "../../infrastructure/inventory-cutover-definitions.repository";
import { buildInventoryCutoverManifest } from "../../domain/inventory-cutover-manifest";
import { selectedSnapshots } from "../../infrastructure/inventory-availability-activation.repository";
import { PostgresInventoryPublicationOutboxRepository } from "../../infrastructure/inventory-publication-outbox.repository";
import { InventoryPublicationOutboxService } from "../../application/inventory-publication-outbox.service";
import { InventoryPublicationTransportRegistry, type AbsoluteInventoryPublicationRequest } from "../../application/inventory-publication-transport";
import { PostgresQuantityPublicationAdmission, quantityPublicationScopeLockKey } from "../../infrastructure/quantity-publication-admission.repository";
import { QuantityPublicationReconciliationService } from "../../application/quantity-publication-reconciliation.service";
import { PostgresQuantityPublicationReconciliationRepository } from "../../infrastructure/quantity-publication-reconciliation.repository";
import type { PublicationReconciliationRequest } from "@shared/types/inventory-publication-reconciliation";
import { InventoryCutoverCompletionService } from "../../application/inventory-cutover-completion.service";
import { PostgresInventoryCutoverCompletionRepository } from "../../infrastructure/inventory-cutover-completion.repository";
import { PostgresInventoryAvailabilityClaimRepository } from "../../infrastructure/inventory-availability-claim.repository";
import { PostgresCanonicalClaimInventoryRepository } from "../../../inventory/infrastructure/canonical-claim-inventory.repository";
import { createAuthorityAwareInventoryPublicationService } from "../../infrastructure/inventory-availability-runtime-publication.repository";
import { installQuantityCutoverFixture, saveCompositionQuantityOpening } from "../fixtures/inventory-quantity-cutover.fixture";
import { ProductDefinitionService } from "../../application/inventory-product-definition.service";
import { PostgresProductDefinitionStore } from "../../infrastructure/inventory-product-definition.repository";
import { SafetyDefinitionService } from "../../application/inventory-safety-definition.service";
import { PostgresSafetyDefinitionStore } from "../../infrastructure/inventory-safety-definition.repository";
import { PostgresInventoryAvailabilityMasterDataStore } from "../../infrastructure/inventory-availability-master-data.repository";
import { PostgresInventoryPromiseSafetyAdminStore } from "../../infrastructure/inventory-promise-safety-admin.repository";
import { ChannelDefinitionService } from "../../application/inventory-channel-definition.service";
import { PostgresChannelDefinitionStore } from "../../infrastructure/inventory-channel-definition.repository";
import { ChannelRuleService } from "../../application/inventory-channel-rule.service";
import { PostgresChannelRuleStore } from "../../infrastructure/inventory-channel-rule.repository";
import { PostgresInventoryChannelExposureAdminStore } from "../../infrastructure/inventory-channel-exposure-admin.repository";
import { activateReviewedWarehouseSourcesInsideTransaction } from "../../../warehouse/infrastructure/warehouse-source-activation.repository";
import { readInventoryProductBalances } from "../../infrastructure/inventory-product-balances.reader";
import { installStockSelectionFixture } from "../fixtures/stock-selection.fixture";

// Only the application's process-global connection is disabled. Every owner under
// test receives the uniquely created disposable pool/client; no owner is mocked.
vi.mock("../../../../db", () => ({ pool: {} }));
const databaseUrl = process.env.ECHELON_TEST_DATABASE_URL;
const disposable = process.env.ECHELON_TEST_DATABASE_DISPOSABLE === "true";
const dbDescribe = databaseUrl && disposable ? describe : describe.skip;

async function selectCompositionListing(database: InventoryCutoverTestDatabase) {
  await installStockSelectionFixture(database.pool);
  await database.pool.query(`INSERT INTO channels.channel_feeds
    (channel_id,product_variant_id,channel_variant_id,channel_inventory_item_id,channel_sku)
    VALUES(36,101,'test-variant','test-item','P5')`);
}

async function seedSeparateExternalDestination(database: InventoryCutoverTestDatabase) {
  // A channel-only feed identifies one connection. The separate external account
  // must not make the selected Shopify account's saved identity ambiguous.
  await database.pool.query("INSERT INTO channels.channels(id,name,provider) VALUES(37,'External Shopify','shopify')");
  await database.pool.query(cutoverCompositionObserveOnlySeedSql.replaceAll("36", "37"));
}

async function proveRoutineDefinitionApply(database: InventoryCutoverTestDatabase) {
  await database.pool.query(readFileSync(resolve(process.cwd(), "migrations/0680_inventory_product_definition_applications.sql"), "utf8"));
  const stockBefore = (await database.pool.query("SELECT * FROM inventory.inventory_levels ORDER BY id")).rows;
  const claimsBefore = (await database.pool.query("SELECT * FROM inventory.availability_claims ORDER BY id")).rows;
  const authorityBefore = (await database.pool.query("SELECT * FROM inventory.availability_runtime_authority")).rows;
  const model = (await database.pool.query<{ id: number }>(`INSERT INTO inventory.transformation_model_versions
    (product_id,version,build_to_promise_enabled,definition_hash,validation_state,validation_errors,change_reason,idempotency_key,request_hash,created_by,supersedes_model_id)
    VALUES(20,2,false,repeat('e',64),'valid','[]','Routine test draft','routine-draft',repeat('e',64),'operator',
      (SELECT active_model_id FROM inventory.transformation_model_heads WHERE product_id=20)) RETURNING id`)).rows[0];
  // An additional package's explicit blocked direction has no ATP effect, but
  // its lifecycle must still be checked before the saved draft can be applied.
  const archivedPackageId = (await database.pool.query<{ id: number }>(
    "INSERT INTO catalog.product_variants(id,product_id,sku,units_per_variant) SELECT COALESCE(max(id),0)+1,20,'ARCHIVE-TEST',1 FROM catalog.product_variants RETURNING id",
  )).rows[0].id;
  await database.pool.query(`INSERT INTO inventory.transformation_model_paths
    (model_id,source_variant_id,destination_variant_id,input_qty,output_qty,source_units_per_variant,destination_units_per_variant,operation_type,authority_state,validation_state,validation_errors)
    VALUES($1,$2,101,5,1,1,5,'assemble_pack','blocked','valid','[]')`, [model.id, archivedPackageId]);
  await database.pool.query("UPDATE inventory.transformation_model_versions SET validation_state='valid',validation_errors='[]' WHERE id=$1", [model.id]);
  await database.pool.query("UPDATE inventory.transformation_model_heads SET draft_model_id=$1,revision=revision+1 WHERE product_id=20", [model.id]);
  const head = (await database.pool.query<{ revision: string; active_model_id: number }>("SELECT revision::text,active_model_id FROM inventory.transformation_model_heads WHERE product_id=20")).rows[0];
  const service = new ProductDefinitionService(new PostgresProductDefinitionStore(database.pool));
  const selection = { productId: 20, draftModelId: model.id, expectedHeadRevision: head.revision, expectedDefinitionHash: "e".repeat(64) };
  const review = await service.review(selection);
  expect(review).toMatchObject({ ready: true, blockers: [], affectedProductIds: [20] });
  expect((await service.review(selection)).reviewHash).toBe(review.reviewHash);
  expect((await database.pool.query("SELECT active_model_id FROM inventory.transformation_model_heads WHERE product_id=20")).rows[0].active_model_id).toBe(head.active_model_id);
  const command = { ...selection, expectedReviewHash: review.reviewHash, idempotencyKey: "routine-apply" };
  await expect(service.apply({ ...command, expectedReviewHash: "0".repeat(64) }, "operator"))
    .rejects.toMatchObject({ code: "DEFINITION_REVIEW_STALE" });
  await database.pool.query("UPDATE catalog.product_variants SET is_active=false WHERE id=$1", [archivedPackageId]);
  const archivedReview = await service.review(selection);
  expect(archivedReview.ready).toBe(false);
  expect(archivedReview.blockers).toContain(`Variant #${archivedPackageId} was archived after this draft was saved. Edit and save the draft to exclude its rules before applying.`);
  await expect(service.apply(command, "operator")).rejects.toMatchObject({ code: "DEFINITION_REVIEW_STALE" });
  await expect(service.apply({ ...command, expectedReviewHash: archivedReview.reviewHash }, "operator"))
    .rejects.toMatchObject({ code: "DEFINITION_REVIEW_BLOCKED" });
  expect((await database.pool.query("SELECT active_model_id FROM inventory.transformation_model_heads WHERE product_id=20")).rows[0].active_model_id).toBe(head.active_model_id);
  expect((await database.pool.query("SELECT count(*)::int AS count FROM inventory.product_definition_applications")).rows[0].count).toBe(0);
  await database.pool.query("UPDATE catalog.product_variants SET is_active=true WHERE id=$1", [archivedPackageId]);
  const outboxBefore = (await database.pool.query("SELECT * FROM inventory.inventory_publication_outbox ORDER BY id")).rows;
  await database.pool.query(`CREATE FUNCTION inventory.test_definition_receipt_failure() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'synthetic definition receipt failure'; END $$;
    CREATE TRIGGER test_definition_receipt_failure BEFORE INSERT ON inventory.product_definition_applications
    FOR EACH ROW EXECUTE FUNCTION inventory.test_definition_receipt_failure()`);
  try { await expect(service.apply(command, "operator")).rejects.toThrow("synthetic definition receipt failure"); }
  finally { await database.pool.query("DROP TRIGGER test_definition_receipt_failure ON inventory.product_definition_applications; DROP FUNCTION inventory.test_definition_receipt_failure()"); }
  expect((await database.pool.query("SELECT active_model_id FROM inventory.transformation_model_heads WHERE product_id=20")).rows[0].active_model_id).toBe(head.active_model_id);
  expect((await database.pool.query("SELECT * FROM inventory.inventory_publication_outbox ORDER BY id")).rows).toEqual(outboxBefore);
  const results = await Promise.all([service.apply(command, "operator"), service.apply(command, "operator")]);
  expect(results.map(result => result.alreadyApplied).sort()).toEqual([false, true]);
  expect((await database.pool.query("SELECT count(*)::int AS count FROM inventory.product_definition_applications")).rows[0].count).toBe(1);
  expect((await service.progress(20))?.publications).toHaveLength(review.channels.length);
  await expect(service.apply(command, "different-operator")).rejects.toMatchObject({ code: "DEFINITION_COMMAND_CONFLICT" });
  await expect(database.pool.query("UPDATE inventory.product_definition_applications SET actor='rewrite'")).rejects.toThrow("immutable");
  expect((await database.pool.query("SELECT * FROM inventory.inventory_levels ORDER BY id")).rows).toEqual(stockBefore);
  expect((await database.pool.query("SELECT * FROM inventory.availability_claims ORDER BY id")).rows).toEqual(claimsBefore);
  expect((await database.pool.query("SELECT * FROM inventory.availability_runtime_authority")).rows).toEqual(authorityBefore);
  await proveRoutineSafetyApply(database);
}

async function proveRoutineSafetyApply(database: InventoryCutoverTestDatabase) {
  // A second product proves that a business review is not restricted to the
  // product selected in Procurement. Its active model is configured explicitly.
  await database.pool.query(`INSERT INTO catalog.products(id,sku) VALUES(30,'OTHER');
    INSERT INTO catalog.product_variants(id,product_id,sku) VALUES(301,30,'OTHER-EA');
    INSERT INTO inventory.transformation_model_versions(product_id,version,build_to_promise_enabled,definition_hash,validation_state,validation_errors,change_reason,idempotency_key,request_hash,created_by)
    VALUES(30,1,false,repeat('f',64),'valid','[]','Second product','other-draft',repeat('f',64),'operator');
    INSERT INTO inventory.transformation_model_heads(product_id,draft_model_id,revision,updated_by,update_reason)
    SELECT 30,id,0,'operator','Second product' FROM inventory.transformation_model_versions WHERE product_id=30;`);
  const client = await database.pool.connect();
  try {
    await client.query("BEGIN");
    await acquireInventoryCutoverFenceInsideTransaction(client, { expectedAuthority: "canonical", expectedConfigurationRunId: null });
    const id = (await client.query("SELECT draft_model_id FROM inventory.transformation_model_heads WHERE product_id=30")).rows[0].draft_model_id;
    if ((await client.query("SELECT id FROM inventory.inventory_publication_targets WHERE id=1")).rowCount) {
      const mapping = (await client.query(`INSERT INTO inventory.publication_variant_mapping_versions(publication_target_id,product_variant_id,version,external_inventory_item_id,external_sku,
        definition_hash,change_reason,idempotency_key,request_hash,created_by)
        VALUES(1,301,1,'other-item','OTHER-EA',repeat('b',64),'Second item','other-mapping',repeat('b',64),'operator') RETURNING id`)).rows[0];
      await client.query("INSERT INTO inventory.publication_variant_mapping_heads(publication_target_id,product_variant_id,draft_mapping_id,revision,updated_by,update_reason) VALUES(1,301,$1,1,'operator','Second item')", [mapping.id]);
      await client.query(`INSERT INTO channels.channel_feeds
        (channel_id,product_variant_id,channel_variant_id,channel_inventory_item_id,channel_sku)
        VALUES(36,301,'other-variant','other-item','OTHER-EA')`);
      await promoteInventoryCutoverDefinitionsInsideTransaction(client, { contractVersion: "inventory_cutover_selection_manifest_v1", productIds: [30], publicationTargetIds: [1],
        selections: [{ kind: "variant_mapping", key: "1:301", definitionId: mapping.id, definitionHash: "b".repeat(64) }] }, { actor: "operator", reason: "Fixture mapping", occurredAt: new Date() });
    }
    await promoteInventoryCutoverDefinitionsInsideTransaction(client, { contractVersion: "inventory_cutover_selection_manifest_v1", productIds: [30], publicationTargetIds: [],
      selections: [{ kind: "model", key: "30", definitionId: id, definitionHash: "f".repeat(64) }] }, { actor: "operator", reason: "Fixture", occurredAt: new Date() });
    await client.query("COMMIT");
  } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
  const draft = (await database.pool.query(`INSERT INTO inventory.promise_safety_policy_versions
    (scope_key,scope_type,version,policy_mode,fixed_units,definition_hash,change_reason,idempotency_key,request_hash,created_by,supersedes_policy_id)
    SELECT 'business','business',2,'fixed_units',1,repeat('a',64),'Routine safety','safety-draft',repeat('a',64),'operator',active_policy_id
    FROM inventory.promise_safety_policy_heads WHERE scope_key='business' RETURNING id`)).rows[0];
  await database.pool.query("UPDATE inventory.promise_safety_policy_heads SET draft_policy_id=$1,revision=revision+1 WHERE scope_key='business'", [draft.id]);
  const head = (await database.pool.query("SELECT revision::text,active_policy_id FROM inventory.promise_safety_policy_heads WHERE scope_key='business'")).rows[0];
  const stockBefore = (await database.pool.query("SELECT * FROM inventory.inventory_levels ORDER BY id")).rows;
  const service = new SafetyDefinitionService(new PostgresSafetyDefinitionStore(database.pool));
  const selection = { scopeKey: "business", draftPolicyId: draft.id, expectedHeadRevision: head.revision, expectedDefinitionHash: "a".repeat(64) };
  const review = await service.review(selection);
  expect(review).toMatchObject({ ready: true, affectedProductIds: [20,30], proposedPolicy: { policyMode: "fixed_units", fixedUnits: 1 } });
  expect(review.atp.map(row => row.productId)).toEqual(expect.arrayContaining([20,30]));
  const command = { ...selection, expectedReviewHash: review.reviewHash, idempotencyKey: "safety-apply" };
  await database.pool.query("UPDATE warehouse.warehouses SET code='CHANGED' WHERE id=1");
  await expect(service.apply(command,"operator")).rejects.toMatchObject({ code: "DEFINITION_REVIEW_STALE" });
  await database.pool.query("UPDATE warehouse.warehouses SET code='MAIN' WHERE id=1");
  await expect(service.apply({ ...command, expectedReviewHash: "0".repeat(64) }, "operator")).rejects.toMatchObject({ code: "DEFINITION_REVIEW_STALE" });
  const outboxBefore = (await database.pool.query("SELECT * FROM inventory.inventory_publication_outbox ORDER BY id")).rows;
  await database.pool.query(`CREATE FUNCTION inventory.test_safety_receipt_failure() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'synthetic safety receipt failure'; END $$;
    CREATE TRIGGER test_safety_receipt_failure BEFORE INSERT ON inventory.safety_definition_applications
    FOR EACH ROW EXECUTE FUNCTION inventory.test_safety_receipt_failure()`);
  try { await expect(service.apply(command,"operator")).rejects.toThrow("synthetic safety receipt failure"); }
  finally { await database.pool.query("DROP TRIGGER test_safety_receipt_failure ON inventory.safety_definition_applications; DROP FUNCTION inventory.test_safety_receipt_failure()"); }
  expect((await database.pool.query("SELECT active_policy_id FROM inventory.promise_safety_policy_heads WHERE scope_key='business'")).rows[0].active_policy_id).toBe(head.active_policy_id);
  expect((await database.pool.query("SELECT * FROM inventory.inventory_publication_outbox ORDER BY id")).rows).toEqual(outboxBefore);
  const results = await Promise.all([service.apply(command,"operator"),service.apply(command,"operator")]);
  expect(results.map(row => row.alreadyApplied).sort()).toEqual([false,true]);
  expect((await service.progress("business"))?.publications).toHaveLength(review.channels.length);
  await expect(service.apply(command,"different-operator")).rejects.toMatchObject({ code: "DEFINITION_COMMAND_CONFLICT" });
  await expect(database.pool.query("UPDATE inventory.safety_definition_applications SET actor='rewrite'")).rejects.toThrow("immutable");
  expect((await database.pool.query("SELECT * FROM inventory.inventory_levels ORDER BY id")).rows).toEqual(stockBefore);
  await database.pool.query("INSERT INTO warehouse.warehouses(id,code) VALUES(2,'SECOND')");
  for (const scopeType of ["network_variant", "warehouse_variant"] as const) {
    const scopeKey = scopeType === "network_variant" ? "network:variant:101" : "warehouse:1:variant:101";
    const previous = (await database.pool.query("SELECT id,version FROM inventory.promise_safety_policy_versions WHERE scope_key=$1 ORDER BY version DESC LIMIT 1", [scopeKey])).rows[0];
    const policy = (await database.pool.query(`INSERT INTO inventory.promise_safety_policy_versions
      (scope_key,scope_type,product_variant_id,warehouse_id,version,policy_mode,days_of_cover_milli_days,untrusted_demand_fallback_units,demand_method_version,
       definition_hash,change_reason,idempotency_key,request_hash,created_by,supersedes_policy_id)
      VALUES($1,$2,101,$3,$8,$4,$5,$6,$7,repeat('b',64),'Scoped safety',$1,repeat('b',64),'operator',$9) RETURNING id`,
    [scopeKey,scopeType,scopeType === "warehouse_variant" ? 1 : null,scopeType === "warehouse_variant" ? "days_of_cover" : "off",
      scopeType === "warehouse_variant" ? 1000 : null,scopeType === "warehouse_variant" ? 2 : null,scopeType === "warehouse_variant" ? "irreversible_consumption_v1_28d" : null,
      previous ? previous.version + 1 : 1,previous?.id ?? null])).rows[0];
    const scopedHead = (await database.pool.query(`INSERT INTO inventory.promise_safety_policy_heads(scope_key,draft_policy_id,revision,updated_by,update_reason)
      VALUES($1,$2,0,'operator','Scoped safety') ON CONFLICT(scope_key) DO UPDATE SET draft_policy_id=$2,revision=promise_safety_policy_heads.revision+1 RETURNING revision::text`, [scopeKey,policy.id])).rows[0];
    const scopedSelection = { scopeKey, draftPolicyId: policy.id, expectedHeadRevision: scopedHead.revision, expectedDefinitionHash: "b".repeat(64) };
    const scoped = await service.review(scopedSelection);
    expect(scoped).toMatchObject({ ready: true, affectedProductIds: [20] });
    expect(scoped.atp.map(row => row.warehouseId)).toEqual(expect.arrayContaining([1,2]));
    if (scopeType === "warehouse_variant") {
      expect(scoped.atp.find(row => row.warehouseId === 2)?.proposed).toBe(scoped.atp.find(row => row.warehouseId === 2)?.current);
      const main = scoped.atp.find(row => row.warehouseId === 1)!;
      expect(main.current).not.toBeNull();
      expect(BigInt(main.current!)-BigInt(main.proposed)).toBe(BigInt(2));
    }
    await service.apply({ ...scopedSelection, expectedReviewHash: scoped.reviewHash, idempotencyKey: `apply:${scopeKey}` },"operator");
  }
}

dbDescribe.sequential("cutover composition with actual snapshot, claim and receipt owners", () => {
  let database: InventoryCutoverTestDatabase;
  const reconstruction = new PostgresInventoryCutoverReconstructionRepository();
  let dryRun: InventoryActivationDryRun;
  let prepared: InventoryActivationCommandResult;
  beforeAll(async () => {
    database = await createInventoryCutoverTestDatabase(databaseUrl, disposable, cutoverCompositionBaseSql);
    await installCutoverCompositionMigrations(database.pool);
    await database.pool.query(cutoverCompositionSeedSql);
    await installCutoverAdmissionFixturePrerequisites(database.pool);
    await database.pool.query(readFileSync(resolve(process.cwd(),"migrations/236_inventory_cutover_admission.sql"),"utf8"));
    await database.pool.query(readFileSync(resolve(process.cwd(),"migrations/240_inventory_cutover_verified_opening.sql"),"utf8"));
    await installQuantityCutoverFixture(database.pool);
    await saveCompositionQuantityOpening(database.pool);
  }, 30_000);
  afterAll(async () => { await database?.close(); });

  async function readOnly(work: (client: PoolClient) => Promise<void>) {
    const client = await database.pool.connect();
    try { await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"); await work(client); }
    finally { await client.query("ROLLBACK"); client.release(); }
  }

  it("reads physical summary facts without computing legacy availability", async () => readOnly(async (client) => {
    await expect(readInventoryProductBalances(client, 20)).resolves.toMatchObject({
      productId: 20, sku: "PACK", variants: [
        { productVariantId: 101, unitsPerVariant: 5, physicalQty: 20, reservedQty: 3, pickedQty: 2 },
      ],
    });
    await expect(readInventoryProductBalances(client, 404)).resolves.toBeNull();
  }));

  it("captures real proposed models, exact physical stock and cumulative fresh demand without writes", async () => readOnly(async (client) => {
    const plan = await reconstruction.preview(client);
    expect(plan.blockers).toEqual([]);
    const snapshot = await captureProposedClaimSupplySnapshotInsideTransaction(client, [101]);
    expect(snapshot.transformationModels).toMatchObject([{ productId: 20, lifecycleSelection: "draft_head" }]);
    expect(snapshot.inventoryPositions).toMatchObject([{ inventoryLevelId: 10, variantQty: "20", reservedQty: "3", pickedQty: "2" }]);
    const fresh = planFreshCutoverClaims(snapshot, plan);
    expect(fresh.freshReservationsByLevel).toEqual([{ inventoryLevelId: 10, reservedQty: "1" }]);
    expect((await client.query("SELECT count(*)::int AS count FROM inventory.availability_claims")).rows[0].count).toBe(0);
    expect((await client.query("SELECT authority FROM inventory.availability_runtime_authority")).rows).toEqual([{ authority: "legacy" }]);
  }));

  it("installs real append-only commit receipt DDL without changing authority", async () => {
    const guards = (await database.pool.query<{ name: string }>(
      `SELECT tgname AS name FROM pg_trigger WHERE tgrelid='inventory.availability_cutover_commits'::regclass AND NOT tgisinternal`,
    )).rows;
    expect(guards.map(row => row.name).sort()).toEqual(["availability_cutover_commits_insert_guard","availability_cutover_commits_update_guard"]);
    expect((await database.pool.query("SELECT count(*)::int AS count FROM inventory.availability_cutover_commits")).rows[0].count).toBe(0);
  });

  it("persists reviewed dry-run evidence against the real captured graph", async () => {
    dryRun = await seedCompositionReviewedDryRun(database.pool);
    expect(dryRun).toMatchObject({ state:"ready_for_publication",products:[{ productId:20,status:"ready" }] });
    expect((await database.pool.query("SELECT count(*)::int AS count FROM inventory.availability_activation_product_evidence")).rows[0].count).toBe(1);
  });

  it("prepares through the actual exclusive fence and leaves demand and stock unmodified", async () => {
    const service = new InventoryAvailabilityActivationService(new PostgresInventoryAvailabilityActivationRepository(database.pool),
      { now: () => new Date(dryRun.completedAt) });
    prepared = await service.prepare({ sourceDryRunId:dryRun.activationRunId,expectedDryRunResultHash:dryRun.resultHash,
      idempotencyKey:"composition-prepare",reason:"Prepare reviewed exact demand" },"operator");
    expect(prepared).toMatchObject({ state:"publication_verified",runtimeAuthority:"legacy" });
    expect((await database.pool.query("SELECT reserved_qty,picked_qty FROM inventory.inventory_levels")).rows)
      .toEqual([{ reserved_qty:3,picked_qty:2 }]);
    expect((await database.pool.query("SELECT count(*)::int AS count FROM inventory.availability_claims")).rows[0].count).toBe(0);
  });

  it("runs actual full review with proven empty publication drain without changing authority", async () => {
    const service = new InventoryCutoverCommitService(new PostgresInventoryCutoverCommitRepository(database.pool),
      { now: () => new Date(dryRun.completedAt) });
    const review = await service.preview({ activationRunId:prepared.activationRunId },"operator");
    expect(review.blockers).toEqual([]);
    expect((await database.pool.query("SELECT authority FROM inventory.availability_runtime_authority")).rows).toEqual([{ authority:"legacy" }]);
    expect((await database.pool.query("SELECT count(*)::int AS count FROM inventory.availability_cutover_commits")).rows[0].count).toBe(0);
  });

  it("adopts exact picked custody through actual admission and active snapshot, then caller rollback restores everything", async () => {
    // Owner-composition rollback proof, not a bypass or a successful final cutover.
    const client = await database.pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      const fence = await acquireInventoryCutoverFenceInsideTransaction(client, { expectedAuthority:"legacy",expectedConfigurationRunId:prepared.activationRunId });
      const plan = await reconstruction.preview(client);
      const proposed = await captureProposedClaimSupplySnapshotInsideTransaction(client,[101]);
      const fresh = planFreshCutoverClaims(proposed,plan);
      const manifest = buildInventoryCutoverManifest(dryRun,await selectedSnapshots(client,dryRun));
      await promoteInventoryCutoverDefinitionsInsideTransaction(client,manifest,{ actor:"operator",reason:"Owner rollback proof",occurredAt:new Date(dryRun.completedAt) });
      const beforeCosts = (await client.query("SELECT * FROM oms.order_item_costs ORDER BY id")).rows;
      const receipt = await reconstruction.persistReviewed(client,{ expectedEvidenceHash:plan.evidenceHash,activationRunId:prepared.activationRunId,
        runtimeAuthorityRevision:(BigInt(fence.authorityRevision)+BigInt(1)).toString(),actor:"operator",reason:"Owner rollback proof",occurredAt:dryRun.completedAt },fresh.impactHash);
      expect(receipt.claimIds).toHaveLength(1);
      expect((await client.query("SELECT variant_qty,reserved_qty,picked_qty FROM inventory.inventory_levels")).rows)
        .toEqual([{ variant_qty:20,reserved_qty:4,picked_qty:2 }]);
      expect((await client.query("SELECT * FROM oms.order_item_costs ORDER BY id")).rows).toEqual(beforeCosts);
      expect((await client.query("SELECT quantity::text,total_cost_mills::text,order_item_cost_id FROM inventory.availability_claim_pick_movements")).rows)
        .toEqual([{ quantity:"2",total_cost_mills:"18014398509481990",order_item_cost_id:9 }]);
    } finally { await client.query("ROLLBACK"); client.release(); }
    expect((await database.pool.query("SELECT count(*)::int AS count FROM inventory.availability_claims")).rows[0].count).toBe(0);
    expect((await database.pool.query("SELECT reserved_qty FROM inventory.inventory_levels")).rows).toEqual([{ reserved_qty:3 }]);
    expect((await database.pool.query("SELECT lifecycle_status FROM inventory.transformation_model_versions")).rows).toEqual([{ lifecycle_status:"draft" }]);
  });

  it("completes an actual zero-publication cutover without inventing provider evidence", async () => {
    const clock={ now:() => new Date(dryRun.completedAt) };
    const service=new InventoryCutoverCommitService(new PostgresInventoryCutoverCommitRepository(database.pool),clock);
    const review=await service.preview({ activationRunId:prepared.activationRunId },"operator");
    expect(review.blockers).toEqual([]);
    const committed=await service.commit({ activationRunId:prepared.activationRunId,expectedAuthorityRevision:review.authorityRevision,
      expectedReviewHash:review.reviewHash,idempotencyKey:"composition-zero-commit",reason:"Reviewed zero external targets" },"operator");
    expect(committed.fullPublicationRows).toBe(0);
    const completion=new InventoryCutoverCompletionService(new PostgresInventoryCutoverCompletionRepository(database.pool),clock);
    const verification=await completion.verify({ activationRunId:prepared.activationRunId },"operator");
    expect(verification).toMatchObject({ ready:true,expectedPublicationRows:0,verifiedPublicationRows:0,blockers:[] });
    const request={ activationRunId:prepared.activationRunId,expectedVerificationHash:verification.verificationHash,
      idempotencyKey:"composition-zero-finish",reason:"Finish zero publication manifest" };
    expect(await completion.finish(request,"operator")).toMatchObject({ configurationFreezeReleased:true,verifiedPublicationRows:0 });
    expect(await completion.finish(request,"operator")).toMatchObject({ alreadyApplied:true });
    expect((await database.pool.query("SELECT activation_run_id FROM inventory.quantity_publication_gate")).rows).toEqual([{ activation_run_id:null }]);
  });
  it("applies a product draft after completed migration without altering custody or authority", async () => {
    await proveRoutineDefinitionApply(database);
  }, 20000);
  it("keeps the two exact case outputs through draft, review, apply, stock planning and variant sync", async () => {
    // The preceding safety test installs a business hold of one package.
    // Disable it through the real reviewed owner so each one-case donor is visible.
    const off = (await database.pool.query(`INSERT INTO inventory.promise_safety_policy_versions
      (scope_key,scope_type,version,policy_mode,definition_hash,change_reason,idempotency_key,request_hash,created_by,supersedes_policy_id)
      SELECT 'business','business',v.version+1,'off',repeat('7',64),'Isolate package routing','package-test-safety-off',repeat('7',64),'operator',v.id
      FROM inventory.promise_safety_policy_heads h JOIN inventory.promise_safety_policy_versions v ON v.id=h.active_policy_id
      WHERE h.scope_key='business' RETURNING id`)).rows[0];
    const safetyHead = (await database.pool.query(`UPDATE inventory.promise_safety_policy_heads
      SET draft_policy_id=$1,revision=revision+1 WHERE scope_key='business' RETURNING revision::text`, [off.id])).rows[0];
    const safety = new SafetyDefinitionService(new PostgresSafetyDefinitionStore(database.pool));
    const safetySelection = { scopeKey:"business",draftPolicyId:off.id,expectedHeadRevision:safetyHead.revision,expectedDefinitionHash:"7".repeat(64) };
    const safetyReview = await safety.review(safetySelection);
    await safety.apply({ ...safetySelection,expectedReviewHash:safetyReview.reviewHash,idempotencyKey:"package-test-safety-off-apply" },"operator");
    await database.pool.query(`INSERT INTO catalog.products(id,sku) VALUES(21,'EG-SLV-3X7');
      INSERT INTO catalog.product_variants(id,product_id,sku,units_per_variant,uom_type)
      VALUES(214,21,'EG-SLV-3X7-P50',50,'pack'),(215,21,'EG-SLV-3X7-P100',100,'pack'),
            (216,21,'EG-SLV-3X7-C2500',2500,'case'),(217,21,'EG-SLV-3X7-C5000',5000,'case');
      INSERT INTO warehouse.product_locations(id,product_variant_id,warehouse_location_id)
      VALUES(214,214,100),(215,215,100),(216,216,100),(217,217,100);
      INSERT INTO inventory.inventory_levels(id,warehouse_location_id,product_variant_id,variant_qty,reserved_qty,picked_qty,packed_qty)
      VALUES(216,100,216,0,0,0,0),(217,100,217,0,0,0,0);
      INSERT INTO inventory.inventory_lots(id,warehouse_location_id,product_variant_id,qty_on_hand,qty_reserved,qty_picked,
        status,received_at,unit_cost_mills,po_unit_cost_mills,packaging_cost_mills,landed_cost_mills,total_unit_cost_mills)
      VALUES(216,100,216,0,0,0,'active',now(),100,100,0,0,100),
            (217,100,217,0,0,0,'active',now(),100,100,0,0,100);`);
    const ledger = new PostgresInventoryQuantityLedger();
    const setDonor = async (variantId: number, previousVariantId?: number) => {
      const client = await database.pool.connect();
      try {
        await client.query("BEGIN");
        const movement = (id: number, onHand: number) => ({ inventoryLotId:id,inventoryLevelId:id,
          productVariantId:id,warehouseLocationId:100,warehouseId:1,delta:{ onHand,reserved:0,picked:0,packed:0 } });
        await ledger.postInsideTransaction(client, { contractVersion:"inventory_quantity_v1",kind:"adjust",actor:"operator",
          reason:"Stage the donor in disposable acceptance",idempotencyKey:`exact-case-donor-${variantId}`,
          reference:{type:"conversion_test",id:String(variantId)},occurredAt:new Date().toISOString(),reversesCommandId:null,
          movements:previousVariantId ? [movement(previousVariantId,-1),movement(variantId,1)] : [movement(variantId,1)] });
        await client.query("COMMIT");
      } catch (error) { await client.query("ROLLBACK"); throw error; }
      finally { client.release(); }
    };
    await setDonor(216);
    const modelStore = new PostgresInventoryAvailabilityMasterDataStore(drizzle(database.pool, { schema:databaseSchema }));
    const author = new InventoryAvailabilityMasterDataService(modelStore);
    const path = (sourceVariantId: number, destinationVariantId: number, outputQty: number) => ({
      sourceVariantId, destinationVariantId, inputQty: 1, outputQty, operationType: "break_pack" as const,
      authorityState: "allowed" as const, transformationRecipeBindingKey: null,
    });
    const request = { productId: 21, inventoryBehavior: "package_hierarchy" as const, expectedHeadRevision: "0",
      buildToPromiseEnabled: false, paths: [path(216,214,50),path(217,215,50)], recipeBindings: [],
      exclusivePackageOutputs: [{ sourceVariantId: 216,destinationVariantId: 214 },{ sourceVariantId: 217,destinationVariantId: 215 }],
      changeReason: "Review exact 3x7 sleeve case outputs", idempotencyKey: "exact-case-outputs-draft" };
    await expect(author.createTransformationModelDraft({ ...request, paths: [...request.paths,path(215,214,2)],
      idempotencyKey: "exclusive-indirect-invalid" },"operator")).rejects.toThrow(/transformation graph is invalid/i);
    const draft = await author.createTransformationModelDraft(request,"operator");
    const draftView = await author.getSupplyTransformationsAdminView(21);
    expect(draftView.activeModel).toBeNull();
    expect(draftView.draftModel?.exclusivePackageOutputs).toEqual(request.exclusivePackageOutputs);
    const product = new ProductDefinitionService(new PostgresProductDefinitionStore(database.pool));
    const selection = { productId: 21,draftModelId:draft.modelId,expectedHeadRevision:draftView.head!.revision,
      expectedDefinitionHash:draft.definitionHash };
    const review = await product.review(selection);
    expect(review).toMatchObject({ ready:true, blockers:[] });
    expect(review.atp.filter(r => r.warehouseId===1 && [214,215].includes(r.variantId)).map(r=>[r.variantId,r.proposed])).toEqual([[214,"50"],[215,"0"]]);
    await product.apply({ ...selection,expectedReviewHash:review.reviewHash,idempotencyKey:"exclusive-apply" },"operator");
    const authority = new PostgresTransformationExecutionAuthorityRepository(drizzle(database.pool));
    const execute = (source:number,sourceUnits:number,dest:number,destUnits:number) => authority.authorizePackageConversion({
      productId:21,operation:"break_pack",source:{ productId:21,variantId:source,unitsPerVariant:sourceUnits },
      destination:{ productId:21,variantId:dest,unitsPerVariant:destUnits },
    });
    await expect(execute(216,2500,214,50)).resolves.toMatchObject({ inputQty:1, outputQty:50 });
    await expect(execute(217,5000,215,100)).resolves.toMatchObject({ inputQty:1, outputQty:50 });
    await expect(execute(216,2500,215,100)).rejects.toThrow();
    await expect(execute(217,5000,214,50)).rejects.toThrow();
    await database.pool.query("UPDATE catalog.product_variants SET name='Revised case label' WHERE id=216");
    expect(await syncProductPackagingTransformationModel(21,{ connectionPool:database.pool })).toMatchObject({
      status:"skipped", reason:"reviewed_model_exists",
    });
    const live = await author.getSupplyTransformationsAdminView(21);
    expect(live.activeModel).toMatchObject({ id:draft.modelId,exclusivePackageOutputs:request.exclusivePackageOutputs });
    expect(live.activeModel?.paths).toHaveLength(2);
    await setDonor(217,216);
    const { captureActiveSupplySnapshotInsideTransaction } = await import("../../infrastructure/inventory-availability-shadow.repository");
    const { projectCanonicalAtp } = await import("../../domain/inventory-availability-planner");
    const client = await database.pool.connect();
    try {
      await client.query("BEGIN");
      const snap = await captureActiveSupplySnapshotInsideTransaction(client,21);
      for (const [id,expected] of [[214,"0"],[215,"50"]] as const) {
        expect(projectCanonicalAtp(snap,{ targetVariantId:id,scope:{ kind:"warehouse",warehouseId:1 } }).atpUnits).toBe(expected);
      }
    } finally { await client.query("ROLLBACK"); client.release(); }

    // A committed order arrives from another session after the operator reviews
    // a draft that would retire its donor. Apply must leave that claim untouched.
    const retired = await author.createTransformationModelDraft({
      ...request,expectedHeadRevision:live.head!.revision,paths:[path(216,214,50)],idempotencyKey:"retire-c5000-draft",
    },"operator");
    const retiringView = await author.getSupplyTransformationsAdminView(21);
    const retireSelection = { productId:21,draftModelId:retired.modelId,
      expectedHeadRevision:retiringView.head!.revision,expectedDefinitionHash:retired.definitionHash };
    const emptyReview = await product.review(retireSelection);
    expect(emptyReview.ready).toBe(true);
    await database.pool.query(`INSERT INTO oms.oms_orders(id,status) VALUES(222,'pending');
      INSERT INTO oms.oms_order_lines(id,order_id,product_variant_id,sku,requires_shipping,quantity,authority_fulfillable_quantity,wms_materialized_quantity,authorization_status)
      VALUES(222,222,215,'EG-SLV-3X7-P100',true,1,1,1,'authorized');
      INSERT INTO wms.orders(id,warehouse_id,warehouse_status,on_hold,channel_id,source,external_order_id,oms_fulfillment_order_id,fulfillment_partition_key)
      VALUES(222,1,'ready',0,36,'shopify','conversion-test-order','conversion-test-fo','default');
      INSERT INTO wms.order_items(id,order_id,oms_order_line_id,source_item_id,sku,product_id,quantity,picked_quantity,fulfilled_quantity,status,on_hold,requires_shipping)
      VALUES(222,222,222,'conversion-test-line','EG-SLV-3X7-P100',215,1,0,0,'pending',false,1)`);
    const claims = new PostgresInventoryAvailabilityClaimRepository(new PostgresCanonicalClaimInventoryRepository(),database.pool);
    const claim = await claims.claimOrder({ orderId:222,idempotencyKey:"claim-while-review-open",actor:"operator",reason:"Synthetic accepted demand" });
    expect(claim.outcome).toBe("claimed");
    if (claim.outcome !== "claimed") throw new Error("Expected an open package claim.");
    const state = async () => (await database.pool.query(`
      SELECT head.active_model_id,head.draft_model_id,level.variant_qty,level.reserved_qty,
        claim.status,(SELECT count(*)::int FROM inventory.inventory_publication_outbox) AS publications
      FROM inventory.transformation_model_heads head
      CROSS JOIN inventory.inventory_levels level
      CROSS JOIN inventory.availability_claims claim
      WHERE head.product_id=21 AND level.id=217 AND claim.id=$1`, [claim.claimId])).rows[0];
    const before = await state();
    expect(before).toMatchObject({ active_model_id:draft.modelId,draft_model_id:retired.modelId,variant_qty:1,reserved_qty:1,status:"active" });
    await expect(product.apply({ ...retireSelection,expectedReviewHash:emptyReview.reviewHash,idempotencyKey:"stale-retire-apply" },"operator"))
      .rejects.toMatchObject({ code:"DEFINITION_REVIEW_STALE" });
    expect(await state()).toEqual(before);
    const blockedReview = await product.review(retireSelection);
    expect(blockedReview).toMatchObject({ ready:false,pendingConversionWork:1 });
    await expect(product.apply({ ...retireSelection,expectedReviewHash:blockedReview.reviewHash,idempotencyKey:"blocked-retire-apply" },"operator"))
      .rejects.toMatchObject({ code:"DEFINITION_REVIEW_BLOCKED" });
    expect(await state()).toEqual(before);
    await database.pool.query("UPDATE wms.orders SET warehouse_status='cancelled' WHERE id=222");
    await claims.releaseOrderClaim({ orderId:222,expectedClaimId:claim.claimId,disposition:"cancel",
      idempotencyKey:"resolve-test-claim",actor:"operator",reason:"Resolve synthetic order before retiring its rule" });
    const freshReview = await product.review(retireSelection);
    expect(freshReview.ready).toBe(true);
    expect(freshReview.atp.find(row=>row.warehouseId===1 && row.variantId===215)?.proposed).toBe("0");
    await product.apply({ ...retireSelection,expectedReviewHash:freshReview.reviewHash,idempotencyKey:"fresh-retire-apply" },"operator");
    await expect(execute(217,5000,215,100)).rejects.toThrow();
    await expect(execute(216,2500,214,50)).resolves.toMatchObject({ outputQty:50 });
  }, 30000);

});

dbDescribe.sequential.each([
  { source: "same warehouse", supplyWarehouseId: 1 },
  { source: "linked reserve warehouse", supplyWarehouseId: 2 },
])("empty-bin promise handoff from $source through complete cutover composition", ({ supplyWarehouseId }) => {
  let database: InventoryCutoverTestDatabase;
  beforeAll(async () => {
    database = await createInventoryCutoverTestDatabase(databaseUrl, disposable, cutoverCompositionBaseSql);
    await installCutoverCompositionMigrations(database.pool);
    await database.pool.query(cutoverCompositionSeedSql);
    await database.pool.query(cutoverCompositionChannelSeedSql);
    await selectCompositionListing(database);
    await database.pool.query(`INSERT INTO warehouse.warehouses(id,code,warehouse_type,hub_warehouse_id)
      VALUES(2,'RESERVE','bulk_storage',1)`);
    await database.pool.query(`DELETE FROM oms.order_item_costs; DELETE FROM inventory.inventory_transactions;
      UPDATE wms.order_items SET picked_quantity=0;
      UPDATE inventory.inventory_levels SET variant_qty=0,reserved_qty=6,picked_qty=0;
      UPDATE inventory.inventory_lots SET qty_on_hand=0,qty_reserved=0,qty_picked=0;
      INSERT INTO warehouse.warehouse_locations(id,warehouse_id,code,location_type,is_pickable)
        VALUES(200,${supplyWarehouseId},'OTHER-STOCK','reserve',0);
      INSERT INTO inventory.inventory_levels(id,warehouse_location_id,product_variant_id,variant_qty,reserved_qty,picked_qty,packed_qty)
        VALUES(20,200,101,20,0,0,0);
      INSERT INTO inventory.inventory_lots(id,warehouse_location_id,product_variant_id,qty_on_hand,qty_reserved,qty_picked,status,received_at,
        unit_cost_mills,po_unit_cost_mills,packaging_cost_mills,landed_cost_mills,total_unit_cost_mills)
        VALUES(5,200,101,20,0,0,'active','2026-09-01T00:00:00Z',1000,1000,0,0,1000);
      INSERT INTO inventory.inventory_transactions(order_id,order_item_id,product_variant_id,to_location_id,transaction_type,
        variant_qty_delta,variant_qty_before,variant_qty_after,reserved_qty_delta,source_state,target_state)
        VALUES(1,11,101,100,'reserve',0,0,0,6,'on_hand','committed')`);
    await installCutoverAdmissionFixturePrerequisites(database.pool);
    await database.pool.query(readFileSync(resolve(process.cwd(), "migrations/236_inventory_cutover_admission.sql"), "utf8"));
    await database.pool.query(readFileSync(resolve(process.cwd(), "migrations/240_inventory_cutover_verified_opening.sql"), "utf8"));
    await installQuantityCutoverFixture(database.pool);
    await saveCompositionQuantityOpening(database.pool);
  }, 30_000);
  afterAll(async () => { await database?.close(); });

  it("agrees on conservative/full publication, rolls back later failures, and serializes concurrent retries", async () => {
    const dryRun = await seedCompositionReviewedDryRun(database.pool);
    const now = new Date(Date.parse(dryRun.completedAt) + 10);
    const clock = { now: () => now };
    const activation = new InventoryAvailabilityActivationService(new PostgresInventoryAvailabilityActivationRepository(database.pool), clock);
    const prepared = await activation.prepare({ sourceDryRunId: dryRun.activationRunId, expectedDryRunResultHash: dryRun.resultHash,
      idempotencyKey: "promise-composition-prepare", reason: "Preserve reviewed empty-bin customer demand" }, "operator");
    expect(prepared).toMatchObject({ state: "publishing", runtimeAuthority: "legacy" });
    expect((await database.pool.query("SELECT desired_quantity::text,publication_phase FROM inventory.inventory_publication_outbox")).rows)
      .toEqual([{ desired_quantity: "14", publication_phase: "conservative" }]);
    expect((await database.pool.query("SELECT id,reserved_qty FROM inventory.inventory_levels ORDER BY id")).rows)
      .toEqual([{ id: 10, reserved_qty: 6 }, { id: 20, reserved_qty: 0 }]);

    let observed = 20;
    const transports = new InventoryPublicationTransportRegistry();
    const publishAbsolute = vi.fn(async (request: AbsoluteInventoryPublicationRequest) => {
      observed = request.desiredQuantity; return { publishedQuantity: observed, providerResponse: { testOnly: true } };
    });
    transports.register({ destinationKind: "channel_connection", providerKey: "shopify", supportedScopeTypes: ["location"], publishAbsolute,
      readAbsolute: async () => ({ observedQuantity: observed, providerResponse: { testOnly: true } }) });
    const publisher = new InventoryPublicationOutboxService(new PostgresInventoryPublicationOutboxRepository(database.pool), transports,
      clock, () => "promise-composition-lease", new PostgresQuantityPublicationAdmission(database.pool, () => now,
        () => "00000000-0000-4000-8000-000000000040"));
    expect(await publisher.processDue({ batchSize: 1, leaseSeconds: 60 })).toEqual({ claimed: 1, verified: 1, failed: 0, superseded: 0 });
    expect(publishAbsolute).toHaveBeenCalledOnce();
    const cutover = new InventoryCutoverCommitService(new PostgresInventoryCutoverCommitRepository(database.pool), clock);
    const review = await cutover.preview({ activationRunId: prepared.activationRunId }, "operator");
    expect(review.blockers).toEqual([]);
    expect(review.publicationRows).toEqual([{ publicationTargetId: 1, productVariantId: 101, desiredQuantity: "14" }]);
    const command = { activationRunId: prepared.activationRunId, expectedAuthorityRevision: review.authorityRevision,
      expectedReviewHash: review.reviewHash, idempotencyKey: "promise-composition-commit", reason: "Preserve exact demand with new physical allocation" };
    await database.pool.query(`CREATE FUNCTION public.fail_promise_cutover_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'test promise final receipt failure'; END $$;
      CREATE TRIGGER zz_promise_receipt_failure BEFORE INSERT ON inventory.availability_cutover_commits
        FOR EACH ROW EXECUTE FUNCTION public.fail_promise_cutover_receipt()`);
    try { await expect(cutover.commit(command, "operator")).rejects.toThrow("test promise final receipt failure"); }
    finally { await database.pool.query("DROP TRIGGER zz_promise_receipt_failure ON inventory.availability_cutover_commits; DROP FUNCTION public.fail_promise_cutover_receipt()"); }
    expect((await database.pool.query("SELECT authority FROM inventory.availability_runtime_authority")).rows).toEqual([{ authority: "legacy" }]);
    expect((await database.pool.query("SELECT id,reserved_qty FROM inventory.inventory_levels ORDER BY id")).rows)
      .toEqual([{ id: 10, reserved_qty: 6 }, { id: 20, reserved_qty: 0 }]);
    expect((await database.pool.query("SELECT count(*)::int AS count FROM inventory.inventory_transactions WHERE reference_type='inventory_cutover_promise'")).rows[0].count).toBe(0);
    expect((await database.pool.query("SELECT count(*)::int AS count FROM inventory.availability_claims")).rows[0].count).toBe(0);
    expect((await database.pool.query("SELECT count(*)::int AS count FROM inventory.availability_cutover_reconstruction_receipts")).rows[0].count).toBe(0);
    expect((await database.pool.query("SELECT count(*)::int AS count FROM inventory.availability_cutover_commits")).rows[0].count).toBe(0);
    expect((await database.pool.query("SELECT count(*)::int AS count FROM inventory.inventory_publication_outbox WHERE publication_phase='full'")).rows[0].count).toBe(0);
    const outcomes = await Promise.all([cutover.commit(command, "operator"), cutover.commit(command, "operator")]);
    expect(outcomes.map((outcome) => outcome.alreadyApplied).sort()).toEqual([false, true]);
    expect((await database.pool.query("SELECT id,variant_qty,reserved_qty,picked_qty FROM inventory.inventory_levels ORDER BY id")).rows)
      .toEqual([{ id: 10, variant_qty: 0, reserved_qty: 0, picked_qty: 0 }, { id: 20, variant_qty: 20, reserved_qty: 6, picked_qty: 0 }]);
    expect((await database.pool.query("SELECT id,qty_on_hand,qty_reserved,qty_picked,total_unit_cost_mills::text FROM inventory.inventory_lots ORDER BY id")).rows)
      .toEqual([{ id: 4, qty_on_hand: 0, qty_reserved: 0, qty_picked: 0, total_unit_cost_mills: "9007199254740995" },
        { id: 5, qty_on_hand: 20, qty_reserved: 6, qty_picked: 0, total_unit_cost_mills: "1000" }]);
    expect((await database.pool.query("SELECT requested_qty::text,planned_qty::text,shortfall_qty::text FROM inventory.availability_claim_lines")).rows)
      .toEqual([{ requested_qty: "6", planned_qty: "6", shortfall_qty: "0" }]);
    // The proven legacy counter handoff has one audit, but it must never be
    // fabricated as physical lot custody or a release in the new quantity ledger.
    expect((await database.pool.query(`SELECT order_id,order_item_id,from_location_id,variant_qty_delta,reserved_qty_delta
      FROM inventory.inventory_transactions WHERE reference_type='inventory_cutover_promise'`)).rows)
      .toEqual([{ order_id: 1, order_item_id: 11, from_location_id: 100, variant_qty_delta: 0, reserved_qty_delta: -6 }]);
    expect((await database.pool.query("SELECT count(*)::int AS count FROM inventory.quantity_commands WHERE kind='release'")).rows[0].count).toBe(0);
    expect((await database.pool.query("SELECT count(*)::int AS count FROM inventory.quantity_entries WHERE inventory_lot_id=4")).rows[0].count).toBe(0);
    expect((await database.pool.query("SELECT desired_quantity::text FROM inventory.inventory_publication_outbox WHERE publication_phase='full'")).rows)
      .toEqual([{ desired_quantity: "14" }]);
    expect((await database.pool.query("SELECT * FROM oms.order_item_costs")).rows).toEqual([]);

    // Promise ownership stays with the real source building and bin; no channel
    // connection, fulfillment node, stock relocation or fake pick is required.
    expect((await database.pool.query(`SELECT warehouse_id,warehouse_location_id,inventory_level_id,claimed_qty::text
      FROM inventory.availability_claim_resources`)).rows)
      .toEqual([{ warehouse_id: supplyWarehouseId, warehouse_location_id: 200, inventory_level_id: 20, claimed_qty: "6" }]);
    expect((await database.pool.query("SELECT warehouse_id FROM warehouse.fulfillment_nodes")).rows)
      .toEqual([{ warehouse_id: 1 }]);

    await database.pool.query(`INSERT INTO oms.oms_orders(id,status) VALUES(2,'pending');
      INSERT INTO oms.oms_order_lines(id,order_id,product_variant_id,sku,requires_shipping,quantity,authority_fulfillable_quantity,wms_materialized_quantity,authorization_status)
        VALUES(12,2,101,'P5',true,1,1,1,'authorized');
      INSERT INTO wms.orders(id,warehouse_id,warehouse_status,on_hold,channel_id,source,external_order_id,oms_fulfillment_order_id,fulfillment_partition_key)
        VALUES(2,1,'ready',0,36,'shopify','example-2','fo-2','default');
      INSERT INTO wms.order_items(id,order_id,oms_order_line_id,source_item_id,sku,product_id,quantity,picked_quantity,fulfilled_quantity,status,on_hold,requires_shipping)
        VALUES(12,2,12,'source-12','P5',101,1,0,0,'pending',false,1)`);
    const claims = new PostgresInventoryAvailabilityClaimRepository(new PostgresCanonicalClaimInventoryRepository(), database.pool, () => now);
    const claimCommand = { orderId: 2, idempotencyKey: "hub-reserve-live-order", actor: "operator", reason: "Prove live hub promise ownership" };
    const claimResults = await Promise.all([claims.claimOrder(claimCommand), claims.claimOrder(claimCommand)]);
    if (claimResults[0].outcome !== "claimed" || claimResults[1].outcome !== "claimed") {
      throw new Error("Both accepted-demand attempts must return a canonical claim.");
    }
    expect(claimResults[0].claimId).toBe(claimResults[1].claimId);
    expect(claimResults.map(result => result.idempotentReplay).sort()).toEqual([false, true]);
    expect((await database.pool.query(`SELECT resource.warehouse_id,resource.warehouse_location_id,resource.claimed_qty::text
      FROM inventory.availability_claim_resources resource JOIN inventory.availability_claims claim ON claim.id=resource.claim_id
      WHERE claim.order_id=2`)).rows)
      .toEqual([{ warehouse_id: supplyWarehouseId, warehouse_location_id: 200, claimed_qty: "1" }]);
    expect((await database.pool.query("SELECT variant_qty,reserved_qty,picked_qty FROM inventory.inventory_levels WHERE id=20")).rows)
      .toEqual([{ variant_qty: 20, reserved_qty: 7, picked_qty: 0 }]);
    await createAuthorityAwareInventoryPublicationService(database.pool).publishProduct({ productId: 20, dryRun: false,
      triggeredBy: "hub_reserve_claim_test" }, async () => { throw new Error("Canonical hub publication cannot call legacy."); });
    expect((await database.pool.query(`SELECT desired_quantity::text FROM inventory.inventory_publication_outbox
      WHERE publication_target_id=1 ORDER BY desired_revision DESC LIMIT 1`)).rows)
      .toEqual([{ desired_quantity: "13" }]);
  }, 20_000);
});

dbDescribe.sequential("cutover abort, concurrent provider and external-owned destination composition", () => {
  let database:InventoryCutoverTestDatabase;
  let dryRun:InventoryActivationDryRun;
  let prepared:InventoryActivationCommandResult;
  let now:Date;
  const scope={ destinationKind:"channel_connection" as const,connectionId:7,providerKey:"shopify" as const,
    providerScopeType:"location" as const,externalScopeId:"test-location",externalInventoryItemId:"test-item",productId:20,productVariantId:101 };
  function activation() { return new InventoryAvailabilityActivationService(new PostgresInventoryAvailabilityActivationRepository(database.pool),{ now:() => now }); }
  function prepareRequest(key:string) { return { sourceDryRunId:dryRun.activationRunId,expectedDryRunResultHash:dryRun.resultHash,idempotencyKey:key,reason:"Review external destination ownership" }; }
  beforeAll(async () => {
    database=await createInventoryCutoverTestDatabase(databaseUrl,disposable,cutoverCompositionBaseSql);
    await installCutoverCompositionMigrations(database.pool);
    await database.pool.query(cutoverCompositionSeedSql);
    await database.pool.query(cutoverCompositionChannelSeedSql);
    await selectCompositionListing(database);
    await seedSeparateExternalDestination(database);
    await installCutoverAdmissionFixturePrerequisites(database.pool);
    await database.pool.query(`UPDATE channels.channels
      SET status='active', sync_enabled=true, sync_mode='live'
      WHERE id=36`);
    await database.pool.query(readFileSync(resolve(process.cwd(),"migrations/236_inventory_cutover_admission.sql"),"utf8"));
    await database.pool.query(readFileSync(resolve(process.cwd(),"migrations/240_inventory_cutover_verified_opening.sql"),"utf8"));
    await installQuantityCutoverFixture(database.pool);
    await saveCompositionQuantityOpening(database.pool);
    dryRun=await seedCompositionReviewedDryRun(database.pool); now=new Date(Date.parse(dryRun.completedAt)+10);
  },30_000);
  afterAll(async () => { await database?.close(); });

  it("rolls back preparation while an actual admitted provider owner is still in flight", async () => {
    let signalStarted!:() => void; let releaseProvider!:() => void;
    const started=new Promise<void>(resolve => { signalStarted=resolve; });
    const complete=new Promise<void>(resolve => { releaseProvider=resolve; });
    const admission=new PostgresQuantityPublicationAdmission(database.pool,() => now,() => "00000000-0000-4000-8000-000000000003");
    const owner=admission.run(scope,async () => { signalStarted(); await complete; return { acknowledged:true }; });
    try {
      await started;
      await expect(activation().prepare(prepareRequest("composition-busy-prepare"),"operator")).rejects.toMatchObject({ code:"QUANTITY_PUBLICATION_DRAIN_BUSY" });
    } finally { releaseProvider(); await owner; }
    expect((await database.pool.query("SELECT count(*)::int AS count FROM inventory.availability_activation_freezes WHERE released_at IS NULL")).rows[0].count).toBe(0);
    expect((await database.pool.query("SELECT count(*)::int AS count FROM inventory.inventory_publication_outbox")).rows[0].count).toBe(0);
  });

  it("prepares only the controlled target and leaves a reviewed live external provider untouched", async () => {
    expect(dryRun.products[0].proposedPublications).toHaveLength(2);
    prepared=await activation().prepare(prepareRequest("composition-observe-prepare"),"operator");
    expect(prepared).toMatchObject({ conservativePublicationRows:1,runtimeAuthority:"legacy" });
    expect((await database.pool.query("SELECT id,state,revision::text,publication_authority FROM inventory.inventory_publication_targets ORDER BY id")).rows)
      .toEqual([{ id:1,state:"preview",revision:"2",publication_authority:"echelon" },{ id:2,state:"live",revision:"3",publication_authority:"external_provider" }]);
    expect((await database.pool.query("SELECT publication_target_id FROM inventory.inventory_publication_outbox")).rows).toEqual([{ publication_target_id:1 }]);
  });

  it("retains a suppressed quantity refresh, aborts atomically and makes current-state catch-up eligible", async () => {
    const admission=new PostgresQuantityPublicationAdmission(database.pool,() => now,() => "00000000-0000-4000-8000-000000000004");
    const provider=vi.fn(async () => ({ acknowledged:true }));
    await expect(admission.run(scope,provider)).rejects.toMatchObject({ code:"QUANTITY_PUBLICATION_SUPPRESSED" });
    expect(provider).not.toHaveBeenCalled();
    expect(await admission.listDue(10)).toEqual([]);
    const request={ activationRunId:prepared.activationRunId,idempotencyKey:"composition-abort",reason:"Abort reviewed local test safely" };
    const aborted=await activation().abort(request,"operator");
    expect(aborted).toMatchObject({ state:"failed",runtimeAuthority:"legacy",publicationCatchupPending:true });
    expect(await activation().abort(request,"operator")).toEqual({ ...aborted,alreadyApplied:true });
    expect((await database.pool.query("SELECT activation_run_id FROM inventory.quantity_publication_gate")).rows).toEqual([{ activation_run_id:null }]);
    expect((await database.pool.query("SELECT state FROM inventory.inventory_publication_outbox")).rows).toEqual([{ state:"cancelled" }]);
    expect((await admission.listDue(10))).toMatchObject([{ scope:{ connectionId:7,externalInventoryItemId:"test-item" } }]);
    expect((await database.pool.query("SELECT reserved_qty,picked_qty FROM inventory.inventory_levels")).rows).toEqual([{ reserved_qty:3,picked_qty:2 }]);
  });

  it("keeps an uncertain legacy outcome as a real readiness blocker after preparation", async () => {
    const admission=new PostgresQuantityPublicationAdmission(database.pool,() => now,() => "00000000-0000-4000-8000-000000000005");
    await expect(admission.run(scope,async () => { throw new Error("simulated response lost after send"); })).rejects.toThrow("simulated response lost");
    const next=await activation().prepare(prepareRequest("composition-uncertain-prepare"),"operator");
    const service=new InventoryCutoverCommitService(new PostgresInventoryCutoverCommitRepository(database.pool),{ now:() => now });
    const review=await service.preview({ activationRunId:next.activationRunId },"operator");
    expect(review.ready).toBe(false);
    expect(review.blockers.map(row => row.code)).toContain("CUTOVER_PUBLICATION_OUTCOME_UNRESOLVED");
    await expect(service.commit({ activationRunId:next.activationRunId,expectedAuthorityRevision:review.authorityRevision,
      expectedReviewHash:review.reviewHash,idempotencyKey:"composition-uncertain-commit",reason:"Unresolved requests cannot cut over" },"operator"))
      .rejects.toMatchObject({ code:"CUTOVER_REVIEW_BLOCKED" });
    expect((await database.pool.query("SELECT state FROM inventory.quantity_publication_attempts WHERE state='uncertain'")).rows).toEqual([{ state:"uncertain" }]);
  });
});

dbDescribe.sequential.each([
  { scenario: "old provider quantity above ATP", historicalProviderQuantity: 20, initialProviderQuantity: 20 },
  { scenario: "old provider quantity below ATP", historicalProviderQuantity: 3, initialProviderQuantity: 3 },
  { scenario: "old provider quantity zero", historicalProviderQuantity: 0, initialProviderQuantity: 0 },
  // Negative Shopify availability cannot be stored as a verified nonnegative
  // observation. It must not be a prerequisite for replacing it with our ATP.
  { scenario: "no usable readback with negative provider stock", historicalProviderQuantity: null, initialProviderQuantity: -18 },
])("cutover composition with $scenario", ({ historicalProviderQuantity, initialProviderQuantity }) => {
  let database: InventoryCutoverTestDatabase;
  let dryRun: InventoryActivationDryRun;
  let prepared: InventoryActivationCommandResult;
  let now: Date;
  let recoveryRequest: PublicationReconciliationRequest;
  const recovery = () => new QuantityPublicationReconciliationService(new PostgresQuantityPublicationReconciliationRepository(database.pool), { now: () => now });
  beforeAll(async () => {
    database = await createInventoryCutoverTestDatabase(databaseUrl,disposable,cutoverCompositionBaseSql);
    await installCutoverCompositionMigrations(database.pool);
    await installLotCostAdmissionFixture(database.pool);
    await database.pool.query(readFileSync(resolve(process.cwd(), "migrations/0709_walmart_quantity_admission.sql"), "utf8"));
    await database.pool.query(readFileSync(resolve(process.cwd(), "migrations/0716_inventory_publication_reconciliation.sql"), "utf8"));
    await database.pool.query(cutoverCompositionSeedSql);
    // Production regression: sources are prepared as drafts, not pre-activated
    // by a fixture. Excluded mapping drafts must not enter the reviewed set.
    await database.pool.query(cutoverCompositionChannelSeed({ activeSource: false, explicitMembership: true }));
    await selectCompositionListing(database);
    await database.pool.query(`INSERT INTO warehouse.warehouses(id,code) VALUES(90,'EXTERNAL');
      INSERT INTO warehouse.fulfillment_nodes(code,name,node_type,warehouse_id,inventory_authority,fulfillment_authority,created_by)
        VALUES('EXTERNAL','Uncommissioned 3PL','third_party_logistics',90,'external_provider','external_provider','operator');
      INSERT INTO catalog.product_variants(id,product_id,sku) VALUES(102,20,'EXCLUDED-P5');
      INSERT INTO inventory.publication_variant_mapping_versions(publication_target_id,product_variant_id,version,external_inventory_item_id,external_sku,
        definition_hash,change_reason,idempotency_key,request_hash,created_by)
        VALUES(1,102,1,'excluded-item','EXCLUDED-P5',repeat('b',64),'Excluded draft','excluded-mapping',repeat('b',64),'operator');
      INSERT INTO inventory.publication_variant_mapping_heads(publication_target_id,product_variant_id,draft_mapping_id,revision,updated_by,update_reason)
        SELECT 1,102,id,1,'operator','Excluded draft' FROM inventory.publication_variant_mapping_versions WHERE product_variant_id=102;
      INSERT INTO inventory.publication_membership_versions(publication_target_id,product_variant_id,version,included,definition_hash,review_hash,created_by,created_at)
        VALUES(1,102,1,false,repeat('b',64),repeat('b',64),'operator',transaction_timestamp());
      INSERT INTO inventory.publication_membership_heads(publication_target_id,product_variant_id,active_version_id)
        SELECT 1,102,id FROM inventory.publication_membership_versions WHERE product_variant_id=102`);
    await seedSeparateExternalDestination(database);
    await database.pool.query(`INSERT INTO inventory.promise_safety_policy_versions(scope_key,scope_type,product_variant_id,warehouse_id,version,policy_mode,definition_hash,change_reason,idempotency_key,request_hash,created_by)
      VALUES('network:variant:101','network_variant',101,NULL,1,'off',repeat('e',64),'Test network SKU policy','composition-network-safety',repeat('e',64),'operator'),
        ('warehouse:1:variant:101','warehouse_variant',101,1,1,'off',repeat('f',64),'Test warehouse SKU policy','composition-warehouse-safety',repeat('f',64),'operator');
      INSERT INTO inventory.promise_safety_policy_heads(scope_key,draft_policy_id,revision,updated_by,update_reason)
        SELECT scope_key,id,0,'operator','Test complete safety scope locking' FROM inventory.promise_safety_policy_versions WHERE scope_key<>'business'`);
    await installCutoverAdmissionFixturePrerequisites(database.pool);
    await database.pool.query(readFileSync(resolve(process.cwd(),"migrations/236_inventory_cutover_admission.sql"),"utf8"));
    await database.pool.query(readFileSync(resolve(process.cwd(),"migrations/240_inventory_cutover_verified_opening.sql"),"utf8"));
    await installQuantityCutoverFixture(database.pool);
    dryRun = await seedCompositionReviewedDryRun(database.pool, historicalProviderQuantity);
    now = new Date(Date.parse(dryRun.completedAt)+10);
    // Durable process-loss history, not a fabricated terminal response. The
    // current quantity owner must supersede it explicitly before publication.
    const scope = { destinationKind: "channel_connection" as const, connectionId: 7, providerKey: "shopify" as const,
      providerScopeType: "location" as const, externalScopeId: "test-location", externalInventoryItemId: "test-item", productId: 20, productVariantId: 101 };
    for (const [index, state] of ["running", "uncertain"].entries()) {
      await database.pool.query(`INSERT INTO inventory.quantity_publication_attempts
        (owner_token,owner_kind,gate_epoch,scope_key,scope,affected_scope_keys,affected_scopes,state,started_at,error_code)
        VALUES($1,'legacy',0,$2,$3::jsonb,ARRAY[$2],$4::jsonb,$5,$6,'HISTORICAL_RESPONSE_LOST')`,
        [`10000000-0000-4000-8000-00000000000${index}`, quantityPublicationScopeLockKey(scope), JSON.stringify(scope), JSON.stringify([scope]), state, now]);
    }
  },30_000);
  afterAll(async () => { await database?.close(); });

  it("prepares actual post-reconstruction ATP without a historical provider cap", async () => {
    // Accepted physical demand arrives after the historical dry-run. Preparation
    // must allocate it along with existing custody, not publish the old17 units.
    await database.pool.query(`INSERT INTO oms.oms_orders(id,status) VALUES(2,'pending');
      INSERT INTO oms.oms_order_lines(id,order_id,product_variant_id,sku,requires_shipping,quantity,authority_fulfillable_quantity,wms_materialized_quantity,authorization_status)
        VALUES(12,2,101,'P5',true,2,2,2,'authorized');
      INSERT INTO wms.orders(id,warehouse_id,warehouse_status,on_hold,channel_id,source,external_order_id,oms_fulfillment_order_id,fulfillment_partition_key)
        VALUES(2,1,'ready',0,36,'shopify','example-2','fo-2','default');
      INSERT INTO wms.order_items(id,order_id,oms_order_line_id,source_item_id,sku,product_id,quantity,picked_quantity,fulfilled_quantity,status,on_hold,requires_shipping)
        VALUES(12,2,12,'source-12','P5',101,2,0,0,'pending',false,1)`);
    await saveCompositionQuantityOpening(database.pool);
    const service = new InventoryAvailabilityActivationService(new PostgresInventoryAvailabilityActivationRepository(database.pool),{ now:() => now });
    prepared = await service.prepare({ sourceDryRunId:dryRun.activationRunId,expectedDryRunResultHash:dryRun.resultHash,
      idempotencyKey:"composition-channel-prepare",reason:"Prepare one exact channel" },"operator");
    expect(prepared).toMatchObject({ state:"publishing",conservativePublicationRows:1,runtimeAuthority:"legacy" });
    expect((await database.pool.query("SELECT lifecycle_status,activated_by,activated_at FROM warehouse.fulfillment_nodes WHERE id=1")).rows)
      .toEqual([{ lifecycle_status: "draft", activated_by: null, activated_at: null }]);
    expect((await database.pool.query("SELECT desired_quantity::text,publication_phase,state FROM inventory.inventory_publication_outbox")).rows)
      .toEqual([{ desired_quantity:"14",publication_phase:"conservative",state:"queued" }]);
    expect((await database.pool.query("SELECT reserved_qty FROM inventory.inventory_levels")).rows).toEqual([{ reserved_qty:3 }]);
  });

  it("reviews old requests without writes and rejects live owners, stale evidence and unaudited SQL recovery", async () => {
    const before = (await database.pool.query("SELECT * FROM inventory.quantity_publication_attempts ORDER BY id")).rows;
    const review = await recovery().review({ activationRunId: prepared.activationRunId }, "operator");
    expect(review).toMatchObject({ ready: true, historicalOutcome: "unknown", publicationRows: 1, providerWriteAttempted: false });
    expect(review.attempts.map(row => row.state)).toEqual(["running", "uncertain"]);
    expect((await database.pool.query("SELECT * FROM inventory.quantity_publication_attempts ORDER BY id")).rows).toEqual(before);
    recoveryRequest = { activationRunId: prepared.activationRunId, expectedReviewHash: review.reviewHash,
      acceptUnknownRemoteOutcomes: true, reason: "Supersede obsolete local authority; remote outcomes remain unknown", idempotencyKey: "composition-reconcile" };
    await expect(recovery().reconcile({ ...recoveryRequest, expectedReviewHash: "0".repeat(64) }, "operator"))
      .rejects.toMatchObject({ code: "PUBLICATION_RECONCILIATION_REVIEW_CHANGED" });
    const owner = await database.pool.connect();
    try {
      await owner.query("SELECT pg_advisory_lock_shared(918419,0)");
      await expect(recovery().review({ activationRunId: prepared.activationRunId }, "operator")).rejects.toMatchObject({ code: "QUANTITY_PUBLICATION_DRAIN_BUSY" });
      await expect(recovery().reconcile(recoveryRequest, "operator")).rejects.toMatchObject({ code: "QUANTITY_PUBLICATION_DRAIN_BUSY" });
    } finally { await owner.query("SELECT pg_advisory_unlock_shared(918419,0)"); owner.release(); }
    const client = await database.pool.connect();
    try {
      await client.query("BEGIN");
      await acquireInventoryCutoverFenceInsideTransaction(client, { expectedAuthority: "legacy", expectedConfigurationRunId: prepared.activationRunId });
      await expect(client.query("UPDATE inventory.quantity_publication_attempts SET state='superseded_unknown' WHERE id=1"))
        .rejects.toMatchObject({ code: "23514" });
    } finally { await client.query("ROLLBACK"); client.release(); }
    expect((await database.pool.query("SELECT count(*)::int AS count FROM inventory.quantity_publication_reconciliations")).rows[0].count).toBe(0);
  });

  it("rolls back the whole recovery on audit failure, then commits concurrent retries exactly once without touching inventory", async () => {
    const before = (await database.pool.query("SELECT * FROM inventory.inventory_levels ORDER BY id")).rows;
    const ordersBefore = (await database.pool.query("SELECT * FROM wms.order_items ORDER BY id")).rows;
    await database.pool.query(`CREATE FUNCTION public.fail_reconciliation_event() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.evidence_payload->>'historicalOutcome'='unknown' THEN RAISE EXCEPTION 'test recovery audit failure'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER zz_reconciliation_event_failure BEFORE INSERT ON inventory.availability_activation_events FOR EACH ROW EXECUTE FUNCTION public.fail_reconciliation_event()`);
    try { await expect(recovery().reconcile(recoveryRequest, "operator")).rejects.toThrow("test recovery audit failure"); }
    finally { await database.pool.query("DROP TRIGGER zz_reconciliation_event_failure ON inventory.availability_activation_events; DROP FUNCTION public.fail_reconciliation_event()"); }
    expect((await database.pool.query("SELECT state FROM inventory.quantity_publication_attempts ORDER BY id")).rows).toEqual([{ state: "running" }, { state: "uncertain" }]);
    expect((await database.pool.query("SELECT count(*)::int AS count FROM inventory.quantity_publication_reconciliations")).rows[0].count).toBe(0);
    expect((await database.pool.query("SELECT count(*)::int AS count FROM inventory.quantity_publication_reconciliation_attempts")).rows[0].count).toBe(0);
    const results = await Promise.all([recovery().reconcile(recoveryRequest, "operator"), recovery().reconcile(recoveryRequest, "operator")]);
    expect(results.map(result => result.replay).sort()).toEqual([false, true]);
    expect(results[0].reconciliationId).toBe(results[1].reconciliationId);
    expect((await database.pool.query("SELECT state,completed_at,resolution_basis,error_code FROM inventory.quantity_publication_attempts ORDER BY id")).rows)
      .toEqual(Array.from({ length: 2 }, () => ({ state: "superseded_unknown", completed_at: null, resolution_basis: null, error_code: "HISTORICAL_RESPONSE_LOST" })));
    expect((await database.pool.query(`SELECT before_record->>'state' AS state FROM inventory.quantity_publication_reconciliation_attempts ORDER BY attempt_id`)).rows)
      .toEqual([{ state: "running" }, { state: "uncertain" }]);
    expect((await database.pool.query("SELECT * FROM inventory.inventory_levels ORDER BY id")).rows).toEqual(before);
    expect((await database.pool.query("SELECT * FROM wms.order_items ORDER BY id")).rows).toEqual(ordersBefore);
    expect((await database.pool.query("SELECT authority FROM inventory.availability_runtime_authority")).rows).toEqual([{ authority: "legacy" }]);
    expect((await database.pool.query("SELECT state FROM inventory.inventory_publication_outbox")).rows).toEqual([{ state: "queued" }]);
    const run = (await database.pool.query("SELECT state,provider_write_attempted FROM inventory.availability_activation_runs WHERE id=$1", [prepared.activationRunId])).rows[0];
    expect(run).toEqual({ state: "publishing", provider_write_attempted: false });
  });

  it("keeps historical outcomes immutable and cannot substitute recovery for fresh provider verification", async () => {
    await expect(recovery().reconcile(recoveryRequest, "other-operator")).rejects.toMatchObject({ code: "PUBLICATION_RECONCILIATION_REPLAY_CONFLICT" });
    await expect(database.pool.query("UPDATE inventory.quantity_publication_attempts SET state='succeeded',completed_at=transaction_timestamp() WHERE id=1"))
      .rejects.toMatchObject({ code: "23514" });
    await expect(database.pool.query("DELETE FROM inventory.quantity_publication_reconciliation_attempts")).rejects.toMatchObject({ code: "23514" });
    await expect(database.pool.query("TRUNCATE inventory.quantity_publication_reconciliation_attempts")).rejects.toMatchObject({ code: "23514" });
    await expect(database.pool.query("UPDATE inventory.quantity_publication_reconciliations SET reason='Rewrite history'"))
      .rejects.toMatchObject({ code: "23514" });
    const cutover = new InventoryCutoverCommitService(new PostgresInventoryCutoverCommitRepository(database.pool), { now: () => now });
    const review = await cutover.preview({ activationRunId: prepared.activationRunId }, "operator");
    expect(review.ready).toBe(false);
    expect(review.blockers).toContainEqual(expect.objectContaining({ code: "CUTOVER_CONSERVATIVE_PUBLICATION_PENDING" }));
    expect((await recovery().review({ activationRunId: prepared.activationRunId }, "operator")).ready).toBe(false);
    // Even an admitted caller cannot commit a receipt without its complete
    // retained before-images and attempt transitions.
    const client = await database.pool.connect();
    try {
      await client.query("BEGIN");
      await acquireInventoryCutoverFenceInsideTransaction(client, { expectedAuthority: "legacy", expectedConfigurationRunId: prepared.activationRunId });
      await client.query("SELECT pg_try_advisory_xact_lock(918419,0)");
      await client.query(`INSERT INTO inventory.quantity_publication_reconciliations
        (activation_run_id,gate_epoch,idempotency_key,actor,reason,request_hash,review_hash,review_payload,result_hash,result_payload,created_at)
        SELECT activation_run_id,gate_epoch,'orphan-test',actor,reason,request_hash,review_hash,review_payload,result_hash,result_payload,created_at
        FROM inventory.quantity_publication_reconciliations WHERE idempotency_key='composition-reconcile'`);
      await expect(client.query("COMMIT")).rejects.toMatchObject({ code: "23514" });
    } finally { await client.query("ROLLBACK"); client.release(); }
    expect((await database.pool.query("SELECT count(*)::int AS count FROM inventory.quantity_publication_reconciliations")).rows[0].count).toBe(1);
  });

  it("blocks commit after a mismatched send and verifies a retry using actual outbox owners", async () => {
    const outbox = new PostgresInventoryPublicationOutboxRepository(database.pool);
    const adapters = new InventoryPublicationTransportRegistry();
    let observed = initialProviderQuantity;
    let returnMismatchedReadback = true;
    let attemptToken = 1;
    const callOrder: string[] = [];
    const publishAbsolute = vi.fn(async (request:AbsoluteInventoryPublicationRequest) => {
      callOrder.push("publish");
      observed=request.desiredQuantity; return { publishedQuantity:observed,providerResponse:{ testOnly:true } };
    });
    adapters.register({ destinationKind:"channel_connection",providerKey:"shopify",supportedScopeTypes:["location"],publishAbsolute,
      readAbsolute:async () => {
        callOrder.push("read");
        return { observedQuantity: returnMismatchedReadback ? observed - 1 : observed, providerResponse:{ testOnly:true } };
      } });
    const service = new InventoryPublicationOutboxService(outbox,adapters,{ now:() => now },() => "composition-lease",
      new PostgresQuantityPublicationAdmission(database.pool,() => now,() => `00000000-0000-4000-8000-${String(attemptToken++).padStart(12,"0")}`));
    expect(await service.processDue({ batchSize:1,leaseSeconds:60 })).toEqual({ claimed:1,verified:0,failed:1,superseded:0 });
    const cutover = new InventoryCutoverCommitService(new PostgresInventoryCutoverCommitRepository(database.pool), { now:() => now });
    const blocked = await cutover.preview({ activationRunId:prepared.activationRunId }, "operator");
    expect(blocked.ready).toBe(false);
    expect(blocked.blockers).toContainEqual(expect.objectContaining({ code:"CUTOVER_CONSERVATIVE_PUBLICATION_PENDING" }));
    await expect(cutover.commit({ activationRunId:prepared.activationRunId, expectedAuthorityRevision:blocked.authorityRevision,
      expectedReviewHash:blocked.reviewHash, idempotencyKey:"composition-mismatched-send", reason:"Do not switch without exact verification" }, "operator"))
      .rejects.toMatchObject({ code:"CUTOVER_REVIEW_BLOCKED" });
    expect((await database.pool.query("SELECT authority FROM inventory.availability_runtime_authority")).rows).toEqual([{ authority:"legacy" }]);
    returnMismatchedReadback = false;
    expect(await service.processDue({ batchSize:1,leaseSeconds:60 })).toEqual({ claimed:0,verified:0,failed:0,superseded:0 });
    now = (await database.pool.query("SELECT available_at FROM inventory.inventory_publication_outbox")).rows[0].available_at;
    expect(await service.processDue({ batchSize:1,leaseSeconds:60 })).toEqual({ claimed:1,verified:1,failed:0,superseded:0 });
    expect(publishAbsolute).toHaveBeenCalledTimes(2);
    expect(publishAbsolute.mock.calls.map(([request]) => request.desiredQuantity)).toEqual([14, 14]);
    expect(callOrder).toEqual(["publish", "read", "publish", "read"]);
    expect(observed).toBe(14);
    expect((await database.pool.query("SELECT state FROM inventory.inventory_publication_outbox")).rows).toEqual([{ state:"verified" }]);
    expect((await database.pool.query("SELECT state FROM inventory.availability_activation_runs WHERE id=$1",[prepared.activationRunId])).rows)
      .toEqual([{ state:"publication_verified" }]);
    expect((await database.pool.query("SELECT owner_kind,state,resolution_basis FROM inventory.quantity_publication_attempts WHERE owner_kind='outbox' ORDER BY id")).rows)
      .toEqual(Array.from({ length:2 }, () => ({ owner_kind:"outbox",state:"succeeded",resolution_basis:"owner_completion" })));
  });

  it("compares the exact conservative readback with real cumulative-demand projection", async () => {
    const service = new InventoryCutoverCommitService(new PostgresInventoryCutoverCommitRepository(database.pool),{ now:() => now });
    const review = await service.preview({ activationRunId:prepared.activationRunId },"operator");
    expect(review.publicationRows).toEqual([{ publicationTargetId:1,productVariantId:101,desiredQuantity:"14" }]);
    expect(review.blockers).toEqual([]);
    expect(review.manifest.sourceNodes).toMatchObject([{ nodeId: 1, warehouseId: 1, lifecycleStatus: "draft", warehouseActive: 1 }]);
    expect(review.manifest.sourceNodes).toHaveLength(1);
    expect(review.manifest.selections.some(selection => selection.kind === "variant_mapping" && selection.key === "1:102")).toBe(false);
    const client = await database.pool.connect();
    try {
      await client.query("BEGIN");
      await expect(activateReviewedWarehouseSourcesInsideTransaction(client, review.manifest.sourceNodes!, { actor: "operator", occurredAt: now }))
        .rejects.toThrow("CUTOVER_EXCLUSIVE_ADMISSION_REQUIRED");
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
    await expect(database.pool.query(`UPDATE warehouse.fulfillment_nodes SET lifecycle_status='active',
      activated_by='operator',activated_at=transaction_timestamp() WHERE id=1`)).rejects.toThrow("CUTOVER_CONFIGURATION_FROZEN");
    expect((await database.pool.query("SELECT lifecycle_status FROM warehouse.fulfillment_nodes WHERE id=1")).rows)
      .toEqual([{ lifecycle_status: "draft" }]);
  });

  it("commits, publishes, verifies, finishes and replays with actual owners and immutable receipts", async () => {
    const clock={ now:() => now };
    const service=new InventoryCutoverCommitService(new PostgresInventoryCutoverCommitRepository(database.pool),clock);
    const review=await service.preview({ activationRunId:prepared.activationRunId },"operator");
    expect(review.blockers).toEqual([]);
    const request={ activationRunId:prepared.activationRunId,expectedAuthorityRevision:review.authorityRevision,
      expectedReviewHash:review.reviewHash,idempotencyKey:"composition-channel-commit",reason:"Commit reviewed complete demand" };
    await expect(service.commit({ ...request,expectedReviewHash:"0".repeat(64) },"operator")).rejects.toMatchObject({ code:"CUTOVER_REVIEW_CHANGED" });
    // A real operational change after review invalidates the hash even when
    // the observed conservative quantity remains below the new safe quantity.
    await database.pool.query("UPDATE inventory.inventory_levels SET variant_qty=21 WHERE id=10; UPDATE inventory.inventory_lots SET qty_on_hand=21 WHERE id=4");
    try { await expect(service.commit(request,"operator")).rejects.toMatchObject({ code:"CUTOVER_REVIEW_BLOCKED",
      context: { blockers: expect.arrayContaining([expect.objectContaining({ code: "CUTOVER_OPENING_EVIDENCE_CHANGED" })]) } }); }
    finally { await database.pool.query("UPDATE inventory.inventory_levels SET variant_qty=20 WHERE id=10; UPDATE inventory.inventory_lots SET qty_on_hand=20 WHERE id=4"); }
    // A real DB failure after all claim/authority/outbox changes must undo the
    // complete transaction. The existing production guards remain installed.
    await database.pool.query(`CREATE FUNCTION public.fail_composition_receipt() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'test receipt failure'; END $$;
      CREATE TRIGGER zz_composition_receipt_failure BEFORE INSERT ON inventory.availability_cutover_commits FOR EACH ROW EXECUTE FUNCTION public.fail_composition_receipt()`);
    try { await expect(service.commit(request,"operator")).rejects.toThrow("test receipt failure"); }
    finally { await database.pool.query("DROP TRIGGER zz_composition_receipt_failure ON inventory.availability_cutover_commits; DROP FUNCTION public.fail_composition_receipt()"); }
    expect((await database.pool.query("SELECT authority FROM inventory.availability_runtime_authority")).rows).toEqual([{ authority:"legacy" }]);
    expect((await database.pool.query("SELECT reserved_qty FROM inventory.inventory_levels")).rows).toEqual([{ reserved_qty:3 }]);
    expect((await database.pool.query("SELECT count(*)::int AS count FROM inventory.availability_claims")).rows[0].count).toBe(0);
    expect((await database.pool.query("SELECT count(*)::int AS count FROM inventory.inventory_publication_outbox WHERE publication_phase='full'")).rows[0].count).toBe(0);
    expect((await database.pool.query("SELECT lifecycle_status,activated_by,activated_at FROM warehouse.fulfillment_nodes WHERE id=1")).rows)
      .toEqual([{ lifecycle_status: "draft", activated_by: null, activated_at: null }]);
    const originalCosts=(await database.pool.query("SELECT * FROM oms.order_item_costs")).rows;
    const commits=await Promise.allSettled([service.commit(request,"operator"),service.commit(request,"operator")]);
    expect(commits.map(result => result.status)).toEqual(["fulfilled","fulfilled"]);
    expect(commits.flatMap(result => result.status==="fulfilled" ? [result.value.alreadyApplied] : []).sort()).toEqual([false,true]);
    const committed=commits.flatMap(result => result.status==="fulfilled" && !result.value.alreadyApplied ? [result.value] : [])[0];
    expect(committed).toMatchObject({ runtimeAuthority:"canonical",authorityRevision:"2",fullPublicationRows:1,publicationVerification:"pending" });
    expect(committed.activatedFulfillmentNodeIds).toEqual([1]);
    expect((await database.pool.query(`SELECT selection_manifest,result_payload FROM inventory.availability_cutover_commits
      WHERE activation_run_id=$1`, [prepared.activationRunId])).rows[0]).toMatchObject({
      selection_manifest: { sourceNodes: [{ nodeId: 1, warehouseId: 1, lifecycleStatus: "draft", warehouseActive: 1 }] },
      result_payload: { activatedFulfillmentNodeIds: [1] },
    });
    expect((await database.pool.query("SELECT id,lifecycle_status,activated_by FROM warehouse.fulfillment_nodes ORDER BY id")).rows)
      .toEqual([{ id: 1, lifecycle_status: "active", activated_by: "operator" }, { id: 2, lifecycle_status: "draft", activated_by: null }]);
    expect((await database.pool.query("SELECT lifecycle_status FROM inventory.publication_variant_mapping_versions WHERE product_variant_id=102")).rows)
      .toEqual([{ lifecycle_status: "draft" }]);
    expect((await database.pool.query("SELECT state,revision::text FROM inventory.inventory_publication_targets WHERE id=2")).rows)
      .toEqual([{ state:"live",revision:"3" }]);
    expect((await database.pool.query("SELECT reserved_qty,picked_qty,variant_qty FROM inventory.inventory_levels")).rows)
      .toEqual([{ reserved_qty:6,picked_qty:2,variant_qty:20 }]);
    expect((await database.pool.query("SELECT count(*)::int AS count FROM inventory.availability_claims")).rows[0].count).toBe(2);
    expect((await database.pool.query("SELECT * FROM oms.order_item_costs")).rows).toEqual(originalCosts);
    expect(await service.commit(request,"operator")).toEqual({ ...committed,alreadyApplied:true });
    const completion=new InventoryCutoverCompletionService(new PostgresInventoryCutoverCompletionRepository(database.pool),clock);
    const pending=await completion.verify({ activationRunId:prepared.activationRunId },"operator");
    expect(pending.ready).toBe(false);
    await expect(completion.finish({ activationRunId:prepared.activationRunId,expectedVerificationHash:pending.verificationHash,
      idempotencyKey:"composition-premature-finish",reason:"Must not unlock before verification" },"operator"))
      .rejects.toMatchObject({ code:"CUTOVER_FULL_PUBLICATION_NOT_VERIFIED" });
    const transport=new InventoryPublicationTransportRegistry();
    // The runtime publisher stamps its actual enqueue time. Advance the injected
    // worker clock to the persisted schedule rather than pretending it is due.
    now = new Date(Math.max(now.getTime()+1,(await database.pool.query<{ due: Date }>("SELECT MAX(available_at) AS due FROM inventory.inventory_publication_outbox WHERE publication_phase='full'")).rows[0].due.getTime()+10));
    const publish=vi.fn(async (input:AbsoluteInventoryPublicationRequest) => ({ publishedQuantity:input.desiredQuantity,providerResponse:{ testOnly:true } }));
    let observedQuantity=14;
    let attemptToken=3;
    transport.register({ destinationKind:"channel_connection",providerKey:"shopify",supportedScopeTypes:["location"],publishAbsolute:publish,
      readAbsolute:async () => ({ observedQuantity,providerResponse:{ testOnly:true } }) });
    const publisher=new InventoryPublicationOutboxService(new PostgresInventoryPublicationOutboxRepository(database.pool),transport,clock,() => "composition-full-lease",
      new PostgresQuantityPublicationAdmission(database.pool,() => now,() => `00000000-0000-4000-8000-${String(attemptToken++).padStart(12,"0")}`));
    expect(await publisher.processDue({ batchSize:1 })).toEqual({ claimed:1,verified:1,failed:0,superseded:0 });
    expect(publish).toHaveBeenCalledOnce();
    let verification=await completion.verify({ activationRunId:prepared.activationRunId },"operator");
    expect(verification).toMatchObject({ ready:true,verifiedPublicationRows:1,blockers:[] });
    const initialVerification=verification;
    const immutableCommit=(await database.pool.query("SELECT publication_manifest,publication_manifest_hash FROM inventory.availability_cutover_commits")).rows;
    // Accepted demand continues while configuration stays frozen. Claim and
    // publish through real canonical owners: the initial14 proof cannot approve
    // a successor13 promise until that new exact revision is observed.
    await database.pool.query(`INSERT INTO oms.oms_orders(id,status) VALUES(3,'pending');
      INSERT INTO oms.oms_order_lines(id,order_id,product_variant_id,sku,requires_shipping,quantity,authority_fulfillable_quantity,wms_materialized_quantity,authorization_status)
        VALUES(13,3,101,'P5',true,1,1,1,'authorized');
      INSERT INTO wms.orders(id,warehouse_id,warehouse_status,on_hold,channel_id,source,external_order_id,oms_fulfillment_order_id,fulfillment_partition_key)
        VALUES(3,1,'ready',0,36,'shopify','example-3','fo-3','default');
      INSERT INTO wms.order_items(id,order_id,oms_order_line_id,source_item_id,sku,product_id,quantity,picked_quantity,fulfilled_quantity,status,on_hold,requires_shipping)
        VALUES(13,3,13,'source-13','P5',101,1,0,0,'pending',false,1)`);
    await new PostgresInventoryAvailabilityClaimRepository(new PostgresCanonicalClaimInventoryRepository(),database.pool,() => now)
      .claimOrder({ orderId:3,idempotencyKey:"composition-post-cutover-demand",actor:"operator",reason:"New demand during full publication verification" });
    expect((await database.pool.query("SELECT scope_key FROM inventory.promise_safety_policy_heads WHERE active_policy_id IS NOT NULL ORDER BY scope_key")).rows)
      .toEqual([{ scope_key:"business" },{ scope_key:"network:variant:101" },{ scope_key:"warehouse:1:variant:101" }]);
    const current=await createAuthorityAwareInventoryPublicationService(database.pool).publishProduct({ productId:20,dryRun:false,
      triggeredBy:"composition_new_order" },async () => { throw new Error("Canonical publication must not call legacy."); });
    expect(current.authority).toBe("canonical");
    const successorPending=await completion.verify({ activationRunId:prepared.activationRunId },"operator");
    expect(successorPending.ready).toBe(false);
    expect(successorPending.publicationRows).toMatchObject([{ desiredQuantity:"13",observedQuantity:"14",state:"queued" }]);
    await expect(completion.finish({ activationRunId:prepared.activationRunId,expectedVerificationHash:initialVerification.verificationHash,
      idempotencyKey:"composition-stale-initial-finish",reason:"Old initial publication cannot finish a newer pending quantity" },"operator"))
      .rejects.toMatchObject({ code:"CUTOVER_FULL_PUBLICATION_NOT_VERIFIED" });
    observedQuantity=13;
    now=new Date(Math.max(now.getTime()+1,(await database.pool.query<{ due:Date }>("SELECT MAX(available_at) AS due FROM inventory.inventory_publication_outbox WHERE publication_phase='full'")).rows[0].due.getTime()+10));
    expect(await publisher.processDue({ batchSize:1 })).toEqual({ claimed:1,verified:1,failed:0,superseded:0 });
    verification=await completion.verify({ activationRunId:prepared.activationRunId },"operator");
    expect(verification).toMatchObject({ ready:true,verifiedPublicationRows:1,blockers:[],publicationRows:[{ desiredQuantity:"13",observedQuantity:"13",state:"verified" }] });
    expect((await database.pool.query("SELECT publication_manifest,publication_manifest_hash FROM inventory.availability_cutover_commits")).rows).toEqual(immutableCommit);
    expect((await database.pool.query("SELECT desired_quantity::text,publication_target_revision_snapshot::text FROM inventory.inventory_publication_outbox WHERE publication_phase='full' ORDER BY desired_revision")).rows)
      .toEqual([{ desired_quantity:"14",publication_target_revision_snapshot:"3" },{ desired_quantity:"13",publication_target_revision_snapshot:"3" }]);
    expect(publish).toHaveBeenCalledTimes(2);
    const finish={ activationRunId:prepared.activationRunId,expectedVerificationHash:verification.verificationHash,
      idempotencyKey:"composition-channel-finish",reason:"Finish verified exact channel" };
    await expect(completion.finish({ ...finish,expectedVerificationHash:"0".repeat(64) },"operator")).rejects.toMatchObject({ code:"CUTOVER_VERIFICATION_CHANGED" });
    const finishes=await Promise.allSettled([completion.finish(finish,"operator"),completion.finish(finish,"operator")]);
    expect(finishes.map(result => result.status)).toEqual(["fulfilled","fulfilled"]);
    const finished=finishes.flatMap(result => result.status==="fulfilled" && !result.value.alreadyApplied ? [result.value] : [])[0];
    expect(finishes.flatMap(result => result.status==="fulfilled" ? [result.value.alreadyApplied] : []).sort()).toEqual([false,true]);
    expect(finished).toMatchObject({ configurationFreezeReleased:true,verifiedPublicationRows:1 });
    expect(await completion.finish(finish,"operator")).toEqual({ ...finished,alreadyApplied:true });
    // The immutable reconciliation retry receipt remains available after the
    // configuration freeze and publication gate have been released.
    expect(await recovery().reconcile(recoveryRequest, "operator")).toMatchObject({ replay: true, historicalOutcome: "unknown" });
    expect((await database.pool.query("SELECT activation_run_id FROM inventory.quantity_publication_gate")).rows).toEqual([{ activation_run_id:null }]);
    expect((await database.pool.query("SELECT count(*)::int AS count FROM inventory.availability_activation_freezes WHERE released_at IS NULL")).rows[0].count).toBe(0);
    expect((await database.pool.query("SELECT count(*)::int AS count FROM inventory.quantity_publication_catchup WHERE completed_revision<revision")).rows[0].count).toBe(1);
    await expect(database.pool.query("UPDATE inventory.availability_cutover_commits SET reason='rewrite'")).rejects.toThrow("append-only");
    const claimId=(await database.pool.query<{ id:string }>("SELECT id::text FROM inventory.availability_claims WHERE order_id=1")).rows[0].id;
    const picker=new PostgresInventoryAvailabilityClaimRepository(new PostgresCanonicalClaimInventoryRepository(),database.pool,() => now);
    const pick={ claimId,orderItemId:11,warehouseLocationId:100,quantity:"4",locationStrategy:"strict" as const,
      idempotencyKey:"composition-pick-after-finish",actor:"picker",reason:"Complete imported partial custody",
      wmsProgress:{ expectedStatus:"pending" as const,expectedPickedQuantity:2,targetStatus:"completed" as const,targetPickedQuantity:6 } };
    await picker.pickClaimLine(pick);
    expect((await database.pool.query("SELECT variant_qty,reserved_qty,picked_qty FROM inventory.inventory_levels")).rows)
      .toEqual([{ variant_qty:16,reserved_qty:3,picked_qty:6 }]);
    expect((await database.pool.query("SELECT id,qty,total_cost_mills::text FROM oms.order_item_costs ORDER BY id")).rows)
      .toEqual([{ id:9,qty:2,total_cost_mills:"18014398509481990" },{ id:100,qty:4,total_cost_mills:"36028797018963980" }]);
    await expect(picker.pickClaimLine(pick)).resolves.toMatchObject({ idempotentReplay:true });
    expect((await database.pool.query("SELECT count(*)::int AS count FROM oms.order_item_costs")).rows[0].count).toBe(2);
  },20_000);

  it("plans current canonical listing quantity and rejects forged, expired and superseded outbox leases before HTTP", async () => {
    let token=10;
    const admission=new PostgresQuantityPublicationAdmission(database.pool,() => now,
      () => `00000000-0000-4000-8000-${String(token++).padStart(12,"0")}`);
    const scope={ destinationKind:"channel_connection" as const,connectionId:7,providerKey:"shopify" as const,
      providerScopeType:"location" as const,externalScopeId:"test-location",externalInventoryItemId:"test-item",productId:20,productVariantId:101 };
    const publication=createAuthorityAwareInventoryPublicationService(database.pool);
    async function currentPlan() {
      await publication.publishProduct({ productId:20,dryRun:false,triggeredBy:"composition_listing_current" },
        async () => { throw new Error("Canonical listing cannot call legacy."); });
      const latest=(await database.pool.query<{ id:string;quantity:string;available_at:Date }>(
        "SELECT id::text,desired_quantity::text AS quantity,available_at FROM inventory.inventory_publication_outbox WHERE publication_target_id=1 ORDER BY desired_revision DESC LIMIT 1")).rows[0];
      return { outboxId:latest.id,quantity:Number(latest.quantity),availableAt:latest.available_at };
    }
    const listingHttp=vi.fn(async (quantity:number|null) => quantity);
    await expect(admission.runListing(scope,currentPlan,listingHttp)).resolves.toBe(13);
    expect(listingHttp).toHaveBeenCalledExactlyOnceWith(13);

    async function acceptOne(orderId:number,lineId:number) {
      await database.pool.query("INSERT INTO oms.oms_orders(id,status) VALUES($1,'pending')",[orderId]);
      await database.pool.query(`INSERT INTO oms.oms_order_lines(id,order_id,product_variant_id,sku,requires_shipping,quantity,authority_fulfillable_quantity,wms_materialized_quantity,authorization_status)
        VALUES($1,$2,101,'P5',true,1,1,1,'authorized')`,[lineId,orderId]);
      await database.pool.query(`INSERT INTO wms.orders(id,warehouse_id,warehouse_status,on_hold,channel_id,source,external_order_id,oms_fulfillment_order_id,fulfillment_partition_key)
        VALUES($1,1,'ready',0,36,'shopify',$2,$3,'default')`,[orderId,`example-${orderId}`,`fo-${orderId}`]);
      await database.pool.query(`INSERT INTO wms.order_items(id,order_id,oms_order_line_id,source_item_id,sku,product_id,quantity,picked_quantity,fulfilled_quantity,status,on_hold,requires_shipping)
        VALUES($1::integer,$2,$1::bigint,$3,'P5',101,1,0,0,'pending',false,1)`,[lineId,orderId,`source-${lineId}`]);
      await new PostgresInventoryAvailabilityClaimRepository(new PostgresCanonicalClaimInventoryRepository(),database.pool,() => now)
        .claimOrder({ orderId,idempotencyKey:`composition-admission-demand-${orderId}`,actor:"operator",reason:"New accepted order validates current publication leases" });
    }
    await acceptOne(4,14);
    const planned=await currentPlan();
    expect(planned.quantity).toBe(12);
    now=new Date(planned.availableAt.getTime()+10);
    const store=new PostgresInventoryPublicationOutboxRepository(database.pool);
    const leases=await store.claimDue({ batchSize:1,leaseSeconds:30,leaseToken:"composition-exact-lease",now });
    expect(leases).toHaveLength(1);
    const leased=leases[0];
    expect(leased.desiredQuantity).toBe("12");
    const provider=vi.fn(async () => ({ published:true }));
    await expect(admission.runOutbox({ ...leased,leaseToken:"forged-token" },provider))
      .rejects.toMatchObject({ code:"PUBLICATION_OUTBOX_AUTHORIZATION_INVALID" });
    const expiredAdmission=new PostgresQuantityPublicationAdmission(database.pool,() => new Date(now.getTime()+31_000),
      () => "00000000-0000-4000-8000-000000000099");
    await expect(expiredAdmission.runOutbox(leased,provider)).rejects.toMatchObject({ code:"PUBLICATION_OUTBOX_AUTHORIZATION_INVALID" });
    await acceptOne(5,15);
    expect((await currentPlan()).quantity).toBe(11);
    await expect(admission.runOutbox(leased,provider)).rejects.toMatchObject({ code:"PUBLICATION_OUTBOX_AUTHORIZATION_INVALID" });
    expect(provider).not.toHaveBeenCalled();
  },20_000);
  it("atomically applies a product draft with channel publication and rolls back receipt failures", async () => {
    await proveRoutineDefinitionApply(database);
  }, 20000);
  it("reviews and atomically applies channel rules, source overrides and inheritance with one durable retry", async () => {
    const service = new ChannelDefinitionService(new PostgresChannelDefinitionStore(database.pool));
    const stock = (await database.pool.query("SELECT * FROM inventory.inventory_levels ORDER BY id")).rows;
    const claims = (await database.pool.query("SELECT * FROM inventory.availability_claims ORDER BY id")).rows;
    const authority = (await database.pool.query("SELECT * FROM inventory.availability_runtime_authority")).rows;
    const targets = (await database.pool.query("SELECT * FROM inventory.inventory_publication_targets ORDER BY id")).rows;
    await database.pool.query(`INSERT INTO warehouse.fulfillment_nodes(code,name,node_type,warehouse_id,inventory_authority,fulfillment_authority,created_by)
      VALUES('SECOND','Second warehouse','internal_warehouse',2,'echelon','echelon','operator')`);
    const node = (await database.pool.query("SELECT id FROM warehouse.fulfillment_nodes WHERE code='SECOND'")).rows[0].id;
    const policy = (await database.pool.query(`INSERT INTO inventory.channel_exposure_policy_versions
      (scope_key,channel_id,scope_type,product_id,product_variant_id,version,source_fulfillment_node_ids,share_bps,definition_hash,change_reason,idempotency_key,request_hash,created_by)
      VALUES('channel:36:variant:101',36,'variant',20,101,1,$1,5000,repeat('1',64),'Scoped supply','channel-supply',repeat('1',64),'operator') RETURNING id`, [[node]])).rows[0];
    await database.pool.query(`INSERT INTO inventory.channel_exposure_policy_heads(scope_key,channel_id,draft_policy_id,revision,updated_by,update_reason)
      VALUES('channel:36:variant:101',36,$1,1,'operator','Scoped supply')`, [policy.id]);
    expect((await database.pool.query("SELECT fulfillment_node_id FROM inventory.channel_policy_source_node_references WHERE policy_id=$1", [policy.id])).rows)
      .toEqual([{ fulfillment_node_id: node }]);
    await expect(database.pool.query("DELETE FROM warehouse.fulfillment_nodes WHERE id=$1", [node])).rejects.toMatchObject({ code: "23503" });
    await expect(database.pool.query("DELETE FROM inventory.channel_policy_source_node_references WHERE policy_id=$1", [policy.id]))
      .rejects.toThrow("maintained by their policy version");
    await database.pool.query("UPDATE warehouse.fulfillment_nodes SET lifecycle_status='active',activated_by='operator',activated_at=transaction_timestamp() WHERE id=$1", [node]);
    const review = await service.review({ channelId:36 });
    expect(review).toMatchObject({ ready:true,affectedProductIds:[20,30],blockers:[] });
    expect(review.quantities.find(row => row.variantId===101)).toMatchObject({ targetId:1,proposed:"0",warehouses:[{ warehouseId:2,available:"0" }] });
    expect((await service.review({ channelId:36 })).reviewHash).toBe(review.reviewHash);
    const command = { channelId:36,expectedReviewHash:review.reviewHash,idempotencyKey:"channel-apply" };
    await expect(service.apply({ ...command,expectedReviewHash:"0".repeat(64) },"operator")).rejects.toMatchObject({ code:"CHANNEL_DEFINITION_REVIEW_STALE" });
    const outbox = (await database.pool.query("SELECT * FROM inventory.inventory_publication_outbox ORDER BY id")).rows;
    await database.pool.query(`CREATE FUNCTION inventory.test_channel_receipt_failure() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'synthetic channel receipt failure'; END $$;
      CREATE TRIGGER test_channel_receipt_failure BEFORE INSERT ON inventory.channel_definition_applications
      FOR EACH ROW EXECUTE FUNCTION inventory.test_channel_receipt_failure()`);
    try { await expect(service.apply(command,"operator")).rejects.toThrow("synthetic channel receipt failure"); }
    finally { await database.pool.query("DROP TRIGGER test_channel_receipt_failure ON inventory.channel_definition_applications; DROP FUNCTION inventory.test_channel_receipt_failure()"); }
    expect((await database.pool.query("SELECT lifecycle_status FROM inventory.channel_exposure_policy_versions WHERE id=$1",[policy.id])).rows[0].lifecycle_status).toBe("draft");
    expect((await database.pool.query("SELECT * FROM inventory.inventory_publication_outbox ORDER BY id")).rows).toEqual(outbox);
    const results = await Promise.all([service.apply(command,"operator"),service.apply(command,"operator")]);
    expect(results.map(result => result.alreadyApplied).sort()).toEqual([false,true]);
    expect((await service.progress({ channelId:36 }))?.publications.find(row => row.variantId===101)).toMatchObject({ desiredQuantity:"0" });
    await expect(service.apply(command,"another-user")).rejects.toMatchObject({ code:"CHANNEL_DEFINITION_COMMAND_CONFLICT" });
    await expect(database.pool.query("UPDATE inventory.channel_definition_applications SET actor='forged'")).rejects.toThrow("immutable");
    await expect(database.pool.query("UPDATE inventory.channel_exposure_policy_versions SET source_fulfillment_node_ids=ARRAY[1] WHERE id=$1",[policy.id])).rejects.toThrow(/immutable|invalid channel exposure lifecycle transition/);
    await expect(database.pool.query("DELETE FROM warehouse.fulfillment_nodes WHERE id=$1",[node])).rejects.toThrow("cannot be deleted");
    const tombstone = (await database.pool.query(`INSERT INTO inventory.channel_exposure_policy_versions
      (scope_key,channel_id,scope_type,product_id,product_variant_id,version,inherit_all,definition_hash,change_reason,idempotency_key,request_hash,created_by,supersedes_policy_id)
      VALUES('channel:36:variant:101',36,'variant',20,101,2,true,repeat('2',64),'Restore inheritance','channel-inherit',repeat('2',64),'operator',$1) RETURNING id`,[policy.id])).rows[0];
    await database.pool.query("UPDATE inventory.channel_exposure_policy_heads SET draft_policy_id=$1,revision=revision+1 WHERE scope_key='channel:36:variant:101'",[tombstone.id]);
    const inherited = await service.review({ channelId:36 });
    expect(inherited.ready).toBe(true);
    expect(inherited.quantities[0].warehouses.map(row => row.warehouseId)).toEqual([1]);
    expect(BigInt(inherited.quantities[0].proposed)).toBeGreaterThan(BigInt(0));
    await service.apply({ channelId:36,expectedReviewHash:inherited.reviewHash,idempotencyKey:"channel-inherit-apply" },"operator");
    await database.pool.query("UPDATE warehouse.fulfillment_nodes SET lifecycle_status='retired',retired_by='operator',retired_at=clock_timestamp() WHERE id=$1", [node]);
    await database.pool.query("UPDATE inventory.channel_exposure_policy_versions SET lifecycle_status='retired',retired_by='operator',retired_at=clock_timestamp() WHERE id=$1", [policy.id]);
    expect((await database.pool.query("SELECT fulfillment_node_id FROM inventory.channel_policy_source_node_references WHERE policy_id=$1", [policy.id])).rows)
      .toEqual([{ fulfillment_node_id: node }]);
    expect((await database.pool.query("SELECT * FROM inventory.inventory_levels ORDER BY id")).rows).toEqual(stock);
    expect((await database.pool.query("SELECT * FROM inventory.availability_claims ORDER BY id")).rows).toEqual(claims);
    expect((await database.pool.query("SELECT * FROM inventory.availability_runtime_authority")).rows).toEqual(authority);
    expect((await database.pool.query("SELECT * FROM inventory.inventory_publication_targets ORDER BY id")).rows).toEqual(targets);
  },30000);
  it("does not silently redirect an established marketplace identity", async () => {
    await database.pool.query(`WITH inserted AS (INSERT INTO inventory.publication_variant_mapping_versions
      (publication_target_id,product_variant_id,version,external_inventory_item_id,external_sku,definition_hash,
       change_reason,idempotency_key,request_hash,created_by,supersedes_mapping_id)
      SELECT 1,101,version+1,'replacement-item-101','P5',repeat('3',64),'Remap','remap',repeat('3',64),'operator',id
      FROM inventory.publication_variant_mapping_versions WHERE id=(SELECT active_mapping_id FROM inventory.publication_variant_mapping_heads WHERE publication_target_id=1 AND product_variant_id=101)
      RETURNING id) UPDATE inventory.publication_variant_mapping_heads SET draft_mapping_id=(SELECT id FROM inserted),revision=revision+1
      WHERE publication_target_id=1 AND product_variant_id=101`);
    const service = new ChannelDefinitionService(new PostgresChannelDefinitionStore(database.pool));
    const review = await service.review({ channelId:36 });
    expect(review.ready).toBe(false);
    expect(review.blockers.some(message => message.includes("retiring its previous identity"))).toBe(true);
    await expect(service.apply({ channelId:36,expectedReviewHash:review.reviewHash,idempotencyKey:"reject-retarget" },"operator"))
      .rejects.toMatchObject({ code:"CHANNEL_DEFINITION_REVIEW_BLOCKED" });
  });
  it("applies one saved SKU rule alone while the channel's other saved change still blocks the whole-channel review", async () => {
    const channelService = new ChannelDefinitionService(new PostgresChannelDefinitionStore(database.pool));
    // The previous test left an identity-redirect draft on channel 36 (owner report 2026-11-07: unrelated drafts blocked one SKU).
    expect((await channelService.review({ channelId:36 })).ready).toBe(false);
    const service = new ChannelRuleService(new PostgresChannelRuleStore(database.pool), { now:() => now });
    const authority = (await database.pool.query("SELECT * FROM inventory.availability_runtime_authority")).rows;
    const targets = (await database.pool.query("SELECT * FROM inventory.inventory_publication_targets ORDER BY id")).rows;
    const scope = { scopeType:"variant" as const, channelId:36, productId:20, productVariantId:101 };
    async function saveDraft(values: { eligible?: boolean; sourceNodeIds?: number[] }, hashDigit: string) {
      const head = (await database.pool.query<{ active_policy_id:number; version:number }>(`SELECT h.active_policy_id,v.version
        FROM inventory.channel_exposure_policy_heads h JOIN inventory.channel_exposure_policy_versions v ON v.id=h.active_policy_id
        WHERE h.scope_key='channel:36:variant:101'`)).rows[0];
      const draft = (await database.pool.query<{ id:number }>(`INSERT INTO inventory.channel_exposure_policy_versions
        (scope_key,channel_id,scope_type,product_id,product_variant_id,version,eligible,source_fulfillment_node_ids,definition_hash,change_reason,idempotency_key,request_hash,created_by,supersedes_policy_id)
        VALUES('channel:36:variant:101',36,'variant',20,101,$1,$2,$3,repeat($4,64),'One SKU rule',$5,repeat($4,64),'operator',$6) RETURNING id`,
      [head.version+1, values.eligible ?? null, values.sourceNodeIds ?? null, hashDigit, `rule-draft-${hashDigit}`, head.active_policy_id])).rows[0];
      const revision = (await database.pool.query<{ revision:string }>(`UPDATE inventory.channel_exposure_policy_heads
        SET draft_policy_id=$1,revision=revision+1 WHERE scope_key='channel:36:variant:101' RETURNING revision::text`, [draft.id])).rows[0].revision;
      return { scope, draftPolicyId:draft.id, expectedHeadRevision:revision, expectedDefinitionHash:hashDigit.repeat(64) };
    }
    // Stop selling this SKU on channel 36 only.
    const selection = await saveDraft({ eligible:false }, "7");
    const review = await service.review(selection);
    expect(review).toMatchObject({ ready:true, blockers:[], productId:20, scopeKey:"channel:36:variant:101",
      change:{ selection:{ kind:"channel_policy", key:"channel:36:variant:101", definitionId:selection.draftPolicyId } } });
    const row = review.quantities.find(item => item.targetId===1 && item.variantId===101)!;
    expect(row.proposed).toBe("0");
    expect(BigInt(row.current ?? "0")).toBeGreaterThan(BigInt(0));
    // Configuration is pinned, stock is not: an accepted order claimed between Review and Apply
    // (through the real claim owner; direct level writes are refused by the quantity ledger) keeps the review valid.
    await database.pool.query("INSERT INTO oms.oms_orders(id,status) VALUES(6,'pending')");
    await database.pool.query(`INSERT INTO oms.oms_order_lines(id,order_id,product_variant_id,sku,requires_shipping,quantity,authority_fulfillable_quantity,wms_materialized_quantity,authorization_status)
      VALUES(16,6,101,'P5',true,1,1,1,'authorized')`);
    await database.pool.query(`INSERT INTO wms.orders(id,warehouse_id,warehouse_status,on_hold,channel_id,source,external_order_id,oms_fulfillment_order_id,fulfillment_partition_key)
      VALUES(6,1,'ready',0,36,'shopify','example-6','fo-6','default')`);
    await database.pool.query(`INSERT INTO wms.order_items(id,order_id,oms_order_line_id,source_item_id,sku,product_id,quantity,picked_quantity,fulfilled_quantity,status,on_hold,requires_shipping)
      VALUES(16,6,16,'source-16','P5',101,1,0,0,'pending',false,1)`);
    await new PostgresInventoryAvailabilityClaimRepository(new PostgresCanonicalClaimInventoryRepository(),database.pool,() => now)
      .claimOrder({ orderId:6,idempotencyKey:"rule-review-demand-6",actor:"operator",reason:"Stock moves between rule review and apply" });
    expect((await service.review(selection)).reviewHash).toBe(review.reviewHash);
    const claims = (await database.pool.query("SELECT * FROM inventory.availability_claims ORDER BY id")).rows;
    const stock = (await database.pool.query("SELECT * FROM inventory.inventory_levels ORDER BY id")).rows;
    const command = { ...selection, expectedReviewHash:review.reviewHash, idempotencyKey:"rule-apply" };
    await expect(service.apply({ ...command, expectedReviewHash:"0".repeat(64) },"operator")).rejects.toMatchObject({ code:"CHANNEL_RULE_REVIEW_STALE" });
    const outbox = (await database.pool.query("SELECT * FROM inventory.inventory_publication_outbox ORDER BY id")).rows;
    await database.pool.query(`CREATE FUNCTION inventory.test_rule_receipt_failure() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'synthetic rule receipt failure'; END $$;
      CREATE TRIGGER test_rule_receipt_failure BEFORE INSERT ON inventory.channel_definition_applications
      FOR EACH ROW EXECUTE FUNCTION inventory.test_rule_receipt_failure()`);
    try { await expect(service.apply(command,"operator")).rejects.toThrow("synthetic rule receipt failure"); }
    finally { await database.pool.query("DROP TRIGGER test_rule_receipt_failure ON inventory.channel_definition_applications; DROP FUNCTION inventory.test_rule_receipt_failure()"); }
    expect((await database.pool.query("SELECT lifecycle_status FROM inventory.channel_exposure_policy_versions WHERE id=$1",[selection.draftPolicyId])).rows[0].lifecycle_status).toBe("draft");
    expect((await database.pool.query("SELECT * FROM inventory.inventory_publication_outbox ORDER BY id")).rows).toEqual(outbox);
    const results = await Promise.all([service.apply(command,"operator"),service.apply(command,"operator")]);
    expect(results.map(result => result.alreadyApplied).sort()).toEqual([false,true]);
    expect(results[0]).toMatchObject({ channelId:36, scopeKey:"channel:36:variant:101", productId:20, policyId:selection.draftPolicyId, changedDefinitions:1 });
    // Only this rule was promoted; the channel's other saved change is untouched and still pending.
    expect((await database.pool.query("SELECT active_policy_id,draft_policy_id FROM inventory.channel_exposure_policy_heads WHERE scope_key='channel:36:variant:101'")).rows)
      .toEqual([{ active_policy_id:selection.draftPolicyId, draft_policy_id:null }]);
    expect((await database.pool.query("SELECT draft_mapping_id IS NOT NULL AS pending FROM inventory.publication_variant_mapping_heads WHERE publication_target_id=1 AND product_variant_id=101")).rows)
      .toEqual([{ pending:true }]);
    expect((await service.progress("channel:36:variant:101"))?.publications.find(item => item.targetId===1 && item.variantId===101)).toMatchObject({ desiredQuantity:"0" });
    // The whole-channel progress reads the same append-only receipt.
    expect((await channelService.progress({ channelId:36 }))?.receipt.reviewHash).toBe(review.reviewHash);
    await expect(service.apply(command,"another-user")).rejects.toMatchObject({ code:"CHANNEL_RULE_COMMAND_CONFLICT" });
    // The applied draft is no longer a draft: its old selection cannot be reviewed again.
    await expect(service.review(selection)).rejects.toMatchObject({ code:"CHANNEL_RULE_DRAFT_CHANGED" });
    // A rule that creates its own problem (supply from an uncommissioned warehouse) is blocked and changes nothing.
    const external = (await database.pool.query<{ id:number }>("SELECT id FROM warehouse.fulfillment_nodes WHERE code='EXTERNAL'")).rows[0].id;
    const blockedSelection = await saveDraft({ sourceNodeIds:[external] }, "8");
    // The SKU key does not name the product, so a draft is never reviewed under another product.
    await expect(service.review({ ...blockedSelection, scope:{ ...scope, productId:30 } })).rejects.toMatchObject({ code:"CHANNEL_RULE_SCOPE_MISMATCH" });
    const blocked = await service.review(blockedSelection);
    expect(blocked.ready).toBe(false);
    expect(blocked.blockers.some(message => message.includes("overriding supply warehouse"))).toBe(true);
    await expect(service.apply({ ...blockedSelection, expectedReviewHash:blocked.reviewHash, idempotencyKey:"rule-blocked" },"operator"))
      .rejects.toMatchObject({ code:"CHANNEL_RULE_REVIEW_BLOCKED" });
    expect((await database.pool.query("SELECT active_policy_id FROM inventory.channel_exposure_policy_heads WHERE scope_key='channel:36:variant:101'")).rows[0].active_policy_id)
      .toBe(selection.draftPolicyId);
    expect((await database.pool.query("SELECT * FROM inventory.inventory_levels ORDER BY id")).rows).toEqual(stock);
    expect((await database.pool.query("SELECT * FROM inventory.availability_claims ORDER BY id")).rows).toEqual(claims);
    expect((await database.pool.query("SELECT * FROM inventory.availability_runtime_authority")).rows).toEqual(authority);
    expect((await database.pool.query("SELECT * FROM inventory.inventory_publication_targets ORDER BY id")).rows).toEqual(targets);
  },30000);
  it("sets one SKU rule in one transaction: a refused or failed set leaves no rows; a good one saves, applies and replays", async () => {
    // The real rule version writer. It only ever runs on the set command's own transaction client, so it is given
    // no connection of its own (the process-global one is disabled in this suite).
    const drafts = new PostgresInventoryChannelExposureAdminStore(null as never, null as never);
    const service = new ChannelRuleService(new PostgresChannelRuleStore(database.pool, drafts), { now:() => now });
    const scope = { scopeType:"variant" as const, channelId:36, productId:20, productVariantId:101 };
    const unset = { allocationSemantics:null, eligible:null, shareBps:null, holdbackSellableUnits:null, maxPublish:null, minPublishSellableUnits:null };
    // Every table the two-step path writes: versions, heads, draft receipts, audit events, apply receipts, queued stock.
    const written = ["inventory.channel_exposure_policy_versions","inventory.channel_exposure_policy_heads","public.idempotency_keys",
      "public.audit_events","inventory.channel_definition_applications","inventory.inventory_publication_outbox"];
    const rowsWritten = () => Promise.all(written.map(async table => (await database.pool.query(`SELECT * FROM ${table} ORDER BY 1`)).rows));
    const readHead = async () => (await database.pool.query<{ revision:string; active_policy_id:number; draft_policy_id:number|null; draft_hash:string|null }>(
      `SELECT h.revision::text AS revision,h.active_policy_id,h.draft_policy_id,d.definition_hash AS draft_hash
       FROM inventory.channel_exposure_policy_heads h LEFT JOIN inventory.channel_exposure_policy_versions d ON d.id=h.draft_policy_id
       WHERE h.scope_key='channel:36:variant:101'`)).rows[0];
    // A note is sent on every command: this fixture's schema predates the optional-note migration (247).
    const fence = (head: Awaited<ReturnType<typeof readHead>>) => ({ expectedHeadRevision:head.revision,
      expectedDraftPolicyId:head.draft_policy_id, expectedDraftDefinitionHash:head.draft_hash, changeReason:"One SKU rule" });
    const stock = (await database.pool.query("SELECT * FROM inventory.inventory_levels ORDER BY id")).rows;
    const claims = (await database.pool.query("SELECT * FROM inventory.availability_claims ORDER BY id")).rows;
    const authority = (await database.pool.query("SELECT * FROM inventory.availability_runtime_authority")).rows;
    const external = (await database.pool.query<{ id:number }>("SELECT id FROM warehouse.fulfillment_nodes WHERE code='EXTERNAL'")).rows[0].id;
    const blockedValue = { ...unset, shareBps:2500, sourceFulfillmentNodeIds:[external] };

    // The previous test left a saved, unapplied change on this rule. A refused set must leave exactly that, untouched.
    const leftover = await readHead();
    expect(leftover.draft_policy_id).not.toBeNull();
    const beforeRefusals = await rowsWritten();
    const blocked = await service.set({ scope, value:blockedValue, ...fence(leftover), idempotencyKey:"rule-set-blocked" },"operator")
      .then(() => null, (error: unknown) => error as { code:string; status:number; details:string[] });
    expect(blocked).toMatchObject({ code:"CHANNEL_RULE_REVIEW_BLOCKED", status:409 });
    expect(blocked!.details.some(message => message.includes("overriding supply warehouse"))).toBe(true);
    expect(await rowsWritten()).toEqual(beforeRefusals);
    // The head fence: a rule that moved since the operator loaded it is rejected before anything is written.
    await expect(service.set({ scope, value:{ ...unset, maxPublish:{ mode:"units", units:"1" } }, ...fence(leftover),
      expectedHeadRevision:String(Number(leftover.revision)+1), idempotencyKey:"rule-set-stale" },"operator"))
      .rejects.toMatchObject({ code:"INVENTORY_CHANNEL_EXPOSURE_STALE_POLICY_DRAFT", status:409 });
    expect(await rowsWritten()).toEqual(beforeRefusals);
    // A failure at the very last write (the receipt) rolls back the saved version, its audit event and the queued stock.
    const good = { scope, value:{ ...unset, maxPublish:{ mode:"units" as const, units:"1" } }, ...fence(leftover), idempotencyKey:"rule-set-good" };
    await database.pool.query(`CREATE FUNCTION inventory.test_rule_set_receipt_failure() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'synthetic rule set receipt failure'; END $$;
      CREATE TRIGGER test_rule_set_receipt_failure BEFORE INSERT ON inventory.channel_definition_applications
      FOR EACH ROW EXECUTE FUNCTION inventory.test_rule_set_receipt_failure()`);
    try { await expect(service.set(good,"operator")).rejects.toThrow("synthetic rule set receipt failure"); }
    finally { await database.pool.query("DROP TRIGGER test_rule_set_receipt_failure ON inventory.channel_definition_applications; DROP FUNCTION inventory.test_rule_set_receipt_failure()"); }
    expect(await rowsWritten()).toEqual(beforeRefusals);

    // The same command now succeeds; a concurrent retry with the same key is one logical command.
    const results = await Promise.all([service.set(good,"operator"),service.set(good,"operator")]);
    expect(results.map(result => result.receipt.alreadyApplied).sort()).toEqual([false,true]);
    const [first, second] = results;
    expect({ ...second, receipt:{ ...second.receipt, alreadyApplied:false } }).toEqual({ ...first, receipt:{ ...first.receipt, alreadyApplied:false } });
    // It replaced the saved change that was waiting (same version row) and applied it.
    expect(first.receipt).toMatchObject({ channelId:36, scopeKey:"channel:36:variant:101", productId:20, policyId:leftover.draft_policy_id, changedDefinitions:1 });
    const applied = await readHead();
    expect(applied).toMatchObject({ active_policy_id:leftover.draft_policy_id, draft_policy_id:null });
    const row = first.quantities.find(item => item.targetId===1 && item.variantId===101)!;
    expect(BigInt(row.proposed)).toBeLessThanOrEqual(BigInt(1));
    expect((await service.progress("channel:36:variant:101"))?.publications.find(item => item.targetId===1 && item.variantId===101))
      .toMatchObject({ desiredQuantity:row.proposed });
    await expect(service.set(good,"another-user")).rejects.toMatchObject({ code:"CHANNEL_RULE_COMMAND_CONFLICT" });
    // One retry-key space with apply: the key cannot be replayed as a different command.
    await expect(service.apply({ scope, draftPolicyId:leftover.draft_policy_id, expectedHeadRevision:leftover.revision,
      expectedDefinitionHash:leftover.draft_hash, expectedReviewHash:first.receipt.reviewHash, idempotencyKey:"rule-set-good" },"operator"))
      .rejects.toMatchObject({ code:"CHANNEL_RULE_COMMAND_CONFLICT" });

    // Nothing is waiting on the rule now. A refused set writes zero rows: no saved version, no receipt, no audit event.
    const beforeBlocked = await rowsWritten();
    await expect(service.set({ scope, value:blockedValue, ...fence(applied), idempotencyKey:"rule-set-blocked-clean" },"operator"))
      .rejects.toMatchObject({ code:"CHANNEL_RULE_REVIEW_BLOCKED" });
    expect(await rowsWritten()).toEqual(beforeBlocked);
    expect(await readHead()).toEqual(applied);
    // The refused key is free: nothing recorded it, so the corrected rule can be sent with it.
    const stopped = await service.set({ scope, value:{ ...unset, maxPublish:{ mode:"units", units:"0" } }, ...fence(applied),
      changeReason:"Stop selling here", idempotencyKey:"rule-set-blocked-clean" },"operator");
    expect(stopped.receipt.alreadyApplied).toBe(false);
    expect(stopped.quantities.find(item => item.targetId===1 && item.variantId===101)).toMatchObject({ proposed:"0" });
    // The same receipt and audit trail the two-step path writes, all from this one transaction.
    const version = (await database.pool.query(`SELECT lifecycle_status,idempotency_key,supersedes_policy_id,created_by,change_reason
      FROM inventory.channel_exposure_policy_versions WHERE id=$1`,[stopped.receipt.policyId])).rows[0];
    expect(version).toMatchObject({ lifecycle_status:"sealed", idempotency_key:"rule-set:rule-set-blocked-clean",
      supersedes_policy_id:applied.active_policy_id, created_by:"operator", change_reason:"Stop selling here" });
    expect(await readHead()).toMatchObject({ active_policy_id:stopped.receipt.policyId, draft_policy_id:null });
    expect((await database.pool.query("SELECT response_body->>'commandType' AS command FROM public.idempotency_keys WHERE key=$1",
      ["inventory-channel-exposure-policy:rule-set:rule-set-blocked-clean"])).rows).toEqual([{ command:"channel_exposure_policy_draft_save" }]);
    expect((await database.pool.query("SELECT actor,action FROM public.audit_events WHERE target=$1",
      [`inventory.channel_exposure_policy:${stopped.receipt.policyId}`])).rows)
      .toEqual([{ actor:"operator", action:"inventory_availability.channel_exposure_policy.draft_saved" }]);
    expect((await database.pool.query("SELECT actor,review->>'scopeKey' AS scope_key FROM inventory.channel_definition_applications WHERE idempotency_key=$1",
      ["rule-set-blocked-clean"])).rows).toEqual([{ actor:"operator", scope_key:"channel:36:variant:101" }]);
    expect((await service.progress("channel:36:variant:101"))?.receipt.policyId).toBe(stopped.receipt.policyId);
    expect((await database.pool.query("SELECT * FROM inventory.inventory_levels ORDER BY id")).rows).toEqual(stock);
    expect((await database.pool.query("SELECT * FROM inventory.availability_claims ORDER BY id")).rows).toEqual(claims);
    expect((await database.pool.query("SELECT * FROM inventory.availability_runtime_authority")).rows).toEqual(authority);
  },30000);
  it("copies a channel's stock rules to a channel with none in one transaction: a refused or failed copy leaves no rows; a good one applies and replays", async () => {
    const drafts = new PostgresInventoryChannelExposureAdminStore(null as never, null as never);
    const service = new ChannelRuleService(new PostgresChannelRuleStore(database.pool, drafts), { now:() => now });
    await database.pool.query("INSERT INTO channels.channels(id,name,provider) VALUES(90,'New marketplace','walmart'),(91,'Empty marketplace','walmart')");
    const written = ["inventory.channel_exposure_policy_versions","inventory.channel_exposure_policy_heads","public.idempotency_keys",
      "public.audit_events","inventory.channel_definition_applications","inventory.inventory_publication_outbox"];
    const rowsWritten = () => Promise.all(written.map(async table => (await database.pool.query(`SELECT * FROM ${table} ORDER BY 1`)).rows));
    // The rules in effect on a channel, as the numbers a copy carries (never the warehouse choice).
    const rules = async (channelId: number) => (await database.pool.query(`SELECT p.scope_type,p.product_id,p.product_variant_id,
        p.allocation_semantics,p.eligible,p.share_bps,p.holdback_sellable_units::text AS buffer,p.max_publish_mode,
        p.max_publish_sellable_units::text AS max_units,p.min_publish_sellable_units::text AS hide_below
      FROM inventory.channel_exposure_policy_heads h JOIN inventory.channel_exposure_policy_versions p ON p.id=h.active_policy_id
      WHERE h.channel_id=$1 AND p.inherit_all=false ORDER BY p.scope_type,p.product_id,p.product_variant_id`, [channelId])).rows;
    const stock = (await database.pool.query("SELECT * FROM inventory.inventory_levels ORDER BY id")).rows;
    const claims = (await database.pool.query("SELECT * FROM inventory.availability_claims ORDER BY id")).rows;
    const authority = (await database.pool.query("SELECT * FROM inventory.availability_runtime_authority")).rows;
    const targets = (await database.pool.query("SELECT * FROM inventory.inventory_publication_targets ORDER BY id")).rows;
    const source = await rules(36);
    // Channel 36 has its default and the SKU rule the previous test set (Max 0).
    expect(source.map(row => row.scope_type)).toContain("channel");
    expect(source.find(row => row.product_variant_id === 101)).toMatchObject({ max_publish_mode:"units", max_units:"0" });
    const sourceHeads = (await database.pool.query("SELECT * FROM inventory.channel_exposure_policy_heads WHERE channel_id=36 ORDER BY scope_key")).rows;

    // Refusals write nothing at all.
    const before = await rowsWritten();
    await expect(service.copy({ sourceChannelId:36, targetChannelId:36, idempotencyKey:"copy-self" },"operator")).rejects.toThrow("different channel");
    await expect(service.copy({ sourceChannelId:91, targetChannelId:90, idempotencyKey:"copy-empty" },"operator"))
      .rejects.toMatchObject({ code:"CHANNEL_RULE_COPY_SOURCE_EMPTY", status:409 });
    await expect(service.copy({ sourceChannelId:36, targetChannelId:999, idempotencyKey:"copy-missing" },"operator"))
      .rejects.toMatchObject({ code:"CHANNEL_RULE_NOT_FOUND", status:404 });
    await expect(service.copy({ sourceChannelId:90, targetChannelId:36, idempotencyKey:"copy-over" },"operator"))
      .rejects.toMatchObject({ code:"CHANNEL_RULE_COPY_TARGET_HAS_RULES", status:409 });
    expect(await rowsWritten()).toEqual(before);
    // A failure at the very last write (the receipt) rolls back every copied rule, its audit event and the queued stock.
    const good = { sourceChannelId:36, targetChannelId:90, idempotencyKey:"copy-good" };
    await database.pool.query(`CREATE FUNCTION inventory.test_rule_copy_receipt_failure() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'synthetic rule copy receipt failure'; END $$;
      CREATE TRIGGER test_rule_copy_receipt_failure BEFORE INSERT ON inventory.channel_definition_applications
      FOR EACH ROW EXECUTE FUNCTION inventory.test_rule_copy_receipt_failure()`);
    try { await expect(service.copy(good,"operator")).rejects.toThrow("synthetic rule copy receipt failure"); }
    finally { await database.pool.query("DROP TRIGGER test_rule_copy_receipt_failure ON inventory.channel_definition_applications; DROP FUNCTION inventory.test_rule_copy_receipt_failure()"); }
    expect(await rowsWritten()).toEqual(before);
    expect(await rules(90)).toEqual([]);

    // The same command now succeeds; a concurrent retry with the same key is one logical command.
    const results = await Promise.all([service.copy(good,"operator"),service.copy(good,"operator")]);
    expect(results.map(result => result.receipt.alreadyApplied).sort()).toEqual([false,true]);
    const [first, second] = results;
    expect({ ...second, receipt:{ ...second.receipt, alreadyApplied:false } }).toEqual({ ...first, receipt:{ ...first.receipt, alreadyApplied:false } });
    expect(first).toMatchObject({ sourceChannelId:36, targetChannelName:"New marketplace", copiedExceptions:source.length-1, skippedRules:[],
      receipt:{ channelId:90, appliedBy:"operator", changedDefinitions:source.length } });
    // The target now has the same numbers, in effect, with nothing waiting and no warehouse choice carried over.
    expect(await rules(90)).toEqual(source);
    expect((await database.pool.query(`SELECT p.lifecycle_status,p.created_by,p.sealed_by,p.change_reason,p.source_fulfillment_node_ids,
        h.draft_policy_id,left(p.idempotency_key,20) AS key
      FROM inventory.channel_exposure_policy_heads h JOIN inventory.channel_exposure_policy_versions p ON p.id=h.active_policy_id
      WHERE h.channel_id=90 AND p.scope_type='variant'`)).rows).toEqual([{ lifecycle_status:"sealed", created_by:"operator", sealed_by:"operator",
      change_reason:"Copied from Test Shopify.", source_fulfillment_node_ids:null, draft_policy_id:null, key:"rule-copy:copy-good:" }]);
    expect((await database.pool.query("SELECT count(*)::int AS waiting FROM inventory.channel_exposure_policy_heads WHERE channel_id=90 AND draft_policy_id IS NOT NULL")).rows)
      .toEqual([{ waiting:0 }]);
    expect((await database.pool.query("SELECT actor,review->>'kind' AS kind,(review->>'sourceChannelId')::int AS source FROM inventory.channel_definition_applications WHERE idempotency_key='copy-good'")).rows)
      .toEqual([{ actor:"operator", kind:"channel_rule_copy", source:36 }]);
    // The source is untouched, and a channel that now has rules cannot be copied over.
    expect((await database.pool.query("SELECT * FROM inventory.channel_exposure_policy_heads WHERE channel_id=36 ORDER BY scope_key")).rows).toEqual(sourceHeads);
    await expect(service.copy(good,"another-user")).rejects.toMatchObject({ code:"CHANNEL_RULE_COMMAND_CONFLICT" });
    const afterCopy = await rowsWritten();
    await expect(service.copy({ ...good, idempotencyKey:"copy-again" },"operator")).rejects.toMatchObject({ code:"CHANNEL_RULE_COPY_TARGET_HAS_RULES" });
    expect(await rowsWritten()).toEqual(afterCopy);
    // One retry-key space with the single-rule set: the key cannot be replayed as a different command.
    await expect(service.set({ scope:{ scopeType:"variant", channelId:36, productId:20, productVariantId:101 },
      value:{ allocationSemantics:null, eligible:null, shareBps:null, holdbackSellableUnits:null, maxPublish:{ mode:"units", units:"0" }, minPublishSellableUnits:null },
      expectedHeadRevision:"1", expectedDraftPolicyId:null, expectedDraftDefinitionHash:null, changeReason:"x", idempotencyKey:"copy-good" },"operator"))
      .rejects.toMatchObject({ code:"CHANNEL_RULE_COMMAND_CONFLICT" });
    expect((await database.pool.query("SELECT * FROM inventory.inventory_levels ORDER BY id")).rows).toEqual(stock);
    expect((await database.pool.query("SELECT * FROM inventory.availability_claims ORDER BY id")).rows).toEqual(claims);
    expect((await database.pool.query("SELECT * FROM inventory.availability_runtime_authority")).rows).toEqual(authority);
    expect((await database.pool.query("SELECT * FROM inventory.inventory_publication_targets ORDER BY id")).rows).toEqual(targets);
  },30000);
  it("sets one promise-safety setting in one transaction: a refused or failed set leaves no rows; a good one saves, applies and replays", async () => {
    // The real version writers. They only ever run on the set command's own transaction client, so they are given
    // no connection of their own (the process-global one is disabled in this suite).
    const drafts = { create: new PostgresInventoryAvailabilityMasterDataStore(null as never), update: new PostgresInventoryPromiseSafetyAdminStore(null as never) };
    const service = new SafetyDefinitionService(new PostgresSafetyDefinitionStore(database.pool, drafts), { now:() => now });
    // Every table the three-step path writes: versions, heads, draft receipts, audit events, apply receipts, queued stock.
    const written = ["inventory.promise_safety_policy_versions","inventory.promise_safety_policy_heads","public.idempotency_keys",
      "public.audit_events","inventory.safety_definition_applications","inventory.inventory_publication_outbox"];
    const rowsWritten = () => Promise.all(written.map(async table => (await database.pool.query(`SELECT * FROM ${table} ORDER BY 1`)).rows));
    const readHead = async (scopeKey:string) => (await database.pool.query<{ revision:string; active_policy_id:number|null; draft_policy_id:number|null }>(
      "SELECT revision::text AS revision,active_policy_id,draft_policy_id FROM inventory.promise_safety_policy_heads WHERE scope_key=$1",[scopeKey])).rows[0] ?? null;
    const business = (await readHead("business"))!;
    const hold = (fixedUnits:number) => ({ policyMode:"fixed_units" as const, fixedUnits });
    const good = { scope:{ scopeType:"business" as const }, value:hold(3), expectedHeadRevision:business.revision,
      changeReason:"Hold three back", idempotencyKey:"safety-set-good" };

    // A setting that changed since it was loaded is refused before anything is written.
    const before = await rowsWritten();
    await expect(service.set({ ...good, expectedHeadRevision:(BigInt(business.revision)+BigInt(1)).toString(), idempotencyKey:"safety-set-stale" },"operator"))
      .rejects.toMatchObject({ code:"DEFINITION_DRAFT_CHANGED" });
    await expect(service.set({ ...good, scope:{ scopeType:"network_variant", productVariantId:101 }, expectedHeadRevision:"999", idempotencyKey:"safety-set-stale-sku" },"operator"))
      .rejects.toMatchObject({ code:"DEFINITION_DRAFT_CHANGED" });
    expect(await rowsWritten()).toEqual(before);

    // A failure at the very last write rolls the saved version, its audit event and the queued stock back with it.
    await database.pool.query(`CREATE FUNCTION inventory.test_safety_set_receipt_failure() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'synthetic safety set receipt failure'; END $$;
      CREATE TRIGGER test_safety_set_receipt_failure BEFORE INSERT ON inventory.safety_definition_applications
      FOR EACH ROW EXECUTE FUNCTION inventory.test_safety_set_receipt_failure()`);
    try { await expect(service.set(good,"operator")).rejects.toThrow("synthetic safety set receipt failure"); }
    finally { await database.pool.query("DROP TRIGGER test_safety_set_receipt_failure ON inventory.safety_definition_applications; DROP FUNCTION inventory.test_safety_set_receipt_failure()"); }
    expect(await rowsWritten()).toEqual(before);
    expect(await readHead("business")).toEqual(business);

    // The good set commits once; a concurrent retry of the same command replays it.
    const results = await Promise.all([service.set(good,"operator"),service.set(good,"operator")]);
    expect(results.map(result => result.receipt.alreadyApplied).sort()).toEqual([false,true]);
    const first = results.find(result => !result.receipt.alreadyApplied)!;
    expect(results.find(result => result.receipt.alreadyApplied)).toEqual({ ...first, receipt:{ ...first.receipt, alreadyApplied:true } });
    expect(first.affectedProducts).toBeGreaterThan(0);
    expect(first.changedRows).toBeGreaterThanOrEqual(first.changes.length);
    expect(await readHead("business")).toMatchObject({ active_policy_id:first.receipt.policyId, draft_policy_id:null });
    expect((await database.pool.query("SELECT lifecycle_status,policy_mode,fixed_units,change_reason FROM inventory.promise_safety_policy_versions WHERE id=$1",
      [first.receipt.policyId])).rows[0]).toEqual({ lifecycle_status:"sealed", policy_mode:"fixed_units", fixed_units:3, change_reason:"Hold three back" });
    expect((await database.pool.query("SELECT count(*)::int AS n FROM inventory.inventory_publication_outbox WHERE id=ANY($1::bigint[])",
      [first.receipt.publicationIds])).rows[0].n).toBe(first.receipt.publicationIds.length);
    expect((await database.pool.query("SELECT scope_key,policy_id,actor FROM inventory.safety_definition_applications WHERE idempotency_key='safety-set-good'")).rows)
      .toEqual([{ scope_key:"business", policy_id:first.receipt.policyId, actor:"operator" }]);
    expect((await service.progress("business"))?.receipt.policyId).toBe(first.receipt.policyId);
    await expect(service.set(good,"another-user")).rejects.toMatchObject({ code:"DEFINITION_COMMAND_CONFLICT" });
    // The business setting can never be "inherit": nothing is above it.
    await expect(service.set({ ...good, value:{ policyMode:"inherit" }, idempotencyKey:"safety-set-inherit" },"operator")).rejects.toThrow();

    // A SKU setting wins over the business one for that SKU; "inherit" hands it back. No note is needed.
    const skuScope = { scopeType:"network_variant" as const, productVariantId:101 };
    const skuBefore = await readHead("network:variant:101");
    const sku = await service.set({ scope:skuScope, value:hold(7), expectedHeadRevision:skuBefore?.revision ?? null, idempotencyKey:"safety-set-sku" },"operator");
    const skuHead = (await readHead("network:variant:101"))!;
    expect(skuHead).toMatchObject({ active_policy_id:sku.receipt.policyId, draft_policy_id:null });
    expect((await database.pool.query("SELECT fixed_units FROM inventory.promise_safety_policy_versions WHERE id=$1",[sku.receipt.policyId])).rows[0])
      .toEqual({ fixed_units:7 });
    const cleared = await service.set({ scope:skuScope, value:{ policyMode:"inherit" }, expectedHeadRevision:skuHead.revision, idempotencyKey:"safety-set-sku-clear" },"operator");
    expect((await database.pool.query("SELECT policy_mode FROM inventory.promise_safety_policy_versions WHERE id=$1",[cleared.receipt.policyId])).rows[0].policy_mode).toBe("inherit");

    // The screen's read: the business setting and each SKU setting, named.
    const overview = await service.overview();
    expect(overview.runtimeAuthority).toBe("canonical");
    expect(overview.business).toMatchObject({ scopeKey:"business", value:hold(3), hasUnappliedChange:false });
    expect(overview.exceptions.find(row => row.scopeKey==="network:variant:101")).toMatchObject({
      productId:20, productVariantId:101, sku:"P5", value:{ policyMode:"inherit" }, warehouseId:null, hasUnappliedChange:false });
  },60000);
});
