import { withWritebackObserver } from "../fixtures/writeback-observer-db";
import { describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import { logger } from "../../../../platform/observability/logger";
import {
  recoverStaleChannelFulfillmentReceipts,
  resolveRecoveredShopifyWritebackDebt,
  runDropshipWritebackCatchUp,
  runFulfillmentSweep,
  runShipStationProviderLabelRecoverySweep,
} from "../../application/fulfillment-sweeper.scheduler";

function queryText(query: any): string {
  return (query?.queryChunks ?? [])
    .flatMap((chunk: any) => chunk?.value ?? [])
    .join(" ");
}

const dialect = new PgDialect();

/** The full statement text, including SQL fragments nested in the query. */
function renderedText(query: any): string {
  return dialect.sqlToQuery(query).sql;
}

/** Simulate the page envelope while retaining existing candidate SQL mocks.
 * Cursor advancement is asserted against actual PostgreSQL in integration. */
function withSweeperObserver<T extends { execute: (...args:any[])=>any }>(db:T) {
  return withWritebackObserver({
    ...db,
    execute: async (query:any) => {
      const text=renderedText(query);
      if (text.includes("INSERT INTO oms.channel_writeback_scan_checkpoint") || text.includes("UPDATE oms.channel_writeback_scan_checkpoint")) {
        return {rows:[{provider:"shopify"}]};
      }
      const result = await db.execute(query);
      if (text.includes("page_candidates AS")) {
        return {rows:[{scanned:result.rows.length,last_id:null,candidates:result.rows}]};
      }
      return result;
    },
  });
}

function canonicalHandoffResult(options: { retryScheduled?: number } = {}) {
  const retryScheduled = options.retryScheduled ?? 0;
  return {
    materialized: {
      physicalShipmentId: 90001,
      shippingEngineOrderId: 80001,
      channelCommands: [{ id: 70001, pushStatus: "pending" }],
      customerFulfillmentItemCount: 1,
      nonCustomerItemCount: 0,
    },
    dispatch: {
      claimed: 1,
      succeeded: retryScheduled === 0 ? 1 : 0,
      ignored: 0,
      retryScheduled,
      reviewRequired: 0,
      deadLettered: 0,
    },
  };
}

function canonicalAuthority(ensureLegacyShipment: any) {
  return {
    ensureLegacyShipment,
    recordPhysicalPackage: vi.fn(),
    projectPhysicalPackage: vi.fn(),
    runDueBatch: vi.fn(),
  };
}

describe("fulfillment-sweeper.scheduler", () => {
  it("replays stale Shopify and eBay receipts through the original ingress service", async () => {
    const process = vi.fn(async (input: any) => ({
      receiptId: input.sourceProvider === "shopify" ? 501 : 502,
      processingStatus: input.sourceProvider === "shopify" ? "ignored" : "review",
      physicalShipmentId: 90001,
      sourceEcho: input.sourceProvider === "shopify",
      replayed: false,
      inventoryFailures: 0,
      cancellationFailures: 0,
      partialOverlapShipmentIds: [],
    }));
    const execute = vi.fn(async (_query?: unknown) => ({
      rows: [
        {
          id: 501,
          source_provider: "shopify",
          source_channel_id: 36,
          source_order_id: "12148212400287",
          source_event_id: "webhook_inbox:70825:fulfillment:6312306376863",
          source_inbox_id: 70825,
          event_kind: "reconciled",
          source: "shopify_orders_fulfilled",
          raw_payload: {
            id: "6312306376863",
            order_id: "12148212400287",
            status: "success",
            tracking_number: "1ZE365H56830499454",
            line_items: [{ id: "311001", quantity: 1 }],
          },
          correlation_id: "webhook_inbox:70825",
          causation_id: "webhook_inbox:70825",
        },
        {
          id: 502,
          source_provider: "ebay",
          source_channel_id: 40,
          source_order_id: "07-14878-86923",
          source_event_id: "ebay_reconciler:9400150206217777402897",
          source_inbox_id: null,
          event_kind: "reconciled",
          source: "ebay_fulfillment_reconciler",
          raw_payload: {
            fulfillmentId: "9400150206217777402897",
            shipmentTrackingNumber: "9400150206217777402897",
            lineItems: [{ lineItemId: "1001", quantity: 1 }],
          },
          correlation_id: "ebay_order:07-14878-86923",
          causation_id: "ebay_reconciler:9400150206217777402897",
        },
      ],
    }));

    const result = await recoverStaleChannelFulfillmentReceipts(
      { execute },
      { process } as any,
      { limit: 25, minAgeMinutes: 10, maxAttempts: 8 },
    );

    expect(result).toEqual({
      candidates: 2,
      recovered: 1,
      reviewRequired: 1,
      failed: 0,
    });
    expect(process).toHaveBeenCalledTimes(2);
    expect(process.mock.calls[0][0]).toMatchObject({
      sourceProvider: "shopify",
      sourceChannelId: 36,
      sourceOrderId: "12148212400287",
      sourceFulfillmentId: "6312306376863",
      sourceEventId: "webhook_inbox:70825:fulfillment:6312306376863",
      eventKind: "reconciled",
      source: "shopify_orders_fulfilled",
    });
    expect(process.mock.calls[1][0]).toMatchObject({
      sourceProvider: "ebay",
      sourceChannelId: 40,
      sourceOrderId: "07-14878-86923",
      sourceFulfillmentId: "9400150206217777402897",
      sourceEventId: "ebay_reconciler:9400150206217777402897",
      eventKind: "reconciled",
      source: "ebay_fulfillment_reconciler",
    });
    const query = queryText(execute.mock.calls[0][0]);
    expect(query).toContain("processing_status = 'pending'");
    expect(query).toContain("processing_status = 'processing'");
    expect(query).toContain("lease_expires_at <= NOW()");
    expect(query).toContain("retry_failure_count <");
    expect(query).toContain("next_retry_at IS NOT NULL");
    expect(query).toContain("next_retry_at <= NOW()");
    expect(query).toContain("next_retry_at IS NULL");
    expect(query).not.toContain("attempt_count <");
  });

  it("isolates a malformed stale receipt and continues recovering later candidates", async () => {
    const process = vi.fn(async (_input?: any) => ({
      receiptId: 602,
      processingStatus: "processed",
      physicalShipmentId: 90002,
      sourceEcho: false,
      replayed: false,
      inventoryFailures: 0,
      cancellationFailures: 0,
      partialOverlapShipmentIds: [],
    }));
    const execute = vi.fn(async () => ({
      rows: [
        {
          id: 601,
          source_provider: "shopify",
          source_order_id: "100",
          event_kind: "reconciled",
          source: "shopify_fulfillment_reconciler",
          raw_payload: { status: "success" },
        },
        {
          id: 602,
          source_provider: "ebay",
          source_order_id: "07-14878-86923",
          event_kind: "reconciled",
          source: "ebay_fulfillment_reconciler",
          raw_payload: {
            fulfillmentId: "200",
            lineItems: [{ lineItemId: "300", quantity: 1 }],
          },
        },
      ],
    }));

    const result = await recoverStaleChannelFulfillmentReceipts(
      { execute },
      { process } as any,
    );

    expect(result).toEqual({
      candidates: 2,
      recovered: 1,
      reviewRequired: 0,
      failed: 1,
    });
    expect(process).toHaveBeenCalledTimes(1);
    expect(process.mock.calls[0][0]).toMatchObject({
      sourceProvider: "ebay",
      sourceFulfillmentId: "200",
    });
  });

  it("runs bounded physical-package recovery before the ordinary writeback scan", async () => {
    const recover = vi.fn(async () => ({
      candidates: 1,
      matchedPackages: 1,
      labelsObserved: 1,
      labelsInserted: 1,
      labelLinksInserted: 1,
      trackingSnapshotsHydrated: 1,
      dispatchCommandsCreated: 1,
      trackingWarnings: 0,
      noMatch: 0,
      errors: 0,
    }));
    const db = {
      execute: vi.fn(async () => ({ rows: [] })),
    };
    const authority = canonicalAuthority(vi.fn());

    await runFulfillmentSweep(withSweeperObserver(db), authority as any, { recover } as any);

    expect(recover).toHaveBeenCalledWith({
      mode: "execute",
      limit: 10,
      minAgeMinutes: 15,
      maxAgeDays: 30,
    });
  });

  it("uses the same bounded provider-label recovery policy for recurring runs", async () => {
    const recover = vi.fn(async () => ({
      candidates: 1,
      matchedPackages: 1,
      labelsObserved: 1,
      labelsInserted: 0,
      labelLinksInserted: 0,
      trackingSnapshotsHydrated: 1,
      dispatchCommandsCreated: 0,
      trackingWarnings: 0,
      noMatch: 0,
      errors: 0,
    }));

    await runShipStationProviderLabelRecoverySweep({ recover } as any);

    expect(recover).toHaveBeenCalledOnce();
    expect(recover).toHaveBeenCalledWith({
      mode: "execute",
      limit: 10,
      minAgeMinutes: 15,
      maxAgeDays: 30,
    });
  });

  it("reserves sweep capacity for recent failures and historical convergence", async () => {
    const ensureLegacyShipment = vi.fn(async () => canonicalHandoffResult());
    let candidateQueryCount = 0;
    const execute = vi.fn(async (query: any) => {
      const text = queryText(query);
      if (!text.includes("FROM shipped_channel_shipments")) {
        return { rows: [] };
      }
      candidateQueryCount += 1;
      if (candidateQueryCount === 2) expect(ensureLegacyShipment).toHaveBeenCalledTimes(1);
      if (candidateQueryCount === 1) {
        return {
          rows: [{
            shipment_id: 101,
            order_number: "#recent",
            oms_order_id: 201,
            provider: "shopify",
            pending_retry: false,
            dead_retry: false,
          }],
        };
      }
      if (candidateQueryCount !== 3) return { rows: [] };
      return {
        rows: [{
          shipment_id: 202,
          order_number: "#historical",
          oms_order_id: 302,
          provider: "shopify",
          pending_retry: false,
          dead_retry: false,
        }],
      };
    });
    const db = { execute };
    const authority = canonicalAuthority(ensureLegacyShipment);

    await runFulfillmentSweep(withSweeperObserver(db), authority as any);

    expect(ensureLegacyShipment).toHaveBeenCalledTimes(2);
    expect(ensureLegacyShipment).toHaveBeenNthCalledWith(1, 101, {
      executeImmediately: true,
      source: "fulfillment_sweeper",
    });
    expect(ensureLegacyShipment).toHaveBeenNthCalledWith(2, 202, {
      executeImmediately: true,
      source: "fulfillment_sweeper",
    });
    const candidateQueries = execute.mock.calls
      .filter(([query]) => queryText(query).includes("FROM shipped_channel_shipments"))
      .map(([query]) => JSON.stringify(query));
    expect(candidateQueries).toHaveLength(4);
    expect(candidateQueries[0]).toContain("make_interval(days");
    expect(candidateQueries[2]).toContain("make_interval(days");
    expect(candidateQueries[2]).toContain("AND os.shipped_at <=");
  });

  it("hands off recent candidates even when the bounded historical scan fails, without claiming convergence", async () => {
    const ensureLegacyShipment = vi.fn(async () => canonicalHandoffResult());
    let scan = 0;
    const execute = vi.fn(async (query: any) => {
      if (!queryText(query).includes("FROM shipped_channel_shipments")) return { rows: [] };
      if (++scan === 3) throw Object.assign(new Error("statement timeout"), { code: "57014" });
      return { rows: [{ shipment_id: 101, provider: "ebay", pending_retry: false, dead_retry: false }] };
    });
    await expect(runFulfillmentSweep(withSweeperObserver({ execute }), canonicalAuthority(ensureLegacyShipment) as any))
      .rejects.toThrow("Channel writeback candidate scan unavailable: historical:shopify");
    expect(ensureLegacyShipment).toHaveBeenCalledWith(101, { executeImmediately: true, source: "fulfillment_sweeper" });
  });

  it("propagates an unexpected outer sweep failure instead of stamping completion", async () => {
    const ensureLegacyShipment = vi.fn();
    const execute = vi.fn(async (query: any) =>
      queryText(query).includes("FROM shipped_channel_shipments") ? { rows: [null] } : { rows: [] });
    await expect(runFulfillmentSweep(withSweeperObserver({ execute }), canonicalAuthority(ensureLegacyShipment) as any))
      .rejects.toBeInstanceOf(TypeError);
    expect(ensureLegacyShipment).not.toHaveBeenCalled();
  });

  it("repushes a missing split shipment directly, including partially shipped orders", async () => {
    const ensureLegacyShipment = vi.fn(async () => canonicalHandoffResult());
    const checkStatus = vi.fn();
    const db = {
      execute: vi.fn(async (query: any) => {
        const text = queryText(query);
        if (text.includes("FROM shipped_channel_shipments")) {
          return {
            rows: [{
              shipment_id: 42,
              order_number: "#split",
              oms_order_id: 200,
              provider: "shopify",
              pending_retry: false,
              dead_retry: false,
            }],
          };
        }
        return { rows: [] };
      }),
    };
    const authority = canonicalAuthority(ensureLegacyShipment);

    await runFulfillmentSweep(withSweeperObserver(db), authority as any);

    expect(ensureLegacyShipment).toHaveBeenCalledWith(42, {
      executeImmediately: true,
      source: "fulfillment_sweeper",
    });
    expect(checkStatus).not.toHaveBeenCalled();
  });

  it("leaves active retries alone but retries dead-lettered historical debt", async () => {
    const ensureLegacyShipment = vi.fn(async () => canonicalHandoffResult());
    const db = {
      execute: vi.fn(async (query: any) => {
        const text = queryText(query);
        if (text.includes("FROM shipped_channel_shipments")) {
          return {
            rows: [
              { shipment_id: 43, provider: "shopify", pending_retry: true, dead_retry: false },
              { shipment_id: 44, provider: "shopify", pending_retry: false, dead_retry: true },
            ],
          };
        }
        return { rows: [] };
      }),
    };
    const authority = canonicalAuthority(ensureLegacyShipment);

    await runFulfillmentSweep(withSweeperObserver(db), authority as any);

    expect(ensureLegacyShipment).toHaveBeenCalledTimes(1);
    expect(ensureLegacyShipment).toHaveBeenCalledWith(44, {
      executeImmediately: true,
      source: "fulfillment_sweeper",
    });
  });

  it("marks only proven Shopify retry debt and its owned review marker resolved", async () => {
    const txExecute = vi.fn(async (query: any) => {
      const text = queryText(query);
      if (text.includes("FROM oms.webhook_retry_queue retry")) {
        return {
          rows: [{
            retry_id: 1001,
            source_inbox_id: 2001,
            shipment_id: 44,
            tracking_number: "TRACK44",
            external_order_id: "12001",
          }],
        };
      }
      if (text.includes("FROM wms.outbound_shipment_items shipment_item")) {
        return {
          rows: [{
            shipment_id: 44,
            legacy_shipment_item_id: 3001,
            wms_order_item_id: 4001,
            channel_order_line_id: "9001",
            quantity_required: 1,
            direct_evidence_quantity: 1,
          }],
        };
      }
      if (text.includes("UPDATE oms.webhook_retry_queue")) {
        return { rows: [{ id: 1001, source_inbox_id: 2001 }] };
      }
      if (text.includes("UPDATE oms.webhook_inbox")) {
        return { rows: [{ id: 2001 }] };
      }
      if (text.includes("UPDATE wms.outbound_shipments")) {
        return { rows: [{ id: 44 }] };
      }
      if (text.includes("INSERT INTO oms.oms_order_events")) {
        return { rows: [{ id: 9001 }] };
      }
      return { rows: [] };
    });
    const execute = vi.fn(async (query: any) => {
      if (queryText(query).includes("SELECT oms_order.id::int AS oms_order_id")) {
        return { rows: [{ oms_order_id: 5001 }] };
      }
      return { rows: [] };
    });
    const transaction = vi.fn(async (callback: (tx: any) => Promise<any>) =>
      callback({ execute: txExecute }));

    const result = await resolveRecoveredShopifyWritebackDebt(
      { execute, transaction },
      44,
    );

    expect(result).toEqual({
      retryRowsResolved: 1,
      inboxRowsResolved: 1,
      reviewMarkersCleared: 1,
    });
    expect(transaction).toHaveBeenCalledTimes(1);
    const transactionSql = txExecute.mock.calls.map(([query]) => queryText(query)).join("\n");
    expect(transactionSql).toContain("retry.status = 'dead'");
    expect(transactionSql).toContain("review_reason LIKE");
  });

  it("leaves transient provider failure in the canonical command retry state", async () => {
    const values = vi.fn(async () => undefined);
    const insert = vi.fn(() => ({ values }));
    const ensureLegacyShipment = vi.fn(async () =>
      canonicalHandoffResult({ retryScheduled: 1 }));
    const execute = vi.fn(async (query: any) => {
      const text = queryText(query);
      if (text.includes("FROM shipped_channel_shipments")) {
        return {
          rows: [{
            shipment_id: 45,
            order_number: "#retry",
            oms_order_id: 201,
            provider: "shopify",
            pending_retry: false,
            dead_retry: false,
          }],
        };
      }
      return { rows: [] };
    });
    const db = { execute, insert };
    const authority = canonicalAuthority(ensureLegacyShipment);

    await runFulfillmentSweep(withSweeperObserver(db), authority as any);

    expect(ensureLegacyShipment).toHaveBeenCalledWith(45, {
      executeImmediately: true,
      source: "fulfillment_sweeper",
    });
    expect(insert).not.toHaveBeenCalled();
    expect(values).not.toHaveBeenCalled();
  });

  it("rejects invalid shipment ids before changing retry state", async () => {
    const execute = vi.fn();
    await expect(resolveRecoveredShopifyWritebackDebt({ execute }, 0)).rejects.toThrow(
      /shipmentId must be a positive integer/,
    );
    expect(execute).not.toHaveBeenCalled();
  });
});

describe("dropship writeback catch-up", () => {
  const DROPSHIP_CANDIDATES = "FROM oms.channel_fulfillment_pushes push";

  function dropshipCandidateDb(rows: Array<Record<string, unknown>>) {
    return {
      execute: vi.fn(async (query: any) => {
        const text = renderedText(query);
        if (text.includes(DROPSHIP_CANDIDATES) && text.includes("jsonb_build_array(os.id)")) {
          return { rows };
        }
        return { rows: [] };
      }),
    };
  }

  function captureLogs() {
    const spies = {
      info: vi.spyOn(logger, "info").mockImplementation(() => undefined),
      debug: vi.spyOn(logger, "debug").mockImplementation(() => undefined),
      error: vi.spyOn(logger, "error").mockImplementation(() => undefined),
      // The Shopify/eBay scan still logs through console.
      consoleLog: vi.spyOn(console, "log").mockImplementation(() => undefined),
      consoleError: vi.spyOn(console, "error").mockImplementation(() => undefined),
    };
    return {
      ...spies,
      restore: () => Object.values(spies).forEach((spy) => spy.mockRestore()),
    };
  }

  it("materializes each shipped dropship package once with the sweep's repair source", async () => {
    const logs = captureLogs();
    try {
      const ensureLegacyShipment = vi.fn()
        .mockResolvedValueOnce(canonicalHandoffResult())
        .mockResolvedValueOnce({
          ...canonicalHandoffResult(),
          materialized: { ...canonicalHandoffResult().materialized, channelCommands: [] },
        })
        .mockRejectedValueOnce(Object.assign(new Error("lineage missing"), { code: "OMS_LINEAGE_MISSING" }));
      const db = dropshipCandidateDb([
        { shipment_id: 5501, wms_order_id: 3301, oms_order_id: 1013417, order_number: "22039" },
        { shipment_id: 5502, wms_order_id: 3302, oms_order_id: 1013418, order_number: "22040" },
        { shipment_id: 5503, wms_order_id: 3303, oms_order_id: 1013419, order_number: "22041" },
      ]);

      const result = await runDropshipWritebackCatchUp(db, canonicalAuthority(ensureLegacyShipment) as any);

      expect(result).toEqual({ candidates: 3, commandsCreated: 1, noCommand: 1, failed: 1 });
      expect(ensureLegacyShipment.mock.calls).toEqual([
        [5501, { executeImmediately: true, source: "fulfillment_sweeper" }],
        [5502, { executeImmediately: true, source: "fulfillment_sweeper" }],
        [5503, { executeImmediately: true, source: "fulfillment_sweeper" }],
      ]);
      const action = "fulfillment_sweep_dropship_writeback_catch_up";
      expect(logs.info.mock.calls).toEqual([[action, expect.objectContaining({
        outcome: "commanded", wms_shipment_id: 5501, oms_order_id: 1013417, channel_command_ids: [70001],
      })]]);
      expect(logs.debug.mock.calls).toEqual([[action, expect.objectContaining({
        outcome: "no_command", wms_shipment_id: 5502, channel_command_ids: [],
      })]]);
      expect(logs.error.mock.calls).toEqual([[action, expect.objectContaining({
        outcome: "failed", wms_shipment_id: 5503, oms_order_id: 1013419, error_code: "OMS_LINEAGE_MISSING",
      })]]);
    } finally {
      logs.restore();
    }
  });

  it("runs in the hourly sweep even when no Shopify or eBay writeback is missing", async () => {
    const logs = captureLogs();
    try {
      const ensureLegacyShipment = vi.fn(async () => canonicalHandoffResult());
      const db = dropshipCandidateDb([
        { shipment_id: 5501, wms_order_id: 3301, oms_order_id: 1013417, order_number: "22039" },
      ]);

      await runFulfillmentSweep(withSweeperObserver(db), canonicalAuthority(ensureLegacyShipment) as any);

      expect(ensureLegacyShipment).toHaveBeenCalledTimes(1);
      expect(ensureLegacyShipment).toHaveBeenCalledWith(5501, {
        executeImmediately: true,
        source: "fulfillment_sweeper",
      });
    } finally {
      logs.restore();
    }
  });

  it("keeps the Shopify and eBay sweep running when the dropship catch-up fails", async () => {
    const logs = captureLogs();
    try {
      const ensureLegacyShipment = vi.fn(async () => canonicalHandoffResult());
      const execute = vi.fn(async (query: any) => {
        const text = queryText(query);
        if (renderedText(query).includes("jsonb_build_array(os.id)")) throw new Error("catch-up read failed");
        if (text.includes("FROM shipped_channel_shipments")) {
          return {
            rows: [{
              shipment_id: 101,
              order_number: "#shopify",
              oms_order_id: 201,
              provider: "shopify",
              pending_retry: false,
              dead_retry: false,
            }],
          };
        }
        return { rows: [] };
      });

      await runFulfillmentSweep(withSweeperObserver({ execute }), canonicalAuthority(ensureLegacyShipment) as any);

      expect(ensureLegacyShipment).toHaveBeenCalledWith(101, {
        executeImmediately: true,
        source: "fulfillment_sweeper",
      });
      expect(logs.error).toHaveBeenCalledWith("fulfillment_sweep_dropship_writeback_catch_up", expect.objectContaining({
        outcome: "failed",
        error_code: "DROPSHIP_WRITEBACK_CATCH_UP_FAILED",
        error_message: "catch-up read failed",
      }));
    } finally {
      logs.restore();
    }
  });
});
