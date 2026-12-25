import { describe, expect, it } from "vitest";
import { DatabaseError, type Pool, type PoolClient } from "pg";
import {
  ARCHON_DELIVERY_RETRY_POLICY,
  archonDeliveryFailureLogFields,
  archonHttpRejection,
  createArchonOrderDelivery,
  describeArchonDeliveryCause,
  loadArchonSnapshot,
  planArchonDeliveryFailure,
  type ArchonDeliveryFailure,
} from "../../application/archon-order-delivery";
import { requeueArchonOrdersRequiringReview } from "../../application/archon-order-replay";

const MINUTE = 60_000;
const failedAt = new Date("2026-11-29T16:31:04.000Z");
const after = (minutes: number) => new Date(failedAt.getTime() + minutes * MINUTE);

/** The error node-postgres raised for every USD snapshot after COGS-1. */
function shipmentStatusEnumError() {
  const error = new DatabaseError('invalid input value for enum wms.shipment_status: ""', 120, "error");
  error.code = "22P02";
  return error;
}

/** Rows a snapshot read needs for a USD eBay order, without WMS tables. */
function snapshotRow(queryText: string): Record<string, unknown>[] {
  if (queryText.includes("FROM oms.oms_orders"))
    return [
      {
        id: 7,
        channel_id: 37,
        external_order_id: "ebay-7",
        raw_payload: {},
        total_cents: 1200,
        subtotal_cents: 1000,
        shipping_cents: 100,
        tax_cents: 100,
        discount_cents: 0,
        refund_amount_cents: 0,
        currency: "USD",
        financial_status: "paid",
        fulfillment_status: "unfulfilled",
        status: "confirmed",
        ordered_at: new Date("2026-11-28T12:00:00Z"),
      },
    ];
  if (queryText.includes("FROM channels.channels"))
    return [{ name: "eBay", provider: "ebay", shipping_config: {} }];
  if (queryText.includes("to_regclass('wms.orders')")) return [{ has_wms: false }];
  return [];
}

/**
 * An outbox that hands out the given claims in order. The snapshot read either
 * throws `snapshotError` or returns a valid eBay order.
 */
function fakeOutbox(
  claims: Array<{ order_id: number; revision: string; attempts: number }>,
  snapshotError?: unknown,
) {
  const writes: Array<{ sql: string; params: unknown[] }> = [];
  const pending = [...claims];
  const client = {
    query: async (sql: string) => {
      if (/^(BEGIN|COMMIT|ROLLBACK)/.test(sql)) return { rows: [] };
      if (snapshotError !== undefined) throw snapshotError;
      return { rows: snapshotRow(sql) };
    },
    release: () => undefined,
  };
  const pool = {
    query: async (sql: string, params: unknown[]) => {
      if (sql.includes("SET lease_id=$1")) {
        const next = pending.shift();
        return { rows: next ? [next] : [] };
      }
      writes.push({ sql, params });
      return { rows: [], rowCount: 1 };
    },
    connect: async () => client,
  } as unknown as Pool;
  return { pool, writes };
}

async function runTick(
  outbox: ReturnType<typeof fakeOutbox>,
  send: (payload: unknown) => Promise<void> = async () => undefined,
) {
  const logged: Array<{ code: string; orderId: number; failure: ArchonDeliveryFailure }> = [];
  await createArchonOrderDelivery({
    pool: outbox.pool,
    clock: () => failedAt,
    leaseId: () => "lease-1",
    send,
    log: (code, orderId, failure) => logged.push({ code, orderId, failure }),
  })();
  return logged;
}

describe("planArchonDeliveryFailure", () => {
  it("doubles the delay from 5 minutes and caps it at 6 hours", () => {
    const delays = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((attempt) => {
      const plan = planArchonDeliveryFailure("ARCHON_DELIVERY_FAILED", attempt, failedAt);
      if (plan.outcome !== "retry_scheduled") throw new Error(`attempt ${attempt} was parked`);
      return (plan.nextAttemptAt.getTime() - failedAt.getTime()) / MINUTE;
    });
    expect(delays).toEqual([5, 10, 20, 40, 80, 160, 320, 360, 360]);
    expect(delays.reduce((sum, minutes) => sum + minutes, 0)).toBe(1355);
  });

  it("parks the revision for review when the last allowed attempt fails", () => {
    expect(ARCHON_DELIVERY_RETRY_POLICY.maxAttempts).toBe(10);
    expect(planArchonDeliveryFailure("ARCHON_HTTP_REJECTED", 10, failedAt)).toEqual({
      outcome: "requires_review",
      errorClass: "retries_exhausted",
      attempt: 10,
      nextAttemptAt: null,
    });
    // Rows that were already retrying before this policy are parked on their next failure.
    expect(planArchonDeliveryFailure("ARCHON_DELIVERY_FAILED", 214, failedAt).outcome).toBe("requires_review");
  });

  it("parks permanent failures on the first attempt", () => {
    for (const code of ["ARCHON_SNAPSHOT_INVALID", "ARCHON_IDENTITY_CONFLICT", "OMS_CONNECTOR_UNSUPPORTED", "OMS_CHANNEL_MISSING"])
      expect(planArchonDeliveryFailure(code, 1, failedAt)).toEqual({
        outcome: "requires_review",
        errorClass: "permanent",
        attempt: 1,
        nextAttemptAt: null,
      });
  });

  it("does not retry forever when the attempt count is unreadable", () => {
    for (const attempt of [Number.NaN, 0, -1, 1.5])
      expect(planArchonDeliveryFailure("ARCHON_DELIVERY_FAILED", attempt, failedAt).outcome).toBe("requires_review");
  });

  it("honours a custom policy", () => {
    const policy = { baseDelayMs: MINUTE, maxDelayMs: 4 * MINUTE, maxAttempts: 4 };
    expect(planArchonDeliveryFailure("X_FAILED", 3, failedAt, policy)).toMatchObject({ nextAttemptAt: after(4) });
    expect(planArchonDeliveryFailure("X_FAILED", 4, failedAt, policy).outcome).toBe("requires_review");
  });
});

describe("createArchonOrderDelivery failure handling", () => {
  it("backs off from the claimed attempt count and parks the row at the cap", async () => {
    const outbox = fakeOutbox(
      [
        { order_id: 1336472, revision: "901", attempts: 1 },
        { order_id: 1332730, revision: "902", attempts: 4 },
        { order_id: 1184589, revision: "903", attempts: 10 },
      ],
      shipmentStatusEnumError(),
    );
    const logged = await runTick(outbox);

    // Parameter $2 is next_attempt_at; 'infinity' parks the row.
    expect(outbox.writes.map((write) => write.params[1])).toEqual([after(5), after(40), "infinity"]);
    expect(outbox.writes.map((write) => write.params.slice(2))).toEqual([
      [1336472, "lease-1", "901"],
      [1332730, "lease-1", "902"],
      [1184589, "lease-1", "903"],
    ]);
    expect(logged.map(({ orderId, failure }) => [orderId, failure.outcome, failure.errorClass, failure.attempt])).toEqual([
      [1336472, "retry_scheduled", "transient", 1],
      [1332730, "retry_scheduled", "transient", 4],
      [1184589, "requires_review", "retries_exhausted", 10],
    ]);
  });

  it("reports the database cause of a generic failure", async () => {
    const outbox = fakeOutbox([{ order_id: 1336472, revision: "901", attempts: 1 }], shipmentStatusEnumError());
    const [entry] = await runTick(outbox);

    expect(entry.code).toBe("ARCHON_DELIVERY_FAILED");
    expect(entry.failure.cause).toEqual({
      name: "DatabaseError",
      code: "22P02",
      message: 'invalid input value for enum wms.shipment_status: ""',
    });
    expect(archonDeliveryFailureLogFields(entry.code, entry.orderId, entry.failure)).toEqual({
      error_code: "ARCHON_DELIVERY_FAILED",
      oms_order_id: 1336472,
      outcome: "retry_scheduled",
      error_class: "transient",
      attempt: 1,
      next_attempt_at: "2026-11-29T16:36:04.000Z",
      cause_name: "DatabaseError",
      cause_code: "22P02",
      cause_message: 'invalid input value for enum wms.shipment_status: ""',
    });
  });

  it("logs a permanent failure as needing review, not as a scheduled retry", async () => {
    const outbox = fakeOutbox([{ order_id: 7, revision: "5", attempts: 1 }], new Error("OMS_CHANNEL_MISSING"));
    const [entry] = await runTick(outbox);

    expect(outbox.writes[0].params[1]).toBe("infinity");
    expect(archonDeliveryFailureLogFields(entry.code, entry.orderId, entry.failure)).toEqual({
      error_code: "OMS_CHANNEL_MISSING",
      oms_order_id: 7,
      outcome: "requires_review",
      error_class: "permanent",
      attempt: 1,
      next_attempt_at: null,
    });
  });

  it("keeps the HTTP status of an Archon rejection", async () => {
    const outbox = fakeOutbox([{ order_id: 7, revision: "5", attempts: 2 }]);
    const [entry] = await runTick(outbox, async () => {
      throw archonHttpRejection("ARCHON_HTTP_REJECTED", 503);
    });

    expect(outbox.writes[0].params[1]).toEqual(after(10));
    expect(archonDeliveryFailureLogFields(entry.code, entry.orderId, entry.failure)).toMatchObject({
      error_code: "ARCHON_HTTP_REJECTED",
      http_status: 503,
      outcome: "retry_scheduled",
      attempt: 2,
    });
    expect(entry.failure.cause).toBeUndefined();
  });

  it("marks a delivered revision and logs nothing", async () => {
    const outbox = fakeOutbox([{ order_id: 7, revision: "5", attempts: 1 }]);
    const sent: unknown[] = [];
    const logged = await runTick(outbox, async (payload) => {
      sent.push(payload);
    });

    expect(sent).toHaveLength(1);
    expect(logged).toEqual([]);
    expect(outbox.writes).toHaveLength(1);
    expect(outbox.writes[0].sql).toContain("delivered_revision=GREATEST(delivered_revision,$1)");
  });
});

describe("describeArchonDeliveryCause", () => {
  it("names the network cause behind a failed fetch", () => {
    const refused = Object.assign(new Error("connect ECONNREFUSED 10.0.0.1:443"), { code: "ECONNREFUSED" });
    expect(describeArchonDeliveryCause(new TypeError("fetch failed", { cause: refused }))).toEqual({
      name: "TypeError",
      code: "ECONNREFUSED",
      message: "fetch failed: connect ECONNREFUSED 10.0.0.1:443",
    });
  });

  it("bounds long messages and survives values that are not errors", () => {
    const long = describeArchonDeliveryCause(new RangeError("x".repeat(500)));
    expect(long.name).toBe("RangeError");
    expect(long.message).toHaveLength(200);
    expect(describeArchonDeliveryCause("boom")).toEqual({ name: "string", message: "a non-Error value was thrown" });
  });
});

describe("requeueArchonOrdersRequiringReview", () => {
  function recordingPool() {
    const statements: Array<{ sql: string; params?: unknown[] }> = [];
    const client = {
      query: async (sql: string, params?: unknown[]) => {
        statements.push({ sql, params });
        if (sql.startsWith("SELECT")) return { rows: [{ code: "ARCHON_DELIVERY_FAILED", orders: "2" }] };
        return sql.startsWith("UPDATE") ? { rows: [], rowCount: 2 } : { rows: [] };
      },
      release: () => undefined,
    };
    return { pool: { connect: async () => client } as unknown as Pool, statements };
  }

  it("previews parked rows in a read-only transaction", async () => {
    const { pool, statements } = recordingPool();
    expect(await requeueArchonOrdersRequiringReview(pool, { apply: false })).toEqual({
      apply: false,
      orders: "2",
      codes: [{ code: "ARCHON_DELIVERY_FAILED", orders: "2" }],
    });
    expect(statements[0].sql).toBe("BEGIN READ ONLY");
    expect(statements.some((statement) => statement.sql.startsWith("UPDATE"))).toBe(false);
    expect(statements.at(-1)?.sql).toBe("COMMIT");
  });

  it("requeues only parked, undelivered rows, with a fresh attempt budget", async () => {
    const { pool, statements } = recordingPool();
    expect(
      await requeueArchonOrdersRequiringReview(pool, { apply: true, code: "ARCHON_DELIVERY_FAILED" }),
    ).toMatchObject({ apply: true, orders: "2", requeued: "2" });
    const update = statements.find((statement) => statement.sql.startsWith("UPDATE"));
    expect(update?.sql).toContain("next_attempt_at=now(),attempts=0,last_error=NULL");
    expect(update?.sql).toContain("delivered_revision<revision AND next_attempt_at='infinity'");
    expect(update?.params).toEqual(["ARCHON_DELIVERY_FAILED"]);
  });

  it("rejects a malformed error code", async () => {
    const { pool } = recordingPool();
    await expect(requeueArchonOrdersRequiringReview(pool, { apply: true, code: "x'; DROP" })).rejects.toThrow();
  });
});

describe("Archon snapshot cost lookups", () => {
  it("compares the shipment_status enum as text and looks WMS orders up by text id", async () => {
    const seen: Array<{ sql: string; params: unknown[] }> = [];
    const db = {
      query: async (sql: string, params: unknown[] = []) => {
        seen.push({ sql, params });
        if (sql.includes("to_regclass('wms.orders')"))
          return {
            rows: [{ has_wms: true, has_cogs: true, has_lots: true, has_shipments: true, has_returns: true, has_tx: true }],
          };
        if (sql.includes("FROM wms.outbound_shipments"))
          return { rows: [{ has_carrier_records: true, carrier_cost_cents: "489" }] };
        if (sql.includes("FROM oms.order_item_costs"))
          return {
            rows: [{ row_count: 1, total_mills: "2600", product_mills: "2000", packaging_mills: "200", landed_mills: "400", provisional_lots: 0 }],
          };
        if (sql.includes("FROM inventory.return_cost_allocations"))
          return { rows: [{ ret_total_mills: "0", ret_po_mills: "0", ret_pkg_mills: "0", ret_landed_mills: "0" }] };
        return { rows: snapshotRow(sql) };
      },
    } as unknown as PoolClient;

    const snapshot = await loadArchonSnapshot(db, 7, "5");
    expect(snapshot.order.carrier_cost_cents).toBe(489);
    expect(snapshot.order.cogs_mills).toBe("2600");

    const lookups = seen.filter((query) => query.sql.includes("JOIN wms.orders wo"));
    expect(lookups).toHaveLength(3);
    for (const lookup of lookups) {
      expect(lookup.params[0]).toBe("7");
      expect(lookup.sql).not.toMatch(/::bigint\s*=\s*\$1/);
    }
    const shipments = lookups.find((query) => query.sql.includes("FROM wms.outbound_shipments"));
    expect(shipments?.sql).not.toMatch(/COALESCE\(\s*os\.status\s*,/);
    expect(shipments?.sql).toContain("os.status::text");
  });
});
