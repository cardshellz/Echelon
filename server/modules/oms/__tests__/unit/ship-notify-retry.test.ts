/**
 * Unit tests for SHIP_NOTIFY retry + DLQ path (§6 Commit 20).
 *
 * Two helpers under test, both exported from webhook-retry.worker.ts:
 *
 *   1. `enqueueShipStationRetry(db, payload)` — what the SS webhook
 *      handler in server/index.ts calls on `processShipNotify` failure.
 *      Inserts a single `oms.webhook_retry_queue` row.
 *
 *   2. `dispatchShipStationRetry(db, item)` — what the worker loop calls
 *      for rows with `provider='shipstation' + topic='SHIP_NOTIFY'`. Looks
 *      up the SS service via the `db.__shipStationService` stash, invokes
 *      `processShipNotify(payload.resource_url)`, and updates the row
 *      (success / retry / dead / malformed).
 *
 * Scope limits (plan §6 Commit 20):
 *   - No HTTP. The route handler itself isn't exercised; the helper is.
 *   - No real DB. We stub `db.insert().values()` and
 *     `db.update().set().where()` with vi.fn() shells.
 *   - We also assert the route-handler source literally calls the helper,
 *     as a cheap regression guard against a future refactor unwiring it.
 */

import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
} from "vitest";
import { spyLoggerJson } from "../../../../__tests__/helpers/logger-spy";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";

const createShipmentForOrderMock = vi.hoisted(() => vi.fn());
const movePendingShipmentItemsMock = vi.hoisted(() => vi.fn());
const createLateEditResidualShipmentMock = vi.hoisted(() => vi.fn());

// The worker's top-level `import { db } from "../../db"` would otherwise
// try to build a real Postgres client at import time and fail on
// DATABASE_URL. We never exercise that default-db path in this file — all
// tests inject their own db mock — so a no-op stand-in is sufficient.
vi.mock("../../../../db", () => ({
  db: {
    insert: () => ({ values: async () => undefined }),
    update: () => ({ set: () => ({ where: async () => undefined }) }),
    select: () => ({
      from: () => ({
        where: () => ({ limit: async () => [] }),
      }),
    }),
    execute: async () => ({ rows: [] }),
  },
}));

vi.mock("../../../wms/application/create-shipment", () => ({
  createShipmentForOrder: createShipmentForOrderMock,
}));

vi.mock("../../../wms/domain/late-order-shipment-coverage", () => ({
  movePendingShipmentItemsToLateEditResidual:
    movePendingShipmentItemsMock,
  createLateEditResidualShipment: createLateEditResidualShipmentMock,
}));

import {
  enqueueShipStationRetry,
  enqueueShipStationHoldSyncRetry,
  enqueueShipStationSortRankSyncRetry,
  enqueueShipStationShipmentPushRetry,
  enqueueShippingEngineShipmentAmendRetry,
  enqueueOmsWmsSyncRetry,
  enqueueWmsShipmentCreateRetry,
  requeueDeadWebhookRetry,
  dispatchShipStationRetry,
  dispatchShipStationHoldSyncRetry,
  dispatchShipStationSortRankSyncRetry,
  dispatchShipStationShipmentPushRetry,
  dispatchShippingEngineShipmentAmendRetry,
  dispatchShippingEngineShipmentQuantityAmendRetry,
  enqueueShippingEngineShipmentQuantityAmendRetry,
  SHIPPING_ENGINE_SHIPMENT_QUANTITY_AMEND_TOPIC,
  dispatchOmsWmsSyncRetry,
  dispatchWmsShipmentCreateRetry,
  recordRetryFailure,
  enqueueShopifyFulfillmentRetry,
  enqueueDelayedTrackingPush,
  getWebhookRetryWorkerHeartbeat,
  resetWebhookRetryWorkerHeartbeatForTest,
  runWebhookRetryWorkerTick,
  dispatchShopifyFulfillmentRetry,
  dispatchDelayedTrackingPush,
  dispatchEbayWebhookRetry,
} from "../../application/webhook-retry.worker";
import { OrderEditError } from "../../../order-edits/oms-coordination.api";
import { ShipStationPushError, SS_PUSH_INVALID_SHIPMENT } from "../../application/shipstation.service";

const WEBHOOK_RETRY_WORKER_SRC = readFileSync(
  resolve(__dirname, "../../application/webhook-retry.worker.ts"),
  "utf8",
);

// ─── DB mock helpers ─────────────────────────────────────────────────

interface RecordedInsert {
  table: unknown;
  values: any;
}
interface RecordedUpdate {
  table: unknown;
  set: any;
  where: unknown;
}

function makeDb(opts: {
  shipStationService?: {
    processShipNotify: (url: string) => Promise<number>;
    pushShipment?: (shipmentId: number) => Promise<unknown>;
    appendShipmentItems?: (
      shipmentId: number,
      shipmentItemIds: number[],
    ) => Promise<unknown>;
    updateSortRank?: (wmsOrderId: number) => Promise<{ touched: number }>;
    syncWmsOrderShipStationHoldState?: (
      wmsOrderId: number,
      mode: "hold" | "release",
    ) => Promise<{ touched: number }>;
  } | null;
  shippingEngine?:
    | {
        appendShipmentItems?: (payload: {
          shipmentId: number;
          shipmentItemIds: number[];
        }) => Promise<unknown>;
        setShipmentItemQuantity?: (payload: {
          shipmentId: number;
          shipmentItemId: number;
        }) => Promise<unknown>;
      }
    | null;
  transaction?: boolean;
  fulfillmentAuthority?:
    | {
        ensureLegacyShipment: (shipmentId: number, options: any) => Promise<any>;
        recordPhysicalPackage?: (...args: any[]) => Promise<any>;
        runDueBatch?: (...args: any[]) => Promise<any>;
      }
    | null;
  ebayReplay?:
    | {
        omsService: unknown;
        ebayApiClient: unknown;
        reingestEbayOrder: (
          orderId: string,
          omsService: unknown,
          ebayApiClient: unknown,
        ) => Promise<{ status: string; omsOrderId: number }>;
      }
    | null;
  wmsSync?:
    | {
        syncOmsOrderToWms: (omsOrderId: number) => Promise<number | null>;
      }
    | null;
  insertThrows?: Error;
  updateThrows?: Error;
  executeRows?: Array<{ rows: any[] }>;
} = {}) {
  const inserts: RecordedInsert[] = [];
  const updates: RecordedUpdate[] = [];
  const executes: SQL[] = [];
  const remainingExecuteRows = [...(opts.executeRows ?? [])];

  const db: any = {
    insert: vi.fn((table: any) => ({
      values: vi.fn(async (values: any) => {
        if (opts.insertThrows) throw opts.insertThrows;
        inserts.push({ table, values });
        return undefined;
      }),
    })),
    update: vi.fn((table: any) => ({
      set: vi.fn((set: any) => ({
        where: vi.fn(async (where: any) => {
          if (opts.updateThrows) throw opts.updateThrows;
          updates.push({ table, set, where });
          return undefined;
        }),
      })),
    })),
    execute: vi.fn(async (query: SQL) => {
      executes.push(query);
      return remainingExecuteRows.shift() ?? { rows: [] };
    }),
  };

  if (opts.shipStationService !== undefined) {
    db.__shipStationService = opts.shipStationService;
  }
  if (opts.shippingEngine !== undefined) {
    db.__shippingEngine = opts.shippingEngine;
  }
  if (opts.transaction) {
    db.transaction = vi.fn(
      async (operation: (tx: any) => Promise<any>) => operation(db),
    );
  }
  if (opts.ebayReplay !== undefined) {
    db.__ebayWebhookReplay = opts.ebayReplay;
  }
  if (opts.wmsSync !== undefined) {
    db.__wmsSyncService = opts.wmsSync;
  }

  return {
    db,
    inserts,
    updates,
    executes,
    fulfillmentAuthority: opts.fulfillmentAuthority,
  };
}

function sqlText(query: any): string {
  return (query?.queryChunks ?? [])
    .map((chunk: any) =>
      typeof chunk === "string" ? chunk : chunk?.value?.join?.("") ?? "",
    )
    .join("");
}

function postgresUniqueViolation(
  constraint: string,
  field: "constraint" | "constraint_name" = "constraint",
): Error {
  const error = new Error(
    `duplicate key value violates unique constraint "${constraint}"`,
  ) as Error & Record<string, unknown>;
  error.code = "23505";
  error[field] = constraint;
  return error;
}

// ─── enqueueShipStationRetry tests ───────────────────────────────────

describe("enqueueShipStationRetry :: happy path", () => {
  it("inserts one row with the expected columns", async () => {
    const { db, inserts } = makeDb();
    const before = Date.now();

    await enqueueShipStationRetry(db, { resource_url: "https://ss.example/shipments?batch=42" });

    const after = Date.now();

    expect(inserts).toHaveLength(1);
    const row = inserts[0]!.values;

    expect(row.provider).toBe("shipstation");
    expect(row.topic).toBe("SHIP_NOTIFY");
    expect(row.payload).toEqual({ resource_url: "https://ss.example/shipments?batch=42" });
    expect(row.status).toBe("pending");
    expect(row.attempts).toBe(0);
    // next_retry_at ≈ NOW + 5 minutes, allow generous clock slop
    expect(row.nextRetryAt).toBeInstanceOf(Date);
    const nextMs = (row.nextRetryAt as Date).getTime();
    expect(nextMs).toBeGreaterThanOrEqual(before + 5 * 60_000 - 50);
    expect(nextMs).toBeLessThanOrEqual(after + 5 * 60_000 + 50);
  });

  it("does not leak extra keys from the caller-supplied payload", async () => {
    const { db, inserts } = makeDb();

    await enqueueShipStationRetry(db, {
      resource_url: "https://ss.example/a",
      // deliberately pass an extra field — the helper must strip it so the
      // DLQ row only carries what the retry actually needs
      ...({ shouldNotSurvive: "yes" } as any),
    });

    expect(inserts[0]!.values.payload).toEqual({ resource_url: "https://ss.example/a" });
    expect((inserts[0]!.values.payload as any).shouldNotSurvive).toBeUndefined();
  });

  it("does not enqueue duplicate pending ShipStation retry rows for the same resource URL", async () => {
    const { db, inserts } = makeDb({
      executeRows: [{ rows: [{ id: 22 }] }],
    });

    await enqueueShipStationRetry(db, { resource_url: "https://ss.example/shipments?batch=42" });

    expect(inserts).toHaveLength(0);
  });
});

describe("webhook retry worker heartbeat", () => {
  beforeEach(() => {
    resetWebhookRetryWorkerHeartbeatForTest();
  });
  afterEach(() => {
    resetWebhookRetryWorkerHeartbeatForTest();
    vi.restoreAllMocks();
  });

  it("exposes null heartbeat timestamps before the worker starts", () => {
    expect(getWebhookRetryWorkerHeartbeat()).toMatchObject({
      startedAt: null,
      lastRunAt: null,
      lastSuccessAt: null,
      lastError: null,
      lastSkippedAt: null,
      inFlight: false,
    });
  });

  it("records successful tick heartbeat state", async () => {
    const result = await runWebhookRetryWorkerTick(vi.fn(async () => undefined));

    expect(result).toBe("success");
    expect(getWebhookRetryWorkerHeartbeat()).toMatchObject({
      lastError: null,
      lastSkippedAt: null,
      inFlight: false,
    });
    expect(getWebhookRetryWorkerHeartbeat().lastRunAt).toEqual(expect.any(String));
    expect(getWebhookRetryWorkerHeartbeat().lastSuccessAt).toEqual(expect.any(String));
  });

  it("skips overlapping ticks without running the second processor", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let releaseFirstRun: (() => void) | undefined;
    const firstProcessor = vi.fn(() => new Promise<void>((resolve) => {
      releaseFirstRun = resolve;
    }));
    const secondProcessor = vi.fn(async () => undefined);

    const firstRun = runWebhookRetryWorkerTick(firstProcessor);
    await Promise.resolve();

    const secondRun = await runWebhookRetryWorkerTick(secondProcessor);
    releaseFirstRun?.();
    const firstResult = await firstRun;

    expect(firstResult).toBe("success");
    expect(secondRun).toBe("skipped");
    expect(firstProcessor).toHaveBeenCalledTimes(1);
    expect(secondProcessor).not.toHaveBeenCalled();
    expect(getWebhookRetryWorkerHeartbeat().lastSkippedAt).toEqual(expect.any(String));
    expect(getWebhookRetryWorkerHeartbeat().inFlight).toBe(false);
  });

  it("records tick errors without leaving the worker stuck in-flight", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await runWebhookRetryWorkerTick(vi.fn(async () => {
      throw new Error("database unavailable");
    }));

    expect(result).toBe("error");
    expect(getWebhookRetryWorkerHeartbeat()).toMatchObject({
      lastError: "database unavailable",
      inFlight: false,
    });
  });
});

describe("enqueueShipStationRetry :: validation", () => {
  it("throws when resource_url is missing", async () => {
    const { db, inserts } = makeDb();
    await expect(enqueueShipStationRetry(db, {} as any)).rejects.toThrow(/resource_url required/);
    expect(inserts).toHaveLength(0);
  });

  it("throws when resource_url is non-string", async () => {
    const { db, inserts } = makeDb();
    await expect(
      enqueueShipStationRetry(db, { resource_url: 123 as any })
    ).rejects.toThrow(/resource_url required/);
    expect(inserts).toHaveLength(0);
  });

  it("throws when resource_url is an empty string", async () => {
    const { db, inserts } = makeDb();
    await expect(enqueueShipStationRetry(db, { resource_url: "" })).rejects.toThrow(
      /resource_url required/
    );
    expect(inserts).toHaveLength(0);
  });
});

describe("enqueueShipStationRetry :: DB failure", () => {
  it("propagates when the underlying insert throws", async () => {
    const { db } = makeDb({ insertThrows: new Error("connection refused") });
    await expect(
      enqueueShipStationRetry(db, { resource_url: "https://ss.example/x" })
    ).rejects.toThrow(/connection refused/);
  });
});

// ─── dispatchShipStationRetry tests ──────────────────────────────────

describe("webhook retry enqueue unique constraint races", () => {
  const retryScopeCases: Array<[string, string, (db: any) => Promise<void>]> = [
    [
      "ShipStation resource URL",
      "uq_webhook_retry_pending_shipstation_resource_url",
      (db) => enqueueShipStationRetry(db, { resource_url: "https://ss.example/x" }),
    ],
    [
      "Shopify fulfillment shipment",
      "uq_webhook_retry_pending_shopify_fulfillment_shipment",
      (db) => enqueueShopifyFulfillmentRetry(db, 501, new Error("shopify 500")),
    ],
    [
      "delayed tracking shipment",
      "uq_webhook_retry_pending_delayed_tracking_shipment",
      (db) => enqueueDelayedTrackingPush(db, 77, 501),
    ],
    [
      "delayed tracking order",
      "uq_webhook_retry_pending_delayed_tracking_order",
      (db) => enqueueDelayedTrackingPush(db, 77),
    ],
    [
      "OMS/WMS sync order",
      "uq_webhook_retry_pending_oms_wms_sync_order",
      (db) => enqueueOmsWmsSyncRetry(db, 10, "manual fix"),
    ],
    [
      "WMS shipment create order",
      "uq_webhook_retry_pending_wms_shipment_create_order",
      (db) => enqueueWmsShipmentCreateRetry(db, 15, "shipstation unavailable"),
    ],
    [
      "ShipStation shipment push",
      "uq_webhook_retry_pending_shipstation_shipment_push",
      (db) => enqueueShipStationShipmentPushRetry(db, 45, "shipstation unavailable"),
    ],
  ];

  it.each(retryScopeCases)(
    "treats a %s duplicate insert race as already enqueued",
    async (_label, constraint, enqueue) => {
      const { db, inserts } = makeDb({
        insertThrows: postgresUniqueViolation(constraint),
      });

      await expect(enqueue(db)).resolves.toBeUndefined();

      expect(db.insert).toHaveBeenCalledTimes(1);
      expect(inserts).toHaveLength(0);
    },
  );

  it("recognizes wrapped pg errors and constraint_name fields", async () => {
    const cause = postgresUniqueViolation(
      "uq_webhook_retry_pending_delayed_tracking_shipment",
      "constraint_name",
    );
    const wrapped = Object.assign(new Error("query failed"), { cause });
    const { db, inserts } = makeDb({ insertThrows: wrapped });

    await expect(enqueueDelayedTrackingPush(db, 77, 501)).resolves.toBeUndefined();

    expect(db.insert).toHaveBeenCalledTimes(1);
    expect(inserts).toHaveLength(0);
  });

  it("propagates unrelated unique violations", async () => {
    const { db } = makeDb({
      insertThrows: postgresUniqueViolation("users_email_key"),
    });

    await expect(enqueueDelayedTrackingPush(db, 77, 501)).rejects.toThrow(
      /users_email_key/,
    );
  });
});

describe("enqueueOmsWmsSyncRetry", () => {
  it("retains a bounded reservation failure cause on the initial durable handoff", async () => {
    const { db, inserts } = makeDb();
    const cause = Object.assign(new Error("could not serialize access"), { code: "40001" });
    await enqueueOmsWmsSyncRetry(db, 10, new Error("Reservation prerequisite failed", { cause }));
    expect(inserts[0]!.values.lastError)
      .toBe("Reservation prerequisite failed; caused by [40001] could not serialize access");
  });

  it("inserts an immediately due internal OMS/WMS sync row", async () => {
    const { db, inserts } = makeDb();
    const before = Date.now();

    await enqueueOmsWmsSyncRetry(db, 10, "manual fix");

    const after = Date.now();
    expect(inserts).toHaveLength(1);
    const row = inserts[0]!.values;
    expect(row.provider).toBe("internal");
    expect(row.topic).toBe("oms_wms_sync");
    expect(row.payload).toEqual({ omsOrderId: 10 });
    expect(row.status).toBe("pending");
    expect(row.attempts).toBe(0);
    expect(row.lastError).toBe("manual fix");
    expect(row.nextRetryAt).toBeInstanceOf(Date);
    const nextMs = (row.nextRetryAt as Date).getTime();
    expect(nextMs).toBeGreaterThanOrEqual(before - 50);
    expect(nextMs).toBeLessThanOrEqual(after + 50);
  });

  it("does not enqueue duplicate pending OMS/WMS sync rows for the same OMS order", async () => {
    const { db, inserts } = makeDb({
      executeRows: [{ rows: [{ id: 41 }] }],
    });

    await enqueueOmsWmsSyncRetry(db, 10, "manual fix");

    expect(inserts).toHaveLength(0);
  });

  it("rejects invalid OMS order ids", async () => {
    const { db, inserts } = makeDb();

    await expect(enqueueOmsWmsSyncRetry(db, 0, "bad")).rejects.toThrow(
      /positive integer/,
    );

    expect(inserts).toHaveLength(0);
  });
});

describe("enqueueWmsShipmentCreateRetry", () => {
  it("inserts an immediately due internal shipment-create row", async () => {
    const { db, inserts } = makeDb();
    const before = Date.now();

    await enqueueWmsShipmentCreateRetry(db, 200, "manual fix");

    const after = Date.now();
    expect(inserts).toHaveLength(1);
    const row = inserts[0]!.values;
    expect(row.provider).toBe("internal");
    expect(row.topic).toBe("wms_shipment_create");
    expect(row.payload).toEqual({ wmsOrderId: 200 });
    expect(row.status).toBe("pending");
    expect(row.attempts).toBe(0);
    expect(row.lastError).toBe("manual fix");
    expect(row.nextRetryAt).toBeInstanceOf(Date);
    const nextMs = (row.nextRetryAt as Date).getTime();
    expect(nextMs).toBeGreaterThanOrEqual(before - 50);
    expect(nextMs).toBeLessThanOrEqual(after + 50);
  });

  it("does not enqueue duplicate pending shipment-create rows for the same WMS order", async () => {
    const { db, inserts } = makeDb({
      executeRows: [{ rows: [{ id: 42 }] }],
    });

    await enqueueWmsShipmentCreateRetry(db, 200, "manual fix");

    expect(inserts).toHaveLength(0);
  });

  it("rejects invalid WMS order ids", async () => {
    const { db, inserts } = makeDb();

    await expect(enqueueWmsShipmentCreateRetry(db, 0, "bad")).rejects.toThrow(
      /positive integer/,
    );

    expect(inserts).toHaveLength(0);
  });
});

describe("enqueueShipStationShipmentPushRetry", () => {
  it("inserts an immediately due internal ShipStation shipment push row", async () => {
    const { db, inserts } = makeDb();

    await enqueueShipStationShipmentPushRetry(db, 300, "manual fix");

    expect(inserts).toHaveLength(1);
    const row = inserts[0]!.values;
    expect(row.provider).toBe("internal");
    expect(row.topic).toBe("shipstation_shipment_push");
    expect(row.payload).toEqual({ shipmentId: 300 });
    expect(row.status).toBe("pending");
    expect(row.attempts).toBe(0);
    expect(row.lastError).toBe("manual fix");
  });

  it("does not enqueue duplicate pending ShipStation shipment push rows", async () => {
    const { db, inserts } = makeDb({
      executeRows: [{ rows: [{ id: 42 }] }],
    });

    await enqueueShipStationShipmentPushRetry(db, 300, "manual fix");

    expect(inserts).toHaveLength(0);
  });

  it("does NOT re-enqueue a shipment already flagged requires_review (closes the side-door loop)", async () => {
    // execute call order inside enqueue: (1) hasPendingRetryForScope → no pending,
    // (2) requires_review guard → flagged. The guard must short-circuit the insert
    // so event-driven callers (wms-sync, address-change webhooks) can't reopen the
    // permanent-error loop on a shipment a human still needs to fix.
    const { db, inserts } = makeDb({
      executeRows: [{ rows: [] }, { rows: [{ "?column?": 1 }] }],
    });

    await enqueueShipStationShipmentPushRetry(db, 300, "wms-sync reconcile");

    expect(inserts).toHaveLength(0);
  });

  it("allows the exact-provider sweeper to reopen only an exhausted handoff", async () => {
    const { db, inserts } = makeDb({
      executeRows: [
        { rows: [] },
        { rows: [{ review_reason: "shipstation_push_retry_exhausted" }] },
      ],
    });

    await enqueueShipStationShipmentPushRetry(
      db,
      300,
      "exact provider order observed",
      { allowExhaustedRecovery: true },
    );

    expect(inserts).toHaveLength(1);
    expect(inserts[0]!.values.payload).toEqual({ shipmentId: 300 });
  });

  it("does not let exact-provider recovery bypass an unrelated review reason", async () => {
    const { db, inserts } = makeDb({
      executeRows: [
        { rows: [] },
        { rows: [{ review_reason: "permanent_push_failure: invalid address" }] },
      ],
    });

    await enqueueShipStationShipmentPushRetry(
      db,
      300,
      "exact provider order observed",
      { allowExhaustedRecovery: true },
    );

    expect(inserts).toHaveLength(0);
  });
  it("rejects invalid shipment ids", async () => {
    const { db, inserts } = makeDb();

    await expect(enqueueShipStationShipmentPushRetry(db, 0, "bad")).rejects.toThrow(
      /positive integer/,
    );

    expect(inserts).toHaveLength(0);
  });
});

describe("enqueueShippingEngineShipmentAmendRetry", () => {
  it("normalizes item ids and inserts one deterministic amendment command", async () => {
    const { db, executes } = makeDb();

    await enqueueShippingEngineShipmentAmendRetry(
      db,
      300,
      [42, 11, 42],
      "late order edit",
    );

    expect(executes).toHaveLength(1);
    const query = new PgDialect().sqlToQuery(executes[0]!);
    expect(query.sql).toContain("ON CONFLICT");
    expect(JSON.parse(String(query.params[0]))).toEqual({
      shipmentId: 300,
      shipmentItemIds: [11, 42],
      amendmentKey: "300:11,42",
    });
    expect(query.params[1]).toBe("late order edit");
  });

  it("propagates unrelated database conflicts to the coverage transaction", async () => {
    const conflict = postgresUniqueViolation("unrelated_index");
    const db = { execute: vi.fn().mockRejectedValue(conflict) };
    await expect(enqueueShippingEngineShipmentAmendRetry(db, 300, [11, 42])).rejects.toBe(conflict);
    await expect(enqueueShippingEngineShipmentQuantityAmendRetry(db, 300, 11)).rejects.toBe(conflict);
  });

  it("rejects empty or invalid item identities", async () => {
    const { db } = makeDb();

    await expect(
      enqueueShippingEngineShipmentAmendRetry(db, 300, []),
    ).rejects.toThrow(/positive integers/);
    await expect(
      enqueueShippingEngineShipmentAmendRetry(db, 300, [0]),
    ).rejects.toThrow(/positive integers/);
    await expect(
      enqueueShippingEngineShipmentAmendRetry(db, 300, [Number.MAX_SAFE_INTEGER + 1]),
    ).rejects.toThrow(/positive integers/);
  });
});
describe("enqueueShipStationHoldSyncRetry", () => {
  it("inserts an immediately due internal ShipStation hold sync row", async () => {
    const { db, inserts } = makeDb();

    await enqueueShipStationHoldSyncRetry(db, 202589, "hold", "manual repair");

    expect(inserts).toHaveLength(1);
    const row = inserts[0]!.values;
    expect(row.provider).toBe("internal");
    expect(row.topic).toBe("shipstation_hold_sync");
    expect(row.payload).toEqual({ wmsOrderId: 202589, requestedMode: "hold" });
    expect(row.status).toBe("pending");
    expect(row.attempts).toBe(0);
    expect(row.lastError).toBe("manual repair");
    expect(row.nextRetryAt).toBeInstanceOf(Date);
  });

  it("does not enqueue duplicate pending hold sync rows for the same WMS order", async () => {
    const { db, inserts } = makeDb({
      executeRows: [{ rows: [{ id: 42 }] }],
    });

    await enqueueShipStationHoldSyncRetry(db, 202589, "release", "operator retry");

    expect(inserts).toHaveLength(0);
  });

  it("rejects invalid WMS order ids", async () => {
    const { db, inserts } = makeDb();

    await expect(enqueueShipStationHoldSyncRetry(db, 0, "hold", "bad")).rejects.toThrow(
      /positive integer/,
    );

    expect(inserts).toHaveLength(0);
  });
});

describe("enqueueShipStationSortRankSyncRetry", () => {
  it("inserts an immediately due internal ShipStation sort-rank sync row", async () => {
    const { db, inserts } = makeDb();

    await enqueueShipStationSortRankSyncRetry(db, 202589, "manual repair");

    expect(inserts).toHaveLength(1);
    const row = inserts[0]!.values;
    expect(row.provider).toBe("internal");
    expect(row.topic).toBe("shipstation_sort_rank_sync");
    expect(row.payload).toEqual({ wmsOrderId: 202589 });
    expect(row.status).toBe("pending");
    expect(row.attempts).toBe(0);
    expect(row.lastError).toBe("manual repair");
    expect(row.nextRetryAt).toBeInstanceOf(Date);
  });

  it("does not enqueue duplicate pending sort-rank sync rows for the same WMS order", async () => {
    const { db, inserts } = makeDb({
      executeRows: [{ rows: [{ id: 42 }] }],
    });

    await enqueueShipStationSortRankSyncRetry(db, 202589, "operator retry");

    expect(inserts).toHaveLength(0);
  });

  it("rejects invalid WMS order ids", async () => {
    const { db, inserts } = makeDb();

    await expect(enqueueShipStationSortRankSyncRetry(db, 0, "bad")).rejects.toThrow(
      /positive integer/,
    );

    expect(inserts).toHaveLength(0);
  });
});

describe("requeueDeadWebhookRetry", () => {
  it("resets a dead retry row to pending", async () => {
    const { db } = makeDb();
    db.execute.mockResolvedValueOnce({
      rows: [{
        id: 99,
        provider: "internal",
        topic: "delayed_tracking_push",
        previous_status: "dead",
      }],
    });

    const result = await requeueDeadWebhookRetry(db, 99, "ops");

    expect(result).toEqual({
      retryQueueId: 99,
      provider: "internal",
      topic: "delayed_tracking_push",
      previousStatus: "dead",
      reusedPending: false,
    });
    expect(db.execute).toHaveBeenCalledTimes(1);
  });

  it("reuses an existing pending retry for the same webhook inbox event", async () => {
    const { db } = makeDb();
    db.execute
      .mockRejectedValueOnce({
        code: "23505",
        constraint: "uq_webhook_retry_pending_source_inbox",
      })
      .mockResolvedValueOnce({
        rows: [{
          id: 88,
          provider: "shopify",
          topic: "refunds/create",
          previous_status: "dead",
        }],
      });

    const result = await requeueDeadWebhookRetry(db, 99, "ops");

    expect(result).toEqual({
      retryQueueId: 88,
      provider: "shopify",
      topic: "refunds/create",
      previousStatus: "dead",
      reusedPending: true,
    });
    expect(db.execute).toHaveBeenCalledTimes(2);
  });

  it("returns not found when no retry row exists", async () => {
    const { db } = makeDb();
    db.execute
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] });

    await expect(requeueDeadWebhookRetry(db, 100, "ops")).rejects.toThrow(/not found/);
  });

  it("rejects rows that are not dead-lettered", async () => {
    const { db } = makeDb();
    db.execute
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ id: 101, provider: "shopify", topic: "orders/paid", status: "pending" }] });

    await expect(requeueDeadWebhookRetry(db, 101, "ops")).rejects.toThrow(/not dead-lettered/);
  });
});

describe("dispatchShipStationRetry :: happy path", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("calls processShipNotify with payload.resource_url and marks row success", async () => {
    const ship = vi.fn(async () => 1);
    const { db, updates } = makeDb({ shipStationService: { processShipNotify: ship } });

    const outcome = await dispatchShipStationRetry(db, {
      id: 501,
      provider: "shipstation",
      topic: "SHIP_NOTIFY",
      payload: { resource_url: "https://ss.example/shipments?batch=42" },
      attempts: 0,
    });

    expect(ship).toHaveBeenCalledTimes(1);
    expect(ship).toHaveBeenCalledWith("https://ss.example/shipments?batch=42");
    expect(outcome).toBe("success");

    // One UPDATE marking the row success
    expect(updates).toHaveLength(1);
    expect(updates[0]!.set.status).toBe("success");
    expect(updates[0]!.set.updatedAt).toBeInstanceOf(Date);
  });
});

describe("dispatchShipStationHoldSyncRetry", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("uses current WMS on_hold state instead of stale requested mode", async () => {
    const syncHold = vi.fn(async () => ({ touched: 1 }));
    const { db, updates } = makeDb({
      shipStationService: {
        processShipNotify: async () => 1,
        syncWmsOrderShipStationHoldState: syncHold,
      },
      executeRows: [{ rows: [{ id: 202589, order_number: "#57981", on_hold: 1 }] }],
    });

    const outcome = await dispatchShipStationHoldSyncRetry(db, {
      id: 701,
      provider: "internal",
      topic: "shipstation_hold_sync",
      payload: { wmsOrderId: 202589, requestedMode: "release" },
      attempts: 0,
    });

    expect(outcome).toBe("success");
    expect(syncHold).toHaveBeenCalledWith(202589, "hold");
    expect(updates[0]!.set.status).toBe("success");
  });

  it("releases ShipStation when current WMS on_hold state is cleared", async () => {
    const syncHold = vi.fn(async () => ({ touched: 1 }));
    const { db } = makeDb({
      shipStationService: {
        processShipNotify: async () => 1,
        syncWmsOrderShipStationHoldState: syncHold,
      },
      executeRows: [{ rows: [{ id: 202589, order_number: "#57981", on_hold: 0 }] }],
    });

    const outcome = await dispatchShipStationHoldSyncRetry(db, {
      id: 702,
      provider: "internal",
      topic: "shipstation_hold_sync",
      payload: { wmsOrderId: 202589, requestedMode: "hold" },
      attempts: 0,
    });

    expect(outcome).toBe("success");
    expect(syncHold).toHaveBeenCalledWith(202589, "release");
  });

  it("keeps the row pending when the ShipStation service is not wired", async () => {
    const { db, updates } = makeDb({
      shipStationService: { processShipNotify: async () => 1 },
    });

    const outcome = await dispatchShipStationHoldSyncRetry(db, {
      id: 703,
      provider: "internal",
      topic: "shipstation_hold_sync",
      payload: { wmsOrderId: 202589, requestedMode: "hold" },
      attempts: 0,
    });

    expect(outcome).toBe("pending");
    expect(updates[0]!.set.lastError).toMatch(/engine not available for hold sync/);
  });
});

describe("dispatchShipStationSortRankSyncRetry", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("pushes the current WMS sort_rank into active ShipStation orders", async () => {
    const updateSortRank = vi.fn(async () => ({ touched: 2 }));
    const { db, updates } = makeDb({
      shipStationService: {
        processShipNotify: async () => 1,
        updateSortRank,
      },
      executeRows: [{
        rows: [{
          id: 202589,
          order_number: "#57981",
          sort_rank: "0-1-9849-000876-1716767831",
        }],
      }],
    });

    const outcome = await dispatchShipStationSortRankSyncRetry(db, {
      id: 801,
      provider: "internal",
      topic: "shipstation_sort_rank_sync",
      payload: { wmsOrderId: 202589 },
      attempts: 0,
    });

    expect(outcome).toBe("success");
    expect(updateSortRank).toHaveBeenCalledWith(202589);
    expect(updates[0]!.set.status).toBe("success");
  });

  it("keeps the row pending when the ShipStation service is not wired", async () => {
    const { db, updates } = makeDb({
      shipStationService: { processShipNotify: async () => 1 },
    });

    const outcome = await dispatchShipStationSortRankSyncRetry(db, {
      id: 802,
      provider: "internal",
      topic: "shipstation_sort_rank_sync",
      payload: { wmsOrderId: 202589 },
      attempts: 0,
    });

    expect(outcome).toBe("pending");
    expect(updates[0]!.set.status).toBeUndefined();
    expect(updates[0]!.set.lastError).toMatch(/engine not available for sort-rank sync/);
  });

  it("records a retry failure when the WMS row has no sort_rank", async () => {
    const updateSortRank = vi.fn(async () => ({ touched: 0 }));
    const { db, updates } = makeDb({
      shipStationService: {
        processShipNotify: async () => 1,
        updateSortRank,
      },
      executeRows: [{ rows: [{ id: 202589, order_number: "#57981", sort_rank: null }] }],
    });

    const outcome = await dispatchShipStationSortRankSyncRetry(db, {
      id: 803,
      provider: "internal",
      topic: "shipstation_sort_rank_sync",
      payload: { wmsOrderId: 202589 },
      attempts: 0,
    });

    expect(outcome).toBe("pending");
    expect(updateSortRank).not.toHaveBeenCalled();
    expect(updates[0]!.set.status).toBe("pending");
    expect(updates[0]!.set.lastError).toMatch(/has no sort_rank/);
  });

  it("retries when ShipStation updateSortRank throws", async () => {
    const updateSortRank = vi.fn(async () => {
      throw new Error("ShipStation unavailable");
    });
    const { db, updates } = makeDb({
      shipStationService: {
        processShipNotify: async () => 1,
        updateSortRank,
      },
      executeRows: [{
        rows: [{
          id: 202589,
          order_number: "#57981",
          sort_rank: "0-1-9849-000876-1716767831",
        }],
      }],
    });

    const outcome = await dispatchShipStationSortRankSyncRetry(db, {
      id: 804,
      provider: "internal",
      topic: "shipstation_sort_rank_sync",
      payload: { wmsOrderId: 202589 },
      attempts: 0,
    });

    expect(outcome).toBe("pending");
    expect(updates[0]!.set.status).toBe("pending");
    expect(updates[0]!.set.lastError).toBe("ShipStation unavailable");
  });

  it("dead-letters malformed payloads", async () => {
    const { db, updates } = makeDb();

    const outcome = await dispatchShipStationSortRankSyncRetry(db, {
      id: 805,
      provider: "internal",
      topic: "shipstation_sort_rank_sync",
      payload: { wmsOrderId: 0 },
      attempts: 0,
    });

    expect(outcome).toBe("malformed");
    expect(updates[0]!.set.status).toBe("dead");
    expect(updates[0]!.set.lastError).toMatch(/missing or invalid/);
  });
});

describe("dispatchEbayWebhookRetry", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reingests the order and marks the retry row successful", async () => {
    const omsService = { name: "oms" };
    const ebayApiClient = { name: "ebay" };
    const reingest = vi.fn(async () => ({ status: "ingested", omsOrderId: 123 }));
    const { db, updates } = makeDb({
      ebayReplay: { omsService, ebayApiClient, reingestEbayOrder: reingest },
    });

    const outcome = await dispatchEbayWebhookRetry(db, {
      id: 901,
      provider: "ebay",
      topic: "ORDER.CREATED",
      payload: { notification: { data: { orderId: "12-34567-89012" } } },
      attempts: 0,
    });

    expect(outcome).toBe("success");
    expect(reingest).toHaveBeenCalledWith("12-34567-89012", omsService, ebayApiClient);
    expect(updates).toHaveLength(1);
    expect(updates[0]!.set.status).toBe("success");
  });

  it("marks the source inbox row succeeded when a replay retry succeeds", async () => {
    const reingest = vi.fn(async () => ({ status: "already_existed", omsOrderId: 124 }));
    const { db, executes } = makeDb({
      ebayReplay: {
        omsService: {},
        ebayApiClient: {},
        reingestEbayOrder: reingest,
      },
    });

    const outcome = await dispatchEbayWebhookRetry(db, {
      id: 904,
      provider: "ebay",
      topic: "ORDER.CREATED",
      payload: { notification: { data: { orderId: "12-34567-89012" } } },
      attempts: 0,
      sourceInboxId: 55,
    });

    expect(outcome).toBe("success");
    expect(db.execute).toHaveBeenCalledTimes(1);
    expect(executes).toHaveLength(1);
  });

  it("keeps the row pending without burning an attempt when boot has not wired eBay replay", async () => {
    const { db, updates } = makeDb({ ebayReplay: null });

    const outcome = await dispatchEbayWebhookRetry(db, {
      id: 902,
      provider: "ebay",
      topic: "ORDER.CREATED",
      payload: { notification: { data: { orderId: "12-34567-89012" } } },
      attempts: 3,
    });

    expect(outcome).toBe("pending");
    expect(updates).toHaveLength(1);
    expect(updates[0]!.set.lastError).toMatch(/eBay replay service not available/);
    expect(updates[0]!.set.attempts).toBeUndefined();
    expect(updates[0]!.set.status).toBeUndefined();
  });

  it("dead-letters malformed eBay rows immediately", async () => {
    const reingest = vi.fn();
    const { db, updates } = makeDb({
      ebayReplay: {
        omsService: {},
        ebayApiClient: {},
        reingestEbayOrder: reingest,
      },
    });

    const outcome = await dispatchEbayWebhookRetry(db, {
      id: 903,
      provider: "ebay",
      topic: "ORDER.CREATED",
      payload: { notification: { data: {} } },
      attempts: 0,
    });

    expect(outcome).toBe("malformed");
    expect(reingest).not.toHaveBeenCalled();
    expect(updates).toHaveLength(1);
    expect(updates[0]!.set.status).toBe("dead");
    expect(updates[0]!.set.lastError).toMatch(/orderId missing/);
  });

  it("marks the source inbox row dead when replay payload is malformed", async () => {
    const { db, executes } = makeDb();

    const outcome = await dispatchEbayWebhookRetry(db, {
      id: 905,
      provider: "ebay",
      topic: "ORDER.CREATED",
      payload: { notification: { data: {} } },
      attempts: 0,
      sourceInboxId: 56,
    });

    expect(outcome).toBe("malformed");
    expect(db.execute).toHaveBeenCalledTimes(1);
    expect(executes).toHaveLength(1);
  });
});

describe("dispatchOmsWmsSyncRetry", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("retains the inner reservation error after retries are exhausted", async () => {
    const sync = vi.fn(async () => {
      throw new Error("Reservation prerequisite failed", {
        cause: Object.assign(new Error("could not serialize access"), { code: "40001" }),
      });
    });
    const { db, updates } = makeDb({ wmsSync: { syncOmsOrderToWms: sync } });
    expect(await dispatchOmsWmsSyncRetry(db, {
      id: 914, provider: "internal", topic: "oms_wms_sync", payload: { omsOrderId: 10 }, attempts: 4,
    })).toBe("dead");
    expect(updates[0]!.set.lastError)
      .toBe("Reservation prerequisite failed; caused by [40001] could not serialize access");
  });

  it("calls syncOmsOrderToWms and marks the row successful", async () => {
    const sync = vi.fn(async () => 200);
    const { db, updates } = makeDb({ wmsSync: { syncOmsOrderToWms: sync } });

    const outcome = await dispatchOmsWmsSyncRetry(db, {
      id: 910,
      provider: "internal",
      topic: "oms_wms_sync",
      payload: { omsOrderId: 10 },
      attempts: 0,
    });

    expect(outcome).toBe("success");
    expect(sync).toHaveBeenCalledWith(10);
    expect(updates).toHaveLength(1);
    expect(updates[0]!.set.status).toBe("success");
  });

  it("treats a null (intentional skip) as a no-op success, NOT a failure/dead-letter", async () => {
    // syncOmsOrderToWms returns null when it deliberately skips an order that is already
    // fulfilled out-of-band (no WMS order needed). That must mark the row successful —
    // never re-queue or dead-letter it. (Regression guard for the false-dead-letter bug.)
    const sync = vi.fn(async () => null);
    const { db, updates } = makeDb({ wmsSync: { syncOmsOrderToWms: sync } });

    const outcome = await dispatchOmsWmsSyncRetry(db, {
      id: 913,
      provider: "internal",
      topic: "oms_wms_sync",
      payload: { omsOrderId: 215693 },
      attempts: 4, // even at the brink of dead-lettering, a skip is a success
    });

    expect(outcome).toBe("success");
    expect(sync).toHaveBeenCalledWith(215693);
    expect(updates).toHaveLength(1);
    expect(updates[0]!.set.status).toBe("success");
  });

  it("retries (does not succeed) when syncOmsOrderToWms throws a genuine error", async () => {
    const sync = vi.fn(async () => {
      throw new Error("db exploded");
    });
    const { db, updates } = makeDb({ wmsSync: { syncOmsOrderToWms: sync } });

    const outcome = await dispatchOmsWmsSyncRetry(db, {
      id: 914,
      provider: "internal",
      topic: "oms_wms_sync",
      payload: { omsOrderId: 10 },
      attempts: 0,
    });

    expect(outcome).toBe("pending"); // attempts 0 -> 1, retried (not dead, not success)
    expect(updates[0]!.set.status).not.toBe("success");
    expect(updates.some((u) => /db exploded/.test(String(u.set.lastError ?? "")))).toBe(true);
  });

  it("keeps pending without incrementing attempts when WMS sync is not wired", async () => {
    const { db, updates } = makeDb({ wmsSync: null });

    const outcome = await dispatchOmsWmsSyncRetry(db, {
      id: 911,
      provider: "internal",
      topic: "oms_wms_sync",
      payload: { omsOrderId: 10 },
      attempts: 3,
    });

    expect(outcome).toBe("pending");
    expect(updates).toHaveLength(1);
    expect(updates[0]!.set.lastError).toMatch(/WMS sync service not available/);
    expect(updates[0]!.set.attempts).toBeUndefined();
    expect(updates[0]!.set.status).toBeUndefined();
  });

  it("dead-letters malformed payloads immediately", async () => {
    const sync = vi.fn();
    const { db, updates } = makeDb({ wmsSync: { syncOmsOrderToWms: sync } });

    const outcome = await dispatchOmsWmsSyncRetry(db, {
      id: 912,
      provider: "internal",
      topic: "oms_wms_sync",
      payload: { omsOrderId: "10" as any },
      attempts: 0,
    });

    expect(outcome).toBe("malformed");
    expect(sync).not.toHaveBeenCalled();
    expect(updates[0]!.set.status).toBe("dead");
    expect(updates[0]!.set.lastError).toMatch(/omsOrderId missing or invalid/);
  });
});

describe("dispatchWmsShipmentCreateRetry", () => {
  beforeEach(() => {
    createShipmentForOrderMock.mockReset();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("loads the WMS order/items, creates a shipment, and marks success", async () => {
    createShipmentForOrderMock.mockResolvedValue({ shipmentId: 300, created: true });
    const { db, updates } = makeDb();
    db.execute
      .mockResolvedValueOnce({ rows: [{ id: 200, channel_id: 7 }] })
      .mockResolvedValueOnce({ rows: [
        { id: 901, quantity: 2, product_variant_id: 50 },
        { id: 902, quantity: 1, product_variant_id: null },
      ] });

    const outcome = await dispatchWmsShipmentCreateRetry(db, {
      id: 913,
      provider: "internal",
      topic: "wms_shipment_create",
      payload: { wmsOrderId: 200 },
      attempts: 0,
    });

    expect(outcome).toBe("success");
    expect(createShipmentForOrderMock).toHaveBeenCalledWith(
      db,
      200,
      7,
      [
        { id: 901, quantity: 2, productVariantId: 50 },
        { id: 902, quantity: 1, productVariantId: null },
      ],
    );
    expect(updates[0]!.set.status).toBe("success");
  });

  it("allows remediation when all existing outbound shipments are voided", () => {
    expect(WEBHOOK_RETRY_WORKER_SRC).toMatch(
      /WHERE os\.order_id = wo\.id\s+AND os\.status <> 'voided'/,
    );
  });

  it("marks success when the order no longer needs shipment remediation", async () => {
    const { db, updates } = makeDb();
    db.execute.mockResolvedValueOnce({ rows: [] });

    const outcome = await dispatchWmsShipmentCreateRetry(db, {
      id: 914,
      provider: "internal",
      topic: "wms_shipment_create",
      payload: { wmsOrderId: 201 },
      attempts: 0,
    });

    expect(outcome).toBe("success");
    expect(createShipmentForOrderMock).not.toHaveBeenCalled();
    expect(updates[0]!.set.status).toBe("success");
  });

  it("dead-letters malformed payloads immediately", async () => {
    const { db, updates } = makeDb();

    const outcome = await dispatchWmsShipmentCreateRetry(db, {
      id: 915,
      provider: "internal",
      topic: "wms_shipment_create",
      payload: { wmsOrderId: "201" as any },
      attempts: 0,
    });

    expect(outcome).toBe("malformed");
    expect(createShipmentForOrderMock).not.toHaveBeenCalled();
    expect(updates[0]!.set.status).toBe("dead");
    expect(updates[0]!.set.lastError).toMatch(/wmsOrderId missing or invalid/);
  });
});

describe("shipment amendments owned by an active order edit", () => {
  it.each([
    {
      topic: "shipping_engine_shipment_amend",
      payload: { shipmentId: 300, shipmentItemIds: [11, 42], amendmentKey: "300:11,42" },
      dispatch: dispatchShippingEngineShipmentAmendRetry,
    },
    {
      topic: SHIPPING_ENGINE_SHIPMENT_QUANTITY_AMEND_TOPIC,
      payload: { shipmentId: 300, shipmentItemId: 11, amendmentKey: "300:11" },
      dispatch: dispatchShippingEngineShipmentQuantityAmendRetry,
    },
  ])("defers $topic without exhausting attempts and resumes after release", async ({ topic, payload, dispatch }) => {
    const amend = vi.fn()
      .mockRejectedValueOnce(new OrderEditError("ORDER_EDIT_PROVIDER_HELD", "Edit owns this shipment."))
      .mockResolvedValueOnce({ state: "already_applied", providerStatus: "awaiting_shipment" });
    const { db, updates, executes } = makeDb({
      shippingEngine: { appendShipmentItems: amend, setShipmentItemQuantity: amend },
    });
    const item = {
      id: 960, provider: "internal", topic, payload, attempts: 4,
      claimLeaseUntil: new Date(Date.now() + 60_000),
    };
    expect(await dispatch(db, item)).toBe("pending");
    expect(updates).toHaveLength(1);
    expect(updates[0]!.set).toMatchObject({ status: "pending", lastError: "Edit owns this shipment." });
    expect(updates[0]!.set.attempts).toBeUndefined();
    expect(updates[0]!.set.nextRetryAt.getTime()).toBeGreaterThan(Date.now());
    expect(executes).toHaveLength(0);
    expect(await dispatch(db, item)).toBe("success");
    expect(updates[1]!.set.status).toBe("success");
  });
});

describe("dispatchShippingEngineShipmentAmendRetry", () => {
  beforeEach(() => {
    movePendingShipmentItemsMock.mockReset();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("marks the command successful after the provider verifies the appended items", async () => {
    const appendShipmentItems = vi.fn().mockResolvedValue({
      state: "applied",
      providerStatus: "awaiting_shipment",
    });
    const { db, updates } = makeDb({
      shippingEngine: { appendShipmentItems },
    });

    const outcome = await dispatchShippingEngineShipmentAmendRetry(db, {
      id: 960,
      provider: "internal",
      topic: "shipping_engine_shipment_amend",
      payload: {
        shipmentId: 300,
        shipmentItemIds: [11, 42],
        amendmentKey: "300:11,42",
      },
      attempts: 0,
    });

    expect(outcome).toBe("success");
    expect(appendShipmentItems).toHaveBeenCalledWith({
      shipmentId: 300,
      shipmentItemIds: [11, 42],
    });
    expect(movePendingShipmentItemsMock).not.toHaveBeenCalled();
    expect(updates.some((update) => update.set.status === "success")).toBe(true);
  });

  it("atomically moves pending rows to one residual package when the provider order is locked", async () => {
    const appendShipmentItems = vi.fn().mockResolvedValue({
      state: "not_editable",
      providerStatus: "shipped",
    });
    movePendingShipmentItemsMock.mockResolvedValue({
      sourceShipmentId: 300,
      residualShipmentId: 901,
      shipmentItemIds: [11, 42],
      movedQuantity: 2,
      alreadyMoved: false,
      nextAction: "push",
    });
    const { db, inserts, updates } = makeDb({
      shippingEngine: { appendShipmentItems },
      transaction: true,
    });

    const outcome = await dispatchShippingEngineShipmentAmendRetry(db, {
      id: 961,
      provider: "internal",
      topic: "shipping_engine_shipment_amend",
      payload: {
        shipmentId: 300,
        shipmentItemIds: [42, 11],
        amendmentKey: "300:11,42",
      },
      attempts: 0,
    });

    expect(outcome).toBe("success");
    expect(db.transaction).toHaveBeenCalledTimes(1);
    expect(movePendingShipmentItemsMock).toHaveBeenCalledWith(
      db,
      300,
      [11, 42],
      { useXactLock: true },
    );
    expect(inserts.some((insert) =>
      insert.values.topic === "shipstation_shipment_push" &&
      insert.values.payload?.shipmentId === 901,
    )).toBe(true);
    expect(updates.some((update) => update.set.status === "success")).toBe(true);
  });

  it("amends an existing queued residual instead of creating another package", async () => {
    const appendShipmentItems = vi.fn().mockResolvedValue({
      state: "not_editable",
      providerStatus: "shipped",
    });
    movePendingShipmentItemsMock.mockResolvedValue({
      sourceShipmentId: 300,
      residualShipmentId: 901,
      shipmentItemIds: [11, 42],
      movedQuantity: 2,
      alreadyMoved: false,
      nextAction: "amend",
    });
    const { db, inserts, executes } = makeDb({
      shippingEngine: { appendShipmentItems },
      transaction: true,
    });

    const outcome = await dispatchShippingEngineShipmentAmendRetry(db, {
      id: 964,
      provider: "internal",
      topic: "shipping_engine_shipment_amend",
      payload: {
        shipmentId: 300,
        shipmentItemIds: [11, 42],
        amendmentKey: "300:11,42",
      },
      attempts: 0,
    });

    expect(outcome).toBe("success");
    expect(executes).toHaveLength(1);
    const statement = new PgDialect().sqlToQuery(executes[0]!);
    expect(statement.sql).toContain("shipping_engine_shipment_amend");
    expect(JSON.parse(String(statement.params[0]))).toEqual({
      shipmentId: 901,
      shipmentItemIds: [11, 42],
      amendmentKey: "901:11,42",
    });
    expect(inserts.some((insert) =>
      insert.values.topic === "shipstation_shipment_push",
    )).toBe(false);
  });
  it("keeps transient provider failures retryable without moving package membership", async () => {
    const appendShipmentItems = vi.fn().mockRejectedValue(
      new Error("ShipStation timeout"),
    );
    const { db, updates } = makeDb({
      shippingEngine: { appendShipmentItems },
    });

    const outcome = await dispatchShippingEngineShipmentAmendRetry(db, {
      id: 962,
      provider: "internal",
      topic: "shipping_engine_shipment_amend",
      payload: {
        shipmentId: 300,
        shipmentItemIds: [11],
        amendmentKey: "300:11",
      },
      attempts: 0,
    });

    expect(outcome).toBe("pending");
    expect(movePendingShipmentItemsMock).not.toHaveBeenCalled();
    expect(updates[0]!.set).toMatchObject({
      attempts: 1,
      status: "pending",
      lastError: "ShipStation timeout",
    });
  });

  it("dead-letters a payload whose amendment key does not match its item ids", async () => {
    const appendShipmentItems = vi.fn();
    const { db, updates } = makeDb({
      shippingEngine: { appendShipmentItems },
    });

    const outcome = await dispatchShippingEngineShipmentAmendRetry(db, {
      id: 963,
      provider: "internal",
      topic: "shipping_engine_shipment_amend",
      payload: {
        shipmentId: 300,
        shipmentItemIds: [11],
        amendmentKey: "300:42",
      },
      attempts: 0,
    });

    expect(outcome).toBe("malformed");
    expect(appendShipmentItems).not.toHaveBeenCalled();
    expect(updates[0]!.set.status).toBe("dead");
  });
});
describe("dispatchShipStationShipmentPushRetry", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("pushes the WMS shipment to ShipStation and marks success", async () => {
    const pushShipment = vi.fn().mockResolvedValue({ shipstationOrderId: 123 });
    const { db, updates } = makeDb({
      shipStationService: {
        processShipNotify: vi.fn(),
        pushShipment,
      },
    });

    const outcome = await dispatchShipStationShipmentPushRetry(db, {
      id: 950,
      provider: "internal",
      topic: "shipstation_shipment_push",
      payload: { shipmentId: 300 },
      attempts: 0,
    });

    expect(outcome).toBe("success");
    expect(pushShipment).toHaveBeenCalledWith(300);
    expect(updates[0]!.set.status).toBe("success");
  });

  it("keeps the row pending when ShipStation push service is not wired", async () => {
    const { db, updates } = makeDb({
      shipStationService: {
        processShipNotify: vi.fn(),
      },
    });

    const outcome = await dispatchShipStationShipmentPushRetry(db, {
      id: 951,
      provider: "internal",
      topic: "shipstation_shipment_push",
      payload: { shipmentId: 300 },
      attempts: 0,
    });

    expect(outcome).toBe("pending");
    expect(updates[0]!.set.lastError).toMatch(/shipping engine not available/);
    expect(updates[0]!.set.status).toBeUndefined();
  });

  it("records retry failure when ShipStation push throws", async () => {
    const pushShipment = vi.fn().mockRejectedValue(new Error("ShipStation 500"));
    const { db, updates } = makeDb({
      shipStationService: {
        processShipNotify: vi.fn(),
        pushShipment,
      },
    });

    const outcome = await dispatchShipStationShipmentPushRetry(db, {
      id: 952,
      provider: "internal",
      topic: "shipstation_shipment_push",
      payload: { shipmentId: 300 },
      attempts: 0,
    });

    expect(outcome).toBe("pending");
    expect(pushShipment).toHaveBeenCalledWith(300);
    expect(updates[0]!.set).toMatchObject({
      attempts: 1,
      status: "pending",
      lastError: "ShipStation 500",
    });
  });

  it("treats SS_PUSH_INVALID_SHIPMENT as PERMANENT: flags requires_review, dead-letters, does not retry", async () => {
    const pushShipment = vi.fn().mockRejectedValue(
      new ShipStationPushError("order has no shipping_address", {
        code: SS_PUSH_INVALID_SHIPMENT,
        shipmentId: 300,
        field: "order.shipping_address",
      }),
    );
    const { db, updates, executes } = makeDb({
      shipStationService: { processShipNotify: vi.fn(), pushShipment },
    });

    const outcome = await dispatchShipStationShipmentPushRetry(db, {
      id: 953,
      provider: "internal",
      topic: "shipstation_shipment_push",
      payload: { shipmentId: 300 },
      attempts: 0,
    });

    // Dead immediately — NOT retried (status must not be 'pending', no attempts bump).
    expect(outcome).toBe("dead");
    // The retry row is marked dead in one shot (not attempts+1 → pending).
    const deadUpdate = updates.find((u) => u.set.status === "dead");
    expect(deadUpdate).toBeDefined();
    expect(updates.some((u) => u.set.status === "pending")).toBe(false);
    // The shipment was flagged requires_review via a raw UPDATE (guarded to
    // non-terminal status). We can't introspect the sql template easily, but
    // exactly one execute (the requires_review stamp) should have fired before
    // the inbox mirror; assert at least the stamp ran.
    expect(executes.length).toBeGreaterThanOrEqual(1);
  });

  it("defers a shipment push owned by an order edit without exhausting retry attempts or flagging review", async () => {
    const pushShipment = vi.fn()
      .mockRejectedValueOnce(new OrderEditError("ORDER_EDIT_PROVIDER_HELD", "This order is held for an edit; ordinary shipment pushes cannot resume it."))
      .mockResolvedValueOnce({ shipstationOrderId: 123 });
    const { db, updates, executes } = makeDb({
      shipStationService: { processShipNotify: vi.fn(), pushShipment },
      transaction: true,
    });
    const item = {
      id: 956,
      provider: "internal",
      topic: "shipstation_shipment_push",
      payload: { shipmentId: 300 },
      attempts: 4,
      claimLeaseUntil: new Date(Date.now() + 60_000),
    };
    expect(await dispatchShipStationShipmentPushRetry(db, item)).toBe("pending");
    expect(updates[0]!.set.status).toBe("pending");
    expect(updates[0]!.set.attempts).toBeUndefined();
    expect(updates[0]!.set.nextRetryAt.getTime()).toBeGreaterThan(Date.now());
    expect(executes).toHaveLength(0);
    expect(await dispatchShipStationShipmentPushRetry(db, item)).toBe("success");
    expect(updates[1]!.set.status).toBe("success");
  });

  it("atomically flags a shipment for review when transient handoff retries are exhausted", async () => {
    const pushShipment = vi.fn().mockRejectedValue(
      new Error("ShipStation timeout after provider uncertainty"),
    );
    const { db, updates, executes } = makeDb({
      shipStationService: { processShipNotify: vi.fn(), pushShipment },
      transaction: true,
    });

    const outcome = await dispatchShipStationShipmentPushRetry(db, {
      id: 955,
      provider: "internal",
      topic: "shipstation_shipment_push",
      payload: { shipmentId: 300 },
      attempts: 4,
    });

    expect(outcome).toBe("dead");
    expect(db.transaction).toHaveBeenCalledTimes(1);
    expect(updates[0]!.set).toMatchObject({ attempts: 5, status: "dead" });
    expect(executes.map(sqlText).join("\n")).toMatch(
      /shipstation_push_retry_exhausted/,
    );
  });

  it("does NOT permanently-fail a transient (non-SS_PUSH_INVALID_SHIPMENT) error", async () => {
    const pushShipment = vi.fn().mockRejectedValue(
      new ShipStationPushError("ShipStation API 503", { code: "SS_PUSH_TRANSIENT", shipmentId: 300 }),
    );
    const { db, updates } = makeDb({
      shipStationService: { processShipNotify: vi.fn(), pushShipment },
    });

    const outcome = await dispatchShipStationShipmentPushRetry(db, {
      id: 954,
      provider: "internal",
      topic: "shipstation_shipment_push",
      payload: { shipmentId: 300 },
      attempts: 0,
    });

    // Unknown code → normal retry path (pending), not the permanent branch.
    expect(outcome).toBe("pending");
    expect(updates[0]!.set).toMatchObject({ attempts: 1, status: "pending" });
  });
});

describe("dispatchShipStationRetry :: malformed payload", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("dead-letters immediately when resource_url is missing", async () => {
    const ship = vi.fn();
    const { db, updates } = makeDb({ shipStationService: { processShipNotify: ship } });

    const outcome = await dispatchShipStationRetry(db, {
      id: 777,
      provider: "shipstation",
      topic: "SHIP_NOTIFY",
      payload: {} as any,
      attempts: 0,
    });

    expect(outcome).toBe("malformed");
    expect(ship).not.toHaveBeenCalled();
    expect(updates).toHaveLength(1);
    expect(updates[0]!.set.status).toBe("dead");
    expect(String(updates[0]!.set.lastError)).toContain("malformed payload");
  });

  it("dead-letters when payload is null", async () => {
    const { db, updates } = makeDb({ shipStationService: { processShipNotify: vi.fn() } });

    const outcome = await dispatchShipStationRetry(db, {
      id: 778,
      provider: "shipstation",
      topic: "SHIP_NOTIFY",
      payload: null as any,
      attempts: 0,
    });

    expect(outcome).toBe("malformed");
    expect(updates[0]!.set.status).toBe("dead");
  });
});

describe("dispatchShipStationRetry :: failure path", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("increments attempts and pushes next_retry_at forward on a transient failure", async () => {
    const ship = vi.fn(async () => {
      throw new Error("SS 503");
    });
    const { db, updates } = makeDb({ shipStationService: { processShipNotify: ship } });

    const before = Date.now();
    const outcome = await dispatchShipStationRetry(db, {
      id: 42,
      provider: "shipstation",
      topic: "SHIP_NOTIFY",
      payload: { resource_url: "https://ss.example/x" },
      attempts: 1, // → becomes 2, still < MAX_ATTEMPTS (5)
    });
    const after = Date.now();

    expect(outcome).toBe("pending");
    expect(updates).toHaveLength(1);
    expect(updates[0]!.set.status).toBe("pending");
    expect(updates[0]!.set.attempts).toBe(2);
    expect(updates[0]!.set.lastError).toBe("SS 503");

    // Backoff is 2^attempts minutes = 2^2 = 4 minutes from now
    const nextMs = (updates[0]!.set.nextRetryAt as Date).getTime();
    expect(nextMs).toBeGreaterThanOrEqual(before + 4 * 60_000 - 50);
    expect(nextMs).toBeLessThanOrEqual(after + 4 * 60_000 + 50);
  });

  it("marks the row dead when attempts reach MAX_ATTEMPTS (5)", async () => {
    const ship = vi.fn(async () => {
      throw new Error("still failing");
    });
    const { db, updates } = makeDb({ shipStationService: { processShipNotify: ship } });

    const outcome = await dispatchShipStationRetry(db, {
      id: 99,
      provider: "shipstation",
      topic: "SHIP_NOTIFY",
      payload: { resource_url: "https://ss.example/x" },
      attempts: 4, // → becomes 5, exactly MAX_ATTEMPTS
    });

    expect(outcome).toBe("dead");
    expect(updates[0]!.set.status).toBe("dead");
    expect(updates[0]!.set.attempts).toBe(5);
    expect(updates[0]!.set.lastError).toBe("still failing");
  });
});

describe("dispatchShipStationRetry :: service not wired", () => {
  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("records a transient failure (not dead) when db.__shipStationService is missing", async () => {
    const { db, updates } = makeDb({ shipStationService: null });

    const outcome = await dispatchShipStationRetry(db, {
      id: 1,
      provider: "shipstation",
      topic: "SHIP_NOTIFY",
      payload: { resource_url: "https://ss.example/x" },
      attempts: 0,
    });

    // attempts becomes 1, not yet at MAX_ATTEMPTS (5) → pending
    expect(outcome).toBe("pending");
    expect(updates[0]!.set.status).toBe("pending");
    expect(updates[0]!.set.attempts).toBe(1);
    expect(String(updates[0]!.set.lastError)).toMatch(/shipping engine not available/i);
  });
});

// ─── recordRetryFailure tests ────────────────────────────────────────

describe("recordRetryFailure :: MAX_ATTEMPTS boundary", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("keeps row pending at attempts=4 with backoff=2^4 minutes", async () => {
    const { db, updates } = makeDb();
    const before = Date.now();

    const result = await recordRetryFailure(db, { id: 1, attempts: 3 }, "boom");

    const after = Date.now();
    expect(result.attempts).toBe(4);
    expect(result.status).toBe("pending");
    const expectedDelayMs = Math.pow(2, 4) * 60_000;
    expect(result.nextRetryAt.getTime()).toBeGreaterThanOrEqual(before + expectedDelayMs - 50);
    expect(result.nextRetryAt.getTime()).toBeLessThanOrEqual(after + expectedDelayMs + 50);

    expect(updates[0]!.set.status).toBe("pending");
    expect(updates[0]!.set.attempts).toBe(4);
    expect(updates[0]!.set.lastError).toBe("boom");
  });

  it("marks row dead exactly when attempts would reach 5", async () => {
    const { db, updates } = makeDb();
    const result = await recordRetryFailure(db, { id: 1, attempts: 4 }, "final");
    expect(result.status).toBe("dead");
    expect(result.attempts).toBe(5);
    expect(updates[0]!.set.status).toBe("dead");
  });

  it("emits CRITICAL: log on dead-letter for shopify_fulfillment_push topic", async () => {
    const errSpy = spyLoggerJson("error");
    const { db } = makeDb();
    await recordRetryFailure(
      db,
      { id: 88, attempts: 4 },
      "final boom",
      { topic: "shopify_fulfillment_push", shipmentId: 501 },
    );
    const critical = errSpy.mock.calls.find((args) =>
      String(args[0] ?? "").includes("CRITICAL:"),
    );
    expect(critical).toBeDefined();
    expect(String(critical![0])).toContain(
      "CRITICAL: Shopify Fulfillment Push Dead-Lettered",
    );
    expect(String(critical![0])).toContain("Shipment ID: 501");
    expect(String(critical![0])).toContain("Queue Row ID: 88");
    expect(String(critical![0])).toContain("Attempts: 5");
    expect(String(critical![0])).toContain("final boom");
  });

  it("does NOT emit CRITICAL on transient failures (status=pending)", async () => {
    const errSpy = spyLoggerJson("error");
    const { db } = makeDb();
    await recordRetryFailure(
      db,
      { id: 12, attempts: 1 },
      "transient",
      { topic: "shopify_fulfillment_push", shipmentId: 9 },
    );
    const critical = errSpy.mock.calls.find((args) =>
      String(args[0] ?? "").includes("CRITICAL:"),
    );
    expect(critical).toBeUndefined();
  });
});

// ─── enqueueShopifyFulfillmentRetry tests (C22d) ───────────────────

describe("enqueueShopifyFulfillmentRetry :: happy path", () => {
  it("inserts a single internal/shopify_fulfillment_push row with shipmentId payload", async () => {
    const { db, inserts } = makeDb();
    const before = Date.now();

    await enqueueShopifyFulfillmentRetry(db, 501, new Error("shopify 500"));

    const after = Date.now();
    expect(inserts).toHaveLength(1);
    const row = inserts[0]!.values;
    expect(row.provider).toBe("internal");
    expect(row.topic).toBe("shopify_fulfillment_push");
    expect(row.payload).toEqual({ shipmentId: 501 });
    expect(row.status).toBe("pending");
    expect(row.attempts).toBe(0);
    expect(row.lastError).toBe("shopify 500");
    const nextMs = (row.nextRetryAt as Date).getTime();
    expect(nextMs).toBeGreaterThanOrEqual(before + 5 * 60_000 - 50);
    expect(nextMs).toBeLessThanOrEqual(after + 5 * 60_000 + 50);
  });

  it("records a string cause as-is", async () => {
    const { db, inserts } = makeDb();
    await enqueueShopifyFulfillmentRetry(db, 7, "transport down");
    expect(inserts[0]!.values.lastError).toBe("transport down");
  });

  it("handles a non-Error/non-string cause via String() coercion", async () => {
    const { db, inserts } = makeDb();
    await enqueueShopifyFulfillmentRetry(db, 7, { code: 503 } as any);
    // Object → String() → "[object Object]"; the helper just records it,
    // it is not the helper's job to format unknown causes.
    expect(typeof inserts[0]!.values.lastError).toBe("string");
  });

  it("coerces a null cause to null lastError", async () => {
    const { db, inserts } = makeDb();
    await enqueueShopifyFulfillmentRetry(db, 7, null);
    expect(inserts[0]!.values.lastError).toBeNull();
  });

  it("does not enqueue duplicate pending Shopify fulfillment retry rows for the same shipment", async () => {
    const { db, inserts } = makeDb({
      executeRows: [{ rows: [{ id: 88 }] }],
    });

    await enqueueShopifyFulfillmentRetry(db, 501, new Error("shopify 500"));

    expect(inserts).toHaveLength(0);
  });

  it("CHOKEPOINT: refuses to enqueue a shipment flagged requires_review", async () => {
    // First execute = pending-dedupe check (empty), second = the requires_review
    // guard (flagged). Without this guard, the hourly sweeper + 15-min reconciler
    // re-inserted a fresh pending row for permanently-failed shipments forever
    // (one shipment accumulated 168 dead rows).
    const { db, inserts } = makeDb({
      executeRows: [{ rows: [] }, { rows: [{ "?column?": 1 }] }],
    });

    await enqueueShopifyFulfillmentRetry(db, 501, new Error("no items with positive quantity"));

    expect(inserts).toHaveLength(0);
  });
});

describe("enqueueShopifyFulfillmentRetry :: validation", () => {
  it.each([
    ["zero", 0],
    ["negative", -1],
    ["float", 1.5],
    ["NaN", Number.NaN],
    ["string", "5" as any],
    ["undefined", undefined as any],
  ])("throws on %s shipmentId", async (_label, shipmentId) => {
    const { db, inserts } = makeDb();
    await expect(
      enqueueShopifyFulfillmentRetry(db, shipmentId as any, new Error("x")),
    ).rejects.toThrow(/positive integer/);
    expect(inserts).toHaveLength(0);
  });
});

describe("enqueueShopifyFulfillmentRetry :: DB failure", () => {
  it("propagates when the underlying insert throws", async () => {
    const { db } = makeDb({ insertThrows: new Error("db down") });
    await expect(
      enqueueShopifyFulfillmentRetry(db, 1, new Error("x")),
    ).rejects.toThrow(/db down/);
  });
});

// --- Legacy retry adoption by canonical fulfillment authority -------------

function canonicalAuthorityResult(commandId = 70001) {
  return {
    materialized: {
      physicalShipmentId: 90001,
      shippingEngineOrderId: 80001,
      channelCommands: [{ id: commandId, pushStatus: "pending" }],
      customerFulfillmentItemCount: 1,
      nonCustomerItemCount: 0,
    },
    dispatch: {
      claimed: 1,
      succeeded: 1,
      ignored: 0,
      retryScheduled: 0,
      reviewRequired: 0,
      deadLettered: 0,
    },
  };
}

function makeFulfillmentAuthority(
  ensureLegacyShipment: (...args: any[]) => Promise<ReturnType<typeof canonicalAuthorityResult>> = vi.fn(async () => canonicalAuthorityResult()),
) {
  return {
    ensureLegacyShipment,
    recordPhysicalPackage: vi.fn(),
    runDueBatch: vi.fn(),
  };
}

describe("dispatchShopifyFulfillmentRetry :: canonical adoption", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("hands the legacy shipment to canonical authority and marks the old row successful", async () => {
    const ensureLegacyShipment = vi.fn(async () => canonicalAuthorityResult());
    const { db, updates, fulfillmentAuthority } = makeDb({
      fulfillmentAuthority: makeFulfillmentAuthority(ensureLegacyShipment),
    });

    const outcome = await dispatchShopifyFulfillmentRetry(db, {
      id: 501,
      provider: "internal",
      topic: "shopify_fulfillment_push",
      payload: { shipmentId: 42 },
      attempts: 0,
    }, fulfillmentAuthority as any);

    expect(ensureLegacyShipment).toHaveBeenCalledWith(42, {
      executeImmediately: true,
      source: "legacy_shopify_fulfillment_retry",
    });
    expect(outcome).toBe("success");
    expect(updates).toHaveLength(1);
    expect(updates[0]!.set.status).toBe("success");
  });

  it("dead-letters deterministic invalid lineage and flags the shipment for review", async () => {
    const error = Object.assign(
      new Error("shipment 42 has no items with positive quantity"),
      { context: { code: "shopify_push_invalid_input", shipmentId: 42 } },
    );
    const ensureLegacyShipment = vi.fn(async () => {
      throw error;
    });
    const { db, updates, executes, fulfillmentAuthority } = makeDb({
      fulfillmentAuthority: makeFulfillmentAuthority(ensureLegacyShipment),
    });

    const outcome = await dispatchShopifyFulfillmentRetry(db, {
      id: 900,
      provider: "internal",
      topic: "shopify_fulfillment_push",
      payload: { shipmentId: 42 },
      attempts: 0,
    }, fulfillmentAuthority as any);

    expect(outcome).toBe("dead");
    expect(ensureLegacyShipment).toHaveBeenCalledTimes(1);
    expect(executes.length).toBeGreaterThanOrEqual(1);
    expect(updates.some((update) => update.set?.status === "dead")).toBe(true);
  });

  it("uses the retry ladder for transient canonical handoff failures", async () => {
    const ensureLegacyShipment = vi.fn(async () => {
      throw new Error("shopify 503");
    });
    const { db, updates, fulfillmentAuthority } = makeDb({
      fulfillmentAuthority: makeFulfillmentAuthority(ensureLegacyShipment),
    });

    const outcome = await dispatchShopifyFulfillmentRetry(db, {
      id: 700,
      provider: "internal",
      topic: "shopify_fulfillment_push",
      payload: { shipmentId: 11 },
      attempts: 1,
    }, fulfillmentAuthority as any);

    expect(outcome).toBe("pending");
    expect(updates[0]!.set.status).toBe("pending");
    expect(updates[0]!.set.attempts).toBe(2);
    expect(updates[0]!.set.lastError).toBe("shopify 503");
  });

  it("does not burn an attempt while the Shopify client is unavailable", async () => {
    const ensureLegacyShipment = vi.fn(async () => {
      const error = Object.assign(new Error("shopify client not initialized"), {
        context: { code: "shopify_push_client_not_set" },
      });
      throw error;
    });
    const { db, updates, fulfillmentAuthority } = makeDb({
      fulfillmentAuthority: makeFulfillmentAuthority(ensureLegacyShipment),
    });

    const outcome = await dispatchShopifyFulfillmentRetry(db, {
      id: 702,
      provider: "internal",
      topic: "shopify_fulfillment_push",
      payload: { shipmentId: 257 },
      attempts: 4,
    }, fulfillmentAuthority as any);

    expect(outcome).toBe("pending");
    expect(updates[0]!.set.status).toBeUndefined();
    expect(updates[0]!.set.attempts).toBeUndefined();
    expect(updates[0]!.set.lastError).toBe(
      "shopify fulfillment push client not initialized",
    );
  });

  it("moves a repeatedly failing legacy row to dead-letter at the attempt limit", async () => {
    const ensureLegacyShipment = vi.fn(async () => {
      throw new Error("still failing");
    });
    const { db, updates, fulfillmentAuthority } = makeDb({
      fulfillmentAuthority: makeFulfillmentAuthority(ensureLegacyShipment),
    });

    const outcome = await dispatchShopifyFulfillmentRetry(db, {
      id: 701,
      provider: "internal",
      topic: "shopify_fulfillment_push",
      payload: { shipmentId: 99 },
      attempts: 4,
    }, fulfillmentAuthority as any);

    expect(outcome).toBe("dead");
    expect(updates[0]!.set.status).toBe("dead");
    expect(updates[0]!.set.attempts).toBe(5);
  });

  it.each([
    ["missing", undefined as any],
    ["negative", -1],
    ["zero", 0],
    ["float", 1.5],
    ["string", "42" as any],
  ])("dead-letters malformed shipment scope: %s", async (_label, shipmentId) => {
    const ensureLegacyShipment = vi.fn();
    const { db, updates, fulfillmentAuthority } = makeDb({
      fulfillmentAuthority: makeFulfillmentAuthority(ensureLegacyShipment),
    });

    const outcome = await dispatchShopifyFulfillmentRetry(db, {
      id: 600,
      provider: "internal",
      topic: "shopify_fulfillment_push",
      payload: shipmentId === undefined ? {} : { shipmentId },
      attempts: 0,
    }, fulfillmentAuthority as any);

    expect(outcome).toBe("malformed");
    expect(ensureLegacyShipment).not.toHaveBeenCalled();
    expect(updates[0]!.set.status).toBe("dead");
  });

  it("keeps the old retry pending until canonical authority is initialized", async () => {
    const { db, updates, fulfillmentAuthority } = makeDb();

    const outcome = await dispatchShopifyFulfillmentRetry(db, {
      id: 800,
      provider: "internal",
      topic: "shopify_fulfillment_push",
      payload: { shipmentId: 51 },
      attempts: 2,
    }, fulfillmentAuthority as any);

    expect(outcome).toBe("pending");
    expect(updates[0]!.set.attempts).toBeUndefined();
    expect(updates[0]!.set.status).toBeUndefined();
    expect(String(updates[0]!.set.lastError)).toMatch(
      /canonical fulfillment authority not available/,
    );
  });

  it("keeps the worker error-code literal aligned with the provider adapter", () => {
    const fulfillmentPushSource = readFileSync(
      resolve(__dirname, "../../application/fulfillment-push.service.ts"),
      "utf8",
    );
    const exported = fulfillmentPushSource.match(
      /export const SHOPIFY_PUSH_INVALID_INPUT = "([^"]+)"/,
    )?.[1];
    const local = WEBHOOK_RETRY_WORKER_SRC.match(
      /const SHOPIFY_PUSH_INVALID_INPUT = "([^"]+)"/,
    )?.[1];
    expect(exported).toBeTruthy();
    expect(local).toBe(exported);
  });
});

describe("dispatchDelayedTrackingPush :: canonical adoption", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("hands shipment-scoped retries to canonical authority first", async () => {
    const ensureLegacyShipment = vi.fn(async () => canonicalAuthorityResult());
    const { db, updates, fulfillmentAuthority } = makeDb({
      fulfillmentAuthority: makeFulfillmentAuthority(ensureLegacyShipment),
    });

    const outcome = await dispatchDelayedTrackingPush(db, {
      id: 901,
      provider: "internal",
      topic: "delayed_tracking_push",
      payload: { orderId: 77, shipmentId: 501 },
      attempts: 0,
    }, fulfillmentAuthority as any);

    expect(outcome).toBe("success");
    expect(ensureLegacyShipment).toHaveBeenCalledWith(501, {
      executeImmediately: true,
      source: "legacy_delayed_tracking_retry",
    });
    expect(updates[0]!.set.status).toBe("success");
  });

  it("expands order-scoped retries into every real shipped package", async () => {
    const ensureLegacyShipment = vi.fn(async (shipmentId: number) =>
      canonicalAuthorityResult(70000 + shipmentId));
    const { db, updates, fulfillmentAuthority } = makeDb({
      fulfillmentAuthority: makeFulfillmentAuthority(ensureLegacyShipment),
      executeRows: [{
        rows: [{ shipment_id: 501 }, { shipment_id: 502 }],
      }],
    });

    const outcome = await dispatchDelayedTrackingPush(db, {
      id: 902,
      provider: "internal",
      topic: "delayed_tracking_push",
      payload: { orderId: 77 },
      attempts: 0,
    }, fulfillmentAuthority as any);

    expect(outcome).toBe("success");
    expect(ensureLegacyShipment).toHaveBeenNthCalledWith(1, 501, {
      executeImmediately: true,
      source: "legacy_order_tracking_retry",
    });
    expect(ensureLegacyShipment).toHaveBeenNthCalledWith(2, 502, {
      executeImmediately: true,
      source: "legacy_order_tracking_retry",
    });
    expect(updates[0]!.set.status).toBe("success");
  });

  it("does not report success when an order has no physical package", async () => {
    const { db, updates, fulfillmentAuthority } = makeDb({
      fulfillmentAuthority: makeFulfillmentAuthority(),
      executeRows: [{ rows: [] }],
    });

    const outcome = await dispatchDelayedTrackingPush(db, {
      id: 903,
      provider: "internal",
      topic: "delayed_tracking_push",
      payload: { orderId: 77 },
      attempts: 0,
    }, fulfillmentAuthority as any);

    expect(outcome).toBe("pending");
    expect(updates[0]!.set.status).toBe("pending");
    expect(updates[0]!.set.attempts).toBe(1);
    expect(updates[0]!.set.lastError).toContain(
      "has no shipped WMS package with tracking",
    );
  });

  it("enqueues delayed tracking push with shipment scope when provided", async () => {
    const { db, inserts } = makeDb();

    await enqueueDelayedTrackingPush(db, 77, 501);

    expect(inserts).toHaveLength(1);
    expect(inserts[0]!.values.payload).toEqual({ orderId: 77, shipmentId: 501 });
  });

  it("does not enqueue a duplicate pending shipment-scoped retry", async () => {
    const { db, inserts } = makeDb({
      executeRows: [{ rows: [{ id: 123 }] }],
    });

    await enqueueDelayedTrackingPush(db, 77, 501);

    expect(inserts).toHaveLength(0);
  });

  it("does not enqueue a duplicate pending order-scoped retry", async () => {
    const { db, inserts } = makeDb({
      executeRows: [{ rows: [{ id: 124 }] }],
    });

    await enqueueDelayedTrackingPush(db, 77);

    expect(inserts).toHaveLength(0);
  });
});


// ─── Source-of-truth assertion on server/index.ts ────────────────────
//
// A cheap regression guard: the SS webhook route must (a) import and
// (b) actually call `enqueueShipStationRetry` inside its error branch.
// Without this, a future refactor could silently unwire the retry path.

describe("ship-notify retry :: wiring in server/index.ts", () => {
  const SRC = readFileSync(resolve(__dirname, "../../../../index.ts"), "utf8");

  it("imports enqueueShipStationRetry from the webhook-retry API", () => {
    expect(SRC).toMatch(
      /import\s*\{[^}]*enqueueShipStationRetry[^}]*\}\s*from\s*["']\.\/modules\/oms\/webhook-retry\.(?:worker|api)["']/
    );
  });

  it("calls enqueueShipStationRetry inside the ship-notify handler", () => {
    // Ensure the call site is present and references resource_url
    expect(SRC).toMatch(/enqueueShipStationRetry\s*\(\s*db\s*,\s*\{\s*resource_url\s*\}/);
  });

  it("stashes the ShipStation service on db for the retry worker to find", () => {
    expect(SRC).toMatch(/__shipStationService\s*=\s*services\.shipStation/);
  });

  it("routes eBay startup reconciliation through physical-package authority", () => {
    const ebayReconcilerSrc = readFileSync(
      resolve(__dirname, "../../reconcilers/ebay-fulfillment-stuck-order.scheduler.ts"),
      "utf8",
    );
    expect(SRC).toContain("startEbayFulfillmentStuckOrderScheduler(");
    expect(SRC).not.toMatch(/enqueueEbayReconcileTrackingRetry/);
    expect(SRC).not.toMatch(/services\.fulfillmentPush\.pushTracking\s*\(/);
    expect(ebayReconcilerSrc).not.toMatch(/enqueueEbayReconcileTrackingRetry/);
    expect(ebayReconcilerSrc).not.toMatch(/fulfillmentPush\.pushTracking\s*\(/);
    expect(ebayReconcilerSrc).toMatch(
      /if \(!engine\.applyInboundShipmentAuthority \|\| !orderNumber\)/,
    );
    expect(ebayReconcilerSrc).toMatch(
      /await engine\.applyInboundShipmentAuthority\(\{\s*engineRef: ref,\s*orderNumber,\s*\}\)/,
    );
    expect(ebayReconcilerSrc).toMatch(/EBAY_RECONCILE_PHYSICAL_AUTHORITY_UNAVAILABLE/);
  });
});

// #65696: quantity growth on a line the engine already holds.
describe("dispatchShippingEngineShipmentQuantityAmendRetry", () => {
  beforeEach(() => {
    createLateEditResidualShipmentMock.mockReset();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const row = (payload: Record<string, unknown> = {}) => ({
    id: 970,
    provider: "internal",
    topic: SHIPPING_ENGINE_SHIPMENT_QUANTITY_AMEND_TOPIC,
    payload: { shipmentId: 20973, shipmentItemId: 30121, amendmentKey: "20973:30121", ...payload },
    attempts: 0,
  });

  it("marks the command successful after the engine verifies the new quantity", async () => {
    const setShipmentItemQuantity = vi.fn().mockResolvedValue({ state: "applied", providerStatus: "awaiting_shipment" });
    const { db, updates } = makeDb({ shippingEngine: { setShipmentItemQuantity } as any });

    await expect(dispatchShippingEngineShipmentQuantityAmendRetry(db, row() as any)).resolves.toBe("success");
    expect(setShipmentItemQuantity).toHaveBeenCalledWith({ shipmentId: 20973, shipmentItemId: 30121 });
    expect(updates.some((update) => update.set.status === "success")).toBe(true);
    expect(createLateEditResidualShipmentMock).not.toHaveBeenCalled();
  });

  it("routes the extra units to a residual package when the engine order is locked", async () => {
    const setShipmentItemQuantity = vi.fn().mockResolvedValue({ state: "not_editable", providerStatus: "shipped" });
    createLateEditResidualShipmentMock.mockResolvedValue({
      shipmentId: 999, shipmentItemIds: [40001], addedQuantity: 2, quantityIncreases: [], created: true,
    });
    const { db, inserts, updates } = makeDb({
      shippingEngine: { setShipmentItemQuantity } as any,
      transaction: true,
      executeRows: [{ rows: [{ order_id: 211265, channel_id: 36, order_item_id: 328259 }] }],
    });

    await expect(dispatchShippingEngineShipmentQuantityAmendRetry(db, row() as any)).resolves.toBe("success");
    expect(createLateEditResidualShipmentMock).toHaveBeenCalledWith(db, 211265, 36, [328259], { useXactLock: true });
    expect(inserts.some((insert) =>
      insert.values.topic === "shipstation_shipment_push" && insert.values.payload?.shipmentId === 999)).toBe(true);
    expect(updates.some((update) => update.set.status === "success")).toBe(true);
  });

  it("dead-letters a permanent engine error immediately instead of retrying", async () => {
    const setShipmentItemQuantity = vi.fn().mockRejectedValue(
      new ShipStationPushError("ShipStation order has no line wms-item-30121 to amend", {
        code: "SS_PUSH_QUANTITY_AMEND_LINE_MISSING", shipmentId: 20973, field: "lineItemKey", value: "wms-item-30121",
      } as any),
    );
    const { db, updates } = makeDb({ shippingEngine: { setShipmentItemQuantity } as any });

    await expect(dispatchShippingEngineShipmentQuantityAmendRetry(db, row() as any)).resolves.toBe("dead");
    expect(updates.some((update) => update.set.status === "dead")).toBe(true);
  });

  it("schedules a retry for a transient engine error", async () => {
    const setShipmentItemQuantity = vi.fn().mockRejectedValue(new Error("ShipStation 503"));
    const { db, updates } = makeDb({ shippingEngine: { setShipmentItemQuantity } as any });

    const outcome = await dispatchShippingEngineShipmentQuantityAmendRetry(db, row() as any);
    expect(outcome).not.toBe("dead");
    expect(outcome).not.toBe("success");
    expect(updates.some((update) => update.set.status === "dead")).toBe(false);
  });

  it("dead-letters a malformed payload without calling the engine", async () => {
    const setShipmentItemQuantity = vi.fn();
    const { db } = makeDb({ shippingEngine: { setShipmentItemQuantity } as any });

    await expect(dispatchShippingEngineShipmentQuantityAmendRetry(db, row({ amendmentKey: "20973:1" }) as any))
      .resolves.toBe("malformed");
    expect(setShipmentItemQuantity).not.toHaveBeenCalled();
  });

  it("keeps the command pending when no engine supports quantity amends", async () => {
    const { db } = makeDb({ shippingEngine: { appendShipmentItems: vi.fn() } });
    await expect(dispatchShippingEngineShipmentQuantityAmendRetry(db, row() as any)).resolves.toBe("pending");
  });

  it("enqueues one pending command per package row", async () => {
    const { db, executes } = makeDb();
    await enqueueShippingEngineShipmentQuantityAmendRetry(db, 20973, 30121, "edit");
    expect(executes).toHaveLength(1);
    const query = new PgDialect().sqlToQuery(executes[0]!);
    expect(query.sql).toContain("ON CONFLICT");
    expect(query.params[0]).toBe(SHIPPING_ENGINE_SHIPMENT_QUANTITY_AMEND_TOPIC);
    expect(JSON.parse(String(query.params[1]))).toEqual({
      shipmentId: 20973, shipmentItemId: 30121, amendmentKey: "20973:30121",
    });
    expect(query.params[2]).toBe("edit");
  });

  it("rejects invalid identities", async () => {
    const { db } = makeDb();
    await expect(enqueueShippingEngineShipmentQuantityAmendRetry(db, 0, 30121)).rejects.toThrow(/shipmentId/);
    await expect(enqueueShippingEngineShipmentQuantityAmendRetry(db, 20973, -1)).rejects.toThrow(/shipmentItemId/);
    await expect(enqueueShippingEngineShipmentQuantityAmendRetry(db, 20973, Number.MAX_SAFE_INTEGER + 1)).rejects.toThrow(/shipmentItemId/);
  });

  it("is dispatched by the worker loop", () => {
    expect(WEBHOOK_RETRY_WORKER_SRC).toContain("item.topic === SHIPPING_ENGINE_SHIPMENT_QUANTITY_AMEND_TOPIC");
  });
});
