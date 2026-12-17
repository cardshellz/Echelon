import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { recordCompletionCheckpoint } from "../../infrastructure/completion-history.repository";
import type { VerifiedOrderCompletion } from "../../application/order-completion";
import { createFlowCostHarness, FLOW_ACTOR, FLOW_AT, seedFlowMasterData, type FlowCostHarness } from "./procurement-flow-cost.fixture";

const url = process.env.ECHELON_TEST_DATABASE_URL;
const run = url && process.env.ECHELON_TEST_DATABASE_DISPOSABLE === "true" ? describe : describe.skip;
const migration = readFileSync("migrations/900000088000022240001_procurement_completion_history.sql", "utf8");
const at = FLOW_AT;
const observed = { actorId: FLOW_ACTOR, at, kind: "automatic", purchaseOrderId: 10 } as const;

function proof(version: string, id = 10): VerifiedOrderCompletion {
  const complete = { label: "Complete", detail: "Verified", state: "complete", actionId: null } as const;
  return {
    purchaseOrderId: id, version: version.repeat(64),
    evidence: { workspaceVersion: "a".repeat(64), settlementVersion: "b".repeat(64), matchVersion: null,
      valuationVersion: null, issueCodes: [], approvalId: null },
    completion: { state: "closed", label: "Closed", physical: complete, financial: complete,
      costing: { ...complete, state: "not_applicable" } },
  };
}

run.sequential("PO completion immutable journal", () => {
  let fixture: FlowCostHarness;
  const count = async () => (await fixture.pool.query("SELECT id FROM procurement.po_completion_events")).rowCount;
  beforeAll(async () => {
    fixture = await createFlowCostHarness(url!);
    await seedFlowMasterData(fixture);
    await fixture.pool.query(`
      INSERT INTO procurement.purchase_orders(id,po_number,vendor_id,status,physical_status,warehouse_id,currency,total_cents,subtotal_cents)
      VALUES(10,'PO-JOURNAL-10',5,'closed','short_closed',1,'USD',0,0),(11,'PO-JOURNAL-11',5,'closed','short_closed',1,'USD',0,0);
    `);
    await fixture.pool.query(migration);
    await fixture.pool.query(migration);
  });
  afterAll(async () => fixture?.dispose());

  it("starts empty, serializes competing observers, resumes after a rollback and keeps A-B-A", async () => {
    expect(await count()).toBe(0);
    const write = (version: string, abort = false) => fixture.database.transaction(async tx => {
      await tx.execute(sql`SELECT id FROM procurement.purchase_orders WHERE id=10 FOR UPDATE`);
      const result = await recordCompletionCheckpoint(tx, observed, proof(version));
      if (abort) throw new Error("Injected failure after checkpoint");
      return result;
    });
    const [one, two] = await Promise.all([write("1"), write("1")]);
    expect(one).toBe(two);
    await expect(write("2", true)).rejects.toThrow("Injected failure");
    expect(await count()).toBe(1);
    const next = await write("2");
    const last = await write("1");
    const history = await fixture.pool.query("SELECT id::text AS event,previous_id::text AS prior FROM procurement.po_completion_events ORDER BY id");
    expect(history.rows).toEqual([{ event: one, prior: null }, { event: next, prior: one }, { event: last, prior: next }]);
  });

  it("rejects incorrect identity, a fork, missing approval, an incomplete stage and cross-order ancestry", async () => {
    await expect(fixture.database.transaction(tx => recordCompletionCheckpoint(tx, observed, proof("4", 11))))
      .rejects.toThrow("identity mismatch");
    const query = (updates: string) => fixture.pool.query(`
      INSERT INTO procurement.po_completion_events
        (purchase_order_id,previous_id,source_version,state,physical,financial,costing,evidence,actor_id,trigger_kind,observed_at)
      SELECT ${updates},evidence,actor_id,trigger_kind,observed_at
      FROM procurement.po_completion_events WHERE purchase_order_id=10 ORDER BY id DESC LIMIT 1
    `);
    await expect(query("10,NULL,source_version,state,physical,financial,costing")).rejects.toMatchObject({ code: "23505" });
    await expect(query("10,id,source_version,state,physical,financial,'complete'")).rejects.toMatchObject({ code: "23514" });
    await expect(query("10,id,source_version,state,'open',financial,costing")).rejects.toMatchObject({ code: "23514" });
    await expect(query("11,id,source_version,state,physical,financial,costing")).rejects.toMatchObject({ code: "23503" });
  });

  it.each(["UPDATE procurement.po_completion_events SET state='open'", "DELETE FROM procurement.po_completion_events",
    "TRUNCATE procurement.po_completion_events"])("refuses %s", async command => {
    await expect(fixture.pool.query(command)).rejects.toMatchObject({ code: "23514" });
    expect(await count()).toBe(3);
  });
});
