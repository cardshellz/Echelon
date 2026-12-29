import { withWritebackObserver } from "../fixtures/writeback-observer-db";
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import {
  dropshipTrackingNotSentCountSql,
  dropshipTrackingNotSentSampleSql,
} from "../../application/channel-writeback.service";
import { getOmsOpsHealth } from "../../application/ops-health.service";

const OPS_HEALTH_SRC = readFileSync(
  resolve(__dirname, "../../application/ops-health.service.ts"),
  "utf-8",
);
const OMS_FLOW_RECONCILIATION_SRC = readFileSync(
  resolve(__dirname, "../../application/oms-flow-reconciliation.service.ts"),
  "utf-8",
);
const OMS_SCHEMA_SRC = readFileSync(
  resolve(__dirname, "../../../../../shared/schema/oms.schema.ts"),
  "utf-8",
);

describe("ops-health.service :: fulfillment alert severity", () => {
  it("preserves unrelated health evidence when the bounded writeback observer fails", async () => {
    const execute = vi.fn(async (_query: unknown) => ({ rows: [{ count: 0 }] }));
    const observe = vi.fn(() => {
      throw Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" });
    });
    const health = await getOmsOpsHealth(withWritebackObserver({ execute }, observe));
    expect(observe).toHaveBeenCalledOnce();
    expect(health.canonicalWriteback).not.toBeNull();
    expect(health.issues).toContainEqual(expect.objectContaining({
      code: "OMS_FLOW_CHECK_FAILED", count: 1,
      sample: [{ check: "SHOPIFY_SHIPMENT_FULFILLMENT_NOT_PUSHED", error: "canceling statement due to statement timeout" }],
    }));
    expect(health.issues).not.toContainEqual(expect.objectContaining({ code: "SHOPIFY_SHIPMENT_FULFILLMENT_NOT_PUSHED" }));
    expect(health.channelWriteback).toBeNull();
    expect(health.issues).toContainEqual(expect.objectContaining({ code: "CHANNEL_WRITEBACK_HEALTH_UNAVAILABLE", count: 1 }));
    expect(health.issues).not.toContainEqual(expect.objectContaining({ code: "CHANNEL_WRITEBACK_MASKED_SPLIT" }));
    expect(health.status).toBe("critical");
    expect(execute).toHaveBeenCalled();
  });

  it("shares one post-fan-out observation but retains the independent Shopify oldest-ten sample", async () => {
    let inFlight = 0;
    let reads = 0;
    const execute = vi.fn(async (_query: unknown) => {
      inFlight++;
      // Exercise actual route orchestration with asynchronous independent reads.
      await Promise.resolve();
      inFlight--;
      reads++;
      return { rows: [{ count: 0 }] };
    });
    const oldest = (provider: string, start: number, length: number) => Array.from({ length }, (_, i) => ({
      shipment_id: start + i, provider, state: "missing", shipped_at: "2026-12-20T12:00:00.000Z",
    }));
    const all = oldest("ebay", 1, 50);
    const shopify = oldest("shopify", 1001, 10);
    const observe = vi.fn((text: string, params: unknown[]) => {
      expect(inFlight).toBe(0);
      expect(reads).toBeGreaterThan(60);
      expect(text).toContain("shopify_sample AS");
      expect(text).toContain("WHERE provider = 'shopify' ORDER BY shipped_at ASC, shipment_id ASC LIMIT 10");
      expect(params).toContain(14);
      expect(params).toContain(50);
      return { rows: [{
        summary: [
          { provider: "ebay", shipped: 60, complete: 0, missing: 60 },
          { provider: "shopify", shipped: 21, complete: 5, missing: 16 },
        ],
        exceptions: all, shopify_exceptions: shopify,
      }] };
    });
    const observeCanonical = vi.fn(() => ({ rows: [{
      canonical_summary: { scopes: 0, complete: 0, unconfirmed: 0, retrying: 0, dead: 0, review: 0, missing: 0 },
      unresolved_identity_items: 0, canonical_exceptions: [],
    }] }));
    const health = await getOmsOpsHealth(withWritebackObserver({ execute }, observe, observeCanonical));
    expect(observe).toHaveBeenCalledOnce();
    expect(observeCanonical).toHaveBeenCalledOnce();
    expect(health.channelWriteback?.exceptions.map(row => row.shipment_id)).toEqual(all.map(row => row.shipment_id));
    expect(health.channelWriteback?.missing).toBe(76);
    expect(health.issues).toContainEqual(expect.objectContaining({
      code: "SHOPIFY_SHIPMENT_FULFILLMENT_NOT_PUSHED", count: 16,
      sample: shopify.map(row => ({ ...row, shipped_at: new Date(row.shipped_at) })),
    }));
  });

  it("treats an incomplete Shopify-specific shared sample as unavailable in both views", async () => {
    const execute = vi.fn(async (_query: unknown) => ({ rows: [{ count: 0 }] }));
    const observe = vi.fn(() => ({ rows: [{
      summary: [{ provider: "shopify", shipped: 1, complete: 0, missing: 1 }],
      exceptions: [{ provider: "shopify", shipment_id: 1 }], shopify_exceptions: [],
    }] }));
    const health = await getOmsOpsHealth(withWritebackObserver({ execute }, observe));
    expect(observe).toHaveBeenCalledOnce();
    expect(health.channelWriteback).toBeNull();
    expect(health.canonicalWriteback).not.toBeNull();
    expect(health.issues).toContainEqual(expect.objectContaining({ code: "CHANNEL_WRITEBACK_HEALTH_UNAVAILABLE" }));
    expect(health.issues).toContainEqual(expect.objectContaining({ code: "OMS_FLOW_CHECK_FAILED", sample: [
      { check: "SHOPIFY_SHIPMENT_FULFILLMENT_NOT_PUSHED", error: "Channel writeback health returned incomplete Shopify sample" },
    ] }));
  });

  it("distinguishes canonical package evidence and leaves an unavailable lane unknown", async () => {
    const execute = vi.fn(async (_query: unknown) => ({ rows: [{ count: 0 }] }));
    const failed = await getOmsOpsHealth(withWritebackObserver({execute}, undefined, () => {
      throw Object.assign(new Error("statement timeout"), {code:"57014"});
    }));
    expect(failed.channelWriteback).not.toBeNull();
    expect(failed.canonicalWriteback).toBeNull();
    expect(failed.issues).toContainEqual(expect.objectContaining({code:"CANONICAL_WRITEBACK_HEALTH_UNAVAILABLE",count:1}));
    const observed = await getOmsOpsHealth(withWritebackObserver({execute}, undefined, () => ({rows:[{
      canonical_summary:{scopes:12,complete:10,unconfirmed:2,retrying:1,dead:0,review:0,missing:1}, unresolved_identity_items: 3,
      canonical_exceptions:[{physical_shipment_id:"12",state:"missing"},{physical_shipment_id:"11",state:"retrying"}],
    }]})));
    expect(observed.issues).toContainEqual(expect.objectContaining({code:"CANONICAL_WRITEBACK_NEEDS_REVIEW",count:1,severity:"critical"}));
    expect(observed.issues).toContainEqual(expect.objectContaining({code:"CANONICAL_WRITEBACK_RETRYING",count:1,severity:"warning"}));
    expect(observed.issues).toContainEqual(expect.objectContaining({code:"CANONICAL_WRITEBACK_IDENTITY_UNRESOLVED",count:3,severity:"warning"}));
  });

  it("treats stuck ShipStation push and missing tracking confirmation as critical", () => {
    expect(OPS_HEALTH_SRC).toMatch(
      /code: "SHIPMENT_NOT_PUSHED_TO_SHIPSTATION"[\s\S]*severity: "critical"/,
    );
    expect(OPS_HEALTH_SRC).toMatch(
      /code: "SHIPPED_TRACKING_NOT_CONFIRMED_PUSHED"[\s\S]*severity: "critical"/,
    );
    expect(OPS_HEALTH_SRC).toMatch(
      /code: "WMS_PENDING_ITEM_WITHOUT_SHIPMENT"[\s\S]*severity: "critical"/,
    );
    expect(OPS_HEALTH_SRC).toMatch(
      /code: "CHANNEL_WRITEBACK_MASKED_SPLIT"[\s\S]*severity: "critical"/,
    );
  });

  it("only reports missing shipments and ShipStation pushes for shippable work", () => {
    expect(OPS_HEALTH_SRC).toMatch(/COALESCE\(oi\.requires_shipping, 1\) <> 0/);
    expect(OPS_HEALTH_SRC).toMatch(/COALESCE\(oi\.quantity, 0\) > COALESCE\(oi\.fulfilled_quantity, 0\)/);
    expect(OPS_HEALTH_SRC).toMatch(/JOIN wms\.order_items oi ON oi\.id = osi\.order_item_id/);
    expect(OPS_HEALTH_SRC).toContain('omsWarehouseCancellationSql("oo", { legacyFinancialStatuses: ["refunded"], includeShipped: true })');
  });

  it("treats voided-only ShipStation shipments as missing shipment work", () => {
    expect(OPS_HEALTH_SRC).toMatch(/WHERE os\.order_id = wo\.id\s+AND os\.status <> 'voided'/);
  });

  it("surfaces pending WMS items that are not attached to active shipments", () => {
    expect(OPS_HEALTH_SRC).toMatch(/WMS_PENDING_ITEM_WITHOUT_SHIPMENT/);
    expect(OPS_HEALTH_SRC).toMatch(/FROM wms\.order_items oi/);
    expect(OPS_HEALTH_SRC).toMatch(/os\.status NOT IN \('voided', 'cancelled'\)/);
  });

  it("surfaces on-hold shipments as explicit warehouse review warnings", () => {
    expect(OPS_HEALTH_SRC).toMatch(
      /code: "SHIPMENT_ON_HOLD"[\s\S]*severity: "warning"/,
    );
    expect(OPS_HEALTH_SRC).toMatch(/WHERE held = true/);
  });

  it("treats stale due retry rows as critical worker backlog", () => {
    expect(OPS_HEALTH_SRC).toMatch(
      /code: "WEBHOOK_RETRY_STALE_DUE"[\s\S]*severity: "critical"/,
    );
    expect(OPS_HEALTH_SRC).toMatch(/next_retry_at <= NOW\(\) - INTERVAL '15 minutes'/);
  });

  it("surfaces webhook retry worker heartbeat issues", () => {
    expect(OPS_HEALTH_SRC).toMatch(/code: "WEBHOOK_RETRY_WORKER_NOT_STARTED"/);
    expect(OPS_HEALTH_SRC).toMatch(/code: "WEBHOOK_RETRY_WORKER_STALE"/);
  });

  it("surfaces OMS scheduler heartbeat issues", () => {
    expect(OPS_HEALTH_SRC).toMatch(/code: "OMS_FLOW_RECONCILIATION_SCHEDULER_NOT_STARTED"/);
    expect(OPS_HEALTH_SRC).toMatch(/code: "OMS_FLOW_RECONCILIATION_SCHEDULER_STALE"/);
    expect(OPS_HEALTH_SRC).toMatch(/code: "OMS_OPS_ALERT_SCHEDULER_NOT_STARTED"/);
    expect(OPS_HEALTH_SRC).toMatch(/code: "OMS_OPS_ALERT_SCHEDULER_STALE"/);
  });

  it("surfaces eBay order poller heartbeat failures as critical", () => {
    expect(OPS_HEALTH_SRC).toMatch(/code: "EBAY_ORDER_POLL_NOT_STARTED"/);
    expect(OPS_HEALTH_SRC).toMatch(/code: "EBAY_ORDER_POLL_STALE"/);
    expect(OPS_HEALTH_SRC).toMatch(/code: "EBAY_ORDER_POLL_FAILED"/);
    expect(OPS_HEALTH_SRC).toContain("getEbayOrderPollHeartbeat");
  });

  it("surfaces Phase 7 OMS/WMS authority monitoring signals", () => {
    expect(OPS_HEALTH_SRC).toMatch(
      /code: "WMS_ITEM_WITHOUT_OMS_AUTHORITY"[\s\S]*severity: "critical"/,
    );
    expect(OPS_HEALTH_SRC).toMatch(
      /code: "OMS_LINE_AUTHORITY_OVER_MATERIALIZED"[\s\S]*severity: "critical"/,
    );
    expect(OPS_HEALTH_SRC).toMatch(
      /code: "WMS_RECONCILIATION_MANUAL_REVIEW"[\s\S]*severity: "warning"/,
    );
    expect(OMS_FLOW_RECONCILIATION_SRC).toContain("WMS_PARTITION_DUPLICATE_LINE_COVERAGE");
    expect(OMS_FLOW_RECONCILIATION_SRC).toContain("OMS_PROVIDER_FULFILLMENT_REFERENCE_DRIFT");
    expect(OPS_HEALTH_SRC).toContain("wms.reconciliation_exceptions");
    expect(OPS_HEALTH_SRC).toContain("GROUP BY rule");
    expect(OPS_HEALTH_SRC).toContain("authority_fulfillable_quantity");
    expect(OMS_FLOW_RECONCILIATION_SRC).toContain("fulfillment_partition_key");
    expect(OMS_FLOW_RECONCILIATION_SRC).toContain("provider_reference_drift");
    expect(OMS_FLOW_RECONCILIATION_SRC).toContain("provider_reference_rows");
    expect(OMS_FLOW_RECONCILIATION_SRC).toContain("normalized_fulfillment_provider");
    expect(OMS_SCHEMA_SRC).toContain("fulfillmentProvider");
    expect(OMS_SCHEMA_SRC).toContain("providerFulfillmentOrderId");
    expect(OMS_SCHEMA_SRC).toContain("providerFulfillmentOrderLineItemId");
  });

  it("surfaces duplicate active shipment identity monitoring signals", () => {
    expect(OPS_HEALTH_SRC).toMatch(
      /code: "SHIPSTATION_ORDER_ID_DUPLICATE"[\s\S]*severity: "critical"/,
    );
    expect(OPS_HEALTH_SRC).toMatch(
      /code: "SHIPSTATION_ORDER_KEY_DUPLICATE"[\s\S]*severity: "critical"/,
    );
    expect(OPS_HEALTH_SRC).toMatch(
      /code: "SHIPPING_ENGINE_ORDER_REF_DUPLICATE"[\s\S]*severity: "critical"/,
    );
    expect(OPS_HEALTH_SRC).toContain("s.shipstation_order_key");
    expect(OPS_HEALTH_SRC).toContain("s.engine_order_ref");
    expect(OPS_HEALTH_SRC).toContain("echelon_combined_child");
    expect(OPS_HEALTH_SRC).toContain("shipstation_combined_child");
  });
});

describe("ops-health.service :: issue mapping", () => {
  it("maps stale inbox and on-hold shipment query results to the correct issue codes", async () => {
    const previousDisableSchedulers = process.env.DISABLE_SCHEDULERS;
    process.env.DISABLE_SCHEDULERS = "true";
    const execute = vi.fn(async (query: any) => {
      const queryText = (query?.queryChunks ?? [])
        .flatMap((chunk: any) => chunk?.value ?? [])
        .join(" ");

      if (queryText.includes("FROM oms.webhook_inbox") && queryText.includes("status = 'processing'")) {
        if (queryText.includes("COUNT(*)")) return { rows: [{ count: 1 }] };
        return { rows: [{ id: 11, provider: "shopify", topic: "orders/paid", attempts: 1 }] };
      }

      if (
        queryText.includes("FROM oms.webhook_retry_queue") &&
        queryText.includes("next_retry_at <= NOW() - INTERVAL '15 minutes'")
      ) {
        if (queryText.includes("COUNT(*)")) return { rows: [{ count: 1 }] };
        return { rows: [{ id: 44, provider: "internal", topic: "oms_wms_sync", attempts: 2 }] };
      }

      if (queryText.includes("FROM wms.outbound_shipments") && queryText.includes("WHERE held = true")) {
        if (queryText.includes("COUNT(*)")) return { rows: [{ count: 1 }] };
        // A held shipment now keeps its real lifecycle status (the `on_hold`
        // shipment status was retired in Phase 1d); `held=true` is the signal.
        return { rows: [{ shipment_id: 22, order_id: 33, status: "shipped", held: true, on_hold_reason: "address review" }] };
      }

      return { rows: [{ count: 0 }] };
    });

    try {
      const health = await getOmsOpsHealth(withWritebackObserver({ execute }));

      const staleProcessing = health.issues.find((issue) => issue.code === "WEBHOOK_INBOX_STALE_PROCESSING");
      const staleDueRetry = health.issues.find((issue) => issue.code === "WEBHOOK_RETRY_STALE_DUE");
      const onHold = health.issues.find((issue) => issue.code === "SHIPMENT_ON_HOLD");

      expect(staleProcessing?.sample).toEqual([
        expect.objectContaining({ id: 11, topic: "orders/paid" }),
      ]);
      expect(staleDueRetry?.sample).toEqual([
        expect.objectContaining({ id: 44, topic: "oms_wms_sync" }),
      ]);
      expect(onHold?.sample).toEqual([
        expect.objectContaining({ shipment_id: 22, held: true }),
      ]);
      expect(health.workers.webhookRetry).toHaveProperty("startedAt");
      expect(health.workers.omsFlowReconciliation).toHaveProperty("startedAt");
      expect(health.workers.omsOpsAlert).toHaveProperty("startedAt");
      expect(health.workers.ebayOrderPoll).toHaveProperty("startedAt");
    } finally {
      if (previousDisableSchedulers === undefined) {
        delete process.env.DISABLE_SCHEDULERS;
      } else {
        process.env.DISABLE_SCHEDULERS = previousDisableSchedulers;
      }
    }
  });

  it("maps authority health query results to Phase 7 issue buckets", async () => {
    const previousDisableSchedulers = process.env.DISABLE_SCHEDULERS;
    process.env.DISABLE_SCHEDULERS = "true";
    const execute = vi.fn(async (query: any) => {
      const queryText = (query?.queryChunks ?? [])
        .flatMap((chunk: any) => chunk?.value ?? [])
        .join(" ");

      if (
        queryText.includes("LEFT JOIN oms.oms_order_lines ol ON ol.id = oi.oms_order_line_id") &&
        queryText.includes("authority_gap")
      ) {
        return { rows: [{ wms_order_item_id: 101, authority_gap: "missing_oms_order_line_id" }] };
      }
      if (
        queryText.includes("LEFT JOIN oms.oms_order_lines ol ON ol.id = oi.oms_order_line_id") &&
        queryText.includes("COUNT(*)")
      ) {
        return { rows: [{ count: 1 }] };
      }

      if (queryText.includes("WITH active_materialized") && queryText.includes("over_materialized_quantity")) {
        return { rows: [{ oms_order_line_id: 202, over_materialized_quantity: 1 }] };
      }
      if (
        queryText.includes("WITH active_materialized") &&
        queryText.includes("authority_fulfillable_quantity") &&
        queryText.includes("COUNT(*)")
      ) {
        return { rows: [{ count: 1 }] };
      }

      if (queryText.includes("FROM wms.reconciliation_exceptions") && queryText.includes("GROUP BY rule")) {
        return { rows: [{ rule: "picked_quantity_exceeds_oms_authority", count: 2 }] };
      }
      if (queryText.includes("FROM wms.reconciliation_exceptions") && queryText.includes("COUNT(*)")) {
        return { rows: [{ count: 2 }] };
      }

      if (queryText.includes("duplicate_line_coverage") && queryText.includes("fulfillment_partition_keys")) {
        return {
          rows: [{
            oms_order_line_id: 303,
            wms_order_count: 2,
            fulfillment_partition_keys: ["default", "west"],
          }],
        };
      }
      if (queryText.includes("duplicate_line_coverage") && queryText.includes("COUNT(*)")) {
        return { rows: [{ count: 1 }] };
      }

      if (queryText.includes("provider_reference_drift") && queryText.includes("drift_reason")) {
        return {
          rows: [{
            oms_order_line_id: 404,
            fulfillment_provider: null,
            normalized_fulfillment_provider: null,
            shopify_fulfillment_order_id: "gid://shopify/FulfillmentOrder/1",
            provider_fulfillment_order_id: null,
            drift_reason: "provider_context_missing_or_mismatched",
          }],
        };
      }
      if (queryText.includes("provider_reference_drift") && queryText.includes("COUNT(*)")) {
        return { rows: [{ count: 1 }] };
      }

      return { rows: [{ count: 0 }] };
    });

    try {
      const health = await getOmsOpsHealth(withWritebackObserver({ execute }));

      expect(
        health.issues.find((issue) => issue.code === "WMS_ITEM_WITHOUT_OMS_AUTHORITY")?.sample,
      ).toEqual([expect.objectContaining({ authority_gap: "missing_oms_order_line_id" })]);
      expect(
        health.issues.find((issue) => issue.code === "OMS_LINE_AUTHORITY_OVER_MATERIALIZED")?.sample,
      ).toEqual([expect.objectContaining({ over_materialized_quantity: 1 })]);
      expect(
        health.issues.find((issue) => issue.code === "WMS_RECONCILIATION_MANUAL_REVIEW")?.sample,
      ).toEqual([expect.objectContaining({ rule: "picked_quantity_exceeds_oms_authority" })]);
      expect(
        health.issues.find((issue) => issue.code === "WMS_PARTITION_DUPLICATE_LINE_COVERAGE")?.sample,
      ).toEqual([expect.objectContaining({ fulfillment_partition_keys: ["default", "west"] })]);
      expect(
        health.issues.find((issue) => issue.code === "OMS_PROVIDER_FULFILLMENT_REFERENCE_DRIFT")?.sample,
      ).toEqual([expect.objectContaining({ drift_reason: "provider_context_missing_or_mismatched" })]);
    } finally {
      if (previousDisableSchedulers === undefined) {
        delete process.env.DISABLE_SCHEDULERS;
      } else {
        process.env.DISABLE_SCHEDULERS = previousDisableSchedulers;
      }
    }
  });

  it("maps duplicate shipment identity query results to health issues", async () => {
    const previousDisableSchedulers = process.env.DISABLE_SCHEDULERS;
    process.env.DISABLE_SCHEDULERS = "true";
    const execute = vi.fn(async (query: any) => {
      const queryText = (query?.queryChunks ?? [])
        .flatMap((chunk: any) => chunk?.value ?? [])
        .join(" ");

      if (queryText.includes("s.shipstation_order_key") && queryText.includes("shipment_count")) {
        return {
          rows: [{
            shipstation_order_key: "ss-key-1",
            shipment_count: 2,
            shipment_ids: [11, 12],
          }],
        };
      }
      if (queryText.includes("s.shipstation_order_key") && queryText.includes("duplicate_identity")) {
        return { rows: [{ count: 1 }] };
      }

      return { rows: [{ count: 0 }] };
    });

    try {
      const health = await getOmsOpsHealth(withWritebackObserver({ execute }));

      expect(
        health.issues.find((issue) => issue.code === "SHIPSTATION_ORDER_KEY_DUPLICATE")?.sample,
      ).toEqual([
        expect.objectContaining({
          shipstation_order_key: "ss-key-1",
          shipment_count: 2,
        }),
      ]);
    } finally {
      if (previousDisableSchedulers === undefined) {
        delete process.env.DISABLE_SCHEDULERS;
      } else {
        process.env.DISABLE_SCHEDULERS = previousDisableSchedulers;
      }
    }
  });
});

describe("ops-health.service :: dropship tracking not sent", () => {
  const dialect = new PgDialect();
  const render = (query: any) => {
    const { sql: text, params } = dialect.sqlToQuery(query);
    return JSON.stringify({ text, params });
  };
  const opsWindow = sql`NOW() - INTERVAL '14 days'`;
  const countQuery = render(dropshipTrackingNotSentCountSql(opsWindow));
  const sampleQuery = render(dropshipTrackingNotSentSampleSql(opsWindow, 10));
  const sampleRow = {
    shipment_id: 18582,
    oms_order_id: 1013417,
    order_number: "11-11111-11111",
    wms_order_number: "22039",
    command_status: "retry",
    command_attempts: 3,
  };

  async function healthWith(notSentCount: number) {
    const previousDisableSchedulers = process.env.DISABLE_SCHEDULERS;
    process.env.DISABLE_SCHEDULERS = "true";
    const execute = vi.fn(async (query: any) => {
      const rendered = render(query);
      if (rendered === countQuery) return { rows: [{ count: notSentCount }] };
      if (rendered === sampleQuery) return { rows: notSentCount > 0 ? [sampleRow] : [] };
      return { rows: [{ count: 0 }] };
    });
    try {
      return { health: await getOmsOpsHealth(withWritebackObserver({ execute })), execute };
    } finally {
      if (previousDisableSchedulers === undefined) {
        delete process.env.DISABLE_SCHEDULERS;
      } else {
        process.env.DISABLE_SCHEDULERS = previousDisableSchedulers;
      }
    }
  }

  it("reports shipped dropship packages missing vendor-store tracking as critical, with where each stands", async () => {
    const { health, execute } = await healthWith(2);

    const renderedQueries = execute.mock.calls.map(([query]) => render(query));
    expect(renderedQueries).toContain(countQuery);
    expect(renderedQueries).toContain(sampleQuery);
    expect(health.issues.find((issue) => issue.code === "DROPSHIP_TRACKING_NOT_SENT")).toEqual({
      code: "DROPSHIP_TRACKING_NOT_SENT",
      severity: "critical",
      count: 2,
      message: "Shipped dropship packages have no tracking in the vendor's store.",
      sample: [sampleRow],
    });
  });

  it("raises nothing when every shipped dropship package reached the vendor's store", async () => {
    const { health } = await healthWith(0);

    expect(health.issues.some((issue) => issue.code === "DROPSHIP_TRACKING_NOT_SENT")).toBe(false);
  });
});
