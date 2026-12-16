import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll,afterEach,beforeAll,beforeEach,describe,expect,it } from "vitest";
import * as schema from "@shared/schema";
import type { CostInventoryEffect } from "@shared/procurement/cost-source-contracts";
import { costReportAcknowledgementSchema, costReportDeliveryListSchema } from "@shared/procurement/cost-report-delivery";
import { CostReportingRepository,type ClaimedCostReport } from "../../infrastructure/cost-reporting.repository";
import { CostReportingError,reportHash,type ReportDestination } from "../../domain/cost-reporting.domain";
import { recordCostRevision } from "../../infrastructure/cost-source-revision.repository";
import { recordReceiptCostOrigin } from "../../../inventory/infrastructure/cost-evidence.repository";
import { applyCostRevision } from "../../../inventory/application/apply-cost-revision";
import { fixtureTable,fixtureForeignKeys } from "./shipment-line-fixture";

const url=process.env.ECHELON_TEST_DATABASE_URL;
const enabled=!!url && process.env.ECHELON_TEST_DATABASE_DISPOSABLE === "true";
const NOW=new Date("2026-09-07T12:00:00.000Z");
const tables=[schema.purchaseOrders,schema.purchaseOrderLines,schema.inboundShipments,schema.inboundShipmentLines,schema.receivingOrders,schema.receivingLines,schema.receiptReversals,schema.purchaseTaxTypes, schema.vendorInvoiceLineTaxes, schema.vendorInvoiceLines,schema.inventoryLots,schema.orderItemCosts];
(enabled ? describe : describe.skip).sequential("durable reporting owner in PostgreSQL",() => {
  let pool:pg.Pool,repository:CostReportingRepository,destination:ReportDestination;
  const owned:string[]=[];
  beforeAll(async () => {
    if (!["127.0.0.1","localhost"].includes(new URL(url!).hostname) || [process.env.DATABASE_URL,process.env.EXTERNAL_DATABASE_URL].filter(Boolean).includes(url!)) throw new Error("Reporting requires a separate disposable local database");
    pool=new pg.Pool({connectionString:url,ssl:false,max:10,statement_timeout:15_000});repository=new CostReportingRepository(pool);
  });
  beforeEach(async () => {
    for (const name of ["procurement","inventory","oms"]) {await pool.query(`CREATE SCHEMA ${name}`);owned.push(name);}
    for (const table of tables) await pool.query(fixtureTable(table));
    for (const statement of fixtureForeignKeys(tables)) await pool.query(statement);
    for (const name of ["222_procurement_cost_evidence.sql", "900000087000022220003_procurement_valuation_approvals.sql","900000017000018590001_receipt_shipment_quantity_amendments.sql","0725_inventory_cost_admission_evidence.sql","230_procurement_cost_reporting_delivery.sql",
      "900000007000018030001_shipment_cost_exception_decisions.sql","0751_exact_inventory_cost_totals.sql",
      "900000008000018110001_shipment_cost_reconciliation.sql",
      "900000009000018290001_historical_cost_origin_repairs.sql"]) await pool.query(readFileSync(resolve(process.cwd(),"migrations",name),"utf8"));
    await pool.query(`INSERT INTO procurement.purchase_orders(id,po_number,vendor_id) VALUES(10,'REPORT-FIXTURE',5);
      INSERT INTO procurement.purchase_order_lines(id,purchase_order_id,line_number,sku,order_qty,unit_cost_cents,line_total_cents) VALUES(21,10,1,'REPORT',3,2,6);
      INSERT INTO procurement.receiving_orders(id,receipt_number,source_type,status) VALUES(40,'REPORT-RECEIPT','purchase_order','closed');
      INSERT INTO procurement.receiving_lines(id,receiving_order_id,purchase_order_line_id,sku,product_variant_id,expected_qty,received_qty,units_per_variant_snapshot,cost_source_kind)
        VALUES(51,40,21,'REPORT',1,3,3,1,'purchase_order_line');
      INSERT INTO inventory.inventory_lots(id,lot_number,product_variant_id,warehouse_location_id,qty_received,qty_on_hand,po_line_id,receiving_order_id,po_unit_cost_mills,packaging_cost_mills,landed_cost_mills,total_unit_cost_mills,cost_source,received_at)
        VALUES(5,'REPORT-LOT',1,1,3,3,21,40,200,2,3,205,'po','2026-09-07T12:00:00Z');`);
    destination={id:randomUUID(),sourceSystemId:"synthetic-echelon",endpoint:"https://reports.example.com/api/integrations/procurement-cost-reports",enabled:true};
    const database=drizzle(pool);
    await database.transaction(async (tx) => {
      await recordReceiptCostOrigin(tx,{inventoryLotId:5,receivingLineId:51,purchaseOrderLineId:21,inboundShipmentLineId:null,unitsPerVariantSnapshot:1,receivedVariantQty:3},"synthetic-user",NOW);
      const revision=await recordCostRevision(tx,{contractVersion:1,component:"product",scope:{kind:"purchase_order_line",purchaseOrderId:10,purchaseOrderLineId:21},
        sources:[{kind:"purchase_order_line",documentId:10,lineId:21,version:"a".repeat(64)}],currency:"USD",totalMills:300,basePieces:3,evidence:"confirmed",packagingTreatment:"separate",issue:null,manualOverride:null},"synthetic-user",NOW);
      // Only the revaluation boundary is injected; the actual inventory owner
      // writes its source, application, exact lot snapshots and report event.
      const result=await applyCostRevision(tx,revision,{revalueComponent:async (lotId,_component,unitMills,_reason,client) => {
        await client.execute(sql`UPDATE inventory.inventory_lots SET po_unit_cost_mills=${unitMills},total_unit_cost_mills=${unitMills+5} WHERE id=${lotId}`);
        return {cogsRowsUpdated:1,totalCogsDeltaCents:-7};
      }},"synthetic-user",NOW);
      expect(result.status).toBe("applied");
    });
  });
  afterEach(async () => {for (const name of owned.splice(0).reverse()) await pool.query(`DROP SCHEMA ${name} CASCADE`);});
  afterAll(async () => {if(pool) await pool.end();});
  async function queued() {await repository.enqueue(destination,NOW,randomUUID);return (await pool.query("SELECT * FROM procurement.cost_report_deliveries")).rows[0];}
  async function claim(now=NOW) {const result=await repository.claim(destination,now,randomUUID);expect(result).toHaveLength(1);return result[0];}
  const ack=(work:ClaimedCostReport) => costReportAcknowledgementSchema.parse({contractVersion:1,disposition:"accepted_evidence_only",sourceSystemId:work.envelope.sourceSystemId,destinationId:work.envelope.destinationId,deliveryId:work.id,sourceEventId:work.envelope.sourceEventId,payloadHash:work.envelope.payloadHash,reportHash:work.envelope.reportHash,receiptId:randomUUID(),acceptedAt:NOW.toISOString()});
  async function failAudit(action:string,work:() => Promise<void>) {
    await pool.query(`CREATE FUNCTION procurement.reporting_fail_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='${action}' THEN RAISE EXCEPTION 'injected reporting audit failure'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER reporting_fail_audit BEFORE INSERT ON procurement.cost_report_delivery_audit FOR EACH ROW EXECUTE FUNCTION procurement.reporting_fail_audit()`);
    try {await work();} finally {await pool.query("DROP TRIGGER reporting_fail_audit ON procurement.cost_report_delivery_audit; DROP FUNCTION procurement.reporting_fail_audit()");}
  }
  it("delivers the actual owner's unchanged signed event once and retains an exact acknowledgement",async () => {
    const row=await queued();const source=(await pool.query("SELECT payload FROM inventory.cost_reporting_events")).rows[0].payload;
    expect(row.envelope.payload).toEqual(source);expect(source).toMatchObject({cogsDeltaCents:-7,changes:[{after:{allocatedMills:300,remainderMills:0}}]});
    expect(await repository.enqueue(destination,NOW,randomUUID)).toBe(0);
    const work=await claim();const receipt=ack(work);expect(await repository.finish(work,{acknowledgement:receipt},new Date(NOW.getTime()+1000))).toBe(true);
    expect(await repository.finish(work,{acknowledgement:receipt},new Date(NOW.getTime()+2000))).toBe(false);
    const status=costReportDeliveryListSchema.parse({purchaseOrderId:10,configuration:"enabled",...await repository.list(10,destination.id)});
    expect(status.deliveries[0]).toMatchObject({state:"acknowledged",attemptCount:1,acknowledgement:receipt});expect(status.unqueuedEventCount).toBe(0);
  });
  it.each([false,true])("verifies historical posting amounts against the owner ledger (tampered payload: %s)",async tampered=>{
    await pool.query(`INSERT INTO procurement.inbound_shipments(id,shipment_number,status) VALUES(42,'SYNTHETIC-SHIPMENT','closed');
      INSERT INTO procurement.inbound_shipment_lines(id,inbound_shipment_id,purchase_order_id,purchase_order_line_id,sku,qty_shipped)
        VALUES(23,42,10,21,'REPORT',3)`);
    const database=drizzle(pool);
    const application=await database.transaction(async tx=>{
      const revision=await recordCostRevision(tx,{contractVersion:1,component:"landed",
        scope:{kind:"shipment_line",purchaseOrderId:10,purchaseOrderLineId:21,inboundShipmentId:42,inboundShipmentLineId:23},
        sources:[{kind:"shipment_cost",documentId:42,lineId:1,version:"e".repeat(64)}],currency:"USD",totalMills:100001,basePieces:3,
        evidence:"confirmed",packagingTreatment:"not_applicable",issue:null,manualOverride:null},"synthetic-admin",NOW);
      const result={status:"review_required",lotsUpdated:0,cogsRowsUpdated:0,totalCogsDeltaCents:0,
        issues:[{code:"COST_HISTORICAL_LINEAGE_MISSING",message:"Synthetic receipt links absent."}]};
      const app=(await tx.execute(sql`INSERT INTO inventory.cost_applications(application_key,source_revision_id,status,evidence,recorded_by,recorded_at)
        VALUES(${'f'.repeat(64)},${revision.id},'review_required',${JSON.stringify({result,reconciliation:{historicalAmountMills:100001}})}::jsonb,'synthetic-admin',${NOW}) RETURNING id`)).rows[0];
      const approval=(await tx.execute(sql`INSERT INTO inventory.cost_reconciliation_approvals(inbound_shipment_line_id,source_revision_id,application_id,evidence_fingerprint,
        destination,actor_id,actor_name,reason,recorded_at,evidence) VALUES(23,${revision.id},${app.id},${'a'.repeat(64)},'historical_cogs','synthetic-admin','Synthetic administrator',
        'Verified synthetic history',${NOW},'{}'::jsonb) RETURNING id`)).rows[0];
      const posting=(await tx.execute(sql`INSERT INTO inventory.cost_reconciliation_postings(inbound_shipment_line_id,approval_id,source_revision_id,application_id,destination,currency,
        before_mills,after_mills,delta_mills,unassigned_delta_mills,actor_id,recorded_at) VALUES(23,${approval.id},${revision.id},${app.id},'historical_cogs','USD',0,100001,100001,-100001,'synthetic-admin',${NOW}) RETURNING id`)).rows[0];
      const payload={contractVersion:1,currency:"USD",sourceRevisionId:revision.id,sourceFingerprint:revision.contract.fingerprint,component:"landed",changes:[],
        cogsDeltaCents:0,actorId:"synthetic-admin",recordedAt:NOW.toISOString(),historicalCostAdjustments:[{id:Number(posting.id),approvalId:Number(approval.id),destination:"historical_cogs",
          beforeMills:0,afterMills:tampered?100000:100001,deltaMills:tampered?100000:100001}]};
      await tx.execute(sql`INSERT INTO inventory.cost_reporting_events(application_id,contract_version,payload,recorded_at) VALUES(${app.id},1,${JSON.stringify(payload)}::jsonb,${NOW})`);
      return String(app.id);
    });
    await repository.enqueue(destination,NOW,randomUUID);
    const row=(await pool.query("SELECT state,envelope,last_error_code FROM procurement.cost_report_deliveries WHERE application_id=$1",[application])).rows[0];
    expect(row.state).toBe(tampered?"dead_letter":"queued");
    if(tampered) expect(row.last_error_code).toBe("COST_REPORT_SOURCE_CONFLICT");
    else expect(row.envelope.payload.historicalCostAdjustments[0].deltaMills).toBe(100001);
  });
  async function retainedNoInventoryEffectReport(options: {
    omitSourceEffect?: boolean;
    payloadPatch?: Record<string, unknown>;
    outcomePatch?: Record<string, unknown>;
    evidencePatch?: Record<string, unknown>;
    includeLotSnapshot?: boolean;
    includeHistoricalPosting?: boolean;
  } = {}) {
    // Reporting verifies retained immutable owner evidence. The full receiving
    // acceptance suite separately proves how the inventory owner establishes it.
    const inventoryEffect: CostInventoryEffect = {
      kind: "none", reason: "full_quarantine_return", returnedBasePieces: 3,
      returns: [{ supplierCreditLineId: 81, returnDispositionId: 71, observationId: 61,
        receivingLineId: 51, quantity: 3, unitsPerVariant: 1 }],
    };
    return drizzle(pool).transaction(async tx => {
      const revision = await recordCostRevision(tx, {
        contractVersion: 1, component: "product",
        scope: { kind: "purchase_order_line", purchaseOrderId: 10, purchaseOrderLineId: 21 },
        sources: [{ kind: "vendor_invoice_line", documentId: 31, lineId: 41, version: "c".repeat(64) },
          { kind: "supplier_credit_line", documentId: 91, lineId: 81, version: "d".repeat(64) }],
        currency: "USD", totalMills: options.omitSourceEffect ? 300 : 0,
        basePieces: options.omitSourceEffect ? 3 : 0,
        ...(options.omitSourceEffect ? {} : { inventoryEffect }),
        evidence: "confirmed", packagingTreatment: "separate", issue: null, manualOverride: null,
      }, "synthetic-user", NOW);
      const recordedEvidence = {
        purchaseOrderLineId: 21, recognizedQuantity: false, inventoryHistory: false, costHistory: false,
        outstandingCustody: false,
        invoices: [{ documentId: 31, lineId: 41, version: "c".repeat(64) }],
        returns: [{ ...inventoryEffect.returns[0], supplierCreditId: 91, creditVersion: "d".repeat(64),
          purchaseOrderLineId: 21, dispositionQuantity: 3, returnedQuantity: 3, observedQuantity: 3,
          receivedQuantity: 0, pendingQuantity: 0, sourceMatches: true, receiptClosed: true }],
      };
      const proof = { contractVersion: 1, purchaseOrderLineId: 21, inventoryEffect,
        evidenceFingerprint: reportHash(recordedEvidence) };
      const outcome = { status: "applied", lotsUpdated: 0, cogsRowsUpdated: 0,
        totalCogsDeltaCents: 0, issues: [], inventoryEffectProof: proof, ...options.outcomePatch };
      const evidence = { result: outcome, inventoryEffectProof: proof,
        noInventoryEffectEvidence: recordedEvidence, ...options.evidencePatch };
      const app = (await tx.execute(sql`INSERT INTO inventory.cost_applications
        (application_key,source_revision_id,status,evidence,recorded_by,recorded_at)
        VALUES(${'e'.repeat(64)},${revision.id},'applied',${JSON.stringify(evidence)}::jsonb,
          'synthetic-user',${NOW}) RETURNING id`)).rows[0];
      const payload = { contractVersion: 1, currency: "USD", sourceRevisionId: revision.id,
        sourceFingerprint: revision.contract.fingerprint, component: "product", changes: [],
        cogsDeltaCents: 0, actorId: "synthetic-user", recordedAt: NOW.toISOString(),
        inventoryEffectProof: proof, ...options.payloadPatch };
      if (options.includeLotSnapshot) {
        await tx.execute(sql`INSERT INTO inventory.cost_application_lots
          (application_id,inventory_lot_id,before_state,after_state)
          SELECT ${app.id},inventory_lot_id,before_state,after_state FROM inventory.cost_application_lots
          ORDER BY application_id,inventory_lot_id LIMIT 1`);
      }
      if (options.includeHistoricalPosting) {
        const approval = (await tx.execute(sql`INSERT INTO inventory.cost_reconciliation_approvals
          (purchase_order_line_id,component,source_revision_id,application_id,evidence_fingerprint,
            destination,actor_id,actor_name,reason,recorded_at,evidence)
          VALUES(21,'product',${revision.id},${app.id},${'a'.repeat(64)},'inventory_variance',
            'synthetic-user','Synthetic user','Conflicting retained historical posting',${NOW},'{}'::jsonb)
          RETURNING id`)).rows[0];
        await tx.execute(sql`INSERT INTO inventory.cost_reconciliation_postings
          (purchase_order_line_id,component,approval_id,source_revision_id,application_id,destination,currency,
            before_mills,after_mills,delta_mills,unassigned_delta_mills,actor_id,recorded_at)
          VALUES(21,'product',${approval.id},${revision.id},${app.id},'inventory_variance','USD',
            0,100,100,-100,'synthetic-user',${NOW})`);
      }
      await tx.execute(sql`INSERT INTO inventory.cost_reporting_events
        (application_id,contract_version,payload,recorded_at)
        VALUES(${app.id},1,${JSON.stringify(payload)}::jsonb,${NOW})`);
      return { applicationId: String(app.id), payload };
    });
  }

  it("queues and acknowledges verified no-effect proof without dropping or rewriting it", async () => {
    const retained = await retainedNoInventoryEffectReport();
    expect(await repository.enqueue(destination, NOW, randomUUID)).toBe(2);
    const queued = (await pool.query("SELECT state,envelope,last_error_code FROM procurement.cost_report_deliveries WHERE application_id=$1",
      [retained.applicationId])).rows[0];
    expect(queued).toMatchObject({ state: "queued", last_error_code: null });
    expect(queued.envelope.payload).toEqual(retained.payload);
    const claimed = await repository.claim(destination, NOW, randomUUID);
    const work = claimed.find(row => row.envelope.applicationId === retained.applicationId)!;
    expect(work).toBeDefined();
    expect(work.envelope.payload.inventoryEffectProof).toEqual(retained.payload.inventoryEffectProof);
    expect(await repository.finish(work, { acknowledgement: ack(work) }, NOW)).toBe(true);
    expect(await repository.enqueue(destination, NOW, randomUUID)).toBe(0);
    expect((await pool.query("SELECT payload FROM inventory.cost_reporting_events WHERE application_id=$1",
      [retained.applicationId])).rows[0].payload).toEqual(retained.payload);
  });

  it.each([
    { name: "source omits its disposition", options: { omitSourceEffect: true } },
    { name: "event omits its proof", options: { payloadPatch: { inventoryEffectProof: undefined } } },
    { name: "application omits its proof", options: { outcomePatch: { inventoryEffectProof: undefined } } },
    { name: "retained custody snapshot is absent", options: { evidencePatch: { noInventoryEffectEvidence: undefined } } },
    { name: "retained owner proof is absent", options: { evidencePatch: { inventoryEffectProof: undefined } } },
    { name: "retained custody snapshot is malformed", options: { evidencePatch: { noInventoryEffectEvidence: {} } } },
    { name: "application reports a COGS write", options: { outcomePatch: { cogsRowsUpdated: 1 } } },
    { name: "application carries unresolved issues", options: { outcomePatch: { issues: [
      { code: "COST_ROOT_REVIEW_REQUIRED", message: "Conflicting original recognition." },
    ] } } },
    { name: "unreported lot snapshot exists", options: { includeLotSnapshot: true } },
    { name: "unreported historical posting exists", options: { includeHistoricalPosting: true } },
    { name: "application proof fingerprint differs", options: { outcomePatch: { inventoryEffectProof: {
      contractVersion: 1, purchaseOrderLineId: 21, evidenceFingerprint: "f".repeat(64),
      inventoryEffect: { kind: "none", reason: "full_quarantine_return", returnedBasePieces: 3,
        returns: [{ supplierCreditLineId: 81, returnDispositionId: 71, observationId: 61,
          receivingLineId: 51, quantity: 3, unitsPerVariant: 1 }] },
    } } } },
  ])("dead letters conflicting no-effect evidence: $name", async ({ options }) => {
    const retained = await retainedNoInventoryEffectReport(options);
    await repository.enqueue(destination, NOW, randomUUID);
    expect((await pool.query("SELECT state,envelope,last_error_code FROM procurement.cost_report_deliveries WHERE application_id=$1",
      [retained.applicationId])).rows[0]).toEqual({
      state: "dead_letter", envelope: null, last_error_code: "COST_REPORT_SOURCE_CONFLICT",
    });
    expect(await repository.claim(destination, NOW, randomUUID)).toHaveLength(1);
    expect((await pool.query("SELECT payload FROM inventory.cost_reporting_events WHERE application_id=$1",
      [retained.applicationId])).rows[0].payload).toEqual(JSON.parse(JSON.stringify(retained.payload)));
  });

  it("serializes simultaneous enqueues and claims without duplicate delivery",async () => {
    expect((await Promise.all([repository.enqueue(destination,NOW,randomUUID),repository.enqueue(destination,NOW,randomUUID)])).reduce((sum,n) => sum+n,0)).toBe(1);
    const work=(await Promise.all(Array.from({length:4},() => repository.claim(destination,NOW,randomUUID)))).flat();expect(work).toHaveLength(1);
    expect((await pool.query("SELECT COUNT(*)::int AS count FROM procurement.cost_report_deliveries")).rows[0].count).toBe(1);
  });
  async function retainedQuantityReport(issueCode = "COST_UNRESOLVED_QUANTITY_RETAINED") {
    const original = (await pool.query("SELECT a.source_revision_id,a.recorded_by,a.recorded_at,e.payload FROM inventory.cost_applications a JOIN inventory.cost_reporting_events e ON e.application_id=a.id")).rows[0];
    const unresolved = { inventoryLotId:5,allocationId:99,lotNumber:"REPORT-LOT",originalQuantity:3,
      onHandQuantityAtReview:1,recordedOutflowQuantityAtReview:1,quantity:1,component:"product",amountMills:100 };
    const payload = {...original.payload,unresolvedQuantities:[unresolved]};
    const outcome = {status:"review_required",lotsUpdated:1,totalCogsDeltaCents:payload.cogsDeltaCents,
      issues:[{code:issueCode,message:"One historical unit remains unresolved.",unresolvedQuantity:unresolved}]};
    const added = (await pool.query(`INSERT INTO inventory.cost_applications(application_key,source_revision_id,status,evidence,recorded_by,recorded_at)
      VALUES($1,$2,'review_required',$3::jsonb,$4,$5) RETURNING id`,["d".repeat(64),original.source_revision_id,JSON.stringify({result:outcome}),original.recorded_by,original.recorded_at])).rows[0];
    for (const change of payload.changes) await pool.query("INSERT INTO inventory.cost_application_lots(application_id,inventory_lot_id,before_state,after_state) VALUES($1,$2,$3,$4)",
      [added.id,change.lotId,change.before,change.after]);
    await pool.query("INSERT INTO inventory.cost_reporting_events(application_id,contract_version,payload,recorded_at) VALUES($1,1,$2,$3)",[added.id,payload,original.recorded_at]);
    return {applicationId:added.id,payload};
  }
  it("queues known cost updates with their unresolved quantity evidence intact",async () => {
    const retained = await retainedQuantityReport();
    expect(await repository.enqueue(destination,NOW,randomUUID)).toBe(2);
    const saved = (await pool.query("SELECT state,envelope,last_error_code FROM procurement.cost_report_deliveries WHERE application_id=$1",[retained.applicationId])).rows[0];
    expect(saved).toMatchObject({state:"queued",last_error_code:null});
    expect(saved.envelope.payload).toEqual(retained.payload);
  });
  it("does not export blocked cost applications as successful updates",async () => {
    const retained = await retainedQuantityReport("COST_GRAPH_INCOMPLETE");
    await repository.enqueue(destination,NOW,randomUUID);
    expect((await pool.query("SELECT state,last_error_code FROM procurement.cost_report_deliveries WHERE application_id=$1",[retained.applicationId])).rows[0])
      .toEqual({state:"dead_letter",last_error_code:"COST_REPORT_SOURCE_CONFLICT"});
  });
  it("reclaims an expired lease and fences the old worker's late acknowledgement",async () => {
    await queued();const old=await claim();const later=new Date(NOW.getTime()+61_000);const current=await claim(later);
    expect(current.attemptCount).toBe(2);expect(current.id).toBe(old.id);expect(current.envelope).toEqual(old.envelope);
    expect(await repository.finish(old,{acknowledgement:ack(old)},later)).toBe(false);
    expect(await repository.finish(current,{acknowledgement:ack(current)},new Date(later.getTime()+1000))).toBe(true);
  });
  it("backs off, dead letters permanent failures, and preserves reviewed retry identity",async () => {
    await queued();const first=await claim();await repository.finish(first,{error:new CostReportingError("TEMPORARY","Retry safely",true)},NOW);
    expect(await repository.claim(destination,new Date(NOW.getTime()+29_999),randomUUID)).toEqual([]);
    const second=await claim(new Date(NOW.getTime()+30_000));await repository.finish(second,{error:new CostReportingError("CONFLICT","Review receiver identity")},new Date(NOW.getTime()+30_000));
    const input={purchaseOrderId:10,deliveryId:first.id,key:randomUUID(),actor:"reviewer",command:{expectedAttemptCount:2,reason:"Verified receiver configuration"}};
    const retried=await repository.retry(input,destination,new Date(NOW.getTime()+31_000));expect(retried).toMatchObject({state:"queued",replayed:false});
    const replay=await repository.retry(input,null,new Date(NOW.getTime()+32_000));expect(replay).toMatchObject({state:"queued",replayed:true});
    await expect(repository.retry({...input,command:{...input.command,reason:"Different reason"}},destination,NOW)).rejects.toMatchObject({code:"COST_REPORT_RETRY_CONFLICT"});
    const third=await claim(new Date(NOW.getTime()+31_000));expect(third).toMatchObject({attemptCount:3,cycleAttemptCount:1});expect(third.envelope).toEqual(first.envelope);
    await expect(repository.retry({...input,key:randomUUID()},destination,NOW)).rejects.toMatchObject({code:"COST_REPORT_RETRY_STALE"});
  });
  it("exhausts eight crashed leases without running forever",async () => {
    await queued();for(let attempt=0;attempt<8;attempt++) await claim(new Date(NOW.getTime()+61_000*attempt));
    expect(await repository.claim(destination,new Date(NOW.getTime()+61_000*8),randomUUID)).toEqual([]);
    expect((await repository.list(10,destination.id)).deliveries[0]).toMatchObject({state:"dead_letter",attemptCount:8,lastErrorCode:"COST_REPORT_ATTEMPTS_EXHAUSTED"});
  });
  it("never treats a mismatched HTTP-success acknowledgement as delivery",async () => {
    await queued();const work=await claim();await expect(repository.finish(work,{acknowledgement:{...ack(work),reportHash:"b".repeat(64)}},NOW)).rejects.toMatchObject({code:"COST_REPORT_ACK_INVALID"});
    expect((await repository.list(10,destination.id)).deliveries[0].state).toBe("processing");
  });
  it("rolls back the queue, completion and retry if their immutable audit cannot be written",async () => {
    await failAudit("enqueued",async () => {await expect(queued()).rejects.toThrow("injected reporting audit failure");});
    expect((await pool.query("SELECT COUNT(*)::int AS count FROM procurement.cost_report_deliveries")).rows[0].count).toBe(0);
    await queued();const work=await claim();await failAudit("acknowledged",async () => {await expect(repository.finish(work,{acknowledgement:ack(work)},NOW)).rejects.toThrow("injected reporting audit failure");});
    expect((await repository.list(10,destination.id)).deliveries[0].state).toBe("processing");
    await repository.finish(work,{error:new CostReportingError("REVIEW","Review receiver")},NOW);
    const input={purchaseOrderId:10,deliveryId:work.id,key:randomUUID(),actor:"reviewer",command:{expectedAttemptCount:1,reason:"Receiver reviewed"}};
    await failAudit("retry_requested",async () => {await expect(repository.retry(input,destination,NOW)).rejects.toThrow("injected reporting audit failure");});
    expect((await repository.list(10,destination.id)).deliveries[0].state).toBe("dead_letter");expect((await pool.query("SELECT COUNT(*)::int AS count FROM procurement.cost_report_retry_intents")).rows[0].count).toBe(0);
  });
  it("isolates conflicting historical event evidence instead of sending a fabricated amount",async () => {
    const original=(await pool.query("SELECT * FROM inventory.cost_reporting_events")).rows[0];
    const duplicate=(await pool.query(`INSERT INTO inventory.cost_applications(application_key,source_revision_id,status,evidence,recorded_by,recorded_at)
      SELECT $1,source_revision_id,status,evidence,recorded_by,recorded_at FROM inventory.cost_applications WHERE id=$2 RETURNING id`,["c".repeat(64),original.application_id])).rows[0];
    await pool.query(`INSERT INTO inventory.cost_application_lots(application_id,inventory_lot_id,before_state,after_state)
      SELECT $1,inventory_lot_id,before_state,after_state FROM inventory.cost_application_lots WHERE application_id=$2`,[duplicate.id,original.application_id]);
    await pool.query("INSERT INTO inventory.cost_reporting_events(application_id,contract_version,payload,recorded_at) VALUES($1,1,$2::jsonb,$3)",[duplicate.id,JSON.stringify({...original.payload,cogsDeltaCents:77}),NOW]);
    expect(await repository.enqueue(destination,NOW,randomUUID)).toBe(2);
    const review=(await pool.query("SELECT * FROM procurement.cost_report_deliveries WHERE state='dead_letter'")).rows[0];
    expect(review).toMatchObject({envelope:null,last_error_code:"COST_REPORT_SOURCE_CONFLICT",attempt_count:0});
    expect(await repository.claim(destination,NOW,randomUUID)).toHaveLength(1);
    await expect(repository.retry({purchaseOrderId:10,deliveryId:review.id,key:randomUUID(),actor:"reviewer",command:{expectedAttemptCount:0,reason:"Investigate source"}},destination,NOW)).rejects.toMatchObject({code:"COST_REPORT_RETRY_NOT_ALLOWED"});
    expect((await pool.query("SELECT payload FROM inventory.cost_reporting_events WHERE id=$1",[original.id])).rows[0].payload).toEqual(original.payload);
  });
  it("replays migration 230 without altering history and rejects retargeting or history mutation",async () => {
    const row=await queued();await pool.query(readFileSync(resolve(process.cwd(),"migrations/230_procurement_cost_reporting_delivery.sql"),"utf8"));
    expect((await pool.query("SELECT * FROM procurement.cost_report_deliveries")).rows[0]).toEqual(row);
    await expect(repository.enqueue({...destination,endpoint:"https://other.example.com"},NOW,randomUUID)).rejects.toMatchObject({code:"COST_REPORT_DESTINATION_CHANGED"});
    for(const query of ["UPDATE procurement.cost_report_deliveries SET envelope='{}'::jsonb","DELETE FROM procurement.cost_report_deliveries","TRUNCATE procurement.cost_report_deliveries CASCADE","UPDATE procurement.cost_reporting_destinations SET endpoint='https://other.example.com'","DELETE FROM procurement.cost_report_delivery_audit"])
      await expect(pool.query(query)).rejects.toMatchObject({code:"55000"});
  });
});
