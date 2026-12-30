import { withWritebackObserver } from "../fixtures/writeback-observer-db";
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PgDialect } from "drizzle-orm/pg-core";
import {
  autoCloseResolvedDeadFulfillmentRetries,
  collectOmsFlowReconciliationIssues,
  FLOW_CHECK_FAILED_CODE,
  getOmsFlowReconciliationSchedulerHeartbeat,
  remediateOmsFlowIssue,
  resetOmsFlowReconciliationSchedulerHeartbeatForTests,
  runOmsFlowReconciliation,
} from "../../application/oms-flow-reconciliation.service";
import { spyLoggerJson } from "../../../../__tests__/helpers/logger-spy";

const OMS_FLOW_RECONCILIATION_SRC = readFileSync(
  resolve(__dirname, "../../application/oms-flow-reconciliation.service.ts"),
  "utf-8",
);

function countRows(count: number) {
  return { rows: [{ count }] };
}

function sampleRows(rows: unknown[]) {
  return { rows };
}

function sqlText(query: any): string {
  return (query?.queryChunks ?? [])
    .flatMap((chunk: any) => chunk?.value ?? [])
    .join(" ");
}

// Each flow check is recognised by its own SQL, never by call order: positional
// fixtures are how 0142f220 (checks filed under each other's codes) went unseen.
// The Shopify writeback check reads channel-writeback health and is routed by
// the caller's fallback instead.
const CHECK_SQL: Record<string, RegExp> = {
  OMS_FINAL_WMS_ACTIVE: /'ready', 'in_progress', 'ready_to_ship', 'picking', 'packed'/,
  OMS_PAID_WITHOUT_WMS: /oo\.financial_status IN \('paid', 'partially_paid'\)/,
  WMS_READY_WITHOUT_SHIPMENT: /FROM wms\.orders wo\s+WHERE wo\.warehouse_status IN \('ready', 'in_progress', 'ready_to_ship'\)\s+AND wo\.created_at/,
  WMS_FINAL_OMS_OPEN: /wo\.warehouse_status IN \('cancelled', 'shipped'\)/,
  SHIPMENT_SHIPPED_OMS_OPEN: /oo\.status NOT IN \('shipped', 'partially_shipped', 'cancelled', 'refunded'\)/,
  WMS_SHIPPED_TRACKING_NOT_CONFIRMED_PUSHED: /c\.provider IN \('ebay', 'shopify'\)/,
  SHIPMENT_NOT_PUSHED_TO_SHIPSTATION: /os\.status IN \('planned', 'queued'\)\s+AND os\.created_at < NOW\(\) - INTERVAL '15 minutes'/,
  WMS_PARTITION_DUPLICATE_LINE_COVERAGE: /WITH duplicate_line_coverage/,
  OMS_PROVIDER_FULFILLMENT_REFERENCE_DRIFT: /WITH provider_reference_rows/,
  CHANNEL_FULFILLMENT_RECEIPT_STALLED: /FROM oms\.channel_fulfillment_receipts receipt/,
};

type CheckFixture = { count: number; sample?: unknown[] } | Error;

function checkDb(
  fixtures: Partial<Record<string, CheckFixture>> = {},
  fallback: (query: any, text: string) => unknown = () => sampleRows([]),
) {
  const hits: Record<string, number> = {};
  const execute = vi.fn(async (query: any) => {
    const text = sqlText(query);
    const code = Object.keys(CHECK_SQL).find((candidate) => CHECK_SQL[candidate].test(text));
    if (!code) return fallback(query, text);
    hits[code] = (hits[code] ?? 0) + 1;
    const fixture = fixtures[code];
    if (fixture instanceof Error) throw fixture;
    return /COUNT\(\*\)::int AS count/.test(text)
      ? countRows(fixture?.count ?? 0)
      : sampleRows(fixture?.sample ?? []);
  });
  return { execute, hits };
}

function canonicalAuthority(ensureLegacyShipment: any) {
  return {
    ensureLegacyShipment,
    recordPhysicalPackage: vi.fn(),
    projectPhysicalPackage: vi.fn(),
    runDueBatch: vi.fn(),
  };
}

function flowDependencies(
  fulfillmentAuthority: any = canonicalAuthority(vi.fn()),
  reservation: any = null,
) {
  return { fulfillmentAuthority, reservation };
}

function completedCanonicalHandoff() {
  return {
    materialized: {
      physicalShipmentId: 90001,
      shippingEngineOrderId: 80001,
      channelCommands: [{ id: 70001, pushStatus: "success" }],
      customerFulfillmentItemCount: 1,
      nonCustomerItemCount: 0,
    },
    dispatch: {
      claimed: 0,
      succeeded: 0,
      ignored: 0,
      retryScheduled: 0,
      reviewRequired: 0,
      deadLettered: 0,
    },
  };
}

describe("oms-flow-reconciliation.service", () => {
  it("returns no issues when every detector is clean", async () => {
    const db = {
      execute: vi.fn(async () => countRows(0)),
    };

    const issues = await collectOmsFlowReconciliationIssues(withWritebackObserver(db));

    expect(issues).toEqual([]);
    expect(db.execute).toHaveBeenCalledTimes(20);
  });

  it("runs the standalone Shopify projection once after independent flow reads finish", async () => {
    let inFlight = 0;
    let releaseReads!: () => void;
    const gate = new Promise<void>(resolve => { releaseReads = resolve; });
    const execute = vi.fn(async (_query: unknown) => {
      inFlight++;
      await gate;
      inFlight--;
      return countRows(0);
    });
    const observation = vi.fn((text: string, params: unknown[]) => {
      expect(inFlight).toBe(0);
      expect(execute).toHaveBeenCalledTimes(20);
      expect(text).not.toContain("shopify_sample AS");
      expect(text).toContain("AND c.provider IN ('shopify', 'ebay')");
      expect(text).toMatch(/FROM shipped_channel_shipments\s+WHERE provider = 'shopify'/);
      expect(text).not.toContain("AND c.provider = $");
      expect(params).not.toContain("shopify");
      expect(params).toContain(14);
      expect(params).toContain(10);
      return { rows: [{
        summary: [{ provider: "shopify", shipped: 12, missing: 12 }],
        exceptions: Array.from({ length: 10 }, (_, i) => ({ provider: "shopify", shipment_id: i+1 })),
      }] };
    });
    const pending = collectOmsFlowReconciliationIssues(withWritebackObserver({ execute }, observation));
    try {
      await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(20), { timeout: 1000 });
      expect(inFlight).toBe(20);
      expect(observation).not.toHaveBeenCalled();
    } finally {
      releaseReads();
    }
    const issues = await pending;
    expect(observation).toHaveBeenCalledOnce();
    expect(issues).toContainEqual(expect.objectContaining({
      code: "SHOPIFY_SHIPMENT_FULFILLMENT_NOT_PUSHED", count: 12,
      sample: expect.arrayContaining([{ shipment_id: 1, provider: "shopify", shipped_at: undefined }]),
    }));
  });

  it("waits for a failed detector's sibling read before starting the Shopify projection", async () => {
    let releaseReads!: () => void;
    const gate = new Promise<void>(resolve => { releaseReads = resolve; });
    let delayed = false;
    const execute = vi.fn(async (query: any) => {
      const text = sqlText(query);
      if (text.includes("WITH duplicate_line_coverage")) {
        if (/COUNT\(\*\)::int AS count/.test(text)) throw new Error("synthetic count failed");
        delayed = true;
        await gate;
      }
      return countRows(0);
    });
    const observation = vi.fn(() => ({ rows: [{
      summary: [{ provider: "shopify", shipped: 1, missing: 1 }],
      exceptions: [{ provider: "shopify", shipment_id: 1 }],
    }] }));
    const pending = collectOmsFlowReconciliationIssues(withWritebackObserver({ execute }, observation));
    try {
      await vi.waitFor(() => expect(delayed).toBe(true), { timeout: 1000 });
      expect(observation).not.toHaveBeenCalled();
    } finally {
      releaseReads();
    }
    const issues = await pending;
    expect(observation).toHaveBeenCalledOnce();
    expect(issues).toContainEqual(expect.objectContaining({
      code: "SHOPIFY_SHIPMENT_FULFILLMENT_NOT_PUSHED", count: 1,
    }));
    expect(issues).toContainEqual(expect.objectContaining({
      code: FLOW_CHECK_FAILED_CODE, count: 1,
      sample: [{ check: "WMS_PARTITION_DUPLICATE_LINE_COVERAGE", error: "synthetic count failed" }],
    }));
  });

  it("returns critical OMS/WMS and shipment drift issues with samples", async () => {
    const { execute } = checkDb({
      OMS_FINAL_WMS_ACTIVE: { count: 2, sample: [{ oms_order_id: 1 }] },
      WMS_FINAL_OMS_OPEN: { count: 1, sample: [{ wms_order_id: 10 }] },
      SHIPMENT_SHIPPED_OMS_OPEN: { count: 1, sample: [{ shipment_id: 20 }] },
    });

    const issues = await collectOmsFlowReconciliationIssues(withWritebackObserver({ execute }));

    expect(issues.map((issue) => issue.code)).toEqual([
      "OMS_FINAL_WMS_ACTIVE",
      "WMS_FINAL_OMS_OPEN",
      "SHIPMENT_SHIPPED_OMS_OPEN",
    ]);
    expect(issues.every((issue) => issue.severity === "critical")).toBe(true);
    expect(issues[0].sample).toEqual([{ oms_order_id: 1 }]);
    expect(issues[1].sample).toEqual([{ wms_order_id: 10 }]);
    expect(issues[2].sample).toEqual([{ shipment_id: 20 }]);
  });

  it("returns critical missing bridge issues with samples", async () => {
    const { execute } = checkDb({
      OMS_PAID_WITHOUT_WMS: { count: 1, sample: [{ oms_order_id: 10 }] },
      WMS_READY_WITHOUT_SHIPMENT: { count: 1, sample: [{ wms_order_id: 20 }] },
    });

    const issues = await collectOmsFlowReconciliationIssues(withWritebackObserver({ execute }));

    expect(issues.map((issue) => issue.code)).toEqual([
      "OMS_PAID_WITHOUT_WMS",
      "WMS_READY_WITHOUT_SHIPMENT",
    ]);
    expect(issues.every((issue) => issue.severity === "critical")).toBe(true);
    expect(issues[1].sample).toEqual([{ wms_order_id: 20 }]);
  });

  it("files every check's rows under its own code (0142f220 regression)", async () => {
    // From 2026-05-08 to 2026-10-05 five checks were matched to results by array
    // position and reported each other's rows: Ready orders with no shipment
    // (#63772, #63775) were filed as shipped packages and never re-sent.
    const fixtures = Object.fromEntries(Object.keys(CHECK_SQL).map((code) => [
      code, { count: 1, sample: [{ from: code }] },
    ]));
    const { execute, hits } = checkDb(fixtures);

    const issues = await collectOmsFlowReconciliationIssues(withWritebackObserver({ execute }));

    for (const code of Object.keys(CHECK_SQL)) {
      // Exactly one count and one sample query per check: fingerprints are unique.
      expect(hits[code], code).toBe(2);
      const issue = issues.find((entry) => entry.code === code);
      expect(issue?.sample, code).toEqual([{ from: code }]);
    }
  });

  it("reports a failing check and still returns every other check", async () => {
    const error = spyLoggerJson("error");
    const { execute } = checkDb({
      WMS_PARTITION_DUPLICATE_LINE_COVERAGE: new Error('relation "x" does not exist'),
      WMS_READY_WITHOUT_SHIPMENT: { count: 1, sample: [{ wms_order_id: 20 }] },
    });

    const issues = await collectOmsFlowReconciliationIssues(withWritebackObserver({ execute }));

    expect(issues.map((issue) => issue.code)).toEqual(["WMS_READY_WITHOUT_SHIPMENT", FLOW_CHECK_FAILED_CODE]);
    expect(issues[1]).toMatchObject({
      severity: "critical",
      count: 1,
      sample: [{ check: "WMS_PARTITION_DUPLICATE_LINE_COVERAGE", error: 'relation "x" does not exist' }],
    });
    expect(error).toHaveBeenCalledWith(expect.stringContaining("\"action\":\"oms_flow_check\""));
    error.mockRestore();
  });

  it("treats voided-only outbound shipments as missing shipment work", () => {
    expect(OMS_FLOW_RECONCILIATION_SRC).toMatch(
      /WHERE os\.order_id = wo\.id\s+AND os\.status <> 'voided'/,
    );
  });

  it("uses canonical package evidence rather than the legacy Shopify id as repair authority", () => {
    expect(OMS_FLOW_RECONCILIATION_SRC).toContain("getBoundedShopifyFlowWritebackHealth");
    expect(OMS_FLOW_RECONCILIATION_SRC).toContain("findBoundedChannelWritebackCandidates");
    expect(OMS_FLOW_RECONCILIATION_SRC).not.toContain("NULLIF(os.shopify_fulfillment_id, '') IS NULL");
    expect(OMS_FLOW_RECONCILIATION_SRC).not.toContain(
      "COALESCE(oo.fulfillment_status, 'unfulfilled') <> 'fulfilled'",
    );
  });

  it("surfaces inbound fulfillment receipts that exceed automatic recovery", () => {
    expect(OMS_FLOW_RECONCILIATION_SRC).toContain(
      "CHANNEL_FULFILLMENT_RECEIPT_STALLED",
    );
    expect(OMS_FLOW_RECONCILIATION_SRC).toContain(
      "FROM oms.channel_fulfillment_receipts receipt",
    );
    expect(OMS_FLOW_RECONCILIATION_SRC).toContain(
      "receipt.lease_expires_at < NOW() - INTERVAL '1 hour'",
    );
    expect(OMS_FLOW_RECONCILIATION_SRC).toContain("receipt.attempt_count >= 10");
  });

  it("flags active fulfillment partitions that cover the same OMS line", () => {
    expect(OMS_FLOW_RECONCILIATION_SRC).toContain("WMS_PARTITION_DUPLICATE_LINE_COVERAGE");
    expect(OMS_FLOW_RECONCILIATION_SRC).toContain("duplicate_line_coverage");
    expect(OMS_FLOW_RECONCILIATION_SRC).toContain("wo.fulfillment_partition_key");
    expect(OMS_FLOW_RECONCILIATION_SRC).toContain("COUNT(DISTINCT wo.id) > 1");
    expect(OMS_FLOW_RECONCILIATION_SRC).toContain("fulfillment_partition_keys");
  });

  it("flags Shopify fulfillment reference drift from provider-neutral OMS line columns", () => {
    expect(OMS_FLOW_RECONCILIATION_SRC).toContain("OMS_PROVIDER_FULFILLMENT_REFERENCE_DRIFT");
    expect(OMS_FLOW_RECONCILIATION_SRC).toContain("provider_reference_drift");
    expect(OMS_FLOW_RECONCILIATION_SRC).toContain("provider_reference_rows");
    expect(OMS_FLOW_RECONCILIATION_SRC).toContain("ol.fulfillment_provider");
    expect(OMS_FLOW_RECONCILIATION_SRC).toContain("ol.provider_fulfillment_order_id");
    expect(OMS_FLOW_RECONCILIATION_SRC).toContain("ol.shopify_fulfillment_order_id");
    expect(OMS_FLOW_RECONCILIATION_SRC).toContain("normalized_fulfillment_provider");
    expect(OMS_FLOW_RECONCILIATION_SRC).toContain("LOWER(NULLIF(BTRIM(ol.fulfillment_provider), ''))");
    expect(OMS_FLOW_RECONCILIATION_SRC).toContain("NULLIF(BTRIM(ol.provider_fulfillment_order_id), '')");
    expect(OMS_FLOW_RECONCILIATION_SRC).toContain("IS DISTINCT FROM");
    expect(OMS_FLOW_RECONCILIATION_SRC).toContain("provider_context_missing_or_mismatched");
  });

  it("REGRESSION 9dec90c4: the drift sample CTE keeps its FROM clause", () => {
    // The substring assertions above passed even when the sample query's
    // second CTE lost its `FROM provider_reference_rows` (the token still
    // appeared in the WITH definition) — the broken SQL then threw
    // 'column "oms_order_id" does not exist' on EVERY 15-min run and silently
    // killed all auto-remediation for 9+ days (2026-06-28 → 2026-07-07).
    // This asserts the ORDER: every `END AS drift_reason` must be followed by
    // `FROM provider_reference_rows` before its WHERE.
    const driftSelects = OMS_FLOW_RECONCILIATION_SRC.match(
      /END AS drift_reason[\s\S]{0,400}?(FROM provider_reference_rows|WHERE)/g,
    ) ?? [];
    expect(driftSelects.length).toBeGreaterThanOrEqual(1);
    for (const block of driftSelects) {
      expect(block).toContain("FROM provider_reference_rows");
    }
  });

  it("per-step isolation: failing checks are reported and the run continues", async () => {
    const consoleError = spyLoggerJson("error");
    const warn = spyLoggerJson("warn");
    resetOmsFlowReconciliationSchedulerHeartbeatForTests();
    // Every query throws. Before 2026-07-07 the first rejection aborted every
    // later step; before 2026-10-05 it emptied all checks at once.
    const db = {
      execute: vi.fn(async (_query: unknown) => {
        throw new Error('column "oms_order_id" does not exist');
      }),
    };

    const issues = await runOmsFlowReconciliation(withWritebackObserver(db, () => { throw new Error('column "oms_order_id" does not exist'); }), flowDependencies());

    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ code: FLOW_CHECK_FAILED_CODE, count: 11 });
    // Execution continued past the checks into later steps (dead-retry cleanup).
    expect(db.execute.mock.calls.some(([query]) => sqlText(query).includes("WITH candidates AS"))).toBe(true);
    expect(getOmsFlowReconciliationSchedulerHeartbeat().lastError)
      .toContain("collect: OMS_FINAL_WMS_ACTIVE: column \"oms_order_id\" does not exist");
    consoleError.mockRestore();
    warn.mockRestore();
  });

  it("keeps reservation, short-claim and pick-correction repair progressing after writeback timeout", async () => {
    const { execute } = checkDb({}, (_query, text) => {
      if (text.includes("SELECT w.id, w.oms_fulfillment_order_id")) return sampleRows([{ id: 71 }]);
      if (text.includes("FROM inventory.availability_claims c")) return sampleRows([{ order_id: 72 }]);
      return sampleRows([]);
    });
    const reserveOrder = vi.fn(async () => ({ reserved: 1, failed: [] }));
    const refreshShortClaimSupply = vi.fn(async () => ({ outcome: "refreshed" as const, claimId: "73", idempotentReplay: false }));
    const retryConfirmedPicks = vi.fn(async () => ({ resolved: 1, waiting: 0 }));
    const fulfillmentAuthority = canonicalAuthority(vi.fn());
    const issues = await runOmsFlowReconciliation(withWritebackObserver({ execute }, () => {
      throw Object.assign(new Error("writeback statement timeout"), { code: "57014" });
    }), {
      ...flowDependencies(fulfillmentAuthority, { reserveOrder, refreshShortClaimSupply }),
      pickCorrections: { retryConfirmedPicks },
    });
    expect(issues).toContainEqual(expect.objectContaining({ code: FLOW_CHECK_FAILED_CODE,
      sample: [{ check: "SHOPIFY_SHIPMENT_FULFILLMENT_NOT_PUSHED", error: "writeback statement timeout" }] }));
    expect(reserveOrder).toHaveBeenCalledWith(71);
    expect(refreshShortClaimSupply).toHaveBeenCalledWith(72);
    expect(retryConfirmedPicks).toHaveBeenCalledOnce();
    expect(fulfillmentAuthority.ensureLegacyShipment).not.toHaveBeenCalled();
    expect(getOmsFlowReconciliationSchedulerHeartbeat().lastError).toContain("partial:");
  });

  it("uses the scoped commercial cancellation owner for financial-finality reconciliation", () => {
    const refundedFinancialStatusGuards = OMS_FLOW_RECONCILIATION_SRC.match(
      /omsWarehouseCancellationSql\("oo"/g,
    ) ?? [];

    expect(refundedFinancialStatusGuards.length).toBeGreaterThanOrEqual(5);
  });

  it("logs a compact summary when scheduled reconciliation finds issues", async () => {
    const warn = spyLoggerJson("warn");
    const { execute } = checkDb({
      WMS_SHIPPED_TRACKING_NOT_CONFIRMED_PUSHED: { count: 3, sample: [{ shipment_id: 30 }] },
    });

    const issues = await runOmsFlowReconciliation(withWritebackObserver({ execute }), flowDependencies());

    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      code: "WMS_SHIPPED_TRACKING_NOT_CONFIRMED_PUSHED",
      severity: "critical",
    });
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("WMS_SHIPPED_TRACKING_NOT_CONFIRMED_PUSHED=3"),
    );
    warn.mockRestore();
  });

  it("auto-closes dead fulfillment retry rows after later scoped success evidence", async () => {
    const warn = spyLoggerJson("warn");
    const db = {
      execute: vi.fn(async () => sampleRows([{ id: 108147 }])),
    };

    const closed = await autoCloseResolvedDeadFulfillmentRetries(db);

    expect(closed).toBe(1);
    expect(db.execute).toHaveBeenCalledTimes(1);
    expect(OMS_FLOW_RECONCILIATION_SRC).toContain("q.status = 'dead'");
    expect(OMS_FLOW_RECONCILIATION_SRC).toContain(
      "q.topic = 'delayed_tracking_push'",
    );
    expect(OMS_FLOW_RECONCILIATION_SRC).toContain(
      "e.created_at >= COALESCE(c.dead_at, c.created_at)",
    );
    expect(OMS_FLOW_RECONCILIATION_SRC).toContain("e.details->>'wmsShipmentId'");
    expect(OMS_FLOW_RECONCILIATION_SRC).toContain("e.details->>'trackingNumber'");
    expect(OMS_FLOW_RECONCILIATION_SRC).not.toContain(
      "q.topic IN ('delayed_tracking_push', 'shopify_fulfillment_push')",
    );
    expect(OMS_FLOW_RECONCILIATION_SRC).toContain(
      "last_error = 'auto-closed: later OMS fulfillment/tracking event confirmed success'",
    );
    expect(OMS_FLOW_RECONCILIATION_SRC).toContain("SET status = 'success'");
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("auto-closed 1 resolved fulfillment/tracking retry"),
    );
    warn.mockRestore();
  });

  it("hands stale eBay writebacks to canonical authority", async () => {
    const warn = spyLoggerJson("warn");
    const inserts: unknown[] = [];
    const ensureLegacyShipment = vi.fn(async () => ({}));
    const { execute } = checkDb({
      WMS_SHIPPED_TRACKING_NOT_CONFIRMED_PUSHED: {
        count: 2,
        sample: [{ oms_order_id: 10, shipment_id: 30 }, { oms_order_id: 11, shipment_id: 31 }],
      },
    }, (_query, text) => text.includes("FROM shipped_channel_shipments")
      ? {
          rows: [
            { oms_order_id: 10, shipment_id: 30, provider: "ebay", pending_retry: false, dead_retry: false },
            { oms_order_id: 11, shipment_id: 31, provider: "ebay", pending_retry: false, dead_retry: false },
          ],
        }
      : sampleRows([]));
    const db = {
      execute,
      insert: vi.fn(() => ({
        values: vi.fn(async (row: unknown) => {
          inserts.push(row);
          return undefined;
        }),
      })),
    };

    const issues = await runOmsFlowReconciliation(
      withWritebackObserver(db),
      flowDependencies(canonicalAuthority(ensureLegacyShipment)),
    );

    expect(issues).toHaveLength(1);
    expect(issues[0].code).toBe("WMS_SHIPPED_TRACKING_NOT_CONFIRMED_PUSHED");
    expect(inserts).toHaveLength(0);
    expect(ensureLegacyShipment).toHaveBeenNthCalledWith(1, 30, {
      executeImmediately: false,
      source: "oms_flow_stale_ebay_writeback",
    });
    expect(ensureLegacyShipment).toHaveBeenNthCalledWith(2, 31, {
      executeImmediately: false,
      source: "oms_flow_stale_ebay_writeback",
    });
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("handed off 2 stale eBay writeback"),
    );
    warn.mockRestore();
  });

  it("auto-queues ShipStation push retries when scheduled reconciliation finds unpushed shipments", async () => {
    const warn = spyLoggerJson("warn");
    const inserts: unknown[] = [];
    const { execute } = checkDb({
      SHIPMENT_NOT_PUSHED_TO_SHIPSTATION: { count: 1, sample: [{ shipment_id: 482, order_number: "#57067" }] },
    });
    const db = {
      execute,
      insert: vi.fn(() => ({
        values: vi.fn(async (row: unknown) => {
          inserts.push(row);
          return undefined;
        }),
      })),
    };
    const issues = await runOmsFlowReconciliation(withWritebackObserver(db), flowDependencies());

    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      code: "SHIPMENT_NOT_PUSHED_TO_SHIPSTATION",
      severity: "critical",
    });
    expect(inserts).toHaveLength(1);
    expect((inserts[0] as any).topic).toBe("shipstation_shipment_push");
    expect((inserts[0] as any).payload).toEqual({ shipmentId: 482 });
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("auto-queued 1 ShipStation shipment push retry"),
    );
    warn.mockRestore();
  });

  it("hands missing Shopify fulfillment writebacks to canonical authority", async () => {
    const warn = spyLoggerJson("warn");
    const inserts: unknown[] = [];
    const ensureLegacyShipment = vi.fn(async () => ({}));
    const { execute } = checkDb({}, (_query, text) => {
      if (!text.includes("FROM shipped_channel_shipments")) return sampleRows([]);
      if (text.includes("GROUP BY provider")) {
        return {
          rows: [{
            provider: "shopify",
            shipped: 1,
            complete: 0,
            missing: 1,
            masked: 0,
            partial_orders: 0,
            retrying: 0,
            dead: 0,
          }],
        };
      }
      return {
        rows: [
          {
            oms_order_id: 10,
            shipment_id: 1441,
            provider: "shopify",
            pending_retry: false,
            dead_retry: false,
          },
        ],
      };
    });
    const db = {
      execute,
      insert: vi.fn(() => ({
        values: vi.fn(async (row: unknown) => {
          inserts.push(row);
          return undefined;
        }),
      })),
    };

    const issues = await runOmsFlowReconciliation(
      withWritebackObserver(db, () => ({ rows: [{ summary: [{ provider: "shopify", shipped: 1, complete: 0, missing: 1, masked: 0, partial_orders: 0, retrying: 0, dead: 0 }], exceptions: [{ oms_order_id: 10, shipment_id: 1441, provider: "shopify", pending_retry: false, dead_retry: false }] }] })),
      flowDependencies(canonicalAuthority(ensureLegacyShipment)),
    );

    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      code: "SHOPIFY_SHIPMENT_FULFILLMENT_NOT_PUSHED",
      severity: "critical",
    });
    expect(inserts).toHaveLength(0);
    expect(ensureLegacyShipment).toHaveBeenCalledWith(1441, {
      executeImmediately: false,
      source: "oms_flow_missing_shopify_writeback",
    });
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("handed off 1 missing Shopify writeback"),
    );
    warn.mockRestore();
  });

  it("leaves paid recovery to the Shopify sweep while auto-remediating missing shipments", async () => {
    const warn = spyLoggerJson("warn");
    const inserts: unknown[] = [];
    const { execute } = checkDb({
      OMS_PAID_WITHOUT_WMS: { count: 1, sample: [{ oms_order_id: 10 }] },
      WMS_READY_WITHOUT_SHIPMENT: { count: 1, sample: [{ wms_order_id: 20 }] },
    }, (_query, text) => text.includes("WHERE wo.id =") && text.includes("FROM wms.orders wo")
      // The WMS_READY_WITHOUT_SHIPMENT remediation re-reads the order before queueing.
      ? sampleRows([{ id: 20, oms_order_id: "10" }])
      : sampleRows([]));
    const db = {
      execute,
      insert: vi.fn(() => ({
        values: vi.fn(async (row: unknown) => {
          inserts.push(row);
          return undefined;
        }),
      })),
    };

    const issues = await runOmsFlowReconciliation(withWritebackObserver(db), flowDependencies());

    expect(issues.map((issue) => issue.code)).toEqual([
      "OMS_PAID_WITHOUT_WMS",
      "WMS_READY_WITHOUT_SHIPMENT",
    ]);
    expect(inserts).toHaveLength(1);
    expect((inserts[0] as any).topic).toBe("wms_shipment_create");
    expect((inserts[0] as any).payload).toEqual({ wmsOrderId: 20 });
    expect(warn).not.toHaveBeenCalledWith(
      expect.stringContaining("auto-remediated 1 OMS_PAID_WITHOUT_WMS row"),
    );
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("auto-remediated 1 WMS_READY_WITHOUT_SHIPMENT row"),
    );
    warn.mockRestore();
  });

  it("reports WMS-final and shipped-package drift but leaves their repair to an operator", async () => {
    // Both repairs push fulfillments to the channel at once, oldest first with no
    // age limit. They never ran automatically while their checks were mislabelled.
    const warn = spyLoggerJson("warn");
    const ensureLegacyShipment = vi.fn(async () => ({}));
    const authority = canonicalAuthority(ensureLegacyShipment);
    const { execute } = checkDb({
      WMS_FINAL_OMS_OPEN: { count: 1, sample: [{ oms_order_id: 10, wms_order_id: 20 }] },
      SHIPMENT_SHIPPED_OMS_OPEN: { count: 1, sample: [{ oms_order_id: 11, shipment_id: 30 }] },
    });

    const issues = await runOmsFlowReconciliation(withWritebackObserver({ execute }), flowDependencies(authority));

    expect(issues.map((issue) => issue.code)).toEqual(["WMS_FINAL_OMS_OPEN", "SHIPMENT_SHIPPED_OMS_OPEN"]);
    expect(ensureLegacyShipment).not.toHaveBeenCalled();
    expect(authority.recordPhysicalPackage).not.toHaveBeenCalled();
    expect(execute.mock.calls.map(([query]) => sqlText(query)).join("\n"))
      .not.toContain("flow_reconciliation_remediated");
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("auto-remediated"));
    warn.mockRestore();
  });

  it("remediates OMS-final/WMS-active drift and writes an audit event", async () => {
    const tx = {
      execute: vi
        .fn()
        // 1. SELECT oms status join
        .mockResolvedValueOnce(sampleRows([{ status: "cancelled", financial_status: null }]))
        // 2. C4 transitionOrderStatus UPDATE
        .mockResolvedValueOnce(sampleRows([{ new_status: "cancelled" }]))
        // 3. UPDATE assigned_picker_id = NULL
        .mockResolvedValueOnce(sampleRows([]))
        // 4. INSERT oms_order_events
        .mockResolvedValueOnce(sampleRows([])),
    };
    const db = {
      transaction: vi.fn(async (fn) => fn(tx)),
    };

    const result = await remediateOmsFlowIssue(db, {
      code: "OMS_FINAL_WMS_ACTIVE",
      omsOrderId: 10,
      wmsOrderId: 20,
      operator: "ops",
    }, flowDependencies());

    expect(result).toMatchObject({
      action: "aligned_wms_from_oms",
      changed: true,
      omsOrderId: 10,
      wmsOrderId: 20,
    });
    expect(tx.execute).toHaveBeenCalledTimes(4);
  });

  it("remediates shipped shipment/OMS-open drift from the shipment row", async () => {
    const ensureLegacyShipment = vi.fn(async () => completedCanonicalHandoff());
    const db = {
      execute: vi
        .fn()
        .mockResolvedValueOnce(sampleRows([{ wms_order_id: 20, oms_status: "confirmed" }]))
        .mockResolvedValueOnce(sampleRows([])),
    };
    const authority = canonicalAuthority(ensureLegacyShipment);

    const result = await remediateOmsFlowIssue(db, {
      code: "SHIPMENT_SHIPPED_OMS_OPEN",
      omsOrderId: 10,
      shipmentId: 30,
      operator: "ops",
    }, flowDependencies(authority));

    expect(result).toMatchObject({
      action: "handed_off_canonical_shipment",
      changed: true,
      omsOrderId: 10,
      wmsOrderId: 20,
      shipmentId: 30,
    });
    expect(ensureLegacyShipment).toHaveBeenCalledWith(30, {
      executeImmediately: true,
      source: "oms_flow_reconcile_shipped_package",
    });
  });

  it("hands shipment-scoped tracking remediation to canonical authority", async () => {
    const ensureLegacyShipment = vi.fn(async () => ({}));
    const db = {};
    const authority = canonicalAuthority(ensureLegacyShipment);

    const result = await remediateOmsFlowIssue(db, {
      code: "WMS_SHIPPED_TRACKING_NOT_CONFIRMED_PUSHED",
      omsOrderId: 10,
      wmsOrderId: 20,
      shipmentId: 30,
      operator: "ops",
    }, flowDependencies(authority));

    expect(result).toMatchObject({
      action: "handed_off_channel_fulfillment",
      changed: true,
      omsOrderId: 10,
      wmsOrderId: 20,
      shipmentId: 30,
    });
    expect(ensureLegacyShipment).toHaveBeenCalledWith(30, {
      executeImmediately: false,
      source: "oms_flow_operator_remediation:WMS_SHIPPED_TRACKING_NOT_CONFIRMED_PUSHED",
    });
  });

  it("expands OMS-level tracking remediation into exact shipped packages", async () => {
    const ensureLegacyShipment = vi.fn(async () => completedCanonicalHandoff());
    const db = {
      execute: vi.fn(async () => ({ rows: [{ shipment_id: 30 }] })),
    };
    const authority = canonicalAuthority(ensureLegacyShipment);

    const result = await remediateOmsFlowIssue(db, {
      code: "SHIPPED_TRACKING_NOT_CONFIRMED_PUSHED",
      omsOrderId: 10,
      operator: "ops",
    }, flowDependencies(authority));

    expect(result).toMatchObject({
      action: "handed_off_channel_fulfillment",
      changed: true,
      omsOrderId: 10,
      wmsOrderId: null,
      shipmentId: null,
    });
    expect(ensureLegacyShipment).toHaveBeenCalledWith(30, {
      executeImmediately: false,
      source: "oms_flow_operator_remediation:SHIPPED_TRACKING_NOT_CONFIRMED_PUSHED",
    });
  });

  it("queues the canonical succeeded orders/paid event instead of a no-op WMS sync", async () => {
    const tx = {
      execute: vi
        .fn()
        .mockResolvedValueOnce(sampleRows([]))
        .mockResolvedValueOnce(sampleRows([{ id: 10, paid_inbox_id: 79377 }]))
        .mockResolvedValueOnce(sampleRows([]))
        .mockResolvedValueOnce(sampleRows([{ id: 901 }]))
        .mockResolvedValueOnce(sampleRows([])),
    };
    const db = {
      transaction: vi.fn(async (fn: (inner: any) => Promise<unknown>) => fn(tx)),
    };

    const result = await remediateOmsFlowIssue(db, {
      code: "OMS_PAID_WITHOUT_WMS",
      omsOrderId: 10,
      operator: "ops",
    }, flowDependencies());

    expect(result).toMatchObject({
      action: "queued_orders_paid_replay",
      changed: true,
      omsOrderId: 10,
      wmsOrderId: null,
      retryQueueId: 901,
      sourceInboxId: 79377,
      provider: "shopify",
      topic: "orders/paid",
    });
    expect(db.transaction).toHaveBeenCalledTimes(1);
    expect(tx.execute).toHaveBeenCalledTimes(5);
    const statements = tx.execute.mock.calls.map(([query]) => new PgDialect().sqlToQuery(query));
    expect(statements[0].sql).toContain("pg_advisory_xact_lock");
    expect(statements[1].sql).toContain("wi.topic = 'orders/paid'");
    expect(statements[3].sql).toContain("SELECT wi.provider");
    expect(statements[3].sql).toContain("wi.payload");
    expect(statements[3].sql).toContain("source_inbox_id");
    expect(OMS_FLOW_RECONCILIATION_SRC).not.toContain("enqueueOmsWmsSyncRetry");
    expect(OMS_FLOW_RECONCILIATION_SRC).not.toContain("queued_oms_wms_sync");
  });

  it("returns the existing pending paid replay instead of enqueuing a duplicate", async () => {
    const tx = {
      execute: vi
        .fn()
        .mockResolvedValueOnce(sampleRows([]))
        .mockResolvedValueOnce(sampleRows([{ id: 10, paid_inbox_id: 79377 }]))
        .mockResolvedValueOnce(sampleRows([{ id: 901 }])),
    };
    const db = {
      transaction: vi.fn(async (fn: (inner: any) => Promise<unknown>) => fn(tx)),
    };

    const result = await remediateOmsFlowIssue(db, {
      code: "OMS_PAID_WITHOUT_WMS",
      omsOrderId: 10,
      operator: "ops",
    }, flowDependencies());

    expect(result).toMatchObject({
      action: "orders_paid_replay_already_pending",
      changed: false,
      retryQueueId: 901,
      sourceInboxId: 79377,
    });
    expect(tx.execute).toHaveBeenCalledTimes(3);
  });

  it("rejects paid replay when no canonical succeeded paid event exists", async () => {
    const tx = {
      execute: vi
        .fn()
        .mockResolvedValueOnce(sampleRows([]))
        .mockResolvedValueOnce(sampleRows([{ id: 10, paid_inbox_id: null }])),
    };
    const db = {
      transaction: vi.fn(async (fn: (inner: any) => Promise<unknown>) => fn(tx)),
    };

    await expect(remediateOmsFlowIssue(db, {
      code: "OMS_PAID_WITHOUT_WMS",
      omsOrderId: 10,
      operator: "ops",
    }, flowDependencies())).rejects.toThrow(/No succeeded Shopify orders\/paid inbox event/);
    expect(tx.execute).toHaveBeenCalledTimes(2);
  });

  it("queues WMS shipment creation remediation through the retry queue", async () => {
    const inserts: unknown[] = [];
    const db = {
      execute: vi
        .fn()
        .mockResolvedValueOnce(sampleRows([{ id: 20, oms_order_id: "10" }]))
        .mockResolvedValueOnce(sampleRows([])),
      insert: vi.fn(() => ({
        values: vi.fn(async (row: unknown) => {
          inserts.push(row);
          return undefined;
        }),
      })),
    };

    const result = await remediateOmsFlowIssue(db, {
      code: "WMS_READY_WITHOUT_SHIPMENT",
      wmsOrderId: 20,
      operator: "ops",
    }, flowDependencies());

    expect(result).toMatchObject({
      action: "queued_wms_shipment_create",
      changed: true,
      omsOrderId: 10,
      wmsOrderId: 20,
    });
    expect(inserts).toHaveLength(1);
    expect((inserts[0] as any).topic).toBe("wms_shipment_create");
    expect((inserts[0] as any).payload).toEqual({ wmsOrderId: 20 });
    expect(db.execute).toHaveBeenCalledTimes(3);
  });

  it("queues ShipStation shipment push remediation through the retry queue", async () => {
    const inserts: unknown[] = [];
    const db = {
      execute: vi
        .fn()
        // Remediation SELECT + duplicate retry check + requires_review guard + audit event.
        .mockResolvedValueOnce(sampleRows([{ id: 30, wms_order_id: 20, oms_order_id: "10" }]))
        .mockResolvedValueOnce(sampleRows([]))
        .mockResolvedValueOnce(sampleRows([]))
        .mockResolvedValueOnce(sampleRows([])),
      insert: vi.fn(() => ({
        values: vi.fn(async (row: unknown) => {
          inserts.push(row);
          return undefined;
        }),
      })),
    };

    const result = await remediateOmsFlowIssue(db, {
      code: "SHIPMENT_NOT_PUSHED_TO_SHIPSTATION",
      omsOrderId: 10,
      wmsOrderId: 20,
      shipmentId: 30,
      operator: "ops",
    }, flowDependencies());

    expect(result).toMatchObject({
      action: "queued_shipstation_shipment_push",
      changed: true,
      omsOrderId: 10,
      wmsOrderId: 20,
      shipmentId: 30,
    });
    expect(inserts).toHaveLength(1);
    expect((inserts[0] as any).topic).toBe("shipstation_shipment_push");
    expect((inserts[0] as any).payload).toEqual({ shipmentId: 30 });
    expect(db.execute).toHaveBeenCalledTimes(4);
  });

  it("rejects unsupported remediation codes", async () => {
    await expect(remediateOmsFlowIssue({ execute: vi.fn() }, {
      code: "NOPE",
      operator: "ops",
    }, flowDependencies())).rejects.toThrow(/Unsupported OMS flow remediation code/);
  });
});
