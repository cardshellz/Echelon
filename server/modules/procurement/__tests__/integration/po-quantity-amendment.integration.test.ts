import { requestLocalHttp } from "../../../../__tests__/helpers/local-http";
import { supplierReturnReadFixtureTables } from "./supplier-return-fixture";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { drizzle } from "drizzle-orm/node-postgres";
import { getTableConfig, PgDialect } from "drizzle-orm/pg-core";
import pg from "pg";
import { dropSupplierDispatchFixture, installSupplierDispatchFixture } from "./supplier-dispatch-fixture";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import * as schema from "@shared/schema";
import { canonicalJson } from "@shared/utils/canonical-json";
import { fixtureTable, fixtureForeignKeys } from "./shipment-line-fixture";
import type { FinancialCommandDescriptor } from "../../../../platform/commands/transactional-command.service";
import type { PoQuantityApprovalRequest } from "@shared/procurement/po-quantity-amendment";
import type { InvoiceQuantityApprovalRequest } from "@shared/procurement/invoice-quantity-correction";
import { validatePostgresTestEnvironment } from "../../../../../scripts/ci/postgres-tests";

const connection = vi.hoisted(() => ({ database: null as ReturnType<typeof drizzle<typeof schema>> | null }));
vi.mock("../../../../db", () => ({ db: new Proxy({}, { get(_target, property) {
  if (!connection.database) throw new Error("Amendment test database not initialized");
  const value = Reflect.get(connection.database, property);
  return typeof value === "function" ? value.bind(connection.database) : value;
} }) }));
import { registerPoRevisionRoutes } from "../../interfaces/http/po-revision.routes";
import { createPurchasingService } from "../../application/purchasing.service";
import { purchaseRevisionCases } from "./po-revision.cases";
import * as workspaceAuthority from "../../application/workspace/authority";
import { configuration } from "../workspace-authority.fixture";
import { createPoQuantityAmendmentService } from "../../application/po-quantity-amendment.service";
import { registerPoQuantityAmendmentRoutes } from "../../interfaces/http/po-quantity-amendment.routes";
import { createInvoiceQuantityCorrectionService } from "../../application/invoice-quantity-correction.service";
import { createPoVarianceApprovalService } from "../../application/po-variance-approval.service";
import { registerPoVarianceApprovalRoutes } from "../../interfaces/http/po-variance-approval.routes";
import { readQuantityAmendmentSource } from "../../infrastructure/po-quantity-amendment.repository";
import { computePurchaseOrderInvoiceMatchSourceFingerprint } from "../../application/purchase-order-invoice-match";
import { resolveException, acknowledgeException } from "../../application/po-exceptions.service";
import { registerInvoiceQuantityCorrectionRoutes } from "../../interfaces/http/invoice-quantity-correction.routes";
import { InvoiceQuantityCorrectionError } from "../../domain/invoice-quantity-correction.policy";
import { PurchaseApprovalAuthorityError } from "../../domain/purchase-order-approval.policy";
import { PoQuantityAmendmentError } from "../../domain/po-quantity-amendment.policy";
import { CostEvidenceError } from "../../../inventory/infrastructure/cost-evidence-values";

const TEST_URL = process.env.ECHELON_TEST_DATABASE_URL;
const databaseTests = TEST_URL && process.env.ECHELON_TEST_DATABASE_DISPOSABLE === "true" ? describe : describe.skip;
const NOW = new Date("2026-10-08T12:00:00.000Z");

databaseTests.sequential("PO quantity amendment real PostgreSQL and HTTP guarantees", () => {
  let pool: pg.Pool;
  let database: ReturnType<typeof drizzle<typeof schema>>;
  let service: ReturnType<typeof createPoQuantityAmendmentService>;
  let invoiceService: ReturnType<typeof createInvoiceQuantityCorrectionService>;
  let varianceService: ReturnType<typeof createPoVarianceApprovalService>;
  let server: Server;
  let url: string;
  let ownsAudit = false;
  const ownedSchemas: string[] = [];
  let requestActor: string | null = "admin-user";
  async function reviewInvoiceRequest(request: InvoiceQuantityApprovalRequest, actorId = "admin-user"): Promise<InvoiceQuantityApprovalRequest> {
    const { reason: _reason, approvalConfirmed: _confirmed, previewVersion: _version, ...draft } = request;
    try {
      const preview = await invoiceService.preview(81, draft, actorId);
      return { ...request, previewVersion: preview.previewVersion };
    } catch (error) {
      // Invalid/stale/unauthorized cases must still reach the independent
      // approval checks. Infrastructure failures are never hidden by a helper.
      if (error instanceof InvoiceQuantityCorrectionError || error instanceof PurchaseApprovalAuthorityError
        || error instanceof PoQuantityAmendmentError || error instanceof CostEvidenceError || error instanceof z.ZodError) return request;
      throw error;
    }
  }
  const tables: Parameters<typeof fixtureTable>[0][] = [schema.products, schema.productVariants, schema.vendors, schema.vendorProducts, schema.users, schema.authRoles, schema.authPermissions, schema.authUserRoles, schema.authRolePermissions,
    schema.purchaseTaxTypes, schema.purchaseOrders, schema.purchaseOrderLines, schema.poApprovalTiers, schema.poStatusHistory, schema.poRevisions, schema.poEvents, schema.poExceptions,
    schema.purchasingRecommendationPoHandoffs, schema.vendorInvoices, schema.supplierCredits, schema.supplierCreditLines,
  ...supplierReturnReadFixtureTables, schema.supplierCreditApplications, schema.supplierCreditApplicationReversals, schema.vendorInvoiceLines, schema.vendorInvoiceLineTaxes, schema.vendorInvoicePoLinks, schema.poReceipts,
    schema.warehouses, schema.echelonSettings, schema.warehouseSettings, schema.apPayments, schema.poDeposits, schema.apPaymentAllocations, schema.receivingOrders, schema.receivingLines, schema.inventoryLots, schema.auditEvents];
  tables.push(schema.poLandedCosts, schema.inboundShipments, schema.inboundShipmentLines, schema.inboundFreightCosts, schema.inboundFreightAllocations,
    schema.landedCostSnapshots, schema.landedCostAdjustments, schema.receiptReversals, schema.inventoryTransactions, schema.orderItemCosts, schema.orderLineCosts);
  const migrations = ["136_financial_command_results.sql", "140_financial_command_operations.sql", "227_purchase_order_history_retention.sql"];
  const descriptor = (body: unknown, key = randomUUID(), actorId = "admin-user"): FinancialCommandDescriptor => ({
    actorType: "user", actorId, method: "POST", routeTemplate: "/api/purchase-orders/:id/quantity-amendment", resourceKey: "purchase_order:1",
    idempotencyKey: key, requestHash: createHash("sha256").update(canonicalJson(body)).digest("hex"), commandName: "purchase_order.quantity_amendment.approve", contractVersion: 1,
  });
  const body = async (quantityPieces = 20, actorId = "admin-user"): Promise<PoQuantityApprovalRequest> => ({
    sourceVersion: (await service.context(1, actorId)).sourceVersion,
    changes: [{ lineId: 11, quantityPieces, priceTreatment: "keep_product_total" }],
    reason: "Supplier confirmed the purchased quantity correction", approvalConfirmed: true,
  });
  async function reviewBeforeApproval(request: unknown, actorId: string | null) {
    // These HTTP tests exercise the human preview -> approval protocol. Keep
    // its token for retries; invalid requests still exercise approval rejection.
    const body = request as PoQuantityApprovalRequest;
    if (body.previewVersion || !actorId) return;
    const { approvalConfirmed: _approval, previewVersion: _preview, ...previewRequest } = body;
    try { body.previewVersion = (await service.preview(1, previewRequest, actorId)).previewVersion; }
    catch { /* Approval must independently reject invalid/stale/unauthorized evidence. */ }
  }
  async function approve(id: number, request: unknown, actorId: string, command: FinancialCommandDescriptor) {
    await reviewBeforeApproval(request, actorId);
    return service.approve(id, request, actorId, { ...command, requestHash: createHash("sha256").update(canonicalJson(request)).digest("hex") });
  }
  const evidence = async () => {
    const records: Record<string, unknown[]> = {};
    for (const name of ["procurement.purchase_orders", "procurement.purchase_order_lines", "procurement.po_events", "procurement.po_revisions", "procurement.po_status_history", "procurement.po_exceptions"]) records[name] = (await pool.query(`SELECT * FROM ${name} ORDER BY id`)).rows;
    return records;
  };
  const protectedRecords = async () => {
    const records: Record<string, unknown[]> = {};
    for (const name of ["procurement.vendor_invoices", "procurement.ap_payments", "procurement.ap_payment_allocations", "procurement.po_receipts", "procurement.receiving_orders", "procurement.receiving_lines", "inventory.inventory_lots"]) records[name] = (await pool.query(`SELECT * FROM ${name} ORDER BY id`)).rows;
    records.invoiceEconomics = (await pool.query("SELECT id,vendor_invoice_id,purchase_order_line_id,qty_invoiced,unit_cost_cents,unit_cost_mills,line_total_cents,cost_component_evidence FROM procurement.vendor_invoice_lines ORDER BY id")).rows;
    return records;
  };
  async function retryEligible(key: string) {
    const deadline = Date.now() + 10000;
    while (true) {
      const state = await pool.query("SELECT next_attempt_at <= clock_timestamp() AS eligible FROM public.financial_command_results WHERE idempotency_key=$1", [key]);
      if (state.rows[0].eligible) return;
      if (Date.now() > deadline) throw new Error("Correction retry did not become eligible.");
      await new Promise(done => setTimeout(done, 20));
    }
  }
  const post = async (request: unknown, key = randomUUID()) => {
    await reviewBeforeApproval(request, requestActor);
    const response = await requestLocalHttp(`${url}/api/purchase-orders/1/quantity-amendment`, { method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": key }, body: JSON.stringify(request) });
    return { status: response.status, body: await response.json(), replayed: response.headers.get("Idempotency-Replayed") };
  };
  beforeAll(async () => {
    validatePostgresTestEnvironment(process.env);
    if ([process.env.DATABASE_URL, process.env.EXTERNAL_DATABASE_URL].includes(TEST_URL)) throw new Error("Requires a separate disposable database.");
    pool = new pg.Pool({ connectionString: TEST_URL, max: 8, ssl: false });
    for (const name of ["identity", "catalog", "procurement", "inventory", "oms", "warehouse"]) {
      await pool.query(`CREATE SCHEMA ${name}`);
      ownedSchemas.push(name);
    }
    for (const table of tables) {
      await pool.query(fixtureTable(table));
      if (table === schema.auditEvents) ownsAudit = true;
    }
    await pool.query("CREATE UNIQUE INDEX purchase_order_lines_po_id_line_id_uidx ON procurement.purchase_order_lines(purchase_order_id,id)");
    for (const ddl of fixtureForeignKeys(tables)) await pool.query(ddl);
    // Actual production Drizzle checks, including explicit quote residuals,
    // cents/mills consistency and purchase currency. Remove only table qualification.
    const dialect = new PgDialect();
    for (const table of [schema.purchaseOrders, schema.purchaseOrderLines]) {
      const definition = getTableConfig(table);
      for (const check of definition.checks) {
        const expression = dialect.sqlToQuery(check.value);
        if (expression.params.length) throw new Error("Constraint must have no parameters");
        const sqlText = expression.sql.replaceAll(`"${definition.schema}"."${definition.name}".`, "").replaceAll(`"${definition.name}".`, "");
        await pool.query(`ALTER TABLE "${definition.schema}"."${definition.name}" ADD CONSTRAINT "${check.name}" CHECK (${sqlText})`);
      }
    }
    for (const file of migrations.slice(0, 2)) await pool.query(readFileSync(resolve(process.cwd(), "migrations", file), "utf8"));
    for (const file of ["222_procurement_cost_evidence.sql", "900000087000022220003_procurement_valuation_approvals.sql", "900000017000018590001_receipt_shipment_quantity_amendments.sql",
      "900000088000022240001_procurement_completion_history.sql",
      "900000007000018030001_shipment_cost_exception_decisions.sql", "0751_exact_inventory_cost_totals.sql",
      "900000008000018110001_shipment_cost_reconciliation.sql", "900000009000018290001_historical_cost_origin_repairs.sql"])
      await pool.query(readFileSync(resolve(process.cwd(), "migrations", file), "utf8"));
    database = drizzle(pool, { schema }); connection.database = database;
    service = createPoQuantityAmendmentService(database, () => NOW, { refreshQuantityAllocationInTransaction: async () => { throw new Error("This fixture contains no shipments"); } });
    invoiceService = createInvoiceQuantityCorrectionService(database, () => NOW);
    varianceService = createPoVarianceApprovalService(database, () => NOW);
    const app = express(); app.use(express.json());
    app.use((req, _res, next) => { (req as unknown as { session: unknown }).session = { user: requestActor ? { id: requestActor, role: "admin" } : undefined }; next(); });
    registerPoQuantityAmendmentRoutes(app, service);
    const revisions = createPurchasingService(database, {} as Parameters<typeof createPurchasingService>[1], { now: () => NOW }).revisions;
    registerPoRevisionRoutes(app, () => revisions);
    registerInvoiceQuantityCorrectionRoutes(app, invoiceService);
    registerPoVarianceApprovalRoutes(app, varianceService);
    server = createServer(app); await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  beforeEach(async () => {
    requestActor = "admin-user";
    await dropSupplierDispatchFixture(pool);
    await pool.query(`ALTER TABLE inventory.cost_reconciliation_approvals DISABLE TRIGGER cost_reconciliation_approval_no_truncate;
      ALTER TABLE inventory.cost_reconciliation_postings DISABLE TRIGGER cost_reconciliation_posting_no_truncate;
      ALTER TABLE inventory.cost_origin_repairs DISABLE TRIGGER cost_origin_repair_no_truncate;
      ALTER TABLE inventory.lot_cost_origin_amendments DISABLE TRIGGER quantity_amendment_no_truncate;
      ALTER TABLE procurement.receipt_shipment_quantity_amendments DISABLE TRIGGER quantity_amendment_no_truncate;
      ALTER TABLE procurement.receipt_shipment_quantity_results DISABLE TRIGGER quantity_amendment_no_truncate;`);
    await pool.query(`DROP TRIGGER IF EXISTS po_event_history_immutable_rows ON procurement.po_events;
      DROP TRIGGER IF EXISTS po_event_history_immutable_truncate ON procurement.po_events;
      DROP TRIGGER IF EXISTS purchase_order_history_retention_rows ON procurement.purchase_orders;
      DROP TRIGGER IF EXISTS purchase_order_history_retention_truncate ON procurement.purchase_orders;
      DROP TRIGGER IF EXISTS amendment_test_failure ON procurement.po_events;
      ALTER TABLE procurement.po_completion_events DISABLE TRIGGER guard_po_completion_truncate;
      TRUNCATE catalog.products,catalog.product_variants,procurement.vendors,procurement.vendor_products,identity.users,identity.auth_roles,identity.auth_permissions,identity.auth_user_roles,identity.auth_role_permissions,
      procurement.purchase_orders,procurement.purchase_order_lines,procurement.po_approval_tiers,procurement.po_status_history,procurement.po_revisions,procurement.po_events,procurement.po_exceptions,
      procurement.purchasing_recommendation_po_handoffs,procurement.vendor_invoices,procurement.vendor_invoice_lines,procurement.vendor_invoice_po_links,procurement.po_receipts,
      inventory.warehouse_settings,procurement.po_deposits,procurement.ap_payments,procurement.ap_payment_allocations,procurement.receiving_orders,procurement.receiving_lines,inventory.inventory_lots,public.audit_events,public.financial_command_results RESTART IDENTITY CASCADE;
      ALTER TABLE procurement.po_completion_events ENABLE TRIGGER guard_po_completion_truncate;
      INSERT INTO catalog.products(id,sku,name) VALUES(1,'TEST-ORIGINAL','Original product'),(2,'TEST-NEW','New product');
      INSERT INTO catalog.product_variants(id,product_id,sku,name,units_per_variant,uom_type,is_base_unit) VALUES(1,1,'TEST-ORIGINAL-PIECE','Piece',1,'piece',true),(2,2,'TEST-NEW-PIECE','Piece',1,'piece',true);
      INSERT INTO procurement.vendors(id,code,name) VALUES(2,'TEST-SUPPLIER','Test supplier');
      INSERT INTO identity.users(id,username,password,role,active) VALUES ('admin-user','admin','unused','picker',1),('lead-user','lead','unused','admin',1),('custom-user','custom','unused','admin',1),('scoped-user','scoped','unused','admin',1);
      INSERT INTO identity.auth_roles(id,name,is_system) VALUES(1,'Administrator',1),(2,'Team Lead',1),(3,'Administrator',0),(4,'Administrator',1);
      INSERT INTO identity.auth_permissions(id,resource,action,category) VALUES(1,'purchasing','approve','purchasing'),(2,'purchasing','view','purchasing');
      INSERT INTO identity.auth_user_roles(user_id,role_id) VALUES('admin-user',1),('lead-user',2),('custom-user',3),('scoped-user',4);
      INSERT INTO identity.auth_role_permissions(role_id,permission_id,constraints) VALUES(1,1,NULL),(1,2,NULL),(2,1,NULL),(2,2,NULL),(3,1,NULL),(3,2,NULL),(4,1,'{"warehouseId":1}'),(4,2,NULL);
      INSERT INTO procurement.purchase_orders(id,po_number,vendor_id,status,physical_status,financial_status,subtotal_cents,total_cents,line_count,received_line_count,revision_number) VALUES(1,'TEST-PO',2,'received','received','paid',1100,1100,1,1,0);
      INSERT INTO procurement.purchase_order_lines(id,purchase_order_id,line_number,product_id,product_name,order_qty,received_qty,status,unit_cost_cents,unit_cost_mills,total_product_cost_cents,packaging_cost_cents,line_total_cents,pricing_basis,pricing_source,quoted_unit_cost_mills) VALUES(11,1,1,1,'Test product',10,20,'received',100,10000,1000,100,1100,'per_piece','manual',10000);
      INSERT INTO procurement.vendor_invoices(id,invoice_number,vendor_id,status,invoiced_amount_cents,paid_amount_cents,balance_cents) VALUES(71,'TEST-INV',2,'paid',1000,1000,0);
      INSERT INTO procurement.vendor_invoice_po_links(vendor_invoice_id,purchase_order_id,allocated_amount_cents) VALUES(71,1,1000);
      INSERT INTO procurement.vendor_invoice_lines(id,vendor_invoice_id,line_number,purchase_order_line_id,description,qty_invoiced,unit_cost_cents,unit_cost_mills,line_total_cents,match_status) VALUES(81,71,1,11,'Test invoice product',10,100,10000,1000,'qty_discrepancy');
      INSERT INTO procurement.ap_payments(id,payment_number,vendor_id,payment_date,payment_method,total_amount_cents) VALUES(91,'TEST-PAY',2,'2026-10-01','wire',1000);
      INSERT INTO procurement.ap_payment_allocations(ap_payment_id,vendor_invoice_id,applied_amount_cents) VALUES(91,71,1000);
      INSERT INTO procurement.receiving_orders(id,receipt_number,purchase_order_id,status) VALUES(31,'TEST-RCV',1,'closed');
      INSERT INTO procurement.receiving_lines(id,receiving_order_id,purchase_order_line_id,expected_qty,received_qty,product_variant_id,units_per_variant_snapshot) VALUES(41,31,11,10,20,1,1);
      INSERT INTO procurement.po_receipts(purchase_order_id,purchase_order_line_id,receiving_order_id,receiving_line_id,qty_received,po_unit_cost_mills,actual_unit_cost_mills) VALUES(1,11,31,41,20,10000,10000);
      INSERT INTO inventory.inventory_lots(id,lot_number,product_variant_id,warehouse_location_id,receiving_order_id,purchase_order_id,po_line_id,unit_cost_cents,unit_cost_mills,qty_on_hand,qty_received,received_at) VALUES(51,'TEST-LOT',1,1,31,1,11,100,10000,20,20,'2026-10-01');
      INSERT INTO inventory.warehouse_settings(warehouse_code,require_approval) VALUES('DEFAULT',false);
      INSERT INTO procurement.po_exceptions(po_id,kind,severity,status,payload,payload_hash,title) VALUES(1,'match_mismatch','warn','resolved','{"invoiceId":71,"sourceVersion":1,"sourceFingerprint":"old"}','old-evidence','Old approved variance');
    `);
    await pool.query(readFileSync(resolve(process.cwd(), "migrations", migrations[2]), "utf8"));
    await installSupplierDispatchFixture(pool);
    await pool.query(`ALTER TABLE inventory.cost_reconciliation_approvals ENABLE TRIGGER cost_reconciliation_approval_no_truncate;
      ALTER TABLE inventory.cost_reconciliation_postings ENABLE TRIGGER cost_reconciliation_posting_no_truncate;
      ALTER TABLE inventory.cost_origin_repairs ENABLE TRIGGER cost_origin_repair_no_truncate;
      ALTER TABLE inventory.lot_cost_origin_amendments ENABLE TRIGGER quantity_amendment_no_truncate;
      ALTER TABLE procurement.receipt_shipment_quantity_amendments ENABLE TRIGGER quantity_amendment_no_truncate;
      ALTER TABLE procurement.receipt_shipment_quantity_results ENABLE TRIGGER quantity_amendment_no_truncate;`);
  });
  afterAll(async () => {
    if (server) await new Promise<void>((done, reject) => server.close((error) => error ? reject(error) : done()));
    if (pool) {
      if (ownsAudit) await pool.query("DROP TABLE public.audit_events");
      for (const name of [...ownedSchemas].reverse()) await pool.query(`DROP SCHEMA ${name} CASCADE`);
      await pool.end();
    }
  });
  purchaseRevisionCases(() => ({ pool, url }));

  it("revises 1000 pieces to 800 after receiving 400, flags $400 for AP and preserves posted facts on replay", async () => {
    await pool.query(`
      UPDATE procurement.purchase_orders SET status='partially_received',physical_status='receiving',subtotal_cents=200000,total_cents=200000,received_line_count=0;
      UPDATE procurement.purchase_order_lines SET order_qty=1000,received_qty=400,status='partially_received',unit_cost_cents=200,unit_cost_mills=20000,
        quoted_unit_cost_mills=20000,total_product_cost_cents=200000,packaging_cost_cents=0,line_total_cents=200000;
      UPDATE procurement.vendor_invoices SET invoiced_amount_cents=200000,paid_amount_cents=200000;
      UPDATE procurement.vendor_invoice_po_links SET allocated_amount_cents=200000;
      UPDATE procurement.vendor_invoice_lines SET qty_invoiced=1000,unit_cost_cents=200,unit_cost_mills=20000,line_total_cents=200000;
      UPDATE procurement.ap_payments SET total_amount_cents=200000;
      UPDATE procurement.ap_payment_allocations SET applied_amount_cents=200000;
      UPDATE procurement.receiving_lines SET expected_qty=1000,received_qty=400;
      UPDATE procurement.po_receipts SET qty_received=400,po_unit_cost_mills=20000,actual_unit_cost_mills=20000;
      UPDATE inventory.inventory_lots SET unit_cost_cents=200,unit_cost_mills=20000,qty_on_hand=400,qty_received=400`);
    const original = await protectedRecords();
    const { approvalConfirmed, ...request } = await body(800);
    request.changes[0].priceTreatment = "keep_quoted_rate";
    const preview = await service.preview(1, request, "admin-user");
    expect(preview).toMatchObject({ afterTotalCents: 160000, impact: {
      quantities: [{ remainingToReceive: { before: 600, after: 400 } }],
      settlement: { paidCents: 200000, overpaymentCents: 40000, reviewRequired: true },
    } });
    expect((await pool.query("SELECT * FROM procurement.po_dispatch_documents")).rows).toHaveLength(0);
    const approval = { ...request, approvalConfirmed, previewVersion: preview.previewVersion };
    const key = randomUUID();
    expect(await post(approval, key)).toMatchObject({ status: 200, body: { preview } });
    expect(await post(approval, key)).toMatchObject({ status: 200, replayed: "true" });
    expect((await pool.query("SELECT * FROM procurement.po_dispatch_documents")).rows).toHaveLength(1);
    expect((await pool.query("SELECT * FROM procurement.po_exceptions WHERE kind='credit_memo_pending'")).rows).toHaveLength(1);
    expect(await protectedRecords()).toEqual(original);
  });

  it("enforces independent review at the revised value before writing and before replaying stale evidence", async () => {
    await pool.query("UPDATE procurement.purchase_orders SET created_by='admin-user' WHERE id=1");
    const request = await body();
    await reviewBeforeApproval(request, "admin-user");
    const before = await evidence();
    const policy = workspaceAuthority.createWorkspaceAuthority(configuration({ independentApprovalFromCents: 1100 }));
    const check = vi.spyOn(workspaceAuthority, "authorizeLegacyApproval").mockImplementation(policy.authorizeLegacyApproval);
    try {
      expect(await post(request)).toMatchObject({ status: 403, body: { details: { code: "WORKSPACE_INDEPENDENT_APPROVER_REQUIRED" } } });
      expect(await evidence()).toEqual(before);
    } finally { check.mockRestore(); }
  });

  it("invalidates the review when AP changes a payment before approval", async () => {
    const request = await body();
    await reviewBeforeApproval(request, "admin-user");
    await pool.query("UPDATE procurement.ap_payments SET status='voided' WHERE id=91");
    expect(await post(request, randomUUID())).toMatchObject({ status: 409, body: { code: "PO_AMENDMENT_STALE" } });
  });

  async function compositionRequest() {
    await pool.query(`INSERT INTO procurement.purchase_order_lines(id,purchase_order_id,line_number,product_id,product_name,order_qty,status,unit_cost_cents,unit_cost_mills,total_product_cost_cents,line_total_cents,pricing_basis,pricing_source,quoted_unit_cost_mills)
      VALUES(12,1,2,1,'Unused product line',5,'open',100,10000,500,500,'per_piece','manual',10000);
      UPDATE procurement.purchase_orders SET subtotal_cents=1600,total_cents=1600,line_count=2,status='partially_received',physical_status='receiving' WHERE id=1`);
    return { sourceVersion: (await service.context(1, "admin-user")).sourceVersion, changes: [], removals: [12],
      additions: [{ clientKey: randomUUID(), productId: 2, expectedReceiveVariantId: 2, expectedReceiveUnitsPerVariant: 1,
        pricing: { basis: "per_piece" as const, quantityPieces: 10, unitCostMills: 20000 }, packagingCostCents: 50, discountCents: 25, taxCents: 30 }],
      reason: "Supplier approved replacing the unused line with a new product" };
  }
  it("adds and removes PO lines in one reviewed revision while preserving all received and billed records", async () => {
    const request = await compositionRequest();
    const before = await evidence(), protectedBefore = await protectedRecords();
    const preview = await service.preview(1, request, "admin-user");
    expect(await evidence()).toEqual(before);
    expect(preview).toMatchObject({ beforeTotalCents: 1600, afterTotalCents: 3155,
      addedLines: [{ name: "New product", orderQty: 10, lineTotalCents: 2055 }], removedLines: [{ id: 12, orderQty: 5 }] });
    const approval = { ...request, previewVersion: preview.previewVersion, approvalConfirmed: true as const };
    const key = randomUUID();
    const result = await post(approval, key);
    expect(result).toMatchObject({ status: 200, body: { preview } });
    const after = await evidence();
    expect(await post(approval, key)).toMatchObject({ status: 200, replayed: "true", body: result.body });
    expect(await evidence()).toEqual(after);
    expect(await protectedRecords()).toEqual(protectedBefore);
    expect((await pool.query("SELECT status,cancelled_qty FROM procurement.purchase_order_lines WHERE id=12")).rows[0]).toEqual({ status: "cancelled", cancelled_qty: 5 });
    expect((await pool.query("SELECT line_count,total_cents,revision_number FROM procurement.purchase_orders WHERE id=1")).rows[0]).toEqual({ line_count: 2, total_cents: "3155", revision_number: 1 });
    expect((await pool.query("SELECT event_type FROM procurement.po_events")).rows).toEqual([{ event_type: "line_amendment_approved" }]);
  });
  it("binds new PO lines to reviewed catalog receiving evidence and rolls back a changed unit", async () => {
    const request = await compositionRequest();
    const preview = await service.preview(1, request, "admin-user");
    await pool.query("UPDATE catalog.product_variants SET units_per_variant=10 WHERE id=2");
    const before = await evidence();
    const result = await post({ ...request, previewVersion: preview.previewVersion, approvalConfirmed: true });
    expect(result.status).toBeGreaterThanOrEqual(400);
    expect(result.status).toBeLessThan(500);
    expect(await evidence()).toEqual(before);
  });
  async function productChangeRequest() {
    // An open, untouched line on the original product, already billed on the
    // paid supplier invoice (the PO-20260602-001 line 6 shape).
    await pool.query(`INSERT INTO procurement.purchase_order_lines(id,purchase_order_id,line_number,product_id,expected_receive_variant_id,expected_receive_units_per_variant,sku,product_name,order_qty,status,unit_cost_cents,unit_cost_mills,total_product_cost_cents,line_total_cents,pricing_basis,pricing_source,quoted_unit_cost_mills)
        VALUES(12,1,2,1,1,1,'TEST-ORIGINAL','Original product',5,'open',100,10000,500,500,'per_piece','manual',10000);
      UPDATE procurement.purchase_orders SET subtotal_cents=1600,total_cents=1600,line_count=2,status='partially_received',physical_status='receiving' WHERE id=1;
      INSERT INTO procurement.vendor_invoice_lines(id,vendor_invoice_id,line_number,purchase_order_line_id,product_name,description,qty_invoiced,unit_cost_cents,unit_cost_mills,line_total_cents,match_status)
        VALUES(82,71,2,12,'Original product','Supplier toploader description',5,100,10000,500,'over_billed')`);
    return { sourceVersion: (await service.context(1, "admin-user")).sourceVersion, changes: [],
      productChanges: [{ lineId: 12, productId: 2, expectedReceiveVariantId: 2, expectedReceiveUnitsPerVariant: 1, vendorProductId: null, vendorSku: "SUPPLIER-NEW" }],
      reason: "The ordered product was archived; the supplier ships the replacement product" };
  }
  it("changes an untouched, invoiced line's product in one reviewed revision without touching quantities, money or billing", async () => {
    const request = await productChangeRequest();
    // Match status is the AP owner's derived projection; the recorded supplier
    // document (identity, description, quantity and money) must not move.
    const invoiceDocument = "SELECT id,vendor_invoice_id,purchase_order_line_id,product_variant_id,sku,product_name,description,qty_invoiced,unit_cost_cents,unit_cost_mills,line_total_cents FROM procurement.vendor_invoice_lines WHERE id=82";
    const invoiceLineBefore = (await pool.query(invoiceDocument)).rows[0];
    const lineBefore = (await pool.query("SELECT order_qty,unit_cost_mills,total_product_cost_cents,line_total_cents,status,pricing_source FROM procurement.purchase_order_lines WHERE id=12")).rows[0];
    const context = await service.context(1, "admin-user");
    expect(context.lines.find(line => line.id === 12)).toMatchObject({ sku: "TEST-ORIGINAL", productId: 1, productChangeBlockedReason: null });
    expect(context.lines.find(line => line.id === 11)?.productChangeBlockedReason).toMatch(/received/);
    const before = await evidence(), protectedBefore = await protectedRecords();
    const preview = await service.preview(1, request, "admin-user");
    expect(await evidence()).toEqual(before);
    expect(preview).toMatchObject({ beforeTotalCents: 1600, afterTotalCents: 1600, lines: [],
      productChanges: [{ lineId: 12, before: { sku: "TEST-ORIGINAL", productId: 1, receiveVariantSku: "TEST-ORIGINAL-PIECE" },
        after: { sku: "TEST-NEW", productId: 2, name: "New product", receiveVariantSku: "TEST-NEW-PIECE", vendorSku: "SUPPLIER-NEW" },
        invoiceLines: [{ invoiceId: 71, invoiceNumber: "TEST-INV", invoiceLineId: 82 }] }] });
    const approval = { ...request, previewVersion: preview.previewVersion, approvalConfirmed: true as const };
    const key = randomUUID();
    const result = await post(approval, key);
    expect(result).toMatchObject({ status: 200, body: { revisionNumber: 1, preview } });
    const after = await evidence();
    expect(await post(approval, key)).toMatchObject({ status: 200, replayed: "true", body: result.body });
    expect(await evidence()).toEqual(after);
    expect((await pool.query(`SELECT product_id,product_variant_id,expected_receive_variant_id,expected_receive_units_per_variant,sku,product_name,vendor_sku,vendor_product_id
      FROM procurement.purchase_order_lines WHERE id=12`)).rows[0]).toEqual({ product_id: 2, product_variant_id: 2, expected_receive_variant_id: 2,
      expected_receive_units_per_variant: 1, sku: "TEST-NEW", product_name: "New product", vendor_sku: "SUPPLIER-NEW", vendor_product_id: null });
    expect((await pool.query("SELECT order_qty,unit_cost_mills,total_product_cost_cents,line_total_cents,status,pricing_source FROM procurement.purchase_order_lines WHERE id=12")).rows[0]).toEqual(lineBefore);
    // The supplier document is untouched and stays matched to the same line.
    expect((await pool.query(invoiceDocument)).rows[0]).toEqual(invoiceLineBefore);
    expect(await protectedRecords()).toEqual(protectedBefore);
    expect((await pool.query("SELECT event_type,payload_json->'before'->>'productId' AS before_product,payload_json->'after'->>'productId' AS after_product FROM procurement.po_events ORDER BY id")).rows)
      .toEqual([{ event_type: "product_identity_corrected", before_product: "1", after_product: "2" }, { event_type: "line_amendment_approved", before_product: null, after_product: null }]);
    expect((await pool.query("SELECT change_type,field_changed,old_value,new_value FROM procurement.po_revisions WHERE line_id=12 AND field_changed IN ('productId','sku','vendorSku') ORDER BY field_changed")).rows).toEqual([
      { change_type: "product_changed", field_changed: "productId", old_value: "1", new_value: "2" },
      { change_type: "product_changed", field_changed: "sku", old_value: "TEST-ORIGINAL", new_value: "TEST-NEW" },
      { change_type: "product_changed", field_changed: "vendorSku", old_value: null, new_value: "SUPPLIER-NEW" }]);
    expect((await pool.query("SELECT revision_number,total_cents FROM procurement.purchase_orders WHERE id=1")).rows[0]).toEqual({ revision_number: 1, total_cents: "1600" });
  });
  it("keeps the product while an active shipment or any receipt names it, and re-verifies the catalog at approval", async () => {
    const request = await productChangeRequest();
    try {
      await pool.query(`INSERT INTO procurement.inbound_shipments(id,shipment_number,status) VALUES(61,'TEST-SHIP','booked');
        INSERT INTO procurement.inbound_shipment_lines(id,inbound_shipment_id,purchase_order_id,purchase_order_line_id,qty_shipped) VALUES(62,61,1,12,5)`);
      const shipped = await service.context(1, "admin-user");
      expect(shipped.lines.find(line => line.id === 12)?.productChangeBlockedReason).toMatch(/shipment TEST-SHIP/);
      await expect(service.preview(1, { ...request, sourceVersion: shipped.sourceVersion }, "admin-user")).rejects.toMatchObject({ code: "PO_AMENDMENT_PRODUCT_CHANGE_BLOCKED" });
      // A cancelled shipment is history only; its manifest keeps its own description.
      await pool.query("UPDATE procurement.inbound_shipments SET status='cancelled' WHERE id=61");
      const cancelled = await service.context(1, "admin-user");
      expect(cancelled.lines.find(line => line.id === 12)?.productChangeBlockedReason).toBeNull();
    } finally {
      await pool.query("DELETE FROM procurement.inbound_shipment_lines WHERE id=62; DELETE FROM procurement.inbound_shipments WHERE id=61");
    }
    await pool.query(`INSERT INTO procurement.receiving_orders(id,receipt_number,purchase_order_id,status) VALUES(32,'TEST-DRAFT-RCV',1,'draft');
      INSERT INTO procurement.receiving_lines(id,receiving_order_id,purchase_order_line_id,expected_qty,received_qty,product_variant_id,units_per_variant_snapshot) VALUES(42,32,12,5,0,1,1)`);
    const receiving = await service.context(1, "admin-user");
    expect(receiving.lines.find(line => line.id === 12)?.productChangeBlockedReason).toMatch(/receiving history \(TEST-DRAFT-RCV\)/);
    await expect(service.preview(1, { ...request, sourceVersion: receiving.sourceVersion }, "admin-user")).rejects.toMatchObject({ code: "PO_AMENDMENT_PRODUCT_CHANGE_BLOCKED" });
    await pool.query("DELETE FROM procurement.receiving_lines WHERE id=42; DELETE FROM procurement.receiving_orders WHERE id=32");

    // Archived after review: approval re-runs the catalog checks and saves nothing.
    const current = { ...request, sourceVersion: (await service.context(1, "admin-user")).sourceVersion };
    const preview = await service.preview(1, current, "admin-user");
    await pool.query("UPDATE catalog.products SET is_active=false WHERE id=2");
    const before = await evidence();
    const result = await post({ ...current, previewVersion: preview.previewVersion, approvalConfirmed: true });
    expect(result.status).toBeGreaterThanOrEqual(400);
    expect(result.status).toBeLessThan(500);
    expect(await evidence()).toEqual(before);
  });
  it("rejects removing received/invoiced lines and adding new purchases to a closed PO", async () => {
    const request = await compositionRequest();
    const before = await evidence();
    await expect(service.preview(1, { ...request, changes: [], additions: [], removals: [11] }, "admin-user")).rejects.toMatchObject({ code: "PO_AMENDMENT_REMOVAL_BLOCKED" });
    expect(await evidence()).toEqual(before);
    await pool.query("UPDATE procurement.purchase_orders SET status='closed',physical_status='closed',closed_at='2026-10-08' WHERE id=1");
    const context = await service.context(1, "admin-user");
    expect(context.additionBlockedReason).toContain("closed");
    await expect(service.preview(1, { ...request, sourceVersion: context.sourceVersion, closedPurchaseOrderConfirmed: true }, "admin-user")).rejects.toMatchObject({ code: "PO_AMENDMENT_CLOSED_RECEIVING_REQUIRED" });
  });

  it("returns the immutable approved dependency review through permission-gated paginated history", async () => {
    const saved = await post(await body());
    expect(saved.status).toBe(200);
    const response = await requestLocalHttp(`${url}/api/purchase-orders/1/quantity-amendment/history`);
    expect(response.status).toBe(200);
    const history = await response.json();
    expect(history).toMatchObject({ entries: [{ actorId: "admin-user", actorName: "admin", revisionNumber: 1, preview: saved.body.preview }], nextCursor: null });
    const older = await requestLocalHttp(`${url}/api/purchase-orders/1/quantity-amendment/history?before=${history.entries[0].id}`);
    expect(await older.json()).toEqual({ entries: [], nextCursor: null });
    requestActor = null;
    expect((await requestLocalHttp(`${url}/api/purchase-orders/1/quantity-amendment/history`)).status).toBe(401);
  });
  it.each(["0", "-1", "1e2", "01", "2147483648"])("rejects malformed PO history identifier %s", async id => {
    expect((await requestLocalHttp(`${url}/api/purchase-orders/${id}/quantity-amendment/history`)).status).toBe(400);
  });
  it.each(["0", "1e2", "01", "9007199254740992"])("rejects invalid approval history cursor %s", async cursor => {
    expect((await requestLocalHttp(`${url}/api/purchase-orders/1/quantity-amendment/history?before=${cursor}`)).status).toBe(400);
  });
  it("freezes newly created approval tiers until the reviewed source transaction finishes", async () => {
    await pool.query("UPDATE inventory.warehouse_settings SET require_approval=true");
    let release!: () => void, ready!: () => void;
    const releasePromise = new Promise<void>(resolve => { release = resolve; });
    const readyPromise = new Promise<void>(resolve => { ready = resolve; });
    const reader = database.transaction(async tx => {
      const source = await readQuantityAmendmentSource(tx, 1, "admin-user");
      ready(); await releasePromise; return source.sourceVersion;
    });
    await Promise.race([readyPromise, reader.then(() => { throw new Error("Source transaction finished before the policy lock check."); })]);
    const writer = await pool.connect();
    const writerPid = (await writer.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
    const insert = writer.query("INSERT INTO procurement.po_approval_tiers(tier_name,threshold_cents,approver_role,active) VALUES('Concurrent finance tier',1000,'Finance Director',1)");
    try {
      const deadline = Date.now() + 5000;
      while (true) {
        const activity = await pool.query("SELECT wait_event_type FROM pg_stat_activity WHERE pid=$1", [writerPid]);
        if (activity.rows[0]?.wait_event_type === "Lock") break;
        if (Date.now() > deadline) throw new Error("The configuration writer was not blocked by the reviewed source lock.");
        await new Promise(done => setTimeout(done, 20));
      }
      expect((await pool.query("SELECT COUNT(*)::int AS count FROM procurement.po_approval_tiers")).rows[0].count).toBe(0);
    } finally { release(); await reader; await insert; writer.release(); }
    expect((await pool.query("SELECT COUNT(*)::int AS count FROM procurement.po_approval_tiers")).rows[0].count).toBe(1);
  });
  it("previews without writes, then applies one audited revision and preserves all AP/inventory records", async () => {
    const request = await body(); const before = await evidence(); const protectedBefore = await protectedRecords();
    const preview = await service.preview(1, { sourceVersion: request.sourceVersion, changes: request.changes, reason: request.reason }, "admin-user");
    expect(await evidence()).toEqual(before);
    const result = await post(request);
    expect(result).toMatchObject({ status: 200, body: { purchaseOrderId: 1, revisionNumber: 1, preview }, replayed: "false" });
    expect(await protectedRecords()).toEqual(protectedBefore);
    expect((await pool.query("SELECT order_qty,received_qty,total_product_cost_cents,unit_cost_mills,pricing_basis FROM procurement.purchase_order_lines WHERE id=11")).rows[0]).toMatchObject({ order_qty: 20, received_qty: 20, total_product_cost_cents: "1000", unit_cost_mills: "5000", pricing_basis: "extended_total" });
    const events = (await pool.query("SELECT actor_id,payload_json FROM procurement.po_events")).rows;
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ actor_id: "admin-user", payload_json: { reason: request.reason, approvalEvidence: { active: true }, before: { lines: [{ orderQty: 10 }] }, after: { lines: [{ orderQty: 20 }] } } });
    expect((await pool.query("SELECT bool_and(line.updated_at <= header.approved_at) AS covered FROM procurement.purchase_orders header JOIN procurement.purchase_order_lines line ON line.purchase_order_id=header.id")).rows[0].covered).toBe(true);
    expect((await pool.query("SELECT status FROM procurement.po_exceptions ORDER BY id")).rows).toEqual([{ status: "dismissed" }, { status: "open" }]);
    await expect(pool.query("UPDATE procurement.po_events SET actor_id='forged'")).rejects.toMatchObject({ code: "23514" });
  });
  it("replays a committed result with the exact same response and one revision", async () => {
    const request = await body(); const key = randomUUID(); const first = await post(request, key); const after = await evidence();
    const retry = await post(request, key); expect(retry).toEqual({ ...first, replayed: "true" }); expect(await evidence()).toEqual(after);
    expect((await post({ ...request, reason: "Different correction reason after the command" }, key)).status).toBe(422);
    await pool.query("UPDATE procurement.purchase_orders SET status='closed',closed_at=now() WHERE id=1");
    const closed = await evidence(); expect(await post(request, key)).toEqual(retry); expect(await evidence()).toEqual(closed);
  });
  it("serializes competing corrections from one source version", async () => {
    const request = await body(); const other = { ...request, changes: [{ ...request.changes[0], quantityPieces: 30 }] };
    const results = await Promise.all([approve(1, request, "admin-user", descriptor(request)), approve(1, other, "admin-user", descriptor(other))]);
    expect(results.map((result) => result.httpStatus).sort()).toEqual([200, 409]);
    expect((await pool.query("SELECT COUNT(*)::int AS count FROM procurement.po_events")).rows[0].count).toBe(1);
    expect((await pool.query("SELECT revision_number FROM procurement.purchase_orders")).rows[0].revision_number).toBe(1);
  });
  it.each(["lead-user", "custom-user"])("rejects forged legacy role or insufficient current authority for %s", async (actor) => {
    const request = await body(20, actor); requestActor = actor; const before = await evidence();
    expect(await post(request)).toMatchObject({ status: 403, body: { code: "PO_AMENDMENT_ADMIN_REQUIRED" } }); expect(await evidence()).toEqual(before);
  });
  it("rejects scoped approval grants at both the HTTP boundary and direct command", async () => {
    const actor = "scoped-user";
    const request = await body(20, actor); requestActor = actor; const before = await evidence();
    expect(await post(request)).toMatchObject({ status: 403, body: { error: "Permission denied: purchasing:approve" } });
    expect(await evidence()).toEqual(before);
    expect(await approve(1, request, actor, descriptor(request, randomUUID(), actor))).toMatchObject({
      httpStatus: 403, body: { code: "PO_AMENDMENT_ADMIN_REQUIRED" }, terminalState: "rejected",
    });
    expect(await evidence()).toEqual(before);
  });
  it("checks live membership revocation after preview, including direct command execution", async () => {
    const request = await body(); await pool.query("DELETE FROM identity.auth_user_roles WHERE user_id='admin-user'"); const before = await evidence();
    const result = await approve(1, request, "admin-user", descriptor(request)); expect(result.httpStatus).toBe(403); expect(await evidence()).toEqual(before);
  });
  it("rejects disabled accounts, missing approval permission and missing authentication at HTTP", async () => {
    const request = await body(); const before = await evidence();
    await pool.query("UPDATE identity.users SET active=0 WHERE id='admin-user'"); expect((await post(request)).status).toBe(403);
    await pool.query("UPDATE identity.users SET active=1 WHERE id='admin-user'; DELETE FROM identity.auth_role_permissions WHERE role_id=1 AND permission_id=1"); expect((await post(request)).status).toBe(403);
    requestActor = null; expect((await post(request)).status).toBe(401); expect(await evidence()).toEqual(before);
  });
  it.each(["UPDATE procurement.purchase_order_lines SET received_qty=21 WHERE id=11", "UPDATE procurement.vendor_invoice_lines SET qty_invoiced=11 WHERE id=81", "UPDATE procurement.vendor_invoices SET status='voided' WHERE id=71", "UPDATE procurement.purchase_orders SET status='closed',closed_at=now() WHERE id=1", "UPDATE inventory.warehouse_settings SET require_approval=true"])("rejects stale source evidence: %s", async (sqlText) => {
    const request = await body(); await pool.query(sqlText); const before = await evidence();
    expect(await post(request)).toMatchObject({ status: 409, body: { code: "PO_AMENDMENT_STALE" } }); expect(await evidence()).toEqual(before);
  });
  it("honors configured amount role requirements even for an administrator", async () => {
    await pool.query("UPDATE inventory.warehouse_settings SET require_approval=true; INSERT INTO procurement.po_approval_tiers(tier_name,threshold_cents,approver_role,active) VALUES('Finance approval',0,'Finance Director',1)");
    const request = await body(); const before = await evidence();
    expect(await post(request)).toMatchObject({ status: 403, body: { details: { code: "PO_APPROVAL_ROLE_REQUIRED" } } }); expect(await evidence()).toEqual(before);
  });
  it("rolls back every selected line if a bulk correction contains an invalid line", async () => {
    const request = await body(); request.changes.push({ lineId: 999, quantityPieces: 30, priceTreatment: "keep_product_total" }); const before = await evidence();
    expect(await post(request)).toMatchObject({ status: 404, body: { code: "PO_AMENDMENT_LINE_NOT_FOUND" } }); expect(await evidence()).toEqual(before);
  });
  it("rolls back the complete correction if immutable audit append fails, then retries the same command safely", async () => {
    const request = await body(); const command = descriptor(request); const before = await evidence(); const protectedBefore = await protectedRecords();
    await reviewBeforeApproval(request, "admin-user");
    await pool.query("CREATE FUNCTION procurement.amendment_test_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Injected audit failure'; END; $$; CREATE TRIGGER amendment_test_failure BEFORE INSERT ON procurement.po_events FOR EACH ROW EXECUTE FUNCTION procurement.amendment_test_fail()");
    await expect(approve(1, request, "admin-user", command)).rejects.toThrow();
    expect(await evidence()).toEqual(before); expect(await protectedRecords()).toEqual(protectedBefore);
    await pool.query("DROP TRIGGER amendment_test_failure ON procurement.po_events");
    const deadline = Date.now() + 10000;
    while (true) {
      const state = await pool.query("SELECT next_attempt_at <= clock_timestamp() AS eligible FROM public.financial_command_results WHERE idempotency_key=$1", [command.idempotencyKey]);
      if (state.rows[0].eligible) break;
      if (Date.now() > deadline) throw new Error("Command retry did not become eligible.");
      await new Promise((done) => setTimeout(done, 20));
    }
    expect((await approve(1, request, "admin-user", command)).httpStatus).toBe(200);
  });
  it("requires an idempotency key and validated explicit approval fields", async () => {
    const request = await body(); const before = await evidence();
    const response = await requestLocalHttp(`${url}/api/purchase-orders/1/quantity-amendment`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(request) }); expect(response.status).toBe(400);
    expect((await post({ ...request, approvalConfirmed: false })).status).toBe(400); expect(await evidence()).toEqual(before);
  });
  it("recomputes matched status when corrected PO, posted receipt and supplier invoice quantities agree", async () => {
    await pool.query("UPDATE procurement.vendor_invoice_lines SET qty_invoiced=20,line_total_cents=2000 WHERE id=81; UPDATE procurement.vendor_invoices SET invoiced_amount_cents=2000,paid_amount_cents=2000 WHERE id=71");
    const request = await body(); request.changes[0].priceTreatment = "keep_quoted_rate"; const protectedBefore = await protectedRecords();
    const result = await post(request); expect(result).toMatchObject({ status: 200, body: { preview: { afterTotalCents: 2100, invoiceMatches: [{ after: "matched" }] } } });
    expect((await pool.query("SELECT match_status FROM procurement.vendor_invoice_lines WHERE id=81")).rows[0].match_status).toBe("matched");
    expect(await protectedRecords()).toEqual(protectedBefore);
    expect((await pool.query("SELECT status FROM procurement.po_exceptions")).rows).toEqual([{ status: "dismissed" }]);
  });
  it("reopens the receiving projection when corrected quantity exceeds the actual received count", async () => {
    const request = await body(30); const protectedBefore = await protectedRecords(); expect((await post(request)).status).toBe(200);
    expect((await pool.query("SELECT status,physical_status,financial_status,received_line_count FROM procurement.purchase_orders")).rows[0]).toMatchObject({ status: "partially_received", physical_status: "receiving", financial_status: "paid", received_line_count: 0 });
    expect((await pool.query("SELECT status,order_qty,received_qty,fully_received_date FROM procurement.purchase_order_lines")).rows[0]).toMatchObject({ status: "partially_received", order_qty: 30, received_qty: 20, fully_received_date: null });
    expect(await protectedRecords()).toEqual(protectedBefore);
  });
  it("observes a real membership lock and denies approval after concurrent revocation commits", async () => {
    const request = await body(); const before = await evidence(); const holder = await pool.connect();
    let pending: ReturnType<typeof service.approve> | undefined;
    try {
      await holder.query("BEGIN"); const pid = Number((await holder.query("SELECT pg_backend_pid() AS pid")).rows[0].pid);
      await holder.query("DELETE FROM identity.auth_user_roles WHERE user_id='admin-user'");
      pending = approve(1, request, "admin-user", descriptor(request));
      const deadline = Date.now() + 5000; let blocked = false;
      while (Date.now() < deadline) {
        const state = await pool.query("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))) AS blocked", [pid]);
        if (state.rows[0].blocked) { blocked = true; break; }
        await new Promise((done) => setTimeout(done, 20));
      }
      expect(blocked).toBe(true); await holder.query("COMMIT");
      expect((await pending).httpStatus).toBe(403); expect(await evidence()).toEqual(before);
    } finally { await holder.query("ROLLBACK"); holder.release(); await pending; }
  });
  describe("simple PO line editing", () => {
    const editRequest = async (change: Partial<PoQuantityApprovalRequest["changes"][number]> = {}): Promise<PoQuantityApprovalRequest> => ({
      sourceVersion: (await service.context(1, "admin-user")).sourceVersion,
      changes: [{ lineId: 11, quantityPieces: 10, priceTreatment: "edit_line", pricing: { basis: "per_piece", quantityPieces: 10, unitCostMills: 15000 }, packagingCostCents: 125, discountCents: 10, taxCents: 5, ...change }],
      reason: "Supplier document confirms the revised PO line values", approvalConfirmed: true,
    });
    it("saves a closed-PO commercial edit once, even with concurrent retries, without reopening or changing AP/stock", async () => {
      await pool.query("UPDATE procurement.purchase_orders SET status='closed',closed_at='2026-10-01',closed_by='admin-user' WHERE id=1; UPDATE procurement.purchase_order_lines SET fully_received_date='2026-09-20' WHERE id=11");
      const closure = (await pool.query("SELECT status,physical_status,closed_at,closed_by,received_line_count,financial_status FROM procurement.purchase_orders WHERE id=1")).rows[0];
      const lineClosure = (await pool.query("SELECT status,received_qty,fully_received_date FROM procurement.purchase_order_lines WHERE id=11")).rows[0];
      const context = await service.context(1, "admin-user"); expect(context).toMatchObject({ closedPurchaseOrder: true, canApprove: true, blockedReason: null });
      const request = { ...await editRequest(), closedPurchaseOrderConfirmed: true as const }, key = randomUUID();
      const protectedBefore = await protectedRecords();
      const replies = await Promise.all([post(request, key), post(request, key)]);
      const committed = replies.find(reply => reply.status === 200 && reply.replayed === "false");
      if (!committed) throw new Error("The original closed-PO correction did not commit.");
      expect(replies.filter(reply => reply.status === 200 && reply.replayed === "false")).toHaveLength(1);
      expect(committed).toMatchObject({ status: 200, body: { revisionNumber: 1, preview: { afterTotalCents: 1620, beforeStatus: "closed", afterStatus: "closed", closedPurchaseOrder: true } } });
      for (const reply of replies) {
        // A duplicate can arrive before commit (busy) or after it (replayed).
        // Both use the same intent; neither is permitted to apply a second revision.
        if (reply.status === 409) expect(reply.body).toMatchObject({ code: "FINANCIAL_COMMAND_IN_PROGRESS" });
        else { expect(reply.status).toBe(200); expect(reply.body).toEqual(committed.body); }
      }
      expect(await post(request, key)).toEqual({ status: 200, body: committed.body, replayed: "true" });
      expect((await pool.query("SELECT status,physical_status,closed_at,closed_by,received_line_count,financial_status FROM procurement.purchase_orders WHERE id=1")).rows[0]).toEqual(closure);
      expect((await pool.query("SELECT status,received_qty,fully_received_date FROM procurement.purchase_order_lines WHERE id=11")).rows[0]).toEqual(lineClosure);
      // The imported closure has no valuation or prior observation to establish completion.
      expect((await pool.query("SELECT id FROM procurement.po_completion_events WHERE purchase_order_id=1")).rows).toEqual([]);
      expect(await protectedRecords()).toEqual(protectedBefore);
      expect((await pool.query("SELECT actor_id,payload_json FROM procurement.po_events")).rows).toMatchObject([{ actor_id: "admin-user", payload_json: { closedPurchaseOrderConfirmed: true, before: { header: { status: "closed", totalCents: 1100 } }, after: { header: { status: "closed", totalCents: 1620 } } } }]);
      expect((await pool.query("SELECT COUNT(*)::int AS count FROM procurement.po_events")).rows[0].count).toBe(1);
    });
    it("manually corrects both closed PO and invoice values and clears the mismatch without accepting a variance", async () => {
      await pool.query("UPDATE procurement.purchase_orders SET status='closed',closed_at='2026-10-01',closed_by='admin-user' WHERE id=1");
      const closure = (await pool.query("SELECT status,physical_status,closed_at,closed_by FROM procurement.purchase_orders WHERE id=1")).rows[0];
      const protectedBefore = await protectedRecords();
      const poRequest = { ...await editRequest({ quantityPieces: 20, pricing: { basis: "per_piece", quantityPieces: 20, unitCostMills: 15000 }, packagingCostCents: 100, discountCents: 0, taxCents: 0 }), closedPurchaseOrderConfirmed: true as const };
      expect(await post(poRequest)).toMatchObject({ status: 200, body: { preview: { afterTotalCents: 3100, afterStatus: "closed" } } });
      const invoiceContext = await invoiceService.context(81, "admin-user");
      const invoiceRequest = await reviewInvoiceRequest({ sourceVersion: invoiceContext.sourceVersion, quantityPieces: 20, unitCostMills: 15000, lineTotalCents: 3100,
        costComponents: { packagingTreatment: "separate", productMills: 300000, packagingMills: 10000, adjustmentMills: 0 },
        closedPurchaseOrderConfirmed: true, approvalConfirmed: true, reason: "Supplier invoice confirms these manually corrected values" });
      const invoiceReply = await requestLocalHttp(url + "/api/vendor-invoice-lines/81/quantity-correction", { method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": randomUUID() }, body: JSON.stringify(invoiceRequest) });
      expect(invoiceReply.status).toBe(200); expect(await invoiceReply.json()).toMatchObject({ preview: { afterMatch: "matched", afterBalanceCents: 2100 } });
      expect((await pool.query("SELECT status,physical_status,closed_at,closed_by FROM procurement.purchase_orders WHERE id=1")).rows[0]).toEqual(closure);
      expect((await pool.query("SELECT qty_invoiced,unit_cost_mills,line_total_cents,match_status FROM procurement.vendor_invoice_lines WHERE id=81")).rows[0]).toEqual({ qty_invoiced: 20, unit_cost_mills: "15000", line_total_cents: "3100", match_status: "matched" });
      expect((await pool.query("SELECT invoiced_amount_cents,paid_amount_cents,balance_cents FROM procurement.vendor_invoices WHERE id=71")).rows[0]).toEqual({ invoiced_amount_cents: "3100", paid_amount_cents: "1000", balance_cents: "2100" });
      expect((await pool.query("SELECT COUNT(*)::int AS count FROM procurement.po_exceptions WHERE kind='match_mismatch' AND status IN ('open','acknowledged')")).rows[0].count).toBe(0);
      const protectedAfter = await protectedRecords();
      for (const table of ["procurement.ap_payments", "procurement.ap_payment_allocations", "procurement.po_receipts", "procurement.receiving_orders", "procurement.receiving_lines", "inventory.inventory_lots"]) expect(protectedAfter[table]).toEqual(protectedBefore[table]);
    });
    it("rejects a closed-PO edit without explicit approval or with unreceived additional quantity", async () => {
      await pool.query("UPDATE procurement.purchase_orders SET status='closed',closed_at='2026-10-01' WHERE id=1");
      const before = await evidence(), protectedBefore = await protectedRecords();
      expect(await post(await editRequest())).toMatchObject({ status: 409, body: { code: "PO_AMENDMENT_BLOCKED" } });
      const larger = await editRequest({ quantityPieces: 21, pricing: { basis: "per_piece", quantityPieces: 21, unitCostMills: 15000 } });
      expect(await post({ ...larger, closedPurchaseOrderConfirmed: true })).toMatchObject({ status: 409, body: { code: "PO_AMENDMENT_CLOSED_RECEIVING_REQUIRED" } });
      expect(await evidence()).toEqual(before); expect(await protectedRecords()).toEqual(protectedBefore);
    });
    it("rechecks revoked admin approval when saving a closed PO", async () => {
      await pool.query("UPDATE procurement.purchase_orders SET status='closed',closed_at='2026-10-01' WHERE id=1");
      const request = { ...await editRequest(), closedPurchaseOrderConfirmed: true as const }, before = await evidence();
      await pool.query("DELETE FROM identity.auth_role_permissions WHERE role_id=1 AND permission_id=1");
      expect(await post(request)).toMatchObject({ status: 403 }); expect(await evidence()).toEqual(before);
    });
    it("rolls back a closed-PO edit completely if its immutable audit cannot be written", async () => {
      await pool.query("UPDATE procurement.purchase_orders SET status='closed',closed_at='2026-10-01' WHERE id=1");
      const request = { ...await editRequest(), closedPurchaseOrderConfirmed: true as const }, before = await evidence(), protectedBefore = await protectedRecords();
      await reviewBeforeApproval(request, "admin-user");
      await pool.query("CREATE OR REPLACE FUNCTION public.amendment_test_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Simulated immutable audit failure'; END $$; CREATE TRIGGER amendment_test_failure BEFORE INSERT ON procurement.po_events FOR EACH ROW EXECUTE FUNCTION public.amendment_test_failure()");
      const failed = await post(request); expect(failed.status).toBeGreaterThanOrEqual(500);
      expect(await evidence()).toEqual(before); expect(await protectedRecords()).toEqual(protectedBefore);
      await pool.query("DROP TRIGGER amendment_test_failure ON procurement.po_events");
    });
    it("saves a price-only edit with all reviewed components and immutable before/after evidence", async () => {
      const request = await editRequest(), before = await evidence(), protectedBefore = await protectedRecords();
      const preview = await service.preview(1, { sourceVersion: request.sourceVersion, changes: request.changes, reason: request.reason }, "admin-user");
      expect(preview).toMatchObject({ beforeTotalCents: 1100, afterTotalCents: 1620, lines: [{ before: { orderQty: 10, lineTotalCents: 1100 }, after: { orderQty: 10, unitCostMills: 15000, totalProductCostCents: 1500, packagingCostCents: 125, discountCents: 10, taxCents: 5, lineTotalCents: 1620 } }] });
      expect(await evidence()).toEqual(before);
      expect(await post(request)).toMatchObject({ status: 200, body: { revisionNumber: 1, preview } });
      expect(await protectedRecords()).toEqual(protectedBefore);
      expect((await pool.query("SELECT subtotal_cents,total_cents,status,financial_status FROM procurement.purchase_orders")).rows[0]).toEqual({ subtotal_cents: "1620", total_cents: "1620", status: "received", financial_status: "paid" });
      const revisions = (await pool.query("SELECT field_changed,old_value,new_value,changed_by,notes FROM procurement.po_revisions ORDER BY id")).rows;
      for (const [field, oldValue, newValue] of [["unitCostMills", "10000", "15000"], ["totalProductCostCents", "1000", "1500"], ["packagingCostCents", "100", "125"], ["discountCents", "0", "10"], ["taxCents", "0", "5"], ["lineTotalCents", "1100", "1620"]]) {
        expect(revisions).toContainEqual({ field_changed: field, old_value: oldValue, new_value: newValue, changed_by: "admin-user", notes: request.reason });
      }
      const events = (await pool.query("SELECT event_type,actor_id,payload_json FROM procurement.po_events")).rows;
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ event_type: "line_amendment_approved", actor_id: "admin-user", payload_json: { reason: request.reason, before: { header: { totalCents: 1100 }, lines: [{ lineTotalCents: 1100 }] }, after: { header: { totalCents: 1620 }, lines: [{ lineTotalCents: 1620 }] } } });
      await expect(pool.query("UPDATE procurement.po_events SET actor_id='forged'")).rejects.toMatchObject({ code: "23514" });
    });
    it("recalculates quantity at the prefilled piece price instead of reducing that price", async () => {
      const request = await editRequest({ quantityPieces: 20, pricing: { basis: "per_piece", quantityPieces: 20, unitCostMills: 10000 }, packagingCostCents: 100, discountCents: 0, taxCents: 0 });
      const protectedBefore = await protectedRecords();
      expect(await post(request)).toMatchObject({ status: 200, body: { preview: { beforeTotalCents: 1100, afterTotalCents: 2100 } } });
      expect((await pool.query("SELECT order_qty,received_qty,unit_cost_mills,total_product_cost_cents,line_total_cents FROM procurement.purchase_order_lines WHERE id=11")).rows[0]).toEqual({ order_qty: 20, received_qty: 20, unit_cost_mills: "10000", total_product_cost_cents: "2000", line_total_cents: "2100" });
      expect(await protectedRecords()).toEqual(protectedBefore);
    });
    it("keeps exact extended totals and rounding residuals through the database constraints", async () => {
      const request = await editRequest({ quantityPieces: 3, pricing: { basis: "extended_total", quantityPieces: 3, quotedTotalCents: 1001 }, packagingCostCents: 100, discountCents: 0, taxCents: 0 });
      expect((await post(request)).status).toBe(200);
      expect((await pool.query("SELECT order_qty,pricing_basis,quoted_total_cents,total_product_cost_cents,unit_cost_mills,pricing_remainder_mills,line_total_cents FROM procurement.purchase_order_lines WHERE id=11")).rows[0]).toEqual({ order_qty: 3, pricing_basis: "extended_total", quoted_total_cents: "1001", total_product_cost_cents: "1001", unit_cost_mills: "33367", pricing_remainder_mills: "-1", line_total_cents: "1101" });
    });
    it("preserves purchase UOM provenance when editing its quoted rate", async () => {
      await pool.query("UPDATE procurement.purchase_order_lines SET pricing_basis='per_purchase_uom',purchase_uom='case',purchase_uom_quantity=2,pieces_per_purchase_uom=5,quoted_unit_cost_mills=50000 WHERE id=11");
      const request = await editRequest({ pricing: { basis: "per_purchase_uom", purchaseUom: "case", uomQuantity: 2, piecesPerUom: 5, quotedCostMillsPerUom: 60000 }, packagingCostCents: 100, discountCents: 0, taxCents: 0 });
      expect((await post(request)).status).toBe(200);
      expect((await pool.query("SELECT order_qty,purchase_uom,purchase_uom_quantity,pieces_per_purchase_uom,quoted_unit_cost_mills,unit_cost_mills,total_product_cost_cents,line_total_cents FROM procurement.purchase_order_lines WHERE id=11")).rows[0]).toEqual({ order_qty: 10, purchase_uom: "case", purchase_uom_quantity: 2, pieces_per_purchase_uom: 5, quoted_unit_cost_mills: "60000", unit_cost_mills: "12000", total_product_cost_cents: "1200", line_total_cents: "1300" });
    });
    it("requires explicit reviewed components to repair a legacy total gap without guessing its allocation", async () => {
      await pool.query("UPDATE procurement.purchase_order_lines SET order_qty=25000,received_qty=25000,unit_cost_cents=50,unit_cost_mills=5023,total_product_cost_cents=1255750,packaging_cost_cents=41500,line_total_cents=1338750,pricing_basis='legacy_unknown',pricing_source='legacy',quoted_unit_cost_mills=NULL WHERE id=11; UPDATE procurement.purchase_orders SET subtotal_cents=1338750,total_cents=1338750 WHERE id=1");
      const context = await service.context(1, "admin-user");
      expect(context.lines[0]).toMatchObject({ lineTotalCents: 1338750, componentTotalCents: 1297250, packagingCostCents: 41500 });
      const request = await editRequest({ quantityPieces: 25000, pricing: { basis: "per_piece", quantityPieces: 25000, unitCostMills: 5023 }, packagingCostCents: 83000, discountCents: 0, taxCents: 0 });
      const protectedBefore = await protectedRecords();
      expect(await post(request)).toMatchObject({ status: 200, body: { preview: { beforeTotalCents: 1338750, afterTotalCents: 1338750, lines: [{ before: { packagingCostCents: 41500 }, after: { packagingCostCents: 83000, componentTotalCents: 1338750 } }] } } });
      expect(await protectedRecords()).toEqual(protectedBefore);
    });
    it.each(["fee", "tax", "discount", "rebate", "adjustment"])("edits a %s amount and recomputes linked matching without a goods receipt", async (lineType) => {
      const oldAmount = ["discount", "rebate"].includes(lineType) ? -50 : 50;
      const newAmount = oldAmount < 0 ? -75 : 75;
      await pool.query("INSERT INTO procurement.purchase_order_lines(id,purchase_order_id,line_number,description,line_type,order_qty,received_qty,status,unit_cost_cents,unit_cost_mills,line_total_cents,pricing_basis,pricing_source) VALUES(12,1,2,'Document charge',$1,1,0,'open',$2,$3,$2,'not_applicable','manual')", [lineType, oldAmount, Number(BigInt(oldAmount) * BigInt(100))]);
      await pool.query("UPDATE procurement.purchase_orders SET subtotal_cents=$1,total_cents=$1 WHERE id=1", [1100 + oldAmount]);
      await pool.query("INSERT INTO procurement.vendor_invoice_lines(id,vendor_invoice_id,line_number,purchase_order_line_id,description,qty_invoiced,unit_cost_cents,unit_cost_mills,line_total_cents,match_status) VALUES(82,71,2,12,'Document charge',1,$1,$2,$1,'matched')", [oldAmount, Number(BigInt(oldAmount) * BigInt(100))]);
      const request = await editRequest(); request.changes = [{ lineId: 12, quantityPieces: 1, priceTreatment: "edit_charge", chargeTotalCents: newAmount }];
      const protectedBefore = await protectedRecords();
      expect(await post(request)).toMatchObject({ status: 200, body: { preview: { afterTotalCents: 1100 + newAmount } } });
      expect((await pool.query("SELECT line_type,order_qty,received_qty,line_total_cents FROM procurement.purchase_order_lines WHERE id=12")).rows[0]).toEqual({ line_type: lineType, order_qty: 1, received_qty: 0, line_total_cents: String(newAmount) });
      expect((await pool.query("SELECT match_status,qty_received FROM procurement.vendor_invoice_lines WHERE id=82")).rows[0]).toEqual({ match_status: "price_discrepancy", qty_received: 0 });
      expect(await protectedRecords()).toEqual(protectedBefore);
    });
    it("rolls back a complete multi-line edit if audit insertion fails", async () => {
      await pool.query("INSERT INTO procurement.purchase_order_lines(id,purchase_order_id,line_number,description,line_type,order_qty,status,unit_cost_cents,unit_cost_mills,line_total_cents,pricing_basis) VALUES(12,1,2,'Fee','fee',1,'open',50,5000,50,'not_applicable'); UPDATE procurement.purchase_orders SET subtotal_cents=1150,total_cents=1150 WHERE id=1");
      const request = await editRequest(); request.changes.push({ lineId: 12, quantityPieces: 1, priceTreatment: "edit_charge", chargeTotalCents: 75 });
      await reviewBeforeApproval(request, "admin-user");
      await pool.query("CREATE OR REPLACE FUNCTION public.amendment_test_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Simulated immutable audit failure'; END $$; CREATE TRIGGER amendment_test_failure BEFORE INSERT ON procurement.po_events FOR EACH ROW EXECUTE FUNCTION public.amendment_test_failure()");
      const before = await evidence(), protectedBefore = await protectedRecords();
      expect((await post(request)).status).toBe(500);
      expect(await evidence()).toEqual(before); expect(await protectedRecords()).toEqual(protectedBefore);
    });
    it("rejects competing price edits and safely replays the winning approval", async () => {
      const request = await editRequest(), other = { ...request, changes: [{ ...request.changes[0], pricing: { basis: "per_piece" as const, quantityPieces: 10, unitCostMills: 20000 } }] };
      const command = descriptor(request), second = descriptor(other);
      const results = await Promise.all([approve(1, request, "admin-user", command), approve(1, other, "admin-user", second)]);
      expect(results.map(result => result.httpStatus).sort()).toEqual([200, 409]);
      const after = await evidence();
      const winnerIndex = results.findIndex(result => result.httpStatus === 200);
      const replay = await approve(1, winnerIndex === 0 ? request : other, "admin-user", winnerIndex === 0 ? command : second);
      expect(replay).toMatchObject({ httpStatus: 200, replayed: true }); expect(await evidence()).toEqual(after);
      expect((await pool.query("SELECT COUNT(*)::int AS count FROM procurement.po_events")).rows[0].count).toBe(1);
    });
    it("applies approval tiers to the new total when a price edit crosses a threshold", async () => {
      await pool.query("UPDATE inventory.warehouse_settings SET require_approval=true; INSERT INTO procurement.po_approval_tiers(tier_name,threshold_cents,approver_role,active) VALUES('Finance',2000,'Finance Director',1)");
      const request = await editRequest({ pricing: { basis: "per_piece", quantityPieces: 10, unitCostMills: 20000 } });
      const before = await evidence(); expect((await post(request)).status).toBe(403); expect(await evidence()).toEqual(before);
    });
    it.each(["lead-user", "custom-user", "scoped-user"])("rejects a PO price edit without current unrestricted administrator authority: %s", async (actor) => {
      const request = await editRequest(); request.sourceVersion = (await service.context(1, actor)).sourceVersion; requestActor = actor;
      const before = await evidence(); expect((await post(request)).status).toBe(403); expect(await evidence()).toEqual(before);
    });
    it.each([{ resourceKey: "purchase_order:2" }, { commandName: "ap.invoice.quantity_correction" }, { routeTemplate: "/api/other/:id" }])("rejects a mismatched direct command scope: %s", async (scope) => {
      const request = await editRequest(), before = await evidence();
      await expect(approve(1, request, "admin-user", { ...descriptor(request), ...scope })).rejects.toMatchObject({ statusCode: 403, code: "PO_AMENDMENT_ACTOR_INVALID" });
      expect(await evidence()).toEqual(before);
    });
  });
  describe("admin-approved invoice quantity corrections", () => {
    beforeEach(async () => {
      // The PO has already been corrected; receiving and the paid bill remain intact.
      await pool.query("UPDATE procurement.purchase_order_lines SET order_qty=20,total_product_cost_cents=2000,line_total_cents=2100 WHERE id=11; UPDATE procurement.purchase_orders SET subtotal_cents=2100,total_cents=2100 WHERE id=1");
    });
    const rawInvoiceBody = async (quantityPieces = 20, actorId = "admin-user"): Promise<InvoiceQuantityApprovalRequest> => ({
      sourceVersion: (await invoiceService.context(81, actorId)).sourceVersion, quantityPieces,
      reason: "Supplier confirmed the invoice piece quantity", approvalConfirmed: true,
    });
    const invoiceBody = async (quantityPieces = 20, actorId = "admin-user") => reviewInvoiceRequest(await rawInvoiceBody(quantityPieces, actorId), actorId);
    const invoiceDescriptor = (request: unknown, key = randomUUID(), actorId = "admin-user"): FinancialCommandDescriptor => ({
      actorType: "user", actorId, method: "POST", routeTemplate: "/api/vendor-invoice-lines/:lineId/quantity-correction", resourceKey: "vendor_invoice_line:81",
      idempotencyKey: key, requestHash: createHash("sha256").update(canonicalJson(request)).digest("hex"), commandName: "ap.invoice.quantity_correction", contractVersion: 1,
    });
    const invoicePost = async (request: unknown, key = randomUUID()) => {
      const response = await requestLocalHttp(`${url}/api/vendor-invoice-lines/81/quantity-correction`, { method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": key }, body: JSON.stringify(request) });
      return { status: response.status, body: await response.json(), replayed: response.headers.get("Idempotency-Replayed") };
    };
    const invoiceProtected = async () => ({
      ...await protectedRecords(),
      invoiceEconomics: (await pool.query("SELECT id,vendor_invoice_id,purchase_order_line_id,unit_cost_cents,unit_cost_mills,line_total_cents,cost_component_evidence FROM procurement.vendor_invoice_lines ORDER BY id")).rows,
      po: (await pool.query("SELECT * FROM procurement.purchase_orders ORDER BY id")).rows,
      poLines: (await pool.query("SELECT * FROM procurement.purchase_order_lines ORDER BY id")).rows,
    });
    const economicBody = async (fields = {}): Promise<InvoiceQuantityApprovalRequest> => reviewInvoiceRequest({ ...await rawInvoiceBody(), unitCostMills: 10000, lineTotalCents: 2000, ...fields });
    const stockAndPayments = async () => {
      const records = await protectedRecords();
      delete records["procurement.vendor_invoices"]; delete records.invoiceEconomics;
      return records;
    };
    it("corrects quantity and billed amount on a closed paid PO, exposes the unpaid balance, and replays exactly once", async () => {
      await pool.query("UPDATE procurement.purchase_orders SET status='closed',closed_at='2026-10-01',closed_by='admin-user' WHERE id=1");
      const closed = (await pool.query("SELECT status,closed_at,closed_by,total_cents FROM procurement.purchase_orders WHERE id=1")).rows[0];
      const stock = await stockAndPayments(), poLines = (await pool.query("SELECT * FROM procurement.purchase_order_lines")).rows;
      const request = await economicBody({ closedPurchaseOrderConfirmed: true }), key = randomUUID();
      const { reason: _reason, approvalConfirmed: _confirmed, previewVersion: _version, ...previewRequest } = request;
      const preview = await invoiceService.preview(81, previewRequest, "admin-user");
      expect(preview).toMatchObject({ afterInvoiceAmountCents: 2000, paidAmountCents: 1000, afterBalanceCents: 1000, afterInvoiceStatus: "partially_paid" });
      const first = await invoicePost(request, key); expect(first.status).toBe(200);
      expect((await pool.query("SELECT status,invoiced_amount_cents,paid_amount_cents,balance_cents FROM procurement.vendor_invoices WHERE id=71")).rows[0])
        .toEqual({ status: "partially_paid", invoiced_amount_cents: "2000", paid_amount_cents: "1000", balance_cents: "1000" });
      expect((await pool.query("SELECT status,closed_at,closed_by,total_cents FROM procurement.purchase_orders WHERE id=1")).rows[0]).toEqual(closed);
      expect((await pool.query("SELECT financial_status,outstanding_cents FROM procurement.purchase_orders WHERE id=1")).rows[0]).toEqual({ financial_status: "partially_paid", outstanding_cents: "1000" });
      expect((await pool.query("SELECT * FROM procurement.purchase_order_lines")).rows).toEqual(poLines); expect(await stockAndPayments()).toEqual(stock);
      expect(await invoicePost(request, key)).toEqual({ ...first, replayed: "true" });
      expect((await pool.query("SELECT event_type,payload_json FROM procurement.po_events")).rows).toMatchObject([{ event_type: "invoice_line_corrected", payload_json: { closedPurchaseOrderConfirmed: true, approvalEvidence: { actor: { userId: "admin-user" } }, beforeInvoice: { invoicedAmountCents: 1000 }, afterInvoice: { invoicedAmountCents: 2000 } } }]);
    });
    it("preserves a credit line, recalculates the net bill, and keeps its full PO allocation current", async () => {
      await pool.query("INSERT INTO procurement.purchase_order_lines(id,purchase_order_id,line_number,line_type,pricing_basis,order_qty,received_qty,status,unit_cost_cents,unit_cost_mills,line_total_cents) VALUES(12,1,2,'discount','not_applicable',1,0,'received',-100,-10000,-100); INSERT INTO procurement.vendor_invoice_lines(id,vendor_invoice_id,purchase_order_line_id,line_number,qty_invoiced,unit_cost_cents,unit_cost_mills,line_total_cents,match_status) VALUES(82,71,12,2,1,-100,-10000,-100,'matched'); UPDATE procurement.purchase_orders SET subtotal_cents=2000,total_cents=2000,line_count=2 WHERE id=1; UPDATE procurement.vendor_invoices SET invoiced_amount_cents=900,paid_amount_cents=900 WHERE id=71; UPDATE procurement.ap_payments SET total_amount_cents=900 WHERE id=91; UPDATE procurement.ap_payment_allocations SET applied_amount_cents=900 WHERE vendor_invoice_id=71; UPDATE procurement.vendor_invoice_po_links SET allocated_amount_cents=900 WHERE vendor_invoice_id=71");
      const before = await stockAndPayments();
      const result = await invoicePost(await economicBody());
      expect(result).toMatchObject({ status: 200, body: { preview: { afterInvoiceAmountCents: 1900, paidAmountCents: 900, afterBalanceCents: 1000, beforeAllocatedToPoCents: 900, afterAllocatedToPoCents: 1900 } } });
      expect((await pool.query("SELECT line_total_cents,unit_cost_mills,qty_invoiced FROM procurement.vendor_invoice_lines WHERE id=82")).rows[0]).toEqual({ line_total_cents: "-100", unit_cost_mills: "-10000", qty_invoiced: 1 });
      expect((await pool.query("SELECT allocated_amount_cents FROM procurement.vendor_invoice_po_links WHERE vendor_invoice_id=71")).rows[0].allocated_amount_cents).toBe("1900");
      expect(await stockAndPayments()).toEqual(before);
    });
    it("preserves an unspecified PO allocation and rejects a partial one during amount corrections", async () => {
      await pool.query("UPDATE procurement.vendor_invoice_po_links SET allocated_amount_cents=500 WHERE vendor_invoice_id=71");
      expect((await invoicePost(await economicBody())).status).toBe(409);
      await pool.query("UPDATE procurement.vendor_invoice_po_links SET allocated_amount_cents=NULL WHERE vendor_invoice_id=71");
      expect((await invoicePost(await economicBody())).status).toBe(200);
      expect((await pool.query("SELECT allocated_amount_cents FROM procurement.vendor_invoice_po_links WHERE vendor_invoice_id=71")).rows[0].allocated_amount_cents).toBeNull();
    });
    it("requires an explicit reviewed closed-PO billing correction instead of a legacy quantity-only request", async () => {
      await pool.query("UPDATE procurement.purchase_orders SET status='closed',closed_at=now() WHERE id=1");
      expect((await invoicePost(await invoiceBody())).status).toBe(409);
      expect((await invoicePost(await economicBody())).status).toBe(409);
      expect((await pool.query("SELECT qty_invoiced FROM procurement.vendor_invoice_lines WHERE id=81")).rows[0].qty_invoiced).toBe(10);
    });
    it("rejects a bill reduction below recorded payments with no financial side effects", async () => {
      const request = await economicBody({ lineTotalCents: 999 }), before = await evidence(), protectedBefore = await protectedRecords();
      expect(await invoicePost(request)).toMatchObject({ status: 409, body: { code: "INVOICE_CORRECTION_PAYMENT_REVIEW_REQUIRED" } });
      expect(await evidence()).toEqual(before); expect(await protectedRecords()).toEqual(protectedBefore);
    });
    it("rechecks approval tiers against the new invoice exposure", async () => {
      await pool.query("UPDATE inventory.warehouse_settings SET require_approval=true; INSERT INTO procurement.po_approval_tiers(tier_name,threshold_cents,approver_role,active) VALUES('Finance',2200,'Finance Director',1)");
      const request = await economicBody({ lineTotalCents: 2300, unitCostMills: 11500 }), before = await protectedRecords();
      expect((await invoicePost(request)).status).toBe(403); expect(await protectedRecords()).toEqual(before);
    });
    it("reconciles the full invoice and rejects stale changes to a different line or payment allocation", async () => {
      await pool.query("INSERT INTO procurement.vendor_invoice_lines(id,vendor_invoice_id,line_number,description,qty_invoiced,unit_cost_cents,line_total_cents,match_status) VALUES(82,71,2,'Other charge',1,0,0,'pending')");
      const first = await economicBody(); await pool.query("UPDATE procurement.vendor_invoice_lines SET description='Changed other line' WHERE id=82");
      expect((await invoicePost(first)).status).toBe(409);
      const second = await economicBody(); await pool.query("UPDATE procurement.ap_payment_allocations SET applied_amount_cents=999 WHERE vendor_invoice_id=71");
      expect((await invoicePost(second)).status).toBe(409);
    });
    it("rolls back line economics, balances, history and matching when the immutable event write fails, then retries safely", async () => {
      const request = await economicBody(), command = invoiceDescriptor(request), before = await protectedRecords(), history = await evidence();
      const linksBefore = (await pool.query("SELECT * FROM procurement.vendor_invoice_po_links ORDER BY id")).rows;
      await pool.query("CREATE OR REPLACE FUNCTION procurement.amendment_test_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'test audit failure'; END $$; CREATE TRIGGER amendment_test_failure BEFORE INSERT ON procurement.po_events FOR EACH ROW EXECUTE FUNCTION procurement.amendment_test_fail()");
      await expect(invoiceService.approve(81, request, "admin-user", command)).rejects.toThrow();
      expect(await protectedRecords()).toEqual(before); expect(await evidence()).toEqual(history);
      expect((await pool.query("SELECT * FROM procurement.vendor_invoice_po_links ORDER BY id")).rows).toEqual(linksBefore);
      await pool.query("DROP TRIGGER amendment_test_failure ON procurement.po_events");
      await retryEligible(command.idempotencyKey);
      expect((await invoiceService.approve(81, request, "admin-user", command)).httpStatus).toBe(200);
    });
    it("serializes financial corrections and records only one economic result", async () => {
      const request = await economicBody(), other = await economicBody({ lineTotalCents: 2500, unitCostMills: 12500 });
      const results = await Promise.all([invoiceService.approve(81, request, "admin-user", invoiceDescriptor(request)), invoiceService.approve(81, other, "admin-user", invoiceDescriptor(other))]);
      expect(results.map(row => row.httpStatus).sort()).toEqual([200, 409]);
      expect((await pool.query("SELECT COUNT(*)::int AS count FROM procurement.po_events WHERE event_type='invoice_line_corrected'")).rows[0].count).toBe(1);
    });
    it("does not let a quantity edit conflict with a previously reconciled invoice price", async () => {
      const before = await evidence(), protectedBefore = await protectedRecords();
      const context = await invoiceService.context(81, "admin-user");
      expect(context.current).toMatchObject({ beforeQuantity: 10, recordedUnitCostMills: 10000, invoiceLineAmountCents: 1000 });
      const conflict = { code: "INVOICE_PRODUCT_PRICE_MISMATCH", statusCode: 422 };
      const change = { sourceVersion: context.sourceVersion, quantityPieces: 20 };
      await expect(invoiceService.preview(81, change, "admin-user")).rejects.toMatchObject(conflict);
      const request = await rawInvoiceBody();
      for (const body of [request, { ...request, unitCostMills: 10000, lineTotalCents: 1000 }]) {
        expect(await invoicePost(body)).toMatchObject({ status: 422, body: { code: conflict.code } });
      }
      expect(await evidence()).toEqual(before);
      expect(await protectedRecords()).toEqual(protectedBefore);
    });

    describe("quantity-only repair of legacy billed amounts", () => {
      beforeEach(async () => {
        // The supplier billed 20 pieces at $1 and the wire covered all $20.
        // An earlier import recorded only 10 pieces and no cost breakdown.
        await pool.query(`
          UPDATE procurement.vendor_invoice_lines SET line_total_cents=2000 WHERE id=81;
          UPDATE procurement.vendor_invoices SET invoiced_amount_cents=2000,paid_amount_cents=2000 WHERE id=71;
          UPDATE procurement.vendor_invoice_po_links SET allocated_amount_cents=2000 WHERE vendor_invoice_id=71;
          UPDATE procurement.ap_payments SET total_amount_cents=2000 WHERE id=91;
          UPDATE procurement.ap_payment_allocations SET applied_amount_cents=2000 WHERE vendor_invoice_id=71`);
      });
      it("prefills agreed PO/receipt quantities and previews the changed average without any writes", async () => {
        const before = await evidence(), protectedBefore = await protectedRecords();
        const context = await invoiceService.context(81, "admin-user");
        expect(context).toMatchObject({ canApprove: true, suggestedQuantity: 20, current: { beforeQuantity: 10 }, suggested: {
          afterQuantity: 20, beforeAmountPerPiece: "2.000000", afterAmountPerPiece: "1.000000", invoiceLineAmountCents: 2000,
          invoiceAmountCents: 2000, paidAmountCents: 2000, balanceCents: 0, recordedUnitCostMills: 10000, beforeMatch: "qty_discrepancy", afterMatch: "matched",
        } });
        const preview = await invoiceService.preview(81, { sourceVersion: context.sourceVersion, quantityPieces: 15 }, "admin-user");
        expect(preview).toMatchObject({ afterQuantity: 15, afterMatch: "qty_discrepancy", afterAmountPerPiece: "1.333333" });
        expect(await evidence()).toEqual(before); expect(await protectedRecords()).toEqual(protectedBefore);
      });
      it("preserves all money, payment, PO, receiving and inventory facts and commits a complete immutable audit", async () => {
        const request = await invoiceBody(), protectedBefore = await invoiceProtected();
        const result = await invoicePost(request);
        expect(result).toMatchObject({ status: 200, replayed: "false", body: { invoiceLineId: 81, preview: { beforeQuantity: 10, afterQuantity: 20, afterMatch: "matched", remainingIssues: [] } } });
        expect(await invoiceProtected()).toEqual(protectedBefore);
        expect((await pool.query("SELECT qty_invoiced,match_status FROM procurement.vendor_invoice_lines WHERE id=81")).rows[0]).toEqual({ qty_invoiced: 20, match_status: "matched" });
        expect((await pool.query("SELECT status FROM procurement.po_exceptions ORDER BY id")).rows).toEqual([{ status: "dismissed" }]);
        const events = (await pool.query("SELECT event_type,actor_id,payload_json FROM procurement.po_events")).rows;
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({ event_type: "invoice_quantity_corrected", actor_id: "admin-user", payload_json: {
          reason: request.reason, approvalConfirmed: true, reviewedSourceVersion: request.sourceVersion, approvalAuthority: { active: true },
          before: { qtyInvoiced: 10, lineTotalCents: 2000 }, after: { qtyInvoiced: 20, lineTotalCents: 2000, matchStatus: "matched" },
        } });
        expect((await pool.query("SELECT changes,context FROM public.audit_events WHERE action='procurement.invoice.quantity_corrected'")).rows[0]).toMatchObject({
          changes: { before: { qtyInvoiced: 10 }, after: { qtyInvoiced: 20 } }, context: { supersededMatchExceptions: [{ status: "resolved" }] },
        });
        await expect(pool.query("UPDATE procurement.po_events SET actor_id='forged'")).rejects.toMatchObject({ code: "23514" });
        await expect(pool.query("DELETE FROM procurement.po_events")).rejects.toMatchObject({ code: "23514" });
      });
      it("replays exactly once even after later changes and rejects a different request using the same key", async () => {
        const request = await invoiceBody(), key = randomUUID(); const first = await invoicePost(request, key);
        await pool.query("UPDATE procurement.purchase_order_lines SET received_qty=21 WHERE id=11");
        expect(await invoicePost(request, key)).toEqual({ ...first, replayed: "true" });
        expect((await invoicePost({ ...request, quantityPieces: 30 }, key)).status).toBe(422);
        expect((await pool.query("SELECT COUNT(*)::int AS count FROM procurement.po_events WHERE event_type='invoice_quantity_corrected'")).rows[0].count).toBe(1);
        expect((await pool.query("SELECT COUNT(*)::int AS count FROM public.audit_events WHERE action='procurement.invoice.quantity_corrected'")).rows[0].count).toBe(1);
      });
      it("serializes competing invoice corrections and allows only one from a source version", async () => {
        const request = await invoiceBody(), other = await invoiceBody(15);
        const results = await Promise.all([invoiceService.approve(81, request, "admin-user", invoiceDescriptor(request)), invoiceService.approve(81, other, "admin-user", invoiceDescriptor(other))]);
        expect(results.map((result) => result.httpStatus).sort()).toEqual([200, 409]);
        expect((await pool.query("SELECT COUNT(*)::int AS count FROM procurement.po_events")).rows[0].count).toBe(1);
      });
      it.each(["lead-user", "custom-user", "scoped-user"])("rejects noncanonical admin authority for %s", async (actor) => {
        const request = await invoiceBody(20, actor); requestActor = actor;
        const before = await evidence(), protectedBefore = await protectedRecords();
        expect((await invoicePost(request)).status).toBe(403);
        expect(await evidence()).toEqual(before); expect(await protectedRecords()).toEqual(protectedBefore);
      });
      it("rechecks active membership and approval permission rather than trusting a cached admin session", async () => {
        const request = await invoiceBody();
        await pool.query("DELETE FROM identity.auth_user_roles WHERE user_id='admin-user'");
        expect((await invoiceService.approve(81, request, "admin-user", invoiceDescriptor(request))).httpStatus).toBe(403);
        await pool.query("INSERT INTO identity.auth_user_roles(user_id,role_id) VALUES('admin-user',1); UPDATE identity.users SET active=0 WHERE id='admin-user'");
        expect((await invoicePost(request)).status).toBe(403);
        requestActor = null; expect((await invoicePost(request)).status).toBe(401);
        expect((await pool.query("SELECT qty_invoiced FROM procurement.vendor_invoice_lines WHERE id=81")).rows[0].qty_invoiced).toBe(10);
      });
      it.each([
        "UPDATE procurement.purchase_order_lines SET received_qty=21 WHERE id=11",
        "UPDATE procurement.vendor_invoice_lines SET qty_invoiced=11 WHERE id=81",
        "UPDATE procurement.vendor_invoices SET invoiced_amount_cents=1100,paid_amount_cents=1100 WHERE id=71",
        "UPDATE procurement.vendor_invoices SET status='voided' WHERE id=71",
        "UPDATE procurement.purchase_orders SET status='closed',closed_at=now() WHERE id=1",
        "UPDATE inventory.warehouse_settings SET require_approval=true",
      ])("rejects a stale invoice correction after source changes: %s", async (sqlText) => {
        const request = await invoiceBody(); await pool.query(sqlText);
        const before = await evidence(), protectedBefore = await protectedRecords();
        expect((await invoicePost(request)).status).toBe(409);
        expect(await evidence()).toEqual(before); expect(await protectedRecords()).toEqual(protectedBefore);
      });
      it("subtracts other active bills from the default and recomputes the entire linked PO", async () => {
        await pool.query("INSERT INTO procurement.vendor_invoices(id,invoice_number,vendor_id,status,invoiced_amount_cents,balance_cents) VALUES(73,'OTHER-INV',2,'received',500,500); INSERT INTO procurement.vendor_invoice_po_links(vendor_invoice_id,purchase_order_id,allocated_amount_cents) VALUES(73,1,500); INSERT INTO procurement.vendor_invoice_lines(id,vendor_invoice_id,line_number,purchase_order_line_id,qty_invoiced,unit_cost_cents,unit_cost_mills,line_total_cents,match_status) VALUES(83,73,1,11,5,100,10000,500,'qty_discrepancy')");
        expect(await invoiceService.context(81, "admin-user")).toMatchObject({ suggestedQuantity: 15, suggested: { otherInvoicedQuantity: 5, afterMatch: "matched", remainingIssues: [] } });
        expect((await invoicePost(await invoiceBody(15))).status).toBe(200);
        expect((await pool.query("SELECT match_status FROM procurement.vendor_invoice_lines ORDER BY id")).rows).toEqual([{ match_status: "matched" }, { match_status: "matched" }]);
      });
      it("retains an explicit override's remaining mismatch as a fresh exception with new evidence", async () => {
        const request = await invoiceBody(15);
        expect(await invoicePost(request)).toMatchObject({ status: 200, body: { preview: { afterMatch: "qty_discrepancy" } } });
        expect((await pool.query("SELECT status,payload FROM procurement.po_exceptions ORDER BY id")).rows).toMatchObject([
          { status: "dismissed" }, { status: "open", payload: { quantityCorrectionInvoiceLineId: 81, invoiceId: 71, mismatchedLineIds: [81], matchStatuses: ["qty_discrepancy"] } },
        ]);
      });
      it("requires a command key, explicit approval and valid whole quantities and rejects mismatched command scope", async () => {
        const request = await invoiceBody(), before = await evidence();
        const noKey = await requestLocalHttp(`${url}/api/vendor-invoice-lines/81/quantity-correction`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(request) });
        expect(noKey.status).toBe(400);
        for (const invalid of [{ approvalConfirmed: false }, { quantityPieces: 0 }, { quantityPieces: 1.5 }, { quantityPieces: 2147483648 }, { reason: "short" }]) {
          expect((await invoicePost({ ...request, ...invalid })).status).toBe(400);
        }
        await expect(invoiceService.approve(81, request, "admin-user", { ...invoiceDescriptor(request), resourceKey: "vendor_invoice_line:999" })).rejects.toMatchObject({ code: "INVOICE_QUANTITY_SCOPE_INVALID" });
        expect((await requestLocalHttp(`${url}/api/vendor-invoice-lines/1e2/quantity-correction`)).status).toBe(400);
        expect(await evidence()).toEqual(before);
      });
      it("rolls back the quantity, matches, exceptions and audit together when audit append fails", async () => {
        const request = await invoiceBody(), command = invoiceDescriptor(request), before = await evidence(), protectedBefore = await protectedRecords();
        await pool.query("CREATE OR REPLACE FUNCTION procurement.amendment_test_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Injected audit failure'; END; $$; CREATE TRIGGER amendment_test_failure BEFORE INSERT ON procurement.po_events FOR EACH ROW EXECUTE FUNCTION procurement.amendment_test_fail()");
        await expect(invoiceService.approve(81, request, "admin-user", command)).rejects.toThrow();
        expect(await evidence()).toEqual(before); expect(await protectedRecords()).toEqual(protectedBefore);
        expect((await pool.query("SELECT COUNT(*)::int AS count FROM public.audit_events WHERE action='procurement.invoice.quantity_corrected'")).rows[0].count).toBe(0);
        await pool.query("DROP TRIGGER amendment_test_failure ON procurement.po_events");
        await retryEligible(command.idempotencyKey);
        expect((await invoiceService.approve(81, request, "admin-user", command)).httpStatus).toBe(200);
      });
    });
  });
  describe("administrator approval of current financial variances", () => {
    async function prepare() {
      const source = await database.transaction(tx => readQuantityAmendmentSource(tx, 1, "admin-user"));
      const fingerprint = computePurchaseOrderInvoiceMatchSourceFingerprint({ purchaseOrderId: 1, purchaseOrderLines: source.facts.lines, activeInvoices: source.facts.invoices, invoiceLines: source.facts.invoiceLines });
      await pool.query("UPDATE procurement.po_exceptions SET status='open',payload=$1 WHERE id=1", [JSON.stringify({ invoiceId: 71, sourceVersion: 1, sourceFingerprint: fingerprint })]);
      const context = await varianceService.context(1, "admin-user");
      return { sourceVersion: context.sourceVersion, reason: "Supplier variance reviewed by Administrator", approvalConfirmed: true as const };
    }
    function varianceDescriptor(request: unknown, actorId = "admin-user", key = randomUUID()): FinancialCommandDescriptor {
      return { ...descriptor(request, key, actorId), routeTemplate: "/api/po-exceptions/:id/variance-approval", resourceKey: "po_exception:1", commandName: "purchase_order.variance.approve" };
    }
    it("rejects financial acceptance through ordinary exception resolution", async () => {
      await prepare(); const before = await evidence();
      await expect(resolveException(1, "lead-user", "Accept current variance")).rejects.toMatchObject({ code: "PO_VARIANCE_ADMIN_APPROVAL_REQUIRED" });
      expect(await evidence()).toEqual(before);
    });
    it("accepts only reviewed current evidence, records the true actor and immutable approval, and replays exactly once", async () => {
      const request = await prepare(), command = varianceDescriptor(request), protectedBefore = await protectedRecords();
      const first = await varianceService.approve(1, request, "admin-user", command); expect(first.httpStatus).toBe(200);
      expect((await pool.query("SELECT status,resolved_by,resolution_note FROM procurement.po_exceptions WHERE id=1")).rows[0]).toEqual({ status: "resolved", resolved_by: "admin-user", resolution_note: request.reason });
      expect((await pool.query("SELECT event_type,actor_id,payload_json FROM procurement.po_events")).rows).toMatchObject([{ event_type: "match_variance_approved", actor_id: "admin-user", payload_json: { before: { status: "open" }, after: { status: "resolved" }, approvalEvidence: { actor: { userId: "admin-user" } } } }]);
      expect((await pool.query("SELECT changed_by FROM procurement.po_status_history")).rows).toEqual([{ changed_by: "admin-user" }]);
      expect(await protectedRecords()).toEqual(protectedBefore);
      expect(await varianceService.approve(1, request, "admin-user", command)).toMatchObject({ ...first, replayed: true });
      await expect(pool.query("UPDATE procurement.po_events SET actor_id='forged'")).rejects.toMatchObject({ code: "23514" });
    });
    it.each(["lead-user", "custom-user", "scoped-user"])("rejects insufficient live approval authority for %s", async actor => {
      const request = await prepare(), before = await evidence();
      const current = await varianceService.context(1, actor); request.sourceVersion = current.sourceVersion;
      expect((await varianceService.approve(1, request, actor, varianceDescriptor(request, actor))).httpStatus).toBe(403);
      expect(await evidence()).toEqual(before);
    });
    it("rejects permission revocation after review", async () => {
      const request = await prepare(); await pool.query("DELETE FROM identity.auth_user_roles WHERE user_id='admin-user'");
      expect((await varianceService.approve(1, request, "admin-user", varianceDescriptor(request))).httpStatus).toBe(403);
    });
    it("rejects changed invoice evidence and changed amount tiers after review", async () => {
      const request = await prepare(); await pool.query("UPDATE procurement.vendor_invoice_lines SET line_total_cents=1001 WHERE id=81");
      expect((await varianceService.approve(1, request, "admin-user", varianceDescriptor(request))).httpStatus).toBe(409);
      await pool.query("UPDATE procurement.vendor_invoices SET invoiced_amount_cents=1001,balance_cents=1,status='partially_paid' WHERE id=71");
      const next = await prepare(); await pool.query("INSERT INTO procurement.po_approval_tiers(tier_name,threshold_cents,approver_role,active) VALUES('New tier',1000,'admin',1)");
      expect((await varianceService.approve(1, next, "admin-user", varianceDescriptor(next))).httpStatus).toBe(409);
    });
    it("rejects stale payment allocations and unreconciled invoice amounts during variance approval", async () => {
      const request = await prepare(); await pool.query("UPDATE procurement.ap_payment_allocations SET applied_amount_cents=999 WHERE vendor_invoice_id=71");
      expect((await varianceService.approve(1, request, "admin-user", varianceDescriptor(request))).httpStatus).toBe(409);
      await expect(varianceService.context(1, "admin-user")).rejects.toMatchObject({ code: "INVOICE_QUANTITY_SOURCE_INVALID" });
    });
    it("requires authentication, a valid path, complete confirmation and an idempotency key at HTTP", async () => {
      const request = await prepare(), before = await evidence();
      const route = `${url}/api/po-exceptions/1/variance-approval`;
      expect((await requestLocalHttp(route, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(request) })).status).toBe(400);
      expect((await requestLocalHttp(route, { method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": randomUUID() }, body: JSON.stringify({ ...request, approvalConfirmed: false }) })).status).toBe(400);
      expect((await requestLocalHttp(`${url}/api/po-exceptions/1e2/variance-approval`)).status).toBe(400);
      requestActor = null; expect((await requestLocalHttp(route)).status).toBe(401);
      expect(await evidence()).toEqual(before);
      await expect(varianceService.approve(1, request, "admin-user", { ...varianceDescriptor(request), actorId: "lead-user" })).rejects.toMatchObject({ code: "PO_VARIANCE_SCOPE_INVALID" });
    });
    it("serializes acknowledgment against financial approval without reversing the PO lock order", async () => {
      const request = await prepare();
      const results = await Promise.allSettled([acknowledgeException(1, "admin-user"), varianceService.approve(1, request, "admin-user", varianceDescriptor(request))]);
      for (const result of results) if (result.status === "rejected") expect(result.reason).toMatchObject({ code: "INVALID_STATUS_TRANSITION" });
      const status = (await pool.query("SELECT status FROM procurement.po_exceptions WHERE id=1")).rows[0].status;
      expect(["acknowledged", "resolved"]).toContain(status);
    });
    it("serializes acceptance and rejects a second command from the same review", async () => {
      const request = await prepare();
      const results = await Promise.all([varianceService.approve(1, request, "admin-user", varianceDescriptor(request)), varianceService.approve(1, request, "admin-user", varianceDescriptor(request))]);
      expect(results.map(row => row.httpStatus).sort()).toEqual([200, 409]);
    });
    it("rolls back acceptance if the immutable audit event fails", async () => {
      const request = await prepare(), command = varianceDescriptor(request), before = await evidence();
      await pool.query("CREATE OR REPLACE FUNCTION procurement.amendment_test_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'test audit failure'; END $$; CREATE TRIGGER amendment_test_failure BEFORE INSERT ON procurement.po_events FOR EACH ROW EXECUTE FUNCTION procurement.amendment_test_fail()");
      await expect(varianceService.approve(1, request, "admin-user", command)).rejects.toThrow(); expect(await evidence()).toEqual(before);
      expect((await pool.query("SELECT COUNT(*)::int AS count FROM public.audit_events WHERE action='procurement.invoice.variance_approved'")).rows[0].count).toBe(0);
      await pool.query("DROP TRIGGER amendment_test_failure ON procurement.po_events");
      await retryEligible(command.idempotencyKey);
      expect((await varianceService.approve(1, request, "admin-user", command)).httpStatus).toBe(200);
    });
  });

});
