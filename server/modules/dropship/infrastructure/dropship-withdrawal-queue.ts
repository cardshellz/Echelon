import { hasOutstandingStoreWork } from "./dropship-withdrawal-orders";
import type { PoolClient } from "pg";
import { z } from "zod";
import { DropshipError } from "../domain/errors";

export const withdrawalSummary = z.object({
  requestId: z.number().int().positive(),
  scope: z.enum(["disconnect", "selection"]),
  state: z.enum(["pending", "review"]),
  total: z.number().int().nonnegative(),
  confirmed: z.number().int().nonnegative(),
  review: z.number().int().nonnegative(),
});
export type WithdrawalSummary = z.infer<typeof withdrawalSummary>;

// Statement-local projection only. Never expose OAuth identity, request keys or order details.
export const withdrawalSummarySql = `(
  SELECT jsonb_build_object('requestId',w.id,'scope',w.scope,'state',w.state,'total',count(*),
    'confirmed',count(*) FILTER (WHERE i.state='confirmed'),
    'review',count(*) FILTER (WHERE i.state='review'))
  FROM dropship.dropship_store_withdrawals w
  JOIN dropship.dropship_store_withdrawal_items i ON i.request_id=w.id AND i.state <> 'superseded'
  WHERE w.store_connection_id=sc.id AND w.vendor_id=sc.vendor_id
    AND w.state <> 'finished'
  GROUP BY w.id
  ORDER BY (w.scope='disconnect') DESC, (w.state='review') DESC, w.id LIMIT 1
) AS withdrawal`;

export interface WithdrawalStore {
  id: number;
  vendor_id: number;
  platform: string;
  external_account_id: string | null;
  provider_environment: string | null;
  shop_domain: string | null;
  status: string;
}

interface StartWithdrawal {
  store: WithdrawalStore;
  now: Date;
  actor: { actorType: string; actorId?: string };
  key: string;
  reason: string;
  graceMs: number;
  consent: boolean;
  recheckWithdrawalId?: number;
  /** Present only for explicitly removed Shopify product selections. */
  variants?: readonly number[];
}

export async function auditWithdrawal(
  client: PoolClient,
  input: {
    vendorId: number;
    storeId: number;
    requestId: number;
    action: string;
    now: Date;
    detail: Record<string, unknown>;
    actor?: StartWithdrawal["actor"];
  },
): Promise<void> {
  await client.query(
    `INSERT INTO dropship.dropship_audit_events
    (vendor_id,store_connection_id,entity_type,entity_id,event_type,actor_type,actor_id,severity,payload,created_at)
    VALUES($1,$2,'store_withdrawal',$3,$4,$5,$6,$7,$8::jsonb,$9)`,
    [
      input.vendorId,
      input.storeId,
      String(input.requestId),
      input.action,
      input.actor?.actorType ?? "system",
      input.actor?.actorId ?? "withdrawal-worker",
      input.action.endsWith("review") ? "warning" : "info",
      JSON.stringify(input.detail),
      input.now,
    ],
  );
}

// Include locally ended IDs. A retired QA reset could label a remote listing ended
// without ever observing the marketplace. Missing IDs on a published row require review.
export const managedListingPredicate = `(l.external_listing_id IS NOT NULL OR l.external_offer_id IS NOT NULL
  OR l.last_pushed_at IS NOT NULL OR l.status IN ('active','pushing','drift_detected')
  OR EXISTS (SELECT 1 FROM dropship.dropship_listing_push_job_items history
    WHERE history.listing_id=l.id AND (history.status IN ('processing','completed') OR history.result ? 'staleRecovery')))`;

/** Called in the originating transaction with the store locked. A replay never recaptures changed products. */
export async function queueWithdrawal(
  client: PoolClient,
  input: StartWithdrawal,
): Promise<WithdrawalSummary | null> {
  const { store, now, variants } = input;
  // A delayed recheck must never start a new disconnect or capture a new selection.
  if (input.recheckWithdrawalId !== undefined) {
    if (!input.consent || variants)
      throw new DropshipError("DROPSHIP_WITHDRAWAL_CONSENT_REQUIRED", "Confirm the specific listing recheck.");
    const match = await client.query<{ id: number; state: string; request_key: string }>(
      `SELECT id,state,request_key
      FROM dropship.dropship_store_withdrawals WHERE id=$1 AND store_connection_id=$2 AND vendor_id=$3
      AND platform=$4 AND state='review' FOR UPDATE`,
      [input.recheckWithdrawalId, store.id, store.vendor_id, store.platform],
    );
    if (!match.rowCount)
      throw new DropshipError("DROPSHIP_WITHDRAWAL_CONFLICT", "This listing check changed. Refresh the store.");
    return recheckWithdrawal(client, input, match.rows[0]);
  }
  if (!["ebay", "shopify"].includes(store.platform)) return null;
  const scope = variants ? "selection" : "disconnect";
  const params = [store.vendor_id, store.id, scope, input.key];
  const prior = await client.query<{ id: number; state: string; request_key: string }>(
    `
    SELECT id,state,request_key FROM dropship.dropship_store_withdrawals
    WHERE vendor_id=$1 AND store_connection_id=$2 AND scope=$3
      AND (request_key=$4 OR (scope='disconnect' AND state <> 'finished'))
    ORDER BY (request_key=$4) DESC LIMIT 1 FOR UPDATE`,
    params,
  );
  const existing = prior.rows[0];
  if (existing?.state === "finished") {
    throw new DropshipError(
      "DROPSHIP_WITHDRAWAL_CONFLICT",
      "This disconnect request was already completed. Refresh the store.",
    );
  }
  if (existing) {
    if (existing.request_key !== input.key && existing.state === "review") {
      throw new DropshipError(
        "DROPSHIP_WITHDRAWAL_CONFLICT",
        "Refresh this store before rechecking its listings.",
      );
    }
    // A repeated request returns its original progress. Only an explicit recheck may resume it.
    const result = await client.query(
      `SELECT ${withdrawalSummarySql} FROM dropship.dropship_store_connections sc WHERE sc.id=$1`,
      [store.id],
    );
    return withdrawalSummary.parse(result.rows[0].withdrawal);
  }
  const overlapping = await client.query(
    `SELECT 1 FROM dropship.dropship_store_withdrawals w
    JOIN dropship.dropship_store_withdrawal_items i ON i.request_id=w.id
    WHERE w.store_connection_id=$1 AND w.state<>'finished' AND i.state <> 'superseded'
      AND ($2::integer[] IS NULL OR i.product_variant_id=ANY($2)) LIMIT 1`,
    [store.id, variants ?? null],
  );
  if (overlapping.rowCount)
    throw new DropshipError(
      "DROPSHIP_WITHDRAWAL_CONFLICT",
      "A listing removal is already in progress. Review it before starting another.",
    );
  const busy = await client.query(
    `SELECT 1 FROM dropship.dropship_listing_push_jobs
    WHERE store_connection_id=$1 AND status IN ('queued','processing') LIMIT 1`,
    [store.id],
  );
  if (busy.rowCount)
    throw new DropshipError(
      "DROPSHIP_WITHDRAWAL_CONFLICT",
      "Listing updates are still running. Wait for them to finish before removing listings.",
    );
  const filters = `l.vendor_id=$1 AND l.store_connection_id=$2 AND ${managedListingPredicate}
    AND ($3::integer[] IS NULL OR l.product_variant_id=ANY($3))`;
  const selected = await client.query<{ id: number }>(
    `SELECT l.id FROM dropship.dropship_vendor_listings l
    WHERE ${filters} ORDER BY l.id FOR UPDATE`,
    [store.vendor_id, store.id, variants ?? null],
  );
  if (!selected.rows.length) {
    if (scope === "disconnect" && (await hasOutstandingStoreWork(client, store, now))) {
      throw new DropshipError(
        "DROPSHIP_WITHDRAWAL_CONFLICT",
        "Resolve outstanding orders and tracking before disconnecting this store.",
      );
    }
    return null;
  }
  if (!input.consent)
    throw new DropshipError(
      "DROPSHIP_WITHDRAWAL_CONSENT_REQUIRED",
      "Confirm removal of managed listings before disconnecting this store.",
    );
  const created = await client.query<{ id: number }>(
    `INSERT INTO dropship.dropship_store_withdrawals
    (vendor_id,store_connection_id,scope,request_key,platform,account_id,environment,shop_domain,
      actor_type,actor_id,reason,grace_ms,state,next_at,started_at,updated_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'pending',$13,$13,$13) RETURNING id`,
    [
      ...params,
      store.platform,
      store.external_account_id ?? "",
      store.provider_environment ?? "",
      store.shop_domain,
      input.actor.actorType,
      input.actor.actorId ?? String(store.vendor_id),
      input.reason,
      input.graceMs,
      now,
    ],
  );
  const requestId = created.rows[0].id;
  const captured = await client.query(
    `INSERT INTO dropship.dropship_store_withdrawal_items
    (request_id,listing_id,product_variant_id,external_listing_id,external_offer_id,push_job_item_id,state)
    SELECT $1,l.id,l.product_variant_id,l.external_listing_id,l.external_offer_id,
      (SELECT max(i.id) FROM dropship.dropship_listing_push_job_items i WHERE i.listing_id=l.id AND i.status='completed'),'pending'
    FROM dropship.dropship_vendor_listings l WHERE l.id=ANY($2::integer[])`,
    [requestId, selected.rows.map((r) => r.id)],
  );
  if (captured.rowCount !== selected.rows.length) throw new Error("WITHDRAWAL_CAPTURE_INCOMPLETE");
  await auditWithdrawal(client, {
    vendorId: store.vendor_id,
    storeId: store.id,
    requestId,
    now,
    actor: input.actor,
    action: "listing_withdrawal_requested",
    detail: { from: store.status, to: "pending", scope, count: captured.rowCount },
  });
  return { scope, requestId, state: "pending", total: captured.rowCount, confirmed: 0, review: 0 };
}

async function recheckWithdrawal(
  client: PoolClient,
  input: StartWithdrawal,
  existing: { id: number; state: string; request_key: string },
): Promise<WithdrawalSummary> {
  const { store, now } = input;
  if (existing.state === "review" && input.consent && existing.request_key !== input.key) {
    const recheck = await client.query(
      `INSERT INTO dropship.dropship_withdrawal_rechecks
        (request_id,command_key,created_at) VALUES($1,$2,$3) ON CONFLICT DO NOTHING`,
      [existing.id, input.key, now],
    );
    if (recheck.rowCount === 1) {
      // A merchant may republish during review. Reinspect all confirmed disconnect
      // items, keeping both send reservations and prior read-only confirmations.
      // Selection rechecks remain limited to their unresolved items.
      await client.query(
        `UPDATE dropship.dropship_store_withdrawal_items i SET state='pending',attempts=0
        FROM dropship.dropship_store_withdrawals w
        WHERE i.request_id=$1 AND w.id=i.request_id
          AND (i.state='review' OR (w.scope='disconnect' AND i.state='confirmed'))`,
        [existing.id],
      );
      await client.query(
        `UPDATE dropship.dropship_store_withdrawals SET state='pending',next_at=$2,updated_at=$2,
        version=version+1,check_attempts=0 WHERE id=$1`,
        [existing.id, now],
      );
      await auditWithdrawal(client, {
        vendorId: store.vendor_id,
        storeId: store.id,
        requestId: existing.id,
        now,
        action: "listing_withdrawal_rechecked",
        actor: input.actor,
        detail: { from: "review", to: "pending" },
      });
    }
  }
  const summary = await client.query(
    `SELECT ${withdrawalSummarySql} FROM dropship.dropship_store_connections sc WHERE sc.id=$1`,
    [store.id],
  );
  return withdrawalSummary.parse(summary.rows[0].withdrawal);
}
