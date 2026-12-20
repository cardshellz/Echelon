import { hasOutstandingStoreWork } from "./dropship-withdrawal-orders";
import type { Pool, PoolClient } from "pg";
import { isDeepStrictEqual } from "node:util";
import type { DropshipClock } from "../application/dropship-ports";
import type { WithdrawalClaim, WithdrawalRepository } from "../application/dropship-withdrawal-service";
import type { WithdrawalResult, WithdrawalTarget } from "../application/dropship-withdrawal-provider";
import { auditWithdrawal, managedListingPredicate } from "./dropship-withdrawal-queue";
import {
  readTargets,
  requestSchema,
  sameAccount,
  storeSchema,
  type RequestRow,
  type StoreRow,
} from "./dropship-withdrawal-targets";

const CLAIM_LEASE_MS = 120_000;
const needsWorkSql = `(state='pending' OR (state='review' AND notified_at IS NULL)
  OR (state='finished' AND scope='disconnect' AND completion_notified_at IS NULL))`;
const EMPTY_ORDERS_WINDOW_MS = 60_000;

async function lockStore(c: PoolClient, storeId: number): Promise<StoreRow> {
  const result = await c.query(
    `SELECT id,vendor_id,status,platform,external_account_id,external_account_identity_scheme,
    external_account_verified_at,provider_environment,shop_domain,last_order_sync_at,setup_status
    FROM dropship.dropship_store_connections WHERE id=$1 FOR UPDATE`,
    [storeId],
  );
  return storeSchema.parse(result.rows[0]);
}

async function resume(c: PoolClient, claim: WithdrawalClaim, now: Date) {
  // Always take the store lock first, including rechecks and settlement.
  const store = await lockStore(c, claim.storeId);
  // At the lease deadline claim() may already issue the next version. Expiry
  // alone ends this worker's authority, even when the replacement is offline.
  const locked = await c.query(
    `SELECT * FROM dropship.dropship_store_withdrawals
    WHERE id=$1 AND version=$2 AND state='pending' AND store_connection_id=$3 AND vendor_id=$4
      AND next_at>$5 FOR UPDATE`,
    [claim.id, claim.version, claim.storeId, claim.vendorId, now],
  );
  return locked.rowCount ? { store, w: requestSchema.parse(locked.rows[0]) } : null;
}

function eligible(w: RequestRow, store: StoreRow) {
  return sameAccount(w, store) && store.status === "connected";
}

async function unchanged(c: PoolClient, w: RequestRow, t: WithdrawalTarget): Promise<boolean> {
  const [live] = await readTargets(c, w, t.listingId);
  return !!live && isDeepStrictEqual({ ...live, verifyOnly: t.verifyOnly }, t);
}

async function newExposure(c: PoolClient, w: RequestRow): Promise<boolean> {
  const extra = await c.query(
    `SELECT 1 FROM dropship.dropship_vendor_listings l
    WHERE l.vendor_id=$1 AND l.store_connection_id=$2 AND ${managedListingPredicate}
    AND NOT EXISTS (SELECT 1 FROM dropship.dropship_store_withdrawal_items i
      WHERE i.request_id=$3 AND i.listing_id=l.id) LIMIT 1`,
    [w.vendor_id, w.store_connection_id, w.id],
  );
  return !!extra.rowCount;
}

function local(result: WithdrawalResult, listingId: number | null = null): WithdrawalClaim["action"] {
  return { kind: "local", result, listingId };
}

async function hasCleanPoll(
  c: PoolClient,
  w: RequestRow,
  store: StoreRow,
  cutoff: number,
  now: Date,
): Promise<boolean> {
  if (
    store.setup_status !== "ready" ||
    !store.last_order_sync_at ||
    store.last_order_sync_at.getTime() < cutoff ||
    store.last_order_sync_at > now
  )
    return false;
  const result = await c.query(
    `SELECT 1 FROM dropship.dropship_store_setup_checks
    WHERE store_connection_id=$1 AND vendor_id=$2 AND check_key='order_intake_health'
    AND status='passed' AND last_checked_at >= $3 AND last_checked_at <= $4
    AND details @> '{"mode":"poll","healthStatus":"healthy","hadOrderConflict":false}'::jsonb
    AND (details->'incident'='null'::jsonb OR details#>'{incident,reconciled}'='true'::jsonb)`,
    [store.id, w.vendor_id, new Date(cutoff), now],
  );
  return result.rowCount === 1;
}

async function nextAction(
  c: PoolClient,
  w: RequestRow,
  s: StoreRow,
  now: Date,
): Promise<Pick<WithdrawalClaim, "action" | "attempts">> {
  const pending = await c.query<{ listing_id: number; attempts: number }>(
    `SELECT listing_id,attempts
    FROM dropship.dropship_store_withdrawal_items WHERE request_id=$1 AND state='pending'
    ORDER BY attempts,listing_id LIMIT 1`,
    [w.id],
  );
  const counts = (
    await c.query<{ total: number; review: number; last: Date | null }>(
      `SELECT count(*)::integer AS total,
    (count(*) FILTER (WHERE state='review'))::integer AS review,max(checked_at) AS last
    FROM dropship.dropship_store_withdrawal_items WHERE request_id=$1`,
      [w.id],
    )
  ).rows[0];
  const attempts = w.check_attempts;
  if (w.state === "finished")
    return { action: { kind: "completed", current: s.status === "grace_period" && sameAccount(w, s) }, attempts };
  if (w.state === "review") return { action: { kind: "notify", count: counts.review, scope: w.scope }, attempts };
  if (!eligible(w, s)) return { action: local({ kind: "review", code: "ACCOUNT_NOT_VERIFIED" }), attempts };
  const item = pending.rows[0];
  if (item) {
    const [target] = await readTargets(c, w, item.listing_id);
    const action: WithdrawalClaim["action"] = target
      ? { kind: "item", target }
      : local({ kind: "review", code: "OWNERSHIP_OR_ACTIVITY_UNRESOLVED" }, item.listing_id);
    return { action, attempts: item.attempts };
  }
  if (counts.review || !counts.last || !counts.total)
    return { action: local({ kind: "review", code: "LISTINGS_NEED_REVIEW" }), attempts };
  if (w.scope === "selection")
    return { action: local({ kind: "confirmed", code: "SELECTION_REMOVED" }), attempts };
  if (await newExposure(c, w))
    return { action: local({ kind: "review", code: "NEW_LISTING_DETECTED" }), attempts };
  // Allow the marketplace to surface late sales. A stopped or stale poll can never certify completion.
  const cutoff = counts.last.getTime() + EMPTY_ORDERS_WINDOW_MS;
  if (now.getTime() < cutoff || (w.platform === "ebay" && !(await hasCleanPoll(c, w, s, cutoff, now)))) {
    return { action: local({ kind: "retry", code: "AWAITING_FINAL_ORDER_CHECK" }), attempts };
  }
  const targets = await readTargets(c, w, null);
  if (targets.length !== counts.total)
    return { action: local({ kind: "review", code: "FINAL_IDENTITY_CHANGED" }), attempts };
  return {
    action:
      w.platform === "shopify"
        ? { kind: "orders", targets }
        : { kind: "ebayPoll", cutoffMs: cutoff, targets },
    attempts,
  };
}

export class PgWithdrawalRepository implements WithdrawalRepository {
  constructor(private readonly pool: Pool, private readonly clock: DropshipClock) {}
  private async transaction<T>(work: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query("BEGIN");
      await c.query("SET LOCAL lock_timeout='2s'");
      const result = await work(c);
      await c.query("COMMIT");
      return result;
    } catch (error) {
      await c.query("ROLLBACK");
      throw error;
    } finally {
      c.release();
    }
  }

  async claim(now: Date): Promise<WithdrawalClaim | null> {
    return this.transaction(async (c) => {
      const due = await c.query<{ id: number; store_connection_id: number }>(
        `
        SELECT id,store_connection_id FROM dropship.dropship_store_withdrawals
        WHERE next_at<=$1 AND ${needsWorkSql}
        ORDER BY next_at,id LIMIT 1`,
        [now],
      );
      if (!due.rowCount) return null;
      const { id, store_connection_id: storeId } = due.rows[0];
      const store = await lockStore(c, storeId);
      const lease = await c.query(
        `UPDATE dropship.dropship_store_withdrawals SET version=version+1,next_at=$2
        WHERE id=$1 AND next_at<=$3 AND ${needsWorkSql} RETURNING *`,
        [id, new Date(now.getTime() + CLAIM_LEASE_MS), now],
      );
      if (!lease.rowCount) return null;
      const w = requestSchema.parse(lease.rows[0]);
      return {
        id,
        storeId,
        vendorId: w.vendor_id,
        version: w.version,
        startedAt: w.started_at,
        ...(await nextAction(c, w, store, now)),
      };
    });
  }

  async authorizeSend(claim: WithdrawalClaim, now: Date): Promise<boolean> {
    const action = claim.action;
    if (action.kind !== "item" || action.target.verifyOnly) return false;
    const deadline = await this.transaction(async (c) => {
      const current = await resume(c, claim, now);
      if (!current || !eligible(current.w, current.store) || !(await unchanged(c, current.w, action.target)))
        return null;
      // Pool and row lock waits may have consumed the rest of the lease.
      const reservedAt = this.clock.now();
      if (!(reservedAt < current.w.next_at)) return null;
      const saved = await c.query(
        `UPDATE dropship.dropship_store_withdrawal_items SET sent_at=$3
        WHERE request_id=$1 AND listing_id=$2 AND sent_at IS NULL AND NOT verification_only AND state='pending'`,
        [claim.id, action.target.listingId, reservedAt],
      );
      if (saved.rowCount !== 1) return null;
      await this.audit(c, claim, "listing_withdrawal_send_reserved", reservedAt, {
        listingId: action.target.listingId,
        from: "pending",
        to: "verify_only",
      });
      return current.w.next_at;
    });
    // A late commit leaves a durable verification-only marker, never a new send grant.
    return deadline !== null && this.clock.now() < deadline;
  }

  async settle(claim: WithdrawalClaim, result: WithdrawalResult, now: Date, due: Date): Promise<void> {
    await this.transaction(async (c) => {
      const current = await resume(c, claim, now);
      if (!current) return;
      const { w, store } = current;
      const action = claim.action;
      const listingId =
        action.kind === "item" ? action.target.listingId : action.kind === "local" ? action.listingId : null;
      let outcome = result;
      if (!eligible(w, store) || (action.kind === "item" && !(await unchanged(c, w, action.target)))) {
        outcome = { kind: "review", code: "WITHDRAWAL_SCOPE_CHANGED" };
      }
      if (listingId !== null) {
        if (!(this.clock.now() < w.next_at)) return;
        const state = outcome.kind === "retry" ? "pending" : outcome.kind;
        // Observing an already-ended listing needs no send. Never let a later
        // retry or review turn that confirmation into permission to write.
        const update = await c.query(
          `UPDATE dropship.dropship_store_withdrawal_items
          SET state=$3,attempts=attempts+1,checked_at=$4,last_code=$5,
            verification_only=verification_only OR $6::boolean
          WHERE request_id=$1 AND listing_id=$2 AND state='pending'`,
          [w.id, listingId, state, now, outcome.code, state === "confirmed"],
        );
        if (update.rowCount !== 1) throw new Error("WITHDRAWAL_CLAIM_LOST");
        if (state === "confirmed") {
          const saved = await c.query(
            `UPDATE dropship.dropship_vendor_listings
            SET status='ended',pushed_quantity=0,updated_at=GREATEST(updated_at,$4)
            WHERE id=$1 AND vendor_id=$2 AND store_connection_id=$3`,
            [listingId, w.vendor_id, w.store_connection_id, now],
          );
          if (saved.rowCount !== 1) throw new Error("WITHDRAWAL_LISTING_MOVED");
        }
        // Retire the version whenever next_at becomes a retry time instead of a lease deadline.
        await c.query(`UPDATE dropship.dropship_store_withdrawals SET version=version+1,next_at=$2,updated_at=$3 WHERE id=$1`, [
          w.id,
          due,
          now,
        ]);
        await this.audit(c, claim, "listing_withdrawal_item_" + state, now, {
          listingId,
          from: "pending",
          to: state,
          code: outcome.code,
        });
        return;
      }
      if (outcome.kind === "confirmed" && w.scope === "disconnect") {
        // Both marketplaces must still match the complete set observed at claim time.
        // The eBay poll must cover the late-sale window even if a health update
        // replaced the setup check between these two transactions.
        const expected = action.kind === "orders" || action.kind === "ebayPoll" ? action.targets : null;
        const targets = await readTargets(c, w, null);
        const changed = !targets.length || !isDeepStrictEqual(expected, targets) || (await newExposure(c, w));
        if (changed) outcome = { kind: "review", code: "FINAL_IDENTITY_CHANGED" };
        else if (w.platform === "ebay" &&
          (action.kind !== "ebayPoll" || !(await hasCleanPoll(c, w, store, action.cutoffMs, now))))
          outcome = { kind: "review", code: "FINAL_POLL_CHANGED" };
        else if (await hasOutstandingStoreWork(c, store, w.started_at))
          outcome = { kind: "review", code: "ORDERS_NEED_REVIEW" };
      }
      // Final identity and order checks may also have waited for locks.
      if (!(this.clock.now() < w.next_at)) return;
      const state = outcome.kind === "confirmed" ? "finished" : outcome.kind === "retry" ? "pending" : "review";
      if (state === "finished" && w.scope === "disconnect") {
        const saved = await c.query(
          `UPDATE dropship.dropship_store_connections sc SET status='grace_period',
          setup_status='attention_required',disconnect_reason=w.reason,disconnected_at=$2,
          grace_ends_at=$2::timestamptz+w.grace_ms*INTERVAL '1 millisecond',updated_at=$2
          FROM dropship.dropship_store_withdrawals w WHERE w.id=$1 AND sc.id=w.store_connection_id
          AND sc.vendor_id=w.vendor_id AND sc.status='connected'`,
          [w.id, now],
        );
        if (saved.rowCount !== 1) throw new Error("WITHDRAWAL_CONNECTION_MOVED");
      }
      await c.query(
        `UPDATE dropship.dropship_store_withdrawals SET state=$2,last_code=$3,next_at=$4,updated_at=$5,
          version=version+1,check_attempts=check_attempts+1,finished_at=$6
          WHERE id=$1`,
        [w.id, state, outcome.code, due, now, state === "finished" ? now : null],
      );
      await this.audit(c, claim, "listing_withdrawal_" + state, now, {
        from: "pending",
        to: state,
        scope: w.scope,
        code: outcome.code,
      });
    });
  }

  async notified(claim: WithdrawalClaim, now: Date): Promise<void> {
    if (claim.action.kind === "completed") {
      await this.pool.query(
        `UPDATE dropship.dropship_store_withdrawals SET completion_notified_at=$3
        WHERE id=$1 AND version=$2 AND state='finished' AND scope='disconnect'`,
        [claim.id, claim.version, now],
      );
      return;
    }
    await this.pool.query(
      `UPDATE dropship.dropship_store_withdrawals SET notified_at=$3
      WHERE id=$1 AND version=$2 AND state='review'`,
      [claim.id, claim.version, now],
    );
  }

  private audit(
    c: PoolClient,
    claim: WithdrawalClaim,
    action: string,
    now: Date,
    detail: Record<string, unknown>,
  ) {
    return auditWithdrawal(c, {
      vendorId: claim.vendorId,
      storeId: claim.storeId,
      requestId: claim.id,
      action,
      now,
      detail,
    });
  }
}
