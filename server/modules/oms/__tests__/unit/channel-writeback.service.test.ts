import { describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import {
  dropshipTrackingNotSentCountSql,
  dropshipTrackingNotSentSampleSql,
  findChannelWritebackCandidates,
  findDropshipWritebackCandidates,
  getChannelWritebackHealth,
  getBoundedChannelWritebackHealth,
  getBoundedShopifyFlowWritebackHealth,
} from "../../application/channel-writeback.service";

import { spyLoggerJson } from "../../../../__tests__/helpers/logger-spy";

const dialect = new PgDialect();

function queryText(query: any): string {
  return (query?.queryChunks ?? [])
    .flatMap((chunk: any) => chunk?.value ?? [])
    .join(" ");
}

describe("channel-writeback.service", () => {
  it("reports writeback per physical shipment and exposes masked split shipments", async () => {
    const execute = vi
      .fn()
      .mockResolvedValueOnce({
        rows: [{ summary: [
          {
            provider: "shopify",
            shipped: 3,
            complete: 1,
            missing: 2,
            masked: 1,
            partial_orders: 1,
            retrying: 1,
            dead: 0,
          },
          {
            provider: "ebay",
            shipped: 1,
            complete: 1,
            missing: 0,
            masked: 0,
            partial_orders: 0,
            retrying: 0,
            dead: 0,
          },
        ], exceptions: [
          {
            shipment_id: 42,
            wms_order_id: 100,
            oms_order_id: 200,
            order_number: "#split",
            provider: "shopify",
            oms_status: "partially_shipped",
            shipped_at: "2026-07-10T12:00:00.000Z",
            tracking_number: "1ZTEST",
            carrier: "UPS",
            shopify_fulfillment_id: null,
            has_per_shipment_success: false,
            has_order_level_success: true,
            pending_retry: true,
            dead_retry: false,
            state: "retrying",
          },
        ] }],
      });

    const health = await getChannelWritebackHealth({ execute }, { windowDays: 14, sampleLimit: 10 });

    expect(health.shipped).toBe(4);
    expect(health.complete).toBe(2);
    expect(health.missing).toBe(2);
    expect(health.masked).toBe(1);
    expect(health.partialOrders).toBe(1);
    expect(health.retrying).toBe(1);
    expect(health.byProvider).toEqual([
      expect.objectContaining({ provider: "shopify", missing: 2, masked: 1 }),
      expect.objectContaining({ provider: "ebay", complete: 1 }),
    ]);
    expect(health.exceptions).toEqual([expect.objectContaining({ shipment_id: 42, state: "retrying" })]);

    expect(execute).toHaveBeenCalledTimes(1);
    expect(dialect.sqlToQuery(execute.mock.calls[0]![0]).sql).toContain("shipped_channel_shipments AS MATERIALIZED");
  });

  it("logs safe caller and separate transaction and observer wall clocks on timeout", async () => {
    const warn = spyLoggerJson("warn");
    try {
      const timeout = Object.assign(new Error("synthetic SQL details must not appear"), { code: "57014" });
      const execute = vi.fn(async (query: unknown) => {
        if (dialect.sqlToQuery(query as any).sql.includes("jsonb_agg(summary ORDER BY provider)")) throw timeout;
        return { rows: [] };
      });
      const scoped = { transaction: async (fn: (tx: {execute: typeof execute}) => Promise<unknown>) => fn({ execute }) };
      await expect(getBoundedShopifyFlowWritebackHealth(scoped)).rejects.toBe(timeout);
      const observed = warn.mock.calls.map(([line]) => JSON.parse(String(line))).find(row => row.action === "oms.channel_writeback_query");
      expect(observed).toMatchObject({
        operation: "health", scope: "all", projection_scope: "shopify", caller: "flow_reconciliation", window_days: 14, sample_limit: 10,
        outcome: "unavailable", error_code: "statement_timeout", transaction_ready_ms: expect.any(Number),
        observer_read_ms: expect.any(Number), elapsed_ms: expect.any(Number),
      });
      expect(JSON.stringify(observed)).not.toContain(timeout.message);
      warn.mockClear();
      await expect(getBoundedChannelWritebackHealth({ transaction: async () => { throw new Error("synthetic connection error"); } }))
        .rejects.toThrow("synthetic connection error");
      const beforeReady = warn.mock.calls.map(([line]) => JSON.parse(String(line))).find(row => row.action === "oms.channel_writeback_query");
      expect(beforeReady).toMatchObject({ error_code: "read_failed", transaction_ready_ms: null, observer_read_ms: null });
    } finally {
      warn.mockRestore();
    }
  });

  it("rejects incomplete or non-Shopify standalone projection evidence", async () => {
    const dispatcher = (payload: unknown) => ({
      transaction: async (fn: (tx: any) => Promise<unknown>) => fn({
        execute: async (query: unknown) => dialect.sqlToQuery(query as any).sql.includes("jsonb_agg(summary ORDER BY provider)")
          ? { rows: [payload] } : { rows: [] },
      }),
    });
    await expect(getBoundedShopifyFlowWritebackHealth(dispatcher({
      summary: [{ provider: "shopify", missing: 1 }], exceptions: [],
    }))).rejects.toThrow("incomplete Shopify projection");
    await expect(getBoundedShopifyFlowWritebackHealth(dispatcher({
      summary: [{ provider: "ebay", missing: 1 }], exceptions: [{ provider: "ebay", shipment_id: 1 }],
    }))).rejects.toThrow("incomplete Shopify projection");
    await expect(getBoundedShopifyFlowWritebackHealth(dispatcher({
      summary: [{ provider: "shopify" }], exceptions: [],
    }))).rejects.toThrow("incomplete Shopify projection");
    await expect(getBoundedShopifyFlowWritebackHealth(dispatcher({
      summary: [], exceptions: [],
    }))).resolves.toEqual({ count: 0, sample: [] });
  });

  it("returns only missing physical shipment candidates", async () => {
    const execute = vi.fn(async (query: any) => {
      expect(queryText(query)).toContain("FROM shipped_channel_shipments");
      return {
        rows: [
          {
            shipment_id: 77,
            provider: "shopify",
            pending_retry: false,
            dead_retry: false,
            has_per_shipment_success: false,
          },
        ],
      };
    });

    const candidates = await findChannelWritebackCandidates({ execute }, {
      minAgeMinutes: 60,
      maxAgeDays: 7,
      limit: 25,
      excludeRetryStates: true,
    });

    expect(candidates).toEqual([expect.objectContaining({ shipment_id: 77, provider: "shopify" })]);
    expect(JSON.stringify(execute.mock.calls[0]?.[0])).toContain("pending_retry = false");
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("joins WMS orders through a typed OMS id so the OMS primary key stays indexable", async () => {
    const execute = vi.fn(async (_query?: unknown) => ({ rows: [{ summary: [], exceptions: [] }] }));

    await getChannelWritebackHealth({ execute }, { windowDays: 30, sampleLimit: 25 });

    const text = JSON.stringify(execute.mock.calls[0]?.[0]);
    expect(text).toContain("wo.oms_fulfillment_order_id");
    expect(text).toContain("::bigint");
    expect(text).not.toContain("oo.id::text");
    expect(text).toContain("LENGTH");
  });

  it("supports unbounded historical convergence and recognizes reconciled Shopify evidence", async () => {
    const execute = vi.fn(async (_query?: unknown) => ({ rows: [] }));

    await findChannelWritebackCandidates({ execute }, {
      minAgeMinutes: 60,
      maxAgeDays: null,
      limit: 500,
      excludeRetryStates: false,
    });

    const text = dialect.sqlToQuery(execute.mock.calls[0]?.[0] as any).sql;
    expect(text).toContain("shopify_fulfillment_reconciled");
    expect(text).toContain("coverageVersion");
    expect(text).toContain("writebackComplete");
    expect(text).toContain("packageSignature");
    expect(text).toContain("package_signatures");
    expect(text).toContain("oms.channel_fulfillment_push_items");
    expect(text).toContain("push.push_status IN ('success', 'ignored')");
    expect(text).toContain("oms.channel_fulfillment_receipt_items");
    expect(text).toContain("receipt.processing_status IN ('processed', 'ignored')");
    expect(text).toContain("wms.effective_physical_shipment_items");
    expect(text).toContain("physical_item.label_replacement_source_item_id");
    expect(text).toContain("physical_lineage AS MATERIALIZED");
    expect(text).toContain("allocation_source.source_wms_shipment_item_id");
    expect(text).toContain("SUM(quantity)::int");
    expect(text).toContain("MAX(push_item.quantity_pushed)");
    expect(text).toContain("coverage_label.label_status IN ('voided', 'superseded')");
    expect(text).toContain("oms.shopify_label_void_work coverage_void");
    expect(text).toContain("JOIN eligible_items");
    expect(text).not.toMatch(
      /c\.provider = 'shopify'[^)]*shopify_fulfillment_id[^)]*IS NOT NULL/,
    );
    expect(text).not.toContain("make_interval(days");
    expect(text).not.toContain("pending_retry = false");
  });
});

describe("findDropshipWritebackCandidates", () => {
  it("finds shipped dropship packages with tracking and no dropship command", async () => {
    const execute = vi.fn(async (_query?: unknown) => ({
      rows: [{
        shipment_id: "5501",
        wms_order_id: "3301",
        oms_order_id: "1013417",
        order_number: "22039",
        shipped_at: "2026-10-02T18:30:00.000Z",
      }],
    }));

    const candidates = await findDropshipWritebackCandidates({ execute }, {
      minAgeMinutes: 60,
      maxAgeDays: 30,
      limit: 100,
    });

    expect(candidates).toEqual([{
      shipment_id: 5501,
      wms_order_id: 3301,
      oms_order_id: 1013417,
      order_number: "22039",
      shipped_at: "2026-10-02T18:30:00.000Z",
    }]);
    const { sql: text, params } = dialect.sqlToQuery(execute.mock.calls[0]![0] as any);
    expect(text).toContain("os.status = 'shipped'");
    expect(text).toContain("NULLIF(BTRIM(os.tracking_number), '') IS NOT NULL");
    expect(text).toContain("NULLIF(BTRIM(os.carrier), '') IS NOT NULL");
    expect(text).toContain("LOWER(BTRIM(c.provider)) = $");
    expect(text).toContain("osi.shipment_item_purpose = 'customer_fulfillment'");
    expect(text).toContain("COALESCE(oi.status, 'pending') <> 'cancelled'");
    expect(text).toContain("LOWER(BTRIM(ol.fulfillment_provider)) = $");
    // Any dropship command for the package, whatever its status, takes it off the list.
    expect(text).toContain("FROM oms.channel_fulfillment_pushes push");
    expect(text).toContain("push.metadata->'legacyWmsShipmentIds' @> jsonb_build_array(os.id)");
    expect(text).not.toContain("push_status");
    expect(text).toContain("ORDER BY os.shipped_at ASC, os.id ASC");
    expect(params).toEqual(["manual", "dropship", 60, 30, "dropship", 100]);
  });

  it("bounds its inputs and drops malformed rows", async () => {
    const execute = vi.fn(async (_query?: unknown) => ({
      rows: [
        { shipment_id: null, wms_order_id: 1, oms_order_id: 2 },
        { shipment_id: "0", wms_order_id: 1, oms_order_id: 2 },
        { shipment_id: "12", wms_order_id: "13", oms_order_id: "14" },
      ],
    }));

    const candidates = await findDropshipWritebackCandidates({ execute }, {
      minAgeMinutes: -5,
      maxAgeDays: 9_999,
      limit: 0,
    });

    expect(candidates).toEqual([{
      shipment_id: 12,
      wms_order_id: 13,
      oms_order_id: 14,
      order_number: null,
      shipped_at: null,
    }]);
    const { params } = dialect.sqlToQuery(execute.mock.calls[0]![0] as any);
    // Defaults for invalid bounds; the window is capped at a year.
    expect(params).toEqual(["manual", "dropship", 60, 365, "dropship", 50]);
  });
});

describe("dropship tracking-not-sent check", () => {
  it("counts shipped dropship packages over an hour old with no finished dropship command", () => {
    const { sql: text, params } = dialect.sqlToQuery(
      dropshipTrackingNotSentCountSql(sql`NOW() - INTERVAL '14 days'`) as any,
    );

    expect(text).toContain("SELECT COUNT(*)::int AS count");
    expect(text).toContain("LOWER(BTRIM(c.provider)) = $");
    expect(text).toContain("oo.status IN ('shipped', 'partially_shipped')");
    expect(text).toContain("os.shipped_at < NOW() - INTERVAL '1 hour'");
    expect(text).toContain("os.shipped_at > NOW() - INTERVAL '14 days'");
    expect(text).toContain("AND NOT");
    expect(text).toContain("push.push_status IN ('success', 'ignored')");
    expect(params).toEqual(["manual", "dropship", "dropship"]);
  });

  it("shows each package's latest command status and last error", () => {
    const { sql: text, params } = dialect.sqlToQuery(
      dropshipTrackingNotSentSampleSql(sql`NOW() - INTERVAL '14 days'`, 10) as any,
    );

    expect(text).toContain("COALESCE(latest_command.push_status, 'none') AS command_status");
    expect(text).toContain("LEFT(latest_command.last_error, 300) AS last_error");
    expect(text).toContain("ORDER BY push.id DESC");
    expect(text).toContain("ORDER BY os.shipped_at ASC, os.id ASC");
    expect(params).toEqual(["dropship", "manual", "dropship", "dropship", 10]);
  });

  it("bounds the sample size", () => {
    const { params } = dialect.sqlToQuery(
      dropshipTrackingNotSentSampleSql(sql`NOW()`, 100_000) as any,
    );
    expect(params[params.length - 1]).toBe(500);
  });
});
