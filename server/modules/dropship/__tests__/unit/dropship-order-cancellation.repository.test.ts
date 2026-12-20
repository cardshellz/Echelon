import { describe, expect, it, vi } from "vitest";
import type { Pool, PoolClient } from "pg";

vi.hoisted(() => {
  process.env.DATABASE_URL = process.env.DATABASE_URL ?? "postgres://test:test@localhost:5432/test";
});

import { cancellationAuthorization, manualRetryAuthorization } from "../../domain/order-cancellation-authorization";
import { PgDropshipOrderCancellationRepository } from "../../infrastructure/dropship-order-cancellation.repository";

const now = new Date("2026-05-04T20:45:00.000Z");

describe("PgDropshipOrderCancellationRepository", () => {
  it("claims rejected intake rows that require marketplace cancellation", async () => {
    const client = makeClient([{
      id: 1,
      prior_attempts: 0,
      vendor_id: 10,
      store_connection_id: 22,
      platform: "shopify",
      external_order_id: "gid://shopify/Order/1001",
      external_order_number: "1001",
      source_order_id: null,
      ordered_at: "2026-05-04T20:40:00.000Z",
      rejection_reason: "Store connection status needs_reauth does not allow new dropship order intake.",
      cancellation_status: "order_intake_rejected",
      only_dropship_lines: null,
    }]);
    const pool = makePool(client);
    const repository = new PgDropshipOrderCancellationRepository(pool);

    const result = await repository.claimPendingCancellations({
      now,
      limit: 25,
      workerId: "worker-1",
    });

    expect(result).toEqual([{
      intakeId: 1,
      attemptCount: 1,
      vendorId: 10,
      storeConnectionId: 22,
      platform: "shopify",
      externalOrderId: "gid://shopify/Order/1001",
      externalOrderNumber: "1001",
      sourceOrderId: null,
      orderedAt: "2026-05-04T20:40:00.000Z",
      rejectionReason: "Store connection status needs_reauth does not allow new dropship order intake.",
      cancellationStatus: "order_intake_rejected",
      onlyDropshipLines: null,
      authorization: null,
    }]);

    const claimQuery = client.query.mock.calls.find((call) => String(call[0]).includes("WITH candidates"));
    expect(String(claimQuery?.[0])).toContain("status IN ('cancelled', 'rejected')");
    expect(String(claimQuery?.[0])).toContain("sc.status = 'connected'");
    expect(String(claimQuery?.[0])).toContain("sc.setup_status = 'ready'");
    expect(String(claimQuery?.[0])).toContain("sc.access_token_ref IS NOT NULL");
    expect(String(claimQuery?.[0])).toContain("sc.platform <> 'ebay' OR sc.refresh_token_ref IS NOT NULL");
    expect(claimQuery?.[1]).toEqual([
      now,
      ["payment_hold_expired", "order_intake_rejected", "marketplace_cancellation_retrying"],
      "marketplace_cancellation_processing",
      "15 minutes",
      25,
    ]);
  });

  it("reports, for each eBay order it claims, whether every line is one of the store's dropship listings", async () => {
    const client = makeClient([{
      id: 2,
      prior_attempts: 0,
      vendor_id: 10,
      store_connection_id: 22,
      platform: "ebay",
      external_order_id: "05-12345-67890",
      external_order_number: "22030",
      source_order_id: null,
      ordered_at: "2026-09-30T20:40:00.000Z",
      rejection_reason: "Store connection is not launch-ready for dropship order intake.",
      cancellation_status: "order_intake_rejected",
      only_dropship_lines: false,
    }]);
    const repository = new PgDropshipOrderCancellationRepository(makePool(client));

    const [candidate] = await repository.claimPendingCancellations({ now, limit: 25, workerId: "worker-1" });

    expect(candidate).toMatchObject({ intakeId: 2, platform: "ebay", onlyDropshipLines: false });
    const claimSql = String(client.query.mock.calls.find((call) => String(call[0]).includes("WITH candidates"))?.[0]);
    expect(claimSql).toContain("WHEN oi.platform <> 'ebay' THEN NULL");
    expect(claimSql).toContain("jsonb_array_elements(oi.raw_payload->'lineItems')");
    expect(claimSql).toContain("dl.external_listing_id = line_item->>'legacyItemId'");
    expect(claimSql).toContain("candidates.only_dropship_lines");
  });
});

function makePool(client: PoolClient): Pool {
  return {
    connect: vi.fn(async () => client),
  } as unknown as Pool;
}

function makeClient(rows: Record<string, unknown>[]): PoolClient & {
  query: ReturnType<typeof vi.fn>;
  release: ReturnType<typeof vi.fn>;
} {
  return {
    query: vi.fn(async (query: string) => {
      if (String(query).includes("WITH candidates")) {
        return { rows };
      }
      return { rows: [] };
    }),
    release: vi.fn(),
  } as unknown as PoolClient & {
    query: ReturnType<typeof vi.fn>;
    release: ReturnType<typeof vi.fn>;
  };
}

describe("order cancellation evidence", () => {
  const decision = {
    externalOrderId: "order-1", rejectionReason: "Decision", cancellationStatus: "order_intake_rejected",
    priorAttempts: 0, paymentHoldExpiresAt: null, now,
  };

  it.each([
    ["order_intake_rejected", "system", { rejectionBasis: "vendor_status", rejectionReason: "Decision" }, true],
    ["order_intake_rejected", "system", { rejectionBasis: "entitlement", rejectionReason: "Decision" }, true],
    ["order_intake_rejected", "system", { rejectionBasis: "store_unavailable", rejectionReason: "Decision" }, false],
    ["order_intake_rejected", "system", { rejectionReason: "Decision" }, false],
    ["order_vendor_rejected", "vendor", { rejectionReason: "Decision" }, true],
    ["order_vendor_rejected", "vendor", { rejectionReason: "Decision", externalOrderId: "other" }, false],
    ["order_vendor_rejected", "system", { rejectionReason: "Decision" }, false],
    ["order_vendor_rejected", "vendor", { rejectionReason: "Different decision" }, false],
    ["order_payment_hold_rejected_on_suspension", "admin", { reason: "Decision" }, true],
    ["order_intake_replayed", "system", { rejectionBasis: "vendor_status", rejectionReason: "Decision" }, false],
  ] as const)("validates the source, actor and decision for %s / %s / %j", (eventType, actorType, fields, allowed) => {
    const event = { eventType, actorType, payload: { externalOrderId: "order-1", cancellationStatus: decision.cancellationStatus, ...fields } };
    expect(cancellationAuthorization({ ...decision, event })).toEqual(allowed
      ? { reason: "order_intake_rejected", rejectionReason: "Decision" } : null);
  });

  it("requires an actual elapsed, unchanged deadline with a matching expiry audit", () => {
    const expiry = { ...decision, cancellationStatus: "payment_hold_expired", paymentHoldExpiresAt: now,
      event: { eventType: "order_payment_hold_expired", actorType: "job", payload: {
        externalOrderId: "order-1", cancellationStatus: "payment_hold_expired", reason: "Decision", paymentHoldExpiresAt: now.toISOString(),
      } },
    };
    expect(cancellationAuthorization(expiry)).toEqual({ reason: "payment_hold_expired", rejectionReason: "Decision" });
    for (const paymentHoldExpiresAt of [null, new Date(now.getTime() - 1), new Date(now.getTime() + 1)]) {
      expect(cancellationAuthorization({ ...expiry, paymentHoldExpiresAt })).toBeNull();
    }
  });

  it("does not allow a retry flag to override a receipt, stale attempt, unknown failure or uncertain outcome", () => {
    const failure = {
      externalOrderId: "order-1", attemptCount: 2, cancellationStatus: "marketplace_cancellation_failed",
      externalCancellationId: null, errorCode: "DROPSHIP_EBAY_ORDER_CANCELLATION_CONFIG_REQUIRED",
      safeToResubmit: true, authorization: { reason: decision.cancellationStatus, rejectionReason: decision.rejectionReason },
    };
    for (const conflict of [{ externalCancellationId: "receipt" }, { attemptCount: 1 }, { errorCode: "unknown" },
      { errorCode: "DROPSHIP_MARKETPLACE_CANCELLATION_UNCONFIRMED" }, { authorization: null }]) {
      expect(manualRetryAuthorization({ externalOrderId: "order-1", attemptCount: 2, failure: { ...failure, ...conflict } })).toBeNull();
    }
  });
});
