/**
 * Order-Flow Waterfall — read-only feed for the Flow Monitor page.
 *
 * ECONOMICAL / POOL-SAFE: the app Postgres pool is tiny (max 3, see db.ts), so a
 * burst of concurrent queries here starves every other endpoint (webhooks, orders).
 * This runs entirely inside ONE read-only transaction — a single pooled connection,
 * queried SEQUENTIALLY — with a hard statement_timeout. It therefore uses at most
 * one of the three connections and can never run away. Windowing is on the INDEXED
 * `oms_orders.ordered_at` column and defaults to 30 days; larger ranges are opt-in
 * from the UI. Counts only (no per-row sample fan-out) to keep the query set small.
 *
 * ── ONE issue registry ──────────────────────────────────────────────
 * Every condition that stops an order from flowing through correctly — stuck at a
 * stage, a contradictory state, a duplicate, a dead-lettered webhook, an SLA breach —
 * is ONE declarative `FLOW_ISSUES` entry: { code, kind, stage, severity, message
 * (what, plain), why (where to look + what to do, plain), remediation, replaySafe,
 * count, sample }. The waterfall feed, the health roll-up, and the drill-down are all
 * derived from it, so adding a future check = appending ONE entry — it then shows up
 * everywhere with what/where/how-to-fix attached. This is the "tell me what's wrong,
 * where to look, and what to do — without prompting" layer that ends the whack-a-mole.
 * Guidance is written in plain operator language (no table/column names).
 */

import { sql, type SQL } from "drizzle-orm";
import { omsWarehouseCancellationSql } from "../infrastructure/order-merchandise-state.sql";
import { schedulerIsDisabled } from "../../../infrastructure/scheduler-config";
import {
  DROPSHIP_PACKAGE_WRITTEN_BACK,
  SHIPPED_DROPSHIP_PACKAGE,
  dropshipTrackingNotSentCountSql,
  dropshipTrackingNotSentSampleSql,
  getBoundedChannelWritebackHealth,
  getBoundedCanonicalWritebackHealth,
  type ChannelWritebackHealth,
  type CanonicalWritebackHealth,
} from "./channel-writeback.service";
import {
  HELD_LINE_AGING_DAYS,
  allLinesHeldCountQuery,
  allLinesHeldSampleQuery,
  heldLineAgingCountQuery,
  heldLineAgingSampleQuery,
} from "./line-item-hold-monitoring";
import {
  SHIPSTATION_LEGACY_UNMAPPED_SPLIT_REASON,
  SHIPSTATION_UNMAPPED_PHYSICAL_RULE,
} from "./shipstation-unmapped-physical";
import { wmsOmsOrderLinkSql } from "../infrastructure/oms-wms-order-link.sql";
import { correctionReservationEvidenceSql } from "../../inventory-planning/picking-diagnostic.api";

const DEFAULT_WINDOW_DAYS = 30;
const MAX_WINDOW_DAYS = 365;
const STATEMENT_TIMEOUT = "8s";

// A queued reship shell is created only while an unmapped ShipStation package
// awaits classification. The open exception is the single operator work item;
// showing both would present the same package in two buckets.
const PAIRED_UNMAPPED_RESHIP_SHELL_EXCLUSION = sql`
  NOT (
    os.source = 'shipstation_reship_adopted'
    AND os.review_reason = 'shipstation_reship_adoption_pending'
    AND EXISTS (
      SELECT 1
      FROM wms.reconciliation_exceptions exception
      WHERE exception.rule = ${SHIPSTATION_UNMAPPED_PHYSICAL_RULE}
        AND exception.status IN ('open', 'acknowledged')
        AND COALESCE(
          exception.wms_order_id,
          (
            SELECT authority.order_id
            FROM wms.outbound_shipments authority
            WHERE authority.id = exception.wms_shipment_id
          )
        ) = os.order_id
        AND os.external_fulfillment_id =
          'shipstation_shipment:' || BTRIM(exception.external_shipment_ref)
    )
  )
`;

export type FunnelStageKey =
  | "intake" | "oms_to_wms" | "wms_fulfill" | "engine_push" | "shipped" | "writeback";

// What class of problem this is. Drives grouping/iconography in the UI.
export type IssueKind = "stuck" | "contradiction" | "duplicate" | "queue_failure" | "sla";

// What an operator should DO about it — the action layer that turns the monitor
// from a dashboard into a worklist.
export type RemediationClass =
  | "REQUEUE"             // re-run the failed step; safe once the cause is cleared
  | "REPLAY_AFTER_STOCK"  // receive inventory first, then replay (idempotent)
  | "REPLAY_AFTER_FIX"    // fix the data/code, then replay
  | "MANUAL_REVIEW"       // a human must look and decide (release / void / restore / expedite)
  | "INVESTIGATE"         // cause unknown — open the rows and diagnose
  | "CODE_FIX"            // a bug; replay won't help until patched
  | "PURGE_OBSOLETE";     // underlying order/shipment is terminal — safe to drop

export interface FlowDuplicates {
  omsToPicking: number;
  overShippedItems: number;
  unmappedEngineSplits: number;
  blockedDupOrders: number;
  sample: any[];
}
export interface FlowIntakeModel { provider: string; model: "poll-primary" | "webhook-primary"; cadenceSeconds: number; note: string }
export interface FlowFunnel { sourceObserved: number; entered: number; reachedWms: number; hasShipment: number; shipped: number; trackingConfirmed: number }
export interface FlowChannelIntake {
  channelId: number | null;
  channelName: string;
  provider: string;
  observed: number;
  omsReceived: number;
  pending: number;
  missing: number;
  failed: number;
  lastObservedAt: string | null;
}
export interface FlowIssue {
  code: string;
  kind: IssueKind;
  severity: "critical" | "warning" | "info";
  stage: FunnelStageKey | "other";
  count: number;
  message: string;
  why?: string;
  remediation: RemediationClass;
  replaySafe: boolean;
  sample: any[];
}

export interface FlowWaterfall {
  generatedAt: string;
  windowDays: number;
  funnel: FlowFunnel;
  channels: Array<{ provider: string; entered: number }>;
  channelIntake: FlowChannelIntake[];
  volumePerDay: Array<{ day: string; orders: number }>;
  wmsBuckets: Array<{ status: string; count: number }>;
  eventSpine: Array<{ eventType: string; count: number }>;
  intakeModel: FlowIntakeModel[];
  duplicates: FlowDuplicates;
  deadLetterCauses: Array<{ code: string; cause: string; count: number }>;
  crossSystem: { wmsShippedOmsOpen: number; omsNotUpdated: number; sample: any[] };
  sla: { breached: number; sample: any[] };
  issues: FlowIssue[];
  health: { generatedAt: string; status: "healthy" | "degraded" | "critical"; counts: { critical: number; warning: number; info: number } };
  channelWriteback: ChannelWritebackHealth | null;
  canonicalWriteback?: CanonicalWritebackHealth | null;
}

export type FlowReplayOutcome =
  | "queued"
  | "retrying"
  | "succeeded"
  | "failed"
  | "unresolved"
  | "unknown";

export interface FlowReplayActivity {
  oms_order_id: number | string;
  order_number: string | null;
  retry_id: number;
  source_inbox_id: number | null;
  queue_status: string | null;
  outcome: FlowReplayOutcome;
  attempts: number;
  last_error: string | null;
  requested_at: Date | string;
  updated_at: Date | string | null;
  next_retry_at: Date | string | null;
  wms_order_id: number | null;
  warehouse_status: string | null;
}

export interface FlowBucketSamples {
  code: string;
  rows: any[];
  replayActivity: FlowReplayActivity[];
}

interface FlowIssueDef {
  code: string;
  kind: IssueKind;
  severity: "critical" | "warning" | "info";
  stage: FunnelStageKey | "other";
  message: string;
  why: string;
  remediation: RemediationClass;
  replaySafe: boolean;
  count: (win: any) => any;
  sample: (win: any) => any;
}

// The soft OMS↔WMS correlation (no FK): join on the fulfillment-order id or the
// source_table_id. Used by several issue queries — keep aliases oo / wo.
const LINK = wmsOmsOrderLinkSql(sql`oo.id`, {
  source: sql`wo.source`,
  omsFulfillmentOrderId: sql`wo.oms_fulfillment_order_id`,
  legacySourceTableId: sql`wo.source_table_id`,
});
const CANDIDATE_LINK = wmsOmsOrderLinkSql(sql`oo.id`, {
  source: sql`candidate.source`,
  omsFulfillmentOrderId: sql`candidate.oms_fulfillment_order_id`,
  legacySourceTableId: sql`candidate.source_table_id`,
});
const PHYSICAL_OMS_ORDER = sql`EXISTS (
  SELECT 1
  FROM oms.oms_order_lines physical_line
  WHERE physical_line.order_id = oo.id
    AND physical_line.quantity > 0
    AND COALESCE(physical_line.requires_shipping, TRUE)
    AND NOT COALESCE(physical_line.gift_card, FALSE)
)`;

// The FK on the intake row is a projection cache, not the authority for OMS
// existence. Defend the monitor against a missed cache write by checking the
// canonical provider/channel/external-id identity. Provider-only fallback is
// allowed only when the intake has no channel and exactly one OMS match exists.
// Keep the `intake` alias at every use site.
const CHANNEL_INTAKE_HAS_OMS_ORDER = sql`(
  intake.oms_order_id IS NOT NULL
  OR EXISTS (
    SELECT 1
    FROM oms.oms_orders matched_order
    JOIN channels.channels matched_channel ON matched_channel.id = matched_order.channel_id
    WHERE matched_order.external_order_id = intake.external_order_id
      AND matched_order.channel_id = intake.channel_id
      AND LOWER(matched_channel.provider) = LOWER(intake.provider)
  )
  OR (
    intake.channel_id IS NULL
    AND 1 = (
      SELECT COUNT(*)
      FROM oms.oms_orders matched_order
      JOIN channels.channels matched_channel ON matched_channel.id = matched_order.channel_id
      WHERE matched_order.external_order_id = intake.external_order_id
        AND LOWER(matched_channel.provider) = LOWER(intake.provider)
    )
  )
)`;

// ── Dead-letter reason taxonomy ─────────────────────────────────────
// 99.8% of the dead-letter backlog is a handful of reasons. Classify each row by
// the (provider, topic, last_error) signature into a CANONICAL code, with a
// guaranteed UNCLASSIFIED catch-all so a NEW failure mode surfaces itself ("3
// unclassified — add a rule") instead of fragmenting into dozens of pseudo-buckets.
// Read-time for v1 (no migration); a persisted reason_code column is the fast-follow.
// Uses the `rq` alias (oms.webhook_retry_queue rq).
const DEAD_LETTER_REASON_CODE = sql`CASE
  WHEN rq.provider = 'shipstation' AND rq.last_error LIKE '%Negative Inventory Guard%' THEN 'SHIPNOTIFY_NO_INVENTORY'
  WHEN rq.provider = 'shipstation' AND rq.last_error LIKE '%no parseable wms-item lineItemKey%' THEN 'SHIPNOTIFY_UNMAPPED_LINEITEM'
  WHEN rq.provider = 'shipstation' AND rq.last_error LIKE '%shipment not found%' THEN 'SHIPNOTIFY_SHIPMENT_NOT_FOUND'
  WHEN rq.provider = 'internal'
    AND rq.topic = 'shopify_fulfillment_push'
    AND rq.last_error LIKE 'pushShopifyFulfillment: shipment % has no tracking_number'
    THEN 'SHOPIFY_PUSH_LEGACY_TRACKING_MISSING'
  WHEN rq.provider = 'internal'
    AND rq.topic = 'shopify_fulfillment_push'
    AND rq.last_error LIKE 'pushShopifyFulfillment: Shopify reports remaining quantity that cannot be allocated%'
    THEN 'SHOPIFY_PUSH_PACKAGE_STATE_CONFLICT'
  WHEN rq.last_error LIKE '%no items with positive quantity%' THEN 'SHOPIFY_PUSH_NO_POSITIVE_QTY'
  WHEN rq.last_error LIKE '%no fulfillment-order line item%' THEN 'SHOPIFY_PUSH_SKU_NOT_ON_FO'
  WHEN rq.last_error LIKE '%fulfillment push returned false%' THEN 'CHANNEL_PUSH_RETURNED_FALSE'
  WHEN rq.provider = 'internal'
    AND rq.topic = 'delayed_tracking_push'
    AND (
      rq.last_error LIKE 'eBay API POST %returned success but fulfillment was not readable after verification%'
      OR rq.last_error LIKE 'eBay tracking conflict for shipment%'
    )
    THEN 'EBAY_FULFILLMENT_VERIFY_CONFLICT'
  WHEN rq.last_error LIKE '%status ''cancelled'' is not pushable%' THEN 'SHIPMENT_NOT_PUSHABLE_CANCELLED'
  WHEN rq.topic = 'oms_wms_sync' AND rq.last_error LIKE '%no WMS order%' THEN 'OMS_WMS_SYNC_NO_ORDER'
  WHEN rq.last_error LIKE '%2 character country code%' THEN 'SHIPSTATION_COUNTRY_CODE'
  WHEN rq.last_error LIKE '%cents must be >= 0%' THEN 'PUSH_NEGATIVE_TOTAL'
  WHEN rq.last_error LIKE '%total_cents%does not match%' THEN 'PUSH_TOTAL_MISMATCH'
  WHEN rq.last_error LIKE '%timeout exceeded%' THEN 'DB_CONNECT_TIMEOUT'
  WHEN rq.provider = 'shopify'
    AND rq.topic = 'refunds/create'
    AND rq.last_error LIKE '%Local API returned 500%'
    THEN 'SHOPIFY_REFUND_CASCADE_FAILED'
  WHEN rq.last_error LIKE '%Local API returned 500%' THEN 'INTERNAL_API_500'
  WHEN rq.last_error LIKE '%processed%failed%' THEN 'SHIPNOTIFY_UNSPECIFIED'
  WHEN rq.last_error IS NULL THEN 'NO_MESSAGE'
  ELSE 'UNCLASSIFIED' END`;

const DEAD_LETTER_OBSERVED_AT = sql`COALESCE(rq.updated_at, rq.next_retry_at, rq.created_at)`;

const DEAD_LETTER_ENTITY_SCOPE = sql`COALESCE(
  'shipment:' || NULLIF(rq.payload->>'shipmentId', ''),
  'oms_order:' || NULLIF(rq.payload->>'omsOrderId', ''),
  'oms_order:' || NULLIF(rq.payload->>'orderId', ''),
  'wms_order:' || NULLIF(rq.payload->>'wmsOrderId', ''),
  'channel_order:' || NULLIF(rq.payload->>'order_id', ''),
  'channel_order:' || NULLIF(rq.payload #>> '{notification,data,orderId}', ''),
  'channel_order:' || NULLIF(rq.payload->>'id', ''),
  'external_order:' || NULLIF(rq.payload->>'externalOrderId', ''),
  'external_order:' || NULLIF(rq.payload->>'external_order_id', ''),
  'order_number:' || NULLIF(rq.payload->>'name', ''),
  'order_number:' || NULLIF(rq.payload->>'order_number', ''),
  'order_number:' || NULLIF(rq.payload->>'orderNumber', ''),
  'shipstation_batch:' || (regexp_match(COALESCE(rq.payload->>'resource_url', ''), 'batchId=([0-9]+)'))[1],
  'retry:' || rq.id::text
)`;

const DEAD_LETTER_SCOPE_KEY = sql`CONCAT_WS(':',
  ${DEAD_LETTER_REASON_CODE},
  ${DEAD_LETTER_ENTITY_SCOPE},
  CASE
    WHEN (${DEAD_LETTER_REASON_CODE}) = 'UNCLASSIFIED' THEN md5(COALESCE(rq.last_error, ''))
    ELSE NULL
  END
)`;

const DEAD_LETTER_LABELS: Record<string, string> = {
  SHIPNOTIFY_NO_INVENTORY: "Couldn't ship — nothing in stock to deduct",
  SHIPNOTIFY_UNMAPPED_LINEITEM: "Ship update — items didn't match the order",
  SHIPNOTIFY_SHIPMENT_NOT_FOUND: "Ship update — shipment not found",
  SHOPIFY_PUSH_LEGACY_TRACKING_MISSING: "Historical tracking push needs Shopify verification",
  SHOPIFY_PUSH_PACKAGE_STATE_CONFLICT: "Shopify package state needs reconciliation",
  SHOPIFY_PUSH_NO_POSITIVE_QTY: "Tracking push — shipment had no items",
  SHOPIFY_PUSH_SKU_NOT_ON_FO: "Tracking push — item not on the order",
  CHANNEL_PUSH_RETURNED_FALSE: "Tracking push — provider did not accept update",
  EBAY_FULFILLMENT_VERIFY_CONFLICT: "eBay tracking conflicts with an existing fulfillment",
  SHIPMENT_NOT_PUSHABLE_CANCELLED: "Shipment push — cancelled shipment",
  OMS_WMS_SYNC_NO_ORDER: "Hand-off — no warehouse order was created",
  SHIPSTATION_COUNTRY_CODE: "Push — country code must be 2 letters",
  PUSH_NEGATIVE_TOTAL: "Push — order total came out negative",
  PUSH_TOTAL_MISMATCH: "Push — order total didn't match",
  DB_CONNECT_TIMEOUT: "Temporary database timeout",
  SHOPIFY_REFUND_CASCADE_FAILED: "Refund line update failed to finish",
  INTERNAL_API_500: "Internal error (500)",
  SHIPNOTIFY_UNSPECIFIED: "Ship update failed (reason not recorded)",
  NO_MESSAGE: "(no error message)",
  UNCLASSIFIED: "Unclassified — needs a rule",
};

// ── The registry — every order-flow-stopper, declared once ──────────
// The retry-queue dead-letters are NOT one entry here — they're generated as one
// issue PER reason code (see DEAD_LETTER_REASONS below) and appended, so each shows
// as its own drillable bucket at the stage where it actually fails.
const PICK_CORRECTION_BUCKETS = {
  PICK_CORRECTION_PICKER_ACTION_REQUIRED: sql`c.state<>'resolved' AND wo.warehouse_status<>'cancelled'
    AND (c.state<>'picking_required' OR c.answer IS DISTINCT FROM 'yes')`,
  PICK_CORRECTION_INVENTORY_BLOCKED: sql`c.state='picking_required' AND c.answer='yes' AND wo.warehouse_status<>'cancelled'`,
  PICK_CORRECTION_CANCELLED_ORDER_REVIEW: sql`c.state<>'resolved' AND wo.warehouse_status='cancelled'`,
} as const;
type PickCorrectionBucket = keyof typeof PICK_CORRECTION_BUCKETS;
function isPickCorrectionBucket(code: string): code is PickCorrectionBucket {
  return Object.hasOwn(PICK_CORRECTION_BUCKETS, code);
}
const PICK_CORRECTION_FROM = sql`FROM wms.pick_corrections c JOIN wms.order_items oi ON oi.id=c.order_item_id
  JOIN wms.orders wo ON wo.id=oi.order_id`;
function pickCorrectionCount(code: PickCorrectionBucket) {
  return sql`SELECT COUNT(*)::int AS count ${PICK_CORRECTION_FROM} WHERE ${PICK_CORRECTION_BUCKETS[code]}`;
}

/** All three mutually exclusive buckets must observe the same statement snapshot,
 * even at READ COMMITTED. Other waterfall observations retain independent timing. */
export async function getPickCorrectionBucketCounts(tx: { execute: (query: SQL) => PromiseLike<unknown> }): Promise<Record<PickCorrectionBucket, number>> {
  const result = await tx.execute(sql`SELECT
    COUNT(*) FILTER (WHERE ${PICK_CORRECTION_BUCKETS.PICK_CORRECTION_PICKER_ACTION_REQUIRED})::int AS picker,
    COUNT(*) FILTER (WHERE ${PICK_CORRECTION_BUCKETS.PICK_CORRECTION_INVENTORY_BLOCKED})::int AS inventory,
    COUNT(*) FILTER (WHERE ${PICK_CORRECTION_BUCKETS.PICK_CORRECTION_CANCELLED_ORDER_REVIEW})::int AS cancelled
    ${PICK_CORRECTION_FROM}`);
  const row = rows(result)[0];
  if (!row || ![row.picker, row.inventory, row.cancelled].every((v) => Number.isSafeInteger(v) && v >= 0)) {
    throw new Error("Missed-pick bucket counts are unavailable");
  }
  return {
    PICK_CORRECTION_PICKER_ACTION_REQUIRED: row.picker,
    PICK_CORRECTION_INVENTORY_BLOCKED: row.inventory,
    PICK_CORRECTION_CANCELLED_ORDER_REVIEW: row.cancelled,
  };
}

const BASE_ISSUES: FlowIssueDef[] = [
  // ---- intake ----
  {
    code: "CHANNEL_ORDER_MISSING_OMS", kind: "stuck", stage: "intake", severity: "critical",
    message: "Sales channel orders are missing from Echelon",
    why: "The sales channel reported these physical orders more than 10 minutes ago, but no matching OMS order exists. Review the recorded source payload and intake failure, then restore the channel worker or replay the order.",
    remediation: "REPLAY_AFTER_FIX", replaySafe: true,
    count: (win) => sql`
      SELECT COUNT(*)::int AS count
      FROM oms.channel_order_intakes intake
      WHERE intake.source_observed_at IS NOT NULL
        AND COALESCE(intake.source_ordered_at, intake.source_observed_at) > ${win}
        AND intake.source_observed_at < NOW() - INTERVAL '10 minutes'
        AND intake.is_shippable IS TRUE
        AND NOT ${CHANNEL_INTAKE_HAS_OMS_ORDER}
        AND intake.status <> 'ignored'
    `,
    sample: (win) => sql`
      SELECT intake.external_order_number AS order_number,
             intake.external_order_id,
             COALESCE(c.name, INITCAP(intake.provider)) AS channel,
             intake.provider,
             intake.status AS intake_status,
             intake.last_observation_method AS observed_by,
             intake.observation_count,
             intake.attempt_count,
             intake.last_error,
             intake.source_ordered_at,
             intake.source_observed_at,
             intake.first_observed_at,
             intake.last_observed_at AS at
      FROM oms.channel_order_intakes intake
      LEFT JOIN channels.channels c ON c.id = intake.channel_id
      WHERE intake.source_observed_at IS NOT NULL
        AND COALESCE(intake.source_ordered_at, intake.source_observed_at) > ${win}
        AND intake.source_observed_at < NOW() - INTERVAL '10 minutes'
        AND intake.is_shippable IS TRUE
        AND NOT ${CHANNEL_INTAKE_HAS_OMS_ORDER}
        AND intake.status <> 'ignored'
      ORDER BY intake.source_observed_at ASC
      LIMIT 50
    `,
  },
  {
    code: "SHIPSTATION_VOID_RECONCILIATION_UNHEALTHY", kind: "stuck", stage: "shipped", severity: "critical",
    message: "Shipping-label void recovery needs attention",
    why: "The check for voided ShipStation labels failed or fell behind. Sales channels may still show cancelled tracking until recovery resumes.",
    remediation: "CODE_FIX", replaySafe: false,
    count: () => sql`
      SELECT COUNT(*)::int AS count FROM oms.shipstation_label_reconciliation_checkpoint
      WHERE consecutive_failures > 0
         OR completed_through < NOW() - INTERVAL '30 minutes'
    `,
    sample: () => sql`
      SELECT completed_through, window_start, window_end, next_page, last_success_at,
             last_error_code, consecutive_failures, updated_at AS at
      FROM oms.shipstation_label_reconciliation_checkpoint
      WHERE consecutive_failures > 0
         OR completed_through < NOW() - INTERVAL '30 minutes'
      LIMIT 1
    `,
  },
  {
    code: "SHIPSTATION_LABEL_RECOVERY_BLOCKED", kind: "stuck", stage: "shipped", severity: "critical",
    message: "Some shipping-label corrections need attention",
    why: "These orders could not finish void/relabel recovery. Other orders continue normally. The order and label identifiers below identify the affected shipment; no shipped quantities are guessed.",
    remediation: "CODE_FIX", replaySafe: false,
    count: () => sql`SELECT COUNT(*)::int AS count FROM oms.shipstation_label_recovery_work
      WHERE state = 'review' OR (state = 'pending' AND next_attempt_at < NOW() - INTERVAL '30 minutes')`,
    sample: () => sql`SELECT work.provider_order_id AS shipstation_order_id, work.provider_label_id AS shipstation_shipment_id,
        work.tracking_number, label.provider_order_key AS order_reference, work.state, work.last_error_code, work.attempt_count, work.next_attempt_at, work.updated_at AS at
      FROM oms.shipstation_label_recovery_work work
      LEFT JOIN wms.shipping_provider_labels label ON label.provider = 'shipstation' AND label.provider_label_id = work.provider_label_id::text
      WHERE work.state = 'review' OR (work.state = 'pending' AND work.next_attempt_at < NOW() - INTERVAL '30 minutes')
      ORDER BY work.updated_at, work.provider_label_id LIMIT 50`,
  },
  {
    code: "SHOPIFY_RECOVERY_UNHEALTHY", kind: "stuck", stage: "intake", severity: "critical",
    message: "Shopify order recovery is not healthy",
    why: "The automatic Shopify cleanup has not completed recently or its latest run failed. Missing orders will still appear separately, but this safety net needs to be restored before another intake interruption.",
    remediation: "CODE_FIX", replaySafe: false,
    count: () => sql`
      SELECT CASE
        WHEN checkpoint.last_run_at IS NULL
          OR checkpoint.last_run_at < NOW() - INTERVAL '30 minutes'
          OR checkpoint.last_error IS NOT NULL
          OR checkpoint.consecutive_failures > 0
        THEN 1 ELSE 0
      END::int AS count
      FROM (SELECT 1 AS id) singleton
      LEFT JOIN oms.shopify_order_bridge_checkpoints checkpoint ON checkpoint.id = singleton.id
    `,
    sample: () => sql`
      SELECT CASE
               WHEN checkpoint.last_run_at IS NULL THEN 'never ran'
               WHEN checkpoint.last_error IS NOT NULL OR checkpoint.consecutive_failures > 0 THEN 'latest run failed'
               ELSE 'last run is stale'
             END AS recovery_state,
             checkpoint.last_run_at,
             checkpoint.last_success_at,
             checkpoint.last_candidates,
             checkpoint.last_bridged,
             checkpoint.last_failed,
             checkpoint.consecutive_failures,
             checkpoint.last_error,
             COALESCE(checkpoint.updated_at, checkpoint.created_at) AS at
      FROM (SELECT 1 AS id) singleton
      LEFT JOIN oms.shopify_order_bridge_checkpoints checkpoint ON checkpoint.id = singleton.id
      WHERE checkpoint.last_run_at IS NULL
         OR checkpoint.last_run_at < NOW() - INTERVAL '30 minutes'
         OR checkpoint.last_error IS NOT NULL
         OR checkpoint.consecutive_failures > 0
      LIMIT 1
    `,
  },
  {
    code: "EBAY_ORDER_POLL_UNHEALTHY", kind: "stuck", stage: "intake", severity: "critical",
    message: "eBay order intake poll is unhealthy",
    why: "The eBay order poll has not completed successfully in the last 15 minutes or its latest run failed. Until it recovers, new eBay orders may not appear in Echelon.",
    remediation: "CODE_FIX", replaySafe: false,
    count: () => sql`
      SELECT COUNT(*) FILTER (
        WHERE checkpoint.last_success_at IS NULL
          OR checkpoint.last_success_at < NOW() - INTERVAL '15 minutes'
          OR checkpoint.last_error IS NOT NULL
          OR checkpoint.consecutive_failures > 0
      )::int AS count
      FROM channels.channels expected
      LEFT JOIN oms.ebay_order_poll_checkpoints checkpoint
        ON checkpoint.channel_id = expected.id
      WHERE expected.provider = 'ebay'
        AND expected.status = 'active'
    `,
    sample: () => sql`
      SELECT COALESCE(c.name, 'eBay') AS channel,
             CASE
               WHEN checkpoint.last_run_at IS NULL THEN 'never ran'
               WHEN checkpoint.last_error IS NOT NULL OR checkpoint.consecutive_failures > 0 THEN 'latest run failed'
               ELSE 'last successful run is stale'
             END AS poll_state,
             checkpoint.last_run_at,
             checkpoint.last_success_at,
             checkpoint.last_deep_scan_at,
             checkpoint.last_orders_seen,
             checkpoint.last_orders_ingested,
             checkpoint.consecutive_failures,
             checkpoint.last_error,
             COALESCE(checkpoint.updated_at, checkpoint.created_at) AS at
      FROM channels.channels c
      LEFT JOIN oms.ebay_order_poll_checkpoints checkpoint
        ON checkpoint.channel_id = c.id
      WHERE c.provider = 'ebay'
        AND c.status = 'active'
        AND (
          checkpoint.last_success_at IS NULL
          OR checkpoint.last_success_at < NOW() - INTERVAL '15 minutes'
          OR checkpoint.last_error IS NOT NULL
          OR checkpoint.consecutive_failures > 0
        )
      ORDER BY c.priority DESC, c.id
      LIMIT 1
    `,
  },
  {
    code: "SHOPIFY_SOURCE_RECONCILIATION_UNHEALTHY", kind: "stuck", stage: "intake", severity: "critical",
    message: "Shopify source reconciliation is not running",
    why: "The safety poll that compares Shopify with Echelon has not completed in the last 30 minutes. Until it is restored, an order missing from raw intake cannot be recovered automatically.",
    remediation: "CODE_FIX", replaySafe: false,
    count: () => sql`
      SELECT CASE
        WHEN MAX(updated_at) IS NULL
          OR MAX(updated_at) < NOW() - INTERVAL '30 minutes'
        THEN 1 ELSE 0
      END::int AS count
      FROM warehouse.echelon_settings
      WHERE key = 'shopify_reconciliation_last_check'
    `,
    sample: () => sql`
      SELECT CASE
               WHEN checkpoint.updated_at IS NULL THEN 'never completed'
               ELSE 'last completion is stale'
             END AS reconciliation_state,
             checkpoint.value AS last_shopify_window_end,
             checkpoint.updated_at AS last_completed_at,
             checkpoint.updated_at AS at
      FROM (SELECT 1 AS id) singleton
      LEFT JOIN LATERAL (
        SELECT value, updated_at
        FROM warehouse.echelon_settings
        WHERE key = 'shopify_reconciliation_last_check'
        ORDER BY updated_at DESC NULLS LAST
        LIMIT 1
      ) checkpoint ON TRUE
      WHERE checkpoint.updated_at IS NULL
         OR checkpoint.updated_at < NOW() - INTERVAL '30 minutes'
      LIMIT 1
    `,
  },
  {
    code: "WEBHOOK_INBOX_FAILED", kind: "stuck", stage: "intake", severity: "critical",
    message: "Channel events failed to finish",
    why: "A channel event such as an order, cancellation, fulfillment, or refund did not finish processing. Re-run it; a successful retry automatically clears the originating inbox failure.",
    remediation: "REQUEUE", replaySafe: true,
    count: () => sql`SELECT COUNT(*)::int AS count FROM oms.webhook_inbox WHERE status IN ('failed','dead')`,
    sample: () => sql`SELECT COALESCE(oo.external_order_number, wi.payload->>'name', wi.payload->>'order_number') AS order_number, wi.provider, wi.topic, wi.status, wi.attempts, wi.last_error, COALESCE(wi.processed_at, wi.last_attempt_at, wi.first_received_at) AS at, wi.id AS inbox_id FROM oms.webhook_inbox wi LEFT JOIN oms.oms_orders oo ON oo.external_order_id = COALESCE(wi.payload->>'order_id', wi.payload->>'id') WHERE wi.status IN ('failed','dead') ORDER BY COALESCE(wi.processed_at, wi.last_attempt_at, wi.first_received_at) DESC NULLS LAST LIMIT 50`,
  },
  {
    code: "BLOCKED_DUP_INGEST", kind: "duplicate", stage: "intake", severity: "info",
    message: "Duplicate incoming orders were blocked",
    why: "A channel sent the same order twice and the second copy was rejected — normally harmless, the first one went through. Only worth checking if the order is actually missing.",
    remediation: "INVESTIGATE", replaySafe: false,
    count: () => sql`SELECT COUNT(*)::int AS count FROM oms.webhook_inbox WHERE status IN ('failed','dead') AND last_error LIKE '%duplicate key value%'`,
    sample: () => sql`SELECT wi.provider, wi.topic, wi.last_error, COALESCE(wi.processed_at, wi.last_attempt_at, wi.first_received_at) AS at, wi.id AS inbox_id FROM oms.webhook_inbox wi WHERE wi.status IN ('failed','dead') AND wi.last_error LIKE '%duplicate key value%' ORDER BY COALESCE(wi.processed_at, wi.last_attempt_at, wi.first_received_at) DESC NULLS LAST LIMIT 50`,
  },
  // ---- oms → wms ----
  {
    code: "OMS_PAID_WITHOUT_WMS", kind: "stuck", stage: "oms_to_wms", severity: "critical",
    message: "Paid orders haven't reached the warehouse",
    why: "The customer paid but the order never made it to the warehouse to be picked. Re-send it to the warehouse — it's safe to re-run.",
    remediation: "REPLAY_AFTER_FIX", replaySafe: true,
    count: (win: any) => sql`SELECT COUNT(*)::int AS count FROM oms.oms_orders oo WHERE oo.status NOT IN ('cancelled','shipped') AND oo.financial_status IN ('paid','partially_paid') AND oo.ordered_at > ${win} AND NOT EXISTS (SELECT 1 FROM wms.orders wo WHERE ${LINK})`,
    sample: (win: any) => sql`
      SELECT oo.id AS oms_order_id,
             oo.external_order_number AS order_number,
             oo.status,
             oo.financial_status,
             oo.ordered_at AS at,
             paid_inbox.id AS _replay_source_inbox_id
      FROM oms.oms_orders oo
      LEFT JOIN LATERAL (
        SELECT wi.id
        FROM oms.webhook_inbox wi
        WHERE wi.provider = 'shopify'
          AND wi.topic = 'orders/paid'
          AND wi.status = 'succeeded'
          AND COALESCE(wi.payload->>'id', wi.payload->>'order_id') = oo.external_order_id
        ORDER BY COALESCE(wi.processed_at, wi.updated_at, wi.first_received_at) DESC NULLS LAST,
                 wi.id DESC
        LIMIT 1
      ) paid_inbox ON TRUE
      WHERE oo.status NOT IN ('cancelled','shipped')
        AND oo.financial_status IN ('paid','partially_paid')
        AND oo.ordered_at > ${win}
        AND NOT EXISTS (
          SELECT 1
          FROM wms.orders wo
          WHERE ${LINK}
        )
      ORDER BY oo.ordered_at DESC
      LIMIT 50
    `,
  },
  {
    code: "OMS_LINE_AUTHORITY_MATERIALIZATION_GAP", kind: "stuck", stage: "oms_to_wms", severity: "critical",
    message: "Paid order lines did not fully reach the warehouse",
    why: "A paid physical line is still unauthorized or has less warehouse quantity than its fulfillment authority after the intake window. Do not auto-repair this condition: inspect the authority event history and current WMS partition first, then use the appropriate idempotent recovery path.",
    remediation: "MANUAL_REVIEW", replaySafe: false,
    count: (win: any) => sql`
      SELECT COUNT(DISTINCT oo.id)::int AS count
      FROM oms.oms_orders oo
      JOIN oms.oms_order_lines ol ON ol.order_id = oo.id
      WHERE oo.financial_status IN ('paid', 'partially_paid')
        AND oo.status NOT IN ('cancelled', 'refunded')
        AND COALESCE(oo.fulfillment_status, '') <> 'fulfilled'
        AND oo.ordered_at > ${win}
        AND oo.created_at < NOW() - INTERVAL '15 minutes'
        AND ol.requires_shipping = true
        AND ol.quantity > 0
        AND COALESCE(ol.cancelled_quantity, 0) = 0
        AND COALESCE(ol.refunded_quantity, 0) = 0
        AND COALESCE(ol.fulfillment_status, '') <> 'fulfilled'
        AND (
          COALESCE(ol.authorization_status, 'seen') <> 'authorized'
          OR COALESCE(ol.authority_fulfillable_quantity, 0) < ol.quantity
          OR COALESCE(ol.wms_materialized_quantity, 0)
             < LEAST(COALESCE(ol.authority_fulfillable_quantity, 0), ol.quantity)
        )
    `,
    sample: (win: any) => sql`
      SELECT
        oo.id AS oms_order_id,
        oo.external_order_number AS order_number,
        oo.status AS oms_status,
        oo.financial_status,
        oo.fulfillment_status AS order_fulfillment_status,
        ol.id AS oms_order_line_id,
        ol.sku,
        ol.quantity,
        ol.authorization_status,
        COALESCE(ol.authority_fulfillable_quantity, 0)::int AS authority_fulfillable_quantity,
        COALESCE(ol.wms_materialized_quantity, 0)::int AS wms_materialized_quantity,
        CASE
          WHEN COALESCE(ol.authorization_status, 'seen') <> 'authorized'
            OR COALESCE(ol.authority_fulfillable_quantity, 0) < ol.quantity
            THEN 'authority_gap'
          ELSE 'materialization_gap'
        END AS gap_type,
        oo.ordered_at AS at
      FROM oms.oms_orders oo
      JOIN oms.oms_order_lines ol ON ol.order_id = oo.id
      WHERE oo.financial_status IN ('paid', 'partially_paid')
        AND oo.status NOT IN ('cancelled', 'refunded')
        AND COALESCE(oo.fulfillment_status, '') <> 'fulfilled'
        AND oo.ordered_at > ${win}
        AND oo.created_at < NOW() - INTERVAL '15 minutes'
        AND ol.requires_shipping = true
        AND ol.quantity > 0
        AND COALESCE(ol.cancelled_quantity, 0) = 0
        AND COALESCE(ol.refunded_quantity, 0) = 0
        AND COALESCE(ol.fulfillment_status, '') <> 'fulfilled'
        AND (
          COALESCE(ol.authorization_status, 'seen') <> 'authorized'
          OR COALESCE(ol.authority_fulfillable_quantity, 0) < ol.quantity
          OR COALESCE(ol.wms_materialized_quantity, 0)
             < LEAST(COALESCE(ol.authority_fulfillable_quantity, 0), ol.quantity)
        )
      ORDER BY oo.ordered_at ASC, ol.id
      LIMIT 50
    `,
  },
  {
    code: "OMS_DOUBLE_PICKING", kind: "duplicate", stage: "oms_to_wms", severity: "critical",
    message: "One order is being picked twice",
    why: "A single order created two active warehouse jobs, so it would be picked and shipped twice. Cancel the duplicate job and keep one. (Multiple shipments for one order are fine — this only flags duplicate jobs.)",
    remediation: "MANUAL_REVIEW", replaySafe: false,
    count: (win: any) => sql`SELECT COUNT(*)::int AS count FROM (SELECT oo.id FROM oms.oms_orders oo JOIN wms.orders wo ON ${LINK} WHERE wo.warehouse_status NOT IN ('shipped', 'cancelled', 'completed') AND wo.completed_at IS NULL AND oo.ordered_at > ${win} GROUP BY oo.id HAVING COUNT(DISTINCT wo.id) > 1) t`,
    sample: (win: any) => sql`SELECT oo.external_order_number AS order_number, COUNT(DISTINCT wo.id)::int AS active_warehouse_jobs, oo.ordered_at AS at FROM oms.oms_orders oo JOIN wms.orders wo ON ${LINK} WHERE wo.warehouse_status NOT IN ('shipped', 'cancelled', 'completed') AND wo.completed_at IS NULL AND oo.ordered_at > ${win} GROUP BY oo.external_order_number, oo.ordered_at HAVING COUNT(DISTINCT wo.id) > 1 ORDER BY 2 DESC LIMIT 50`,
  },
  // ---- wms fulfill ----
  {
    // WHERE mirrors ops-health.service.ts: only orders with a shippable, unfulfilled item and
    // not already cancelled/shipped/refunded — else digital/membership orders inflate this.
    code: "WMS_READY_WITHOUT_SHIPMENT", kind: "stuck", stage: "wms_fulfill", severity: "critical",
    message: "Ready orders have no shipment",
    why: "The warehouse marked these ready to ship but there's no shipment to print a label for. Re-create the shipment so it can go out.",
    remediation: "REPLAY_AFTER_FIX", replaySafe: false,
    count: (win: any) => sql`SELECT COUNT(*)::int AS count FROM wms.orders wo WHERE wo.warehouse_status IN ('ready','in_progress','ready_to_ship') AND wo.created_at > ${win} AND EXISTS (SELECT 1 FROM wms.order_items oi WHERE oi.order_id = wo.id AND COALESCE(oi.requires_shipping,1) <> 0 AND COALESCE(oi.quantity,0) > COALESCE(oi.fulfilled_quantity,0)) AND NOT EXISTS (SELECT 1 FROM oms.oms_orders oo WHERE ${LINK} AND (${omsWarehouseCancellationSql("oo", { legacyFinancialStatuses: ["refunded"], includeShipped: true })})) AND NOT EXISTS (SELECT 1 FROM wms.outbound_shipments os WHERE os.order_id = wo.id AND os.status <> 'voided')`,
    sample: (win: any) => sql`SELECT wo.order_number, wo.warehouse_status, wo.created_at AS at FROM wms.orders wo WHERE wo.warehouse_status IN ('ready','in_progress','ready_to_ship') AND wo.created_at > ${win} AND EXISTS (SELECT 1 FROM wms.order_items oi WHERE oi.order_id = wo.id AND COALESCE(oi.requires_shipping,1) <> 0 AND COALESCE(oi.quantity,0) > COALESCE(oi.fulfilled_quantity,0)) AND NOT EXISTS (SELECT 1 FROM oms.oms_orders oo WHERE ${LINK} AND (${omsWarehouseCancellationSql("oo", { legacyFinancialStatuses: ["refunded"], includeShipped: true })})) AND NOT EXISTS (SELECT 1 FROM wms.outbound_shipments os WHERE os.order_id = wo.id AND os.status <> 'voided') ORDER BY wo.created_at DESC LIMIT 50`,
  },
  {
    code: "SHIPMENT_REQUIRES_REVIEW", kind: "stuck", stage: "wms_fulfill", severity: "warning",
    message: "Shipments flagged for review",
    why: "These shipments were held for a person to check before they go out. Open each one, resolve the flag, and release it.",
    remediation: "MANUAL_REVIEW", replaySafe: false,
    count: () => sql`SELECT COUNT(*)::int AS count FROM wms.outbound_shipments os WHERE os.requires_review = true AND os.status NOT IN ('cancelled','voided','shipped') AND ${PAIRED_UNMAPPED_RESHIP_SHELL_EXCLUSION}`,
    // Higher limit + reason-ordered: the drill-down rolls these up by review_reason
    // (categories first, expand to orders), so it must return the full set, not a top-50.
    sample: () => sql`SELECT os.review_reason, os.id AS shipment_id, wo.order_number, os.created_at AS at FROM wms.outbound_shipments os JOIN wms.orders wo ON wo.id = os.order_id WHERE os.requires_review = true AND os.status NOT IN ('cancelled','voided','shipped') AND ${PAIRED_UNMAPPED_RESHIP_SHELL_EXCLUSION} ORDER BY os.review_reason, os.created_at DESC LIMIT 500`,
  },
  {
    code: "SHIPMENT_ON_HOLD", kind: "stuck", stage: "wms_fulfill", severity: "warning",
    message: "Shipments on hold",
    why: "These shipments are paused — often an address problem or a last-minute customer change. Sort out the issue and release them, or cancel if they shouldn't ship.",
    remediation: "MANUAL_REVIEW", replaySafe: false,
    count: () => sql`SELECT COUNT(*)::int AS count FROM wms.outbound_shipments WHERE held = true AND COALESCE(source, '') <> 'line_item_hold'`,
    sample: () => sql`SELECT os.id AS shipment_id, wo.order_number, os.on_hold_reason, os.created_at AS at FROM wms.outbound_shipments os JOIN wms.orders wo ON wo.id = os.order_id WHERE os.held = true AND COALESCE(os.source, '') <> 'line_item_hold' ORDER BY os.created_at DESC LIMIT 50`,
  },
  {
    code: "ORDER_LINE_UNMAPPED", kind: "stuck", stage: "wms_fulfill", severity: "warning",
    message: "Open orders have a line with no catalog product",
    why: "The channel SKU did not map to the catalog (shown as UNKNOWN). The rest of the order is reserved and picked normally; this line is picked as a confirmation and moves no stock. Map the SKU so its inventory is tracked.",
    remediation: "MANUAL_REVIEW", replaySafe: false,
    count: () => sql`SELECT COUNT(DISTINCT oi.id)::int AS count FROM wms.order_items oi JOIN wms.orders wo ON wo.id = oi.order_id WHERE wo.warehouse_status IN ('ready', 'in_progress', 'partially_shipped', 'ready_to_ship') AND oi.status <> 'cancelled' AND COALESCE(oi.requires_shipping, 1) <> 0 AND oi.catalog_product_id IS NULL AND oi.product_id IS NULL AND upper(btrim(COALESCE(oi.sku, ''))) IN ('', 'UNKNOWN')`,
    sample: () => sql`SELECT oi.id AS order_item_id, wo.order_number, oi.name, oi.sku, wo.created_at AS at FROM wms.order_items oi JOIN wms.orders wo ON wo.id = oi.order_id WHERE wo.warehouse_status IN ('ready', 'in_progress', 'partially_shipped', 'ready_to_ship') AND oi.status <> 'cancelled' AND COALESCE(oi.requires_shipping, 1) <> 0 AND oi.catalog_product_id IS NULL AND oi.product_id IS NULL AND upper(btrim(COALESCE(oi.sku, ''))) IN ('', 'UNKNOWN') ORDER BY wo.created_at ASC LIMIT 50`,
  },
  {
    code: "PICK_CORRECTION_PICKER_ACTION_REQUIRED", kind: "stuck", stage: "wms_fulfill", severity: "warning",
    message: "Shipped items need a pick confirmation or corrective scan",
    why: "The shipping provider reported these items shipped before the inventory pick was recorded. Shipping is not blocked or replayed. Resolve the existing picker correction; confirmed shipments that cannot post inventory move to the inventory-review queue.",
    remediation: "MANUAL_REVIEW", replaySafe: false,
    count: () => pickCorrectionCount("PICK_CORRECTION_PICKER_ACTION_REQUIRED"),
    sample: () => sql`WITH correction_sample AS MATERIALIZED (
      SELECT c.id AS correction_id,c.revision AS correction_revision,c.physical_shipment_id::text AS physical_shipment_id,
        wo.order_number,wo.warehouse_status,wo.warehouse_id,oi.id AS order_item_id,oi.sku,oi.location,oi.status AS item_status,
        c.state AS correction_state,c.answer,c.assigned_picker_id IS NOT NULL AS picker_assigned,
        c.declared_quantity,oi.picked_quantity,oi.fulfilled_quantity,
        GREATEST(0,c.declared_quantity-oi.picked_quantity) AS missing_pick_quantity,
        CASE WHEN oi.status='cancelled' THEN 0 ELSE GREATEST(0,oi.quantity-GREATEST(oi.picked_quantity,oi.fulfilled_quantity)) END AS current_unpicked_demand,
        c.created_at AS first_flagged_at,c.updated_at AS at,c.review_reason,
        CASE WHEN c.state='confirmation_required' THEN 'PICKER_CONFIRMATION_REQUIRED'
          WHEN c.state='picking_required' AND c.answer='no' THEN 'CORRECTIVE_SCAN_REQUIRED'
          ELSE 'CORRECTION_STATE_REVIEW_REQUIRED' END AS evidence_required,
        CASE WHEN c.state='confirmation_required' THEN 'Confirm what physically shipped using the existing picker correction. Do not print another label or release reservations.'
          WHEN c.state='picking_required' AND c.answer='no' THEN 'Complete the assigned correction only for the exact outstanding item. Do not reopen or resend the original shipment.'
          ELSE 'Review the existing correction ownership and exact shipment evidence; do not guess stock movements.' END AS next_action
      FROM wms.pick_corrections c JOIN wms.order_items oi ON oi.id=c.order_item_id JOIN wms.orders wo ON wo.id=oi.order_id
      WHERE ${PICK_CORRECTION_BUCKETS.PICK_CORRECTION_PICKER_ACTION_REQUIRED}
      ORDER BY c.created_at,c.id LIMIT 50
    )
    SELECT sample.*, 'warehouse_picker' AS action_owner,evidence.reserved_source_qty,evidence.resources_truncated,evidence.reservation_evidence
    FROM correction_sample sample CROSS JOIN LATERAL (${correctionReservationEvidenceSql(sql`sample.order_item_id`)}) evidence
    ORDER BY sample.first_flagged_at,sample.correction_id`,
  },
  {
    code: "PICK_CORRECTION_CANCELLED_ORDER_REVIEW", kind: "stuck", stage: "wms_fulfill", severity: "warning",
    message: "Cancelled orders retain unresolved shipment pick corrections",
    why: "Cancellation does not establish where inventory sits. Do not send the order back to the picker or release stock automatically; reconcile shipment, refund and source custody through the inventory owner.",
    remediation: "MANUAL_REVIEW", replaySafe: false,
    count: () => pickCorrectionCount("PICK_CORRECTION_CANCELLED_ORDER_REVIEW"),
    sample: () => sql`WITH correction_sample AS MATERIALIZED (
      SELECT c.id AS correction_id,c.revision AS correction_revision,c.physical_shipment_id::text AS physical_shipment_id,
        wo.order_number,wo.warehouse_status,wo.warehouse_id,oi.id AS order_item_id,oi.sku,oi.location,oi.status AS item_status,
        c.state AS correction_state,c.answer,c.declared_quantity,oi.picked_quantity,oi.fulfilled_quantity,
        GREATEST(0,c.declared_quantity-oi.picked_quantity) AS missing_pick_quantity,c.created_at AS first_flagged_at,
        c.updated_at AS at,c.review_reason,'CANCELLED_ORDER_CUSTODY_REVIEW' AS evidence_required,
        'Reconcile exact shipment, refund, source inventory and prior postings. Do not reopen this order, replay a shipment or release stock blindly.' AS next_action
      FROM wms.pick_corrections c JOIN wms.order_items oi ON oi.id=c.order_item_id JOIN wms.orders wo ON wo.id=oi.order_id
      WHERE ${PICK_CORRECTION_BUCKETS.PICK_CORRECTION_CANCELLED_ORDER_REVIEW} ORDER BY c.created_at,c.id LIMIT 50
    )
    SELECT sample.*, 'inventory_control' AS action_owner,evidence.reserved_source_qty,evidence.resources_truncated,evidence.reservation_evidence
    FROM correction_sample sample CROSS JOIN LATERAL (${correctionReservationEvidenceSql(sql`sample.order_item_id`)}) evidence
    ORDER BY sample.first_flagged_at,sample.correction_id`,
  },
  {
    code: "PICK_CORRECTION_INVENTORY_BLOCKED", kind: "stuck", stage: "wms_fulfill", severity: "warning",
    message: "Picks confirmed as shipped are waiting on inventory",
    why: "A picker confirmed these items shipped, but the inventory record could not post yet. The saved reason and exact outstanding source reservations identify what must be reviewed. Do not release already-shipped stock or invent a historical conversion or lot. Current unpicked demand remains a separate commitment.",
    remediation: "MANUAL_REVIEW", replaySafe: false,
    count: () => pickCorrectionCount("PICK_CORRECTION_INVENTORY_BLOCKED"),
    sample: () => sql`WITH correction_sample AS MATERIALIZED (
      SELECT c.id AS correction_id, c.revision AS correction_revision, c.physical_shipment_id::text AS physical_shipment_id,
        wo.order_number, wo.warehouse_id, wo.warehouse_status, oi.id AS order_item_id, oi.sku, oi.location,
        oi.quantity, oi.picked_quantity, oi.fulfilled_quantity, oi.status AS item_status, oi.short_reason, c.declared_quantity,
        CASE WHEN oi.status='cancelled' THEN 0 ELSE GREATEST(0,oi.quantity-GREATEST(oi.picked_quantity,oi.fulfilled_quantity)) END AS current_unpicked_demand,
        c.review_reason, c.created_at AS first_flagged_at, c.updated_at AS at,
        GREATEST(0,c.declared_quantity-oi.picked_quantity) AS missing_pick_quantity,
        c.assigned_picker_id IS NOT NULL AS picker_assigned
      FROM wms.pick_corrections c JOIN wms.order_items oi ON oi.id=c.order_item_id
      JOIN wms.orders wo ON wo.id=oi.order_id
      WHERE ${PICK_CORRECTION_BUCKETS.PICK_CORRECTION_INVENTORY_BLOCKED}
      ORDER BY c.created_at,c.id LIMIT 50
    )
    SELECT sample.*, 'inventory_control' AS action_owner, evidence.reserved_source_qty, evidence.resources_truncated, evidence.reservation_evidence,
      CASE
        WHEN COALESCE(sample.review_reason,'') LIKE '%POSTED_INVENTORY_REVIEW_REQUIRED%'
          OR COALESCE(sample.review_reason,'') LIKE 'Shipment inventory already has historical ledger evidence%'
          THEN 'PRIOR_SHIPMENT_DEBIT_REVIEW'
        WHEN COALESCE(sample.short_reason,'')='refund_after_pick' OR sample.declared_quantity>sample.quantity
          OR (sample.picked_quantity>0 AND sample.picked_quantity<sample.declared_quantity)
          OR (sample.warehouse_status IN ('shipped','completed') AND sample.current_unpicked_demand>0)
          THEN 'PARTIAL_OR_QUANTITY_CONFLICT'
        WHEN upper(btrim(COALESCE(sample.location,''))) IN ('','U','UNASSIGNED')
          OR (SELECT count(*) FROM warehouse.warehouse_locations loc WHERE loc.warehouse_id=sample.warehouse_id
            AND upper(btrim(loc.code))=upper(btrim(sample.location)))<>1 THEN 'ORIGINAL_SOURCE_BIN_REQUIRED'
        WHEN evidence.has_conversion_reservation THEN 'HISTORICAL_CONVERSION_EVIDENCE_REQUIRED'
        WHEN COALESCE(sample.review_reason,'') LIKE '%CLAIM_PICK_LOCATION_SHORTFALL%'
          OR COALESCE(sample.review_reason,'') LIKE 'No active, unfrozen pickable source%' THEN 'SOURCE_COUNT_RECONCILIATION_REQUIRED'
        ELSE 'SOURCE_AND_LEDGER_REVIEW_REQUIRED'
      END AS evidence_required,
      CASE
        WHEN COALESCE(sample.review_reason,'') LIKE '%POSTED_INVENTORY_REVIEW_REQUIRED%'
          OR COALESCE(sample.review_reason,'') LIKE 'Shipment inventory already has historical ledger evidence%'
          THEN 'Reconcile the already-posted shipment debit and original lot evidence. Do not deduct stock a second time.'
        WHEN COALESCE(sample.short_reason,'')='refund_after_pick' OR sample.declared_quantity>sample.quantity
          OR (sample.picked_quantity>0 AND sample.picked_quantity<sample.declared_quantity)
          OR (sample.warehouse_status IN ('shipped','completed') AND sample.current_unpicked_demand>0)
          THEN 'Reconcile the actual shipped quantity, refund and existing picked custody before any new movement.'
        WHEN upper(btrim(COALESCE(sample.location,''))) IN ('','U','UNASSIGNED')
          OR (SELECT count(*) FROM warehouse.warehouse_locations loc WHERE loc.warehouse_id=sample.warehouse_id
            AND upper(btrim(loc.code))=upper(btrim(sample.location)))<>1
          THEN 'Find the exact original source bin and verify shipment and lot evidence; do not choose today''s bin.'
        WHEN evidence.has_conversion_reservation
          THEN 'Verify the original conversion and source lot. An existing case reservation does not establish that a case was opened.'
        WHEN COALESCE(sample.review_reason,'') LIKE '%CLAIM_PICK_LOCATION_SHORTFALL%'
          OR COALESCE(sample.review_reason,'') LIKE 'No active, unfrozen pickable source%'
          THEN 'Obtain a fresh physical count for the exact source SKU and bin; reconcile the recorded shortage through the inventory owner without releasing already-shipped stock or consuming other orders'' reservations.'
        ELSE 'Compare exact pick, shipment and source-lot evidence; preserve outstanding stock custody until validated.'
      END AS next_action
    FROM correction_sample sample CROSS JOIN LATERAL (${correctionReservationEvidenceSql(sql`sample.order_item_id`)}) evidence
    ORDER BY sample.first_flagged_at,sample.correction_id`,
  },
  {
    code: "LINE_HELD_AGING", kind: "stuck", stage: "wms_fulfill", severity: "warning",
    message: `Pre-order line holds have aged past ${HELD_LINE_AGING_DAYS} days`,
    why: "These held lines have remained outside the ship-now shipment past the review threshold. Confirm the purchase order is still expected, then release or cancel each line deliberately.",
    remediation: "MANUAL_REVIEW", replaySafe: false,
    count: () => heldLineAgingCountQuery(),
    sample: () => heldLineAgingSampleQuery(50),
  },
  {
    code: "ORDER_ALL_LINES_HELD", kind: "stuck", stage: "wms_fulfill", severity: "info",
    message: "Orders have every shippable line held",
    why: "Nothing can enter the ship-now shipment because every remaining shippable line is held. Confirm that the whole-order hold state is intentional.",
    remediation: "MANUAL_REVIEW", replaySafe: false,
    count: () => allLinesHeldCountQuery(),
    sample: () => allLinesHeldSampleQuery(50),
  },
  // ---- engine push ----
  {
    // WHERE mirrors ops-health.service.ts: only shipments carrying a shippable, positive-qty item.
    code: "SHIPMENT_NOT_PUSHED_TO_SHIPSTATION", kind: "stuck", stage: "engine_push", severity: "critical",
    message: "Shipments not sent to the shipping app",
    why: "These shipments should have been handed to the shipping app by now but weren't, so no label exists. Re-send them to the shipping app.",
    remediation: "REQUEUE", replaySafe: true,
    count: () => sql`SELECT COUNT(*)::int AS count FROM wms.outbound_shipments os JOIN wms.orders wo ON wo.id = os.order_id WHERE os.status IN ('planned','queued') AND os.created_at < NOW() - INTERVAL '15 minutes' AND os.engine_order_ref IS NULL AND COALESCE(os.requires_review, false) = false AND COALESCE(os.held, false) = false AND wo.warehouse_status NOT IN ('cancelled','shipped') AND EXISTS (SELECT 1 FROM wms.outbound_shipment_items osi JOIN wms.order_items oi ON oi.id = osi.order_item_id WHERE osi.shipment_id = os.id AND COALESCE(oi.requires_shipping,1) <> 0 AND COALESCE(osi.qty,0) > 0) AND NOT EXISTS (SELECT 1 FROM oms.oms_orders oo WHERE ${LINK} AND (${omsWarehouseCancellationSql("oo", { legacyFinancialStatuses: ["refunded"], includeShipped: true })}))`,
    sample: () => sql`SELECT os.id AS shipment_id, wo.order_number, os.status, os.created_at AS at FROM wms.outbound_shipments os JOIN wms.orders wo ON wo.id = os.order_id WHERE os.status IN ('planned','queued') AND os.created_at < NOW() - INTERVAL '15 minutes' AND os.engine_order_ref IS NULL AND COALESCE(os.requires_review, false) = false AND COALESCE(os.held, false) = false AND wo.warehouse_status NOT IN ('cancelled','shipped') AND EXISTS (SELECT 1 FROM wms.outbound_shipment_items osi JOIN wms.order_items oi ON oi.id = osi.order_item_id WHERE osi.shipment_id = os.id AND COALESCE(oi.requires_shipping,1) <> 0 AND COALESCE(osi.qty,0) > 0) AND NOT EXISTS (SELECT 1 FROM oms.oms_orders oo WHERE ${LINK} AND (${omsWarehouseCancellationSql("oo", { legacyFinancialStatuses: ["refunded"], includeShipped: true })})) ORDER BY os.created_at ASC LIMIT 50`,
  },
  {
    code: "UNMAPPED_ENGINE_SPLIT", kind: "duplicate", stage: "engine_push", severity: "warning",
    message: "Split shipments we couldn't match up",
    why: "The shipping app reported another package, but WMS could not prove which remaining lines authorized it. Verify whether it is a replacement or reship; do not replay it or attach items when the original quantities are already fulfilled.",
    remediation: "MANUAL_REVIEW", replaySafe: false,
    count: () => sql`
      SELECT COUNT(*)::int AS count
      FROM (
        SELECT COALESCE(
          NULLIF(BTRIM(os.external_fulfillment_id), ''),
          'wms_shipment:' || os.id::text
        ) AS entity_key
        FROM wms.outbound_shipments os
        WHERE COALESCE(os.requires_review, false) = true
          AND os.review_reason = ${SHIPSTATION_LEGACY_UNMAPPED_SPLIT_REASON}
        UNION
        SELECT COALESCE(
          CASE
            WHEN NULLIF(BTRIM(exception.external_shipment_ref), '') IS NOT NULL
            THEN 'shipstation_shipment:' || BTRIM(exception.external_shipment_ref)
          END,
          CASE
            WHEN exception.wms_shipment_id IS NOT NULL
            THEN 'wms_shipment:' || exception.wms_shipment_id::text
          END,
          'reconciliation_exception:' || exception.id::text
        ) AS entity_key
        FROM wms.reconciliation_exceptions exception
        WHERE exception.rule = ${SHIPSTATION_UNMAPPED_PHYSICAL_RULE}
          AND exception.status IN ('open', 'acknowledged')
          AND exception.classification <> 'historical_ignore'
      ) unresolved
    `,
    sample: () => sql`
      WITH unresolved AS (
        SELECT
          COALESCE(
            NULLIF(BTRIM(os.external_fulfillment_id), ''),
            'wms_shipment:' || os.id::text
          ) AS entity_key,
          1 AS evidence_priority,
          os.id AS shipment_id,
          NULL::bigint AS exception_id,
          wo.order_number,
          os.review_reason,
          NULLIF(substring(os.external_fulfillment_id FROM '^shipstation_shipment:([1-9][0-9]*)$'), '') AS external_shipment_ref,
          os.tracking_number,
          'legacy_shipment_flag'::text AS evidence_source,
          NULL::text AS summary,
          os.created_at AS at
        FROM wms.outbound_shipments os
        JOIN wms.orders wo ON wo.id = os.order_id
        WHERE COALESCE(os.requires_review, false) = true
          AND os.review_reason = ${SHIPSTATION_LEGACY_UNMAPPED_SPLIT_REASON}
        UNION ALL
        SELECT
          COALESCE(
            CASE
              WHEN NULLIF(BTRIM(exception.external_shipment_ref), '') IS NOT NULL
              THEN 'shipstation_shipment:' || BTRIM(exception.external_shipment_ref)
            END,
            CASE
              WHEN exception.wms_shipment_id IS NOT NULL
              THEN 'wms_shipment:' || exception.wms_shipment_id::text
            END,
            'reconciliation_exception:' || exception.id::text
          ) AS entity_key,
          2 AS evidence_priority,
          exception.wms_shipment_id AS shipment_id,
          exception.id AS exception_id,
          wo.order_number,
          exception.rule AS review_reason,
          exception.external_shipment_ref,
          os.tracking_number,
          'reconciliation_exception'::text AS evidence_source,
          exception.summary,
          exception.first_seen_at AS at
        FROM wms.reconciliation_exceptions exception
        LEFT JOIN wms.outbound_shipments os ON os.id = exception.wms_shipment_id
        LEFT JOIN wms.orders wo ON wo.id = COALESCE(exception.wms_order_id, os.order_id)
        WHERE exception.rule = ${SHIPSTATION_UNMAPPED_PHYSICAL_RULE}
          AND exception.status IN ('open', 'acknowledged')
          AND exception.classification <> 'historical_ignore'
      ), ranked AS (
        SELECT
          unresolved.*,
          ROW_NUMBER() OVER (
            PARTITION BY unresolved.entity_key
            ORDER BY unresolved.evidence_priority DESC, unresolved.at DESC
          ) AS evidence_rank
        FROM unresolved
      )
      SELECT
        shipment_id,
        exception_id,
        order_number,
        review_reason,
        external_shipment_ref,
        tracking_number,
        evidence_source,
        summary,
        at
      FROM ranked
      WHERE evidence_rank = 1
      ORDER BY at DESC
      LIMIT 50
    `,
  },
  // ---- shipped (contradictions kept verbatim from the plain-language rewrite + over-ship) ----
  {
    code: "SHIPPED_SHIPMENT_CANCELLED", kind: "contradiction", stage: "shipped", severity: "critical",
    message: "Shipped packages are marked cancelled",
    why: "This package already shipped (it has tracking) but shows as cancelled, so the order reads as unshipped. Open it, confirm it shipped, and restore it to shipped — leave it only if it was a duplicate label that never went out.",
    remediation: "MANUAL_REVIEW", replaySafe: false,
    count: () => sql`SELECT COUNT(*)::int AS count FROM wms.outbound_shipments WHERE status = 'cancelled' AND shipped_at IS NOT NULL`,
    sample: () => sql`SELECT os.id AS shipment_id, wo.order_number, os.source, os.voided_reason, os.tracking_number, os.cancelled_at AS at FROM wms.outbound_shipments os JOIN wms.orders wo ON wo.id = os.order_id WHERE os.status = 'cancelled' AND os.shipped_at IS NOT NULL ORDER BY os.cancelled_at DESC NULLS LAST LIMIT 50`,
  },
  {
    code: "ORDER_CANCELLED_WITH_SHIPPED_UNITS", kind: "contradiction", stage: "shipped", severity: "critical",
    message: "Cancelled orders that were actually paid & shipped",
    why: "The order shows cancelled, but the customer paid and the items shipped — so it has dropped out of the active orders view (a “lost order”). Restore it to shipped, unless there was a genuine refund or cancellation.",
    remediation: "MANUAL_REVIEW", replaySafe: false,
    count: (win: any) => sql`SELECT COUNT(*)::int AS count FROM oms.oms_orders oo WHERE oo.status = 'cancelled' AND oo.cancelled_at IS NULL AND oo.financial_status = 'paid' AND oo.ordered_at > ${win} AND EXISTS (SELECT 1 FROM wms.orders wo JOIN wms.outbound_shipments os ON os.order_id = wo.id WHERE ${LINK} AND os.status IN ('shipped','returned','lost'))`,
    sample: (win: any) => sql`SELECT oo.external_order_number AS order_number, oo.status, oo.financial_status, oo.fulfillment_status, oo.ordered_at AS at FROM oms.oms_orders oo WHERE oo.status = 'cancelled' AND oo.cancelled_at IS NULL AND oo.financial_status = 'paid' AND oo.ordered_at > ${win} AND EXISTS (SELECT 1 FROM wms.orders wo JOIN wms.outbound_shipments os ON os.order_id = wo.id WHERE ${LINK} AND os.status IN ('shipped','returned','lost')) ORDER BY oo.ordered_at DESC LIMIT 50`,
  },
  {
    code: "SHIPMENT_SHIPPED_AT_WRONG_STATUS", kind: "contradiction", stage: "shipped", severity: "warning",
    message: "Shipments with a ship date but not marked shipped",
    why: "This shipment has a ship date but is stuck in a pre-ship status, so fulfillment looks incomplete. Confirm whether it actually shipped and mark it shipped.",
    remediation: "MANUAL_REVIEW", replaySafe: false,
    count: () => sql`SELECT COUNT(*)::int AS count FROM wms.outbound_shipments WHERE shipped_at IS NOT NULL AND status IN ('planned','queued','labeled')`,
    sample: () => sql`SELECT os.id AS shipment_id, wo.order_number, os.status, os.source, os.review_reason, os.tracking_number, os.shipped_at AS at FROM wms.outbound_shipments os JOIN wms.orders wo ON wo.id = os.order_id WHERE os.shipped_at IS NOT NULL AND os.status IN ('planned','queued','labeled') ORDER BY os.shipped_at DESC LIMIT 50`,
  },
  {
    code: "ORDER_SHIPPED_BUT_LINE_SHORT", kind: "contradiction", stage: "shipped", severity: "warning",
    message: "Orders marked shipped with an item short",
    why: "The order is marked fully shipped, but one item shipped fewer units than were ordered. Check the missing units — reship or refund them — and set the order to partially shipped.",
    remediation: "MANUAL_REVIEW", replaySafe: false,
    count: (win: any) => sql`SELECT COUNT(*)::int AS count FROM (
      SELECT oi.id
      FROM wms.order_items oi
      JOIN wms.orders wo ON wo.id = oi.order_id AND wo.warehouse_status = 'shipped' AND wo.created_at > ${win}
      JOIN wms.outbound_shipment_items osi ON osi.order_item_id = oi.id
      JOIN wms.outbound_shipments os ON os.id = osi.shipment_id
      WHERE COALESCE(oi.requires_shipping,1) <> 0 AND oi.status <> 'cancelled' AND oi.quantity > 0
      GROUP BY oi.id, oi.quantity
      HAVING COALESCE(SUM(osi.qty) FILTER (WHERE os.status IN ('shipped','returned','lost')),0) > 0
         AND COALESCE(SUM(osi.qty) FILTER (WHERE os.status IN ('shipped','returned','lost')),0) < oi.quantity
    ) t`,
    sample: (win: any) => sql`SELECT wo.order_number, oi.sku, oi.quantity AS ordered,
        COALESCE(SUM(osi.qty) FILTER (WHERE os.status IN ('shipped','returned','lost')),0)::int AS shipped_qty, wo.created_at AS at
      FROM wms.order_items oi
      JOIN wms.orders wo ON wo.id = oi.order_id AND wo.warehouse_status = 'shipped' AND wo.created_at > ${win}
      JOIN wms.outbound_shipment_items osi ON osi.order_item_id = oi.id
      JOIN wms.outbound_shipments os ON os.id = osi.shipment_id
      WHERE COALESCE(oi.requires_shipping,1) <> 0 AND oi.status <> 'cancelled' AND oi.quantity > 0
      GROUP BY wo.order_number, oi.sku, oi.quantity, wo.created_at
      HAVING COALESCE(SUM(osi.qty) FILTER (WHERE os.status IN ('shipped','returned','lost')),0) > 0
         AND COALESCE(SUM(osi.qty) FILTER (WHERE os.status IN ('shipped','returned','lost')),0) < oi.quantity
      ORDER BY wo.created_at DESC LIMIT 50`,
  },
  {
    code: "ITEM_OVER_SHIPPED", kind: "duplicate", stage: "shipped", severity: "critical",
    message: "An item shipped more than was ordered",
    why: "More units of an item went out than the customer ordered — usually a shipment that got duplicated. Check what actually shipped and correct the extra.",
    remediation: "INVESTIGATE", replaySafe: false,
    count: (win: any) => sql`SELECT COUNT(*)::int AS count FROM (SELECT osi.order_item_id FROM wms.outbound_shipment_items osi JOIN wms.outbound_shipments os ON os.id = osi.shipment_id AND os.status NOT IN ('voided','cancelled') JOIN wms.order_items oi ON oi.id = osi.order_item_id WHERE os.created_at > ${win} GROUP BY osi.order_item_id HAVING SUM(osi.qty) > MAX(oi.quantity)) t`,
    sample: (win: any) => sql`SELECT wo.order_number, oi.sku, MAX(oi.quantity)::int AS ordered, SUM(osi.qty)::int AS shipped_qty FROM wms.outbound_shipment_items osi JOIN wms.outbound_shipments os ON os.id = osi.shipment_id AND os.status NOT IN ('voided','cancelled') JOIN wms.order_items oi ON oi.id = osi.order_item_id JOIN wms.orders wo ON wo.id = oi.order_id WHERE os.created_at > ${win} GROUP BY wo.order_number, oi.sku, osi.order_item_id HAVING SUM(osi.qty) > MAX(oi.quantity) ORDER BY 4 DESC LIMIT 50`,
  },
  // ---- writeback ----
  {
    code: "WMS_SHIPPED_OMS_OPEN", kind: "contradiction", stage: "writeback", severity: "critical",
    message: "Shipped in the warehouse, still open on the order",
    why: "The warehouse shipped it but the order still shows as open, so the customer may not see it as fulfilled. Re-sync the order — it's safe to re-run.",
    remediation: "REPLAY_AFTER_FIX", replaySafe: true,
    count: (win: any) => sql`SELECT COUNT(DISTINCT oo.id)::int AS count FROM oms.oms_orders oo JOIN wms.orders wo ON ${LINK} WHERE oo.status NOT IN ('shipped','cancelled','refunded','partially_shipped') AND wo.warehouse_status = 'shipped' AND oo.ordered_at > ${win}`,
    sample: (win: any) => sql`SELECT oo.external_order_number AS order_number, oo.status, wo.warehouse_status, oo.ordered_at AS at FROM oms.oms_orders oo JOIN wms.orders wo ON ${LINK} WHERE oo.status NOT IN ('shipped','cancelled','refunded','partially_shipped') AND wo.warehouse_status = 'shipped' AND oo.ordered_at > ${win} ORDER BY oo.ordered_at DESC LIMIT 50`,
  },
  {
    // Replaces the old time-based STALE_CONFIRMED. Authoritative: keys off the WMS
    // order being terminal-done ('completed', typically shipped-via-combine) while the
    // OMS status is still open — i.e. a real OMS-status-out-of-sync divergence, not a
    // clock. ('shipped' is covered by WMS_SHIPPED_OMS_OPEN above; this is 'completed'.)
    code: "ORDER_FULFILLED_OMS_NOT_UPDATED", kind: "contradiction", stage: "writeback", severity: "warning",
    message: "Finished in the warehouse, but the order never updated",
    why: "The warehouse marked this order completed — usually because it shipped combined into another order's package — but the OMS status never updated, so it still reads as confirmed/unfulfilled and lingers as an open order. Re-sync its status from the warehouse so it shows shipped (and the channel gets the fulfillment). This is the real divergence the old 'stuck >2 days' check was mis-flagging.",
    remediation: "REPLAY_AFTER_FIX", replaySafe: true,
    count: (win: any) => sql`SELECT COUNT(DISTINCT oo.id)::int AS count FROM oms.oms_orders oo JOIN wms.orders wo ON ${LINK} WHERE oo.status NOT IN ('shipped','cancelled','refunded','partially_shipped') AND wo.warehouse_status = 'completed' AND oo.ordered_at > ${win}`,
    sample: (win: any) => sql`SELECT oo.external_order_number AS order_number, oo.status, oo.fulfillment_status, wo.warehouse_status, oo.ordered_at AS at FROM oms.oms_orders oo JOIN wms.orders wo ON ${LINK} WHERE oo.status NOT IN ('shipped','cancelled','refunded','partially_shipped') AND wo.warehouse_status = 'completed' AND oo.ordered_at > ${win} ORDER BY oo.ordered_at DESC LIMIT 50`,
  },
  {
    code: "SHIPPED_TRACKING_NOT_CONFIRMED_PUSHED", kind: "stuck", stage: "writeback", severity: "critical",
    message: "Shipped, but tracking not sent to the channel",
    why: "These shipped but the tracking number was never sent back to the sales channel, so the customer sees no shipping update. Re-send the tracking to the channel.",
    remediation: "REQUEUE", replaySafe: true,
    count: (win: any) => sql`
      WITH shipped AS (
        SELECT os.id AS shipment_id,
               (
                 (c.provider = 'shopify' AND NULLIF(os.shopify_fulfillment_id, '') IS NOT NULL)
                 OR EXISTS (
                   SELECT 1
                   FROM oms.oms_order_events e
                   WHERE e.order_id = oo.id
                     AND e.details->>'wmsShipmentId' = os.id::text
                     AND (
                       (c.provider = 'shopify' AND e.event_type IN ('shopify_fulfillment_pushed', 'shopify_fulfillment_reconciled'))
                       OR (c.provider = 'ebay' AND e.event_type = 'tracking_pushed')
                     )
                 )
               ) AS writeback_complete
        FROM oms.oms_orders oo
        JOIN channels.channels c ON c.id = oo.channel_id
        JOIN wms.orders wo ON ${LINK}
        JOIN wms.outbound_shipments os ON os.order_id = wo.id
        WHERE oo.status IN ('shipped', 'partially_shipped')
          AND os.status = 'shipped'
          AND os.shipped_at < NOW() - INTERVAL '1 hour'
          AND os.shipped_at > ${win}
          AND c.provider IN ('ebay', 'shopify')
          AND EXISTS (
            SELECT 1
            FROM wms.outbound_shipment_items osi
            JOIN wms.order_items oi ON oi.id = osi.order_item_id
            WHERE osi.shipment_id = os.id
              AND COALESCE(oi.requires_shipping, 1) <> 0
              AND COALESCE(osi.qty, 0) > 0
          )
      )
      SELECT COUNT(*)::int AS count FROM shipped WHERE writeback_complete = false
    `,
    sample: (win: any) => sql`
      WITH shipped AS (
        SELECT os.id AS shipment_id,
               oo.external_order_number AS order_number,
               c.provider,
               os.tracking_number,
               os.shipped_at AS at,
               (
                 (c.provider = 'shopify' AND NULLIF(os.shopify_fulfillment_id, '') IS NOT NULL)
                 OR EXISTS (
                   SELECT 1
                   FROM oms.oms_order_events e
                   WHERE e.order_id = oo.id
                     AND e.details->>'wmsShipmentId' = os.id::text
                     AND (
                       (c.provider = 'shopify' AND e.event_type IN ('shopify_fulfillment_pushed', 'shopify_fulfillment_reconciled'))
                       OR (c.provider = 'ebay' AND e.event_type = 'tracking_pushed')
                     )
                 )
               ) AS writeback_complete
        FROM oms.oms_orders oo
        JOIN channels.channels c ON c.id = oo.channel_id
        JOIN wms.orders wo ON ${LINK}
        JOIN wms.outbound_shipments os ON os.order_id = wo.id
        WHERE oo.status IN ('shipped', 'partially_shipped')
          AND os.status = 'shipped'
          AND os.shipped_at < NOW() - INTERVAL '1 hour'
          AND os.shipped_at > ${win}
          AND c.provider IN ('ebay', 'shopify')
          AND EXISTS (
            SELECT 1
            FROM wms.outbound_shipment_items osi
            JOIN wms.order_items oi ON oi.id = osi.order_item_id
            WHERE osi.shipment_id = os.id
              AND COALESCE(oi.requires_shipping, 1) <> 0
              AND COALESCE(osi.qty, 0) > 0
          )
      )
      SELECT shipment_id, order_number, provider, tracking_number, at
      FROM shipped
      WHERE writeback_complete = false
      ORDER BY at ASC, shipment_id ASC
      LIMIT 50
    `,
  },
  {
    // Dropship sales live in the vendor's own marketplace store, so the check
    // above (Shopify and eBay orders) never sees them.
    code: "DROPSHIP_TRACKING_NOT_SENT", kind: "stuck", stage: "writeback", severity: "critical",
    message: "Shipped, but tracking not sent to the vendor's store",
    why: "These dropship packages shipped over an hour ago, but the vendor's marketplace store has no tracking yet, so their buyer sees no shipping update. The command status says where each stands: none means no update was created yet (the hourly sweep creates it); pending or retry means it is being retried; review or dead means it stopped and needs a person. Read the last error; the vendor can also add the tracking in their store by hand.",
    remediation: "MANUAL_REVIEW", replaySafe: false,
    count: (win: any) => dropshipTrackingNotSentCountSql(win),
    sample: (win: any) => dropshipTrackingNotSentSampleSql(win, 50),
  },
  {
    // Catches a channel push that is tied to a physical shipment but carries a
    // different tracking number than the shipment currently marked shipped.
    // This is intentionally shipment-scoped: an order-level last push cannot
    // identify which split package a stale tracking number belongs to.
    code: "CHANNEL_TRACKING_STALE", kind: "contradiction", stage: "writeback", severity: "warning",
    message: "Shipped, but the channel has stale tracking",
    why: "The tracking we sent the sales channel no longer matches the shipment that actually went out — usually the original label was voided and the order re-shipped with a new tracking that was never re-pushed. The customer is following a dead/voided tracking link. Re-push the current tracking to the channel.",
    remediation: "REQUEUE", replaySafe: true,
    count: (win: any) => sql`
      SELECT COUNT(*)::int AS count
      FROM oms.oms_orders oo
      JOIN channels.channels c ON c.id = oo.channel_id
      JOIN wms.orders wo ON ${LINK}
      JOIN wms.outbound_shipments os ON os.order_id = wo.id
      JOIN LATERAL (
        SELECT NULLIF(e.details->>'trackingNumber', '') AS pushed
        FROM oms.oms_order_events e
        WHERE e.order_id = oo.id
          AND e.details->>'wmsShipmentId' = os.id::text
          AND NULLIF(e.details->>'trackingNumber', '') IS NOT NULL
          AND (
            (c.provider = 'shopify' AND e.event_type IN ('shopify_fulfillment_pushed', 'shopify_fulfillment_reconciled'))
            OR (c.provider = 'ebay' AND e.event_type = 'tracking_pushed')
          )
        ORDER BY e.created_at DESC, e.id DESC
        LIMIT 1
      ) latest_push ON latest_push.pushed <> NULLIF(os.tracking_number, '')
      WHERE oo.status IN ('shipped', 'partially_shipped')
        AND c.provider IN ('ebay', 'shopify')
        AND os.status = 'shipped'
        AND os.shipped_at > ${win}
        AND NULLIF(os.tracking_number, '') IS NOT NULL
        AND EXISTS (
          SELECT 1
          FROM wms.outbound_shipment_items osi
          JOIN wms.order_items oi ON oi.id = osi.order_item_id
          WHERE osi.shipment_id = os.id
            AND COALESCE(oi.requires_shipping, 1) <> 0
            AND COALESCE(osi.qty, 0) > 0
        )
    `,
    sample: (win: any) => sql`
      SELECT oo.external_order_number AS order_number,
             os.id AS shipment_id,
             c.provider,
             latest_push.pushed AS channel_tracking,
             os.tracking_number AS actual_tracking,
             os.shipped_at AS at
      FROM oms.oms_orders oo
      JOIN channels.channels c ON c.id = oo.channel_id
      JOIN wms.orders wo ON ${LINK}
      JOIN wms.outbound_shipments os ON os.order_id = wo.id
      JOIN LATERAL (
        SELECT NULLIF(e.details->>'trackingNumber', '') AS pushed
        FROM oms.oms_order_events e
        WHERE e.order_id = oo.id
          AND e.details->>'wmsShipmentId' = os.id::text
          AND NULLIF(e.details->>'trackingNumber', '') IS NOT NULL
          AND (
            (c.provider = 'shopify' AND e.event_type IN ('shopify_fulfillment_pushed', 'shopify_fulfillment_reconciled'))
            OR (c.provider = 'ebay' AND e.event_type = 'tracking_pushed')
          )
        ORDER BY e.created_at DESC, e.id DESC
        LIMIT 1
      ) latest_push ON latest_push.pushed <> NULLIF(os.tracking_number, '')
      WHERE oo.status IN ('shipped', 'partially_shipped')
        AND c.provider IN ('ebay', 'shopify')
        AND os.status = 'shipped'
        AND os.shipped_at > ${win}
        AND NULLIF(os.tracking_number, '') IS NOT NULL
        AND EXISTS (
          SELECT 1
          FROM wms.outbound_shipment_items osi
          JOIN wms.order_items oi ON oi.id = osi.order_item_id
          WHERE osi.shipment_id = os.id
            AND COALESCE(oi.requires_shipping, 1) <> 0
            AND COALESCE(osi.qty, 0) > 0
        )
      ORDER BY os.shipped_at DESC, os.id DESC
      LIMIT 50
    `,
  },
];

// ── Dead-letter reason buckets — one first-class issue per reason code ──
// Instead of one undifferentiated "1057 dead" list, each reason is its own
// drillable chip (count + what + where + what-to-do), at the stage where it
// actually fails, with the CORRECT remediation (e.g. no-stock is "receive stock
// then re-run", NOT a misleading "replay-safe"). Classification reuses
// DEAD_LETTER_REASON_CODE so the split exactly matches the breakdown, and the
// UNCLASSIFIED bucket is itself an issue — a new failure mode surfaces as a chip.
interface DeadLetterReasonDef {
  code: string;
  stage: FunnelStageKey | "other";
  severity: "critical" | "warning" | "info";
  message: string;
  why: string;
  remediation: RemediationClass;
  replaySafe: boolean;
}
const DEAD_LETTER_REASONS: DeadLetterReasonDef[] = [
  { code: "SHIPNOTIFY_NO_INVENTORY", stage: "shipped", severity: "critical",
    message: "Shipped, but no stock on hand to deduct",
    why: "The package shipped but there was no stock on hand to subtract, so recording the shipment was blocked. Receive the stock first, then re-run these — re-running alone won't help until the stock is there. (This is the inventory-deduction gap.)",
    remediation: "REPLAY_AFTER_STOCK", replaySafe: false },
  { code: "SHIPNOTIFY_UNSPECIFIED", stage: "shipped", severity: "warning",
    message: "Ship update failed — reason wasn't recorded",
    why: "These older failures didn't save why they failed (from before we captured the detail) — almost all are the same out-of-stock problem from one week in May. Treat them like the no-stock bucket, or clear them if those orders are long settled.",
    remediation: "INVESTIGATE", replaySafe: false },
  { code: "SHOPIFY_PUSH_LEGACY_TRACKING_MISSING", stage: "writeback", severity: "warning",
    message: "Historical shipment needs Shopify verification",
    why: "An older Echelon shipment row has no tracking identity. The reconciliation worker checks Shopify's exact fulfillment packages and closes this retry only when all affected line quantities are already covered.",
    remediation: "INVESTIGATE", replaySafe: false },
  { code: "SHOPIFY_PUSH_PACKAGE_STATE_CONFLICT", stage: "writeback", severity: "warning",
    message: "Shopify package state needs reconciliation",
    why: "The original push could not allocate Shopify's remaining quantity. The reconciliation worker imports Shopify's exact packages and closes this retry only when package-line evidence proves the shipment is already covered.",
    remediation: "INVESTIGATE", replaySafe: false },
  { code: "SHOPIFY_PUSH_NO_POSITIVE_QTY", stage: "writeback", severity: "warning",
    message: "Tracking push — the shipment had no items",
    why: "We tried to send tracking to Shopify but the shipment had nothing to report (no items with a quantity). Find why the shipment came through empty before retrying.",
    remediation: "INVESTIGATE", replaySafe: false },
  { code: "SHIPNOTIFY_UNMAPPED_LINEITEM", stage: "shipped", severity: "warning",
    message: "Ship update — items didn't match the order",
    why: "The shipping app's items couldn't be matched back to the order's items, so the ship update was rejected. Match them up by hand, then re-run.",
    remediation: "MANUAL_REVIEW", replaySafe: false },
  { code: "SHOPIFY_PUSH_SKU_NOT_ON_FO", stage: "writeback", severity: "warning",
    message: "Tracking push — item isn't on the order",
    why: "Shopify says the item we shipped isn't on its copy of the order (often a pre-order or a changed line). Reconcile the order on Shopify, then re-send tracking.",
    remediation: "INVESTIGATE", replaySafe: false },
  { code: "CHANNEL_PUSH_RETURNED_FALSE", stage: "writeback", severity: "warning",
    message: "Tracking push did not confirm",
    why: "The channel writeback returned false instead of confirming the tracking update. Do not blind-retry this bucket; verify the provider order and the physical shipment first, then repair the owning OMS/WMS state or retry from the confirmed shipment.",
    remediation: "MANUAL_REVIEW", replaySafe: false },
  { code: "EBAY_FULFILLMENT_VERIFY_CONFLICT", stage: "writeback", severity: "warning",
    message: "eBay already has different tracking for this shipment",
    why: "This WMS shipment already produced a confirmed eBay fulfillment, but Echelon later received a different tracking number for the same shipment identity. Do not replay the eBay write. Classify the later physical package as a replacement or duplicate, then resolve the reconciliation item.",
    remediation: "MANUAL_REVIEW", replaySafe: false },
  { code: "SHIPMENT_NOT_PUSHABLE_CANCELLED", stage: "engine_push", severity: "info",
    message: "Cancelled shipment was sent to push",
    why: "A cancelled shipment reached a push workflow that only accepts active shipments. This is terminal historical noise unless a replacement shipment is missing; verify there is no active package to push, then clear it with an ignored or resolved disposition.",
    remediation: "PURGE_OBSOLETE", replaySafe: false },
  { code: "OMS_WMS_SYNC_NO_ORDER", stage: "oms_to_wms", severity: "critical",
    message: "Hand-off failed — no warehouse order created",
    why: "Sending the order to the warehouse produced nothing, so it can't be picked. Re-send it to the warehouse.",
    remediation: "REPLAY_AFTER_FIX", replaySafe: true },
  { code: "SHIPNOTIFY_SHIPMENT_NOT_FOUND", stage: "shipped", severity: "warning",
    message: "Ship update — shipment not found",
    why: "A ship notice arrived for a shipment we can't find — usually it was voided or replaced. Confirm the shipment, then clear or re-run.",
    remediation: "INVESTIGATE", replaySafe: false },
  { code: "SHIPSTATION_COUNTRY_CODE", stage: "engine_push", severity: "warning",
    message: "Push rejected — country code must be 2 letters",
    why: "The shipping app rejected the address because the country wasn't a 2-letter code. The normalizer should fix new ones; re-run these once you've confirmed the fix is live.",
    remediation: "REQUEUE", replaySafe: true },
  { code: "PUSH_NEGATIVE_TOTAL", stage: "engine_push", severity: "warning",
    message: "Push rejected — order total came out negative",
    why: "The computed order total was below zero, so the push was rejected. Check the line/discount math on the order before retrying.",
    remediation: "INVESTIGATE", replaySafe: false },
  { code: "PUSH_TOTAL_MISMATCH", stage: "engine_push", severity: "warning",
    message: "Push rejected — order total didn't match",
    why: "The order total we computed didn't match the channel's, so the push was rejected. Reconcile the totals before retrying.",
    remediation: "INVESTIGATE", replaySafe: false },
  { code: "DB_CONNECT_TIMEOUT", stage: "shipped", severity: "warning",
    message: "Temporary database timeout",
    why: "A transient database timeout — not a real problem with the order. Safe to re-run.",
    remediation: "REQUEUE", replaySafe: true },
  { code: "SHOPIFY_REFUND_CASCADE_FAILED", stage: "wms_fulfill", severity: "critical",
    message: "Refund line update did not finish",
    why: "Shopify recorded the refund, but the OMS/WMS line disposition did not finish. Re-run the event; the refund id makes authority, reservation, shipment, and expected-return updates idempotent.",
    remediation: "REQUEUE", replaySafe: true },
  { code: "INTERNAL_API_500", stage: "shipped", severity: "warning",
    message: "Internal error (500)",
    why: "An internal request errored out. If it's not recurring, re-running clears it; if it recurs, the underlying call needs a look.",
    remediation: "REQUEUE", replaySafe: true },
  { code: "NO_MESSAGE", stage: "intake", severity: "warning",
    message: "Failed with no error recorded",
    why: "The update failed but saved no reason. Open a couple to see what they have in common, then add a rule so they bucket correctly.",
    remediation: "INVESTIGATE", replaySafe: false },
  { code: "UNCLASSIFIED", stage: "intake", severity: "warning",
    message: "Unclassified failure — needs a rule",
    why: "A failure we haven't labeled yet. This catch-all is what makes new problems visible — open a few, find the common reason, and add it to the reason list so it gets its own bucket.",
    remediation: "INVESTIGATE", replaySafe: false },
];

const deadLetterCount = (reasonCode: string, win: any) => sql`
  WITH dead_retry_scopes AS (
    SELECT ${DEAD_LETTER_SCOPE_KEY} AS scope_key
    FROM oms.webhook_retry_queue rq
    WHERE rq.status = 'dead'
      AND ${DEAD_LETTER_OBSERVED_AT} > ${win}
      AND (${DEAD_LETTER_REASON_CODE}) = ${reasonCode}
    GROUP BY 1
  )
  SELECT COUNT(*)::int AS count FROM dead_retry_scopes
`;

// Drill-down rows for ONE reason bucket, grouped by durable operational scope.
// The row remains actionable (latest retry_id for requeue paths) while also
// showing retry_row_count/retry_ids so repeated attempts are evidence, not count inflation.
const deadLetterRows = (reasonCode: string, win: any) => sql`
  WITH dead_retry_rows AS (
    SELECT
      ${DEAD_LETTER_REASON_CODE} AS reason_code,
      ${DEAD_LETTER_SCOPE_KEY} AS scope_key,
      ${DEAD_LETTER_OBSERVED_AT} AS observed_at,
      COALESCE(
        rq.payload->>'name',
        rq.payload->>'order_number',
        rq.payload->>'orderNumber',
        oo.external_order_number,
        wo.order_number
      ) AS order_number,
      rq.payload->>'shipmentId' AS shipment_id,
      (regexp_match(COALESCE(rq.payload->>'resource_url', ''), 'batchId=([0-9]+)'))[1] AS shipstation_batch,
      rq.provider,
      rq.topic,
      rq.attempts,
      rq.last_error,
      rq.next_retry_at,
      rq.id AS retry_id
    FROM oms.webhook_retry_queue rq
    LEFT JOIN wms.outbound_shipments os
      ON os.id = CASE WHEN rq.payload->>'shipmentId' ~ '^[0-9]+$' THEN (rq.payload->>'shipmentId')::int END
    LEFT JOIN wms.orders wo
      ON wo.id = os.order_id
    LEFT JOIN oms.oms_orders oo
      ON oo.id = CASE WHEN rq.payload->>'omsOrderId' ~ '^[0-9]+$' THEN (rq.payload->>'omsOrderId')::int END
      OR oo.id = CASE WHEN rq.payload->>'orderId' ~ '^[0-9]+$' THEN (rq.payload->>'orderId')::int END
    WHERE rq.status = 'dead'
      AND ${DEAD_LETTER_OBSERVED_AT} > ${win}
      AND (${DEAD_LETTER_REASON_CODE}) = ${reasonCode}
  )
  SELECT
    reason_code,
    scope_key,
    (array_agg(order_number ORDER BY observed_at DESC NULLS LAST) FILTER (WHERE order_number IS NOT NULL))[1] AS order_number,
    (array_agg(shipment_id ORDER BY observed_at DESC NULLS LAST) FILTER (WHERE shipment_id IS NOT NULL))[1] AS shipment_id,
    (array_agg(shipstation_batch ORDER BY observed_at DESC NULLS LAST) FILTER (WHERE shipstation_batch IS NOT NULL))[1] AS shipstation_batch,
    (array_agg(provider ORDER BY observed_at DESC NULLS LAST))[1] AS provider,
    (array_agg(topic ORDER BY observed_at DESC NULLS LAST))[1] AS topic,
    MAX(attempts)::int AS attempts,
    COUNT(*)::int AS retry_row_count,
    array_agg(retry_id ORDER BY observed_at DESC NULLS LAST) AS retry_ids,
    (array_agg(retry_id ORDER BY observed_at DESC NULLS LAST))[1] AS retry_id,
    (array_agg(last_error ORDER BY observed_at DESC NULLS LAST) FILTER (WHERE last_error IS NOT NULL))[1] AS last_error,
    MAX(next_retry_at) AS next_retry_at,
    MIN(observed_at) AS first_seen_at,
    MAX(observed_at) AS at
  FROM dead_retry_rows
  GROUP BY reason_code, scope_key
  ORDER BY MAX(observed_at) DESC NULLS LAST
  LIMIT 50
`;

const DEAD_LETTER_ISSUES: FlowIssueDef[] = DEAD_LETTER_REASONS.map((r) => ({
  code: r.code, kind: "queue_failure", stage: r.stage, severity: r.severity,
  message: r.message, why: r.why, remediation: r.remediation, replaySafe: r.replaySafe,
  // Counts come from ONE grouped pass in getFlowWaterfall (pool-friendly); this
  // standalone form is used by the registry test and any direct count.
  count: (win: any) => deadLetterCount(r.code, win),
  sample: (win: any) => deadLetterRows(r.code, win),
}));

export const FLOW_ISSUES: FlowIssueDef[] = [...BASE_ISSUES, ...DEAD_LETTER_ISSUES];

// Back-compat view: the contradiction subset, still validated by the invariants test
// (so a refactor can't silently drop the 2026-06 audit bug classes).
export const CONSISTENCY_INVARIANTS = FLOW_ISSUES.filter((i) => i.kind === "contradiction");

function num(r: any): number {
  const v = Array.isArray(r?.rows) ? r.rows[0]?.count : undefined;
  return Number(v ?? 0) || 0;
}
function rows(r: any): any[] {
  return Array.isArray(r?.rows) ? r.rows : [];
}

async function withFlowQueryContext<T>(label: string, operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    const candidate = error as { code?: unknown; message?: unknown };
    const causeMessage = String(candidate?.message ?? error ?? "Unknown query failure")
      .replace(/\s+/g, " ")
      .trim();
    const contextual = new Error(`Control Tower flow query "${label}" failed: ${causeMessage}`) as Error & {
      code?: string;
      cause?: unknown;
    };
    if (candidate?.code != null) contextual.code = String(candidate.code);
    contextual.cause = error;
    throw contextual;
  }
}

async function getPaidReplayActivity(tx: any, win: any): Promise<FlowReplayActivity[]> {
  const result = await tx.execute(sql`
    WITH latest_replays AS (
      SELECT DISTINCT ON (e.order_id)
             e.order_id AS oms_order_id,
             (e.details->>'retryQueueId')::int AS retry_id,
             e.created_at AS requested_at
      FROM oms.oms_order_events e
      WHERE e.event_type = 'flow_reconciliation_remediated'
        AND e.details->>'code' = 'OMS_PAID_WITHOUT_WMS'
        AND e.details->>'action' = 'replay_orders_paid'
        AND COALESCE(e.details->>'retryQueueId', '') ~ '^[1-9][0-9]*$'
        AND e.created_at > ${win}
      ORDER BY e.order_id, e.created_at DESC, e.id DESC
    )
    SELECT lr.oms_order_id,
           oo.external_order_number AS order_number,
           lr.retry_id,
           q.source_inbox_id,
           q.status AS queue_status,
           CASE
             WHEN q.id IS NULL THEN 'unknown'
             WHEN q.status = 'pending' AND q.attempts = 0 THEN 'queued'
             WHEN q.status = 'pending' THEN 'retrying'
             WHEN q.status = 'dead' THEN 'failed'
             WHEN q.status = 'success' AND wo.id IS NOT NULL THEN 'succeeded'
             WHEN q.status = 'success' THEN 'unresolved'
             ELSE 'unknown'
           END AS outcome,
           COALESCE(q.attempts, 0)::int AS attempts,
           CASE
             WHEN q.status = 'dead' OR (q.status = 'pending' AND q.attempts > 0)
             THEN q.last_error
             ELSE NULL
           END AS last_error,
           lr.requested_at,
           q.updated_at,
           q.next_retry_at,
           wo.id AS wms_order_id,
           wo.warehouse_status
    FROM latest_replays lr
    JOIN oms.oms_orders oo ON oo.id = lr.oms_order_id
    LEFT JOIN oms.webhook_retry_queue q ON q.id = lr.retry_id
    LEFT JOIN LATERAL (
      SELECT candidate.id, candidate.warehouse_status
      FROM wms.orders candidate
      WHERE ${CANDIDATE_LINK}
      ORDER BY candidate.id DESC
      LIMIT 1
    ) wo ON TRUE
    ORDER BY lr.requested_at DESC
    LIMIT 50
  `);
  return rows(result) as FlowReplayActivity[];
}

export async function getFlowWaterfall(db: any, opts: { windowDays?: number } = {}): Promise<FlowWaterfall> {
  const windowDays = Math.min(MAX_WINDOW_DAYS, Math.max(1, Math.floor(opts.windowDays || DEFAULT_WINDOW_DAYS)));

  return await db.transaction(async (tx: any) => {
    // One connection, read-only, hard-capped — cannot starve the 3-slot pool or run away.
    await tx.execute(sql`SET TRANSACTION READ ONLY`);
    await tx.execute(sql.raw(`SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT}'`));

    const win = sql`NOW() - make_interval(days => ${windowDays})`;

    // ---- funnel (windowed on the INDEXED ordered_at) ----
    const entered = num(await tx.execute(sql`SELECT COUNT(*)::int AS count FROM oms.oms_orders oo WHERE oo.ordered_at > ${win} AND ${PHYSICAL_OMS_ORDER}`));
    const reachedWms = num(await tx.execute(sql`SELECT COUNT(DISTINCT oo.id)::int AS count FROM oms.oms_orders oo JOIN wms.orders wo ON ${LINK} WHERE oo.ordered_at > ${win} AND ${PHYSICAL_OMS_ORDER}`));
    const hasShipment = num(await tx.execute(sql`SELECT COUNT(DISTINCT oo.id)::int AS count FROM oms.oms_orders oo JOIN wms.orders wo ON ${LINK} JOIN wms.outbound_shipments os ON os.order_id = wo.id AND os.status <> 'voided' WHERE oo.ordered_at > ${win} AND ${PHYSICAL_OMS_ORDER}`));
    const shipped = num(await tx.execute(sql`SELECT COUNT(*)::int AS count FROM oms.oms_orders oo WHERE oo.ordered_at > ${win} AND ${PHYSICAL_OMS_ORDER} AND oo.status IN ('shipped', 'partially_shipped')`));
    const trackingConfirmed = num(await tx.execute(sql`
      WITH shipped_orders AS (
        SELECT oo.id,
               BOOL_AND(
                 (
                   (c.provider = 'shopify' AND NULLIF(os.shopify_fulfillment_id, '') IS NOT NULL)
                   OR EXISTS (
                     SELECT 1
                     FROM oms.oms_order_events e
                     WHERE e.order_id = oo.id
                       AND e.details->>'wmsShipmentId' = os.id::text
                       AND (
                         (c.provider = 'shopify' AND e.event_type IN ('shopify_fulfillment_pushed', 'shopify_fulfillment_reconciled'))
                         OR (c.provider = 'ebay' AND e.event_type = 'tracking_pushed')
                       )
                   )
                 )
               ) AS all_shipments_written
        FROM oms.oms_orders oo
        JOIN channels.channels c ON c.id = oo.channel_id
        JOIN wms.orders wo ON ${LINK}
        JOIN wms.outbound_shipments os ON os.order_id = wo.id
        WHERE oo.ordered_at > ${win}
          AND ${PHYSICAL_OMS_ORDER}
          AND oo.status IN ('shipped', 'partially_shipped')
          AND os.status = 'shipped'
          AND c.provider IN ('ebay', 'shopify')
          AND EXISTS (
            SELECT 1
            FROM wms.outbound_shipment_items osi
            JOIN wms.order_items oi ON oi.id = osi.order_item_id
            WHERE osi.shipment_id = os.id
              AND COALESCE(oi.requires_shipping, 1) <> 0
              AND COALESCE(osi.qty, 0) > 0
          )
        GROUP BY oo.id
      )
      SELECT COUNT(*)::int AS count
      FROM shipped_orders
      WHERE all_shipments_written
    `));

    // Dropship orders are written back to the vendor's store by the same
    // channel commands; one counts once every shipped dropship package is done.
    // The count above covers Shopify and eBay orders only, so none is counted twice.
    const dropshipTrackingConfirmed = num(await tx.execute(sql`
      WITH shipped_dropship_orders AS (
        SELECT oo.id, BOOL_AND(${DROPSHIP_PACKAGE_WRITTEN_BACK}) AS all_packages_written
        FROM oms.oms_orders oo
        JOIN channels.channels c ON c.id = oo.channel_id
        JOIN wms.orders wo ON ${LINK}
        JOIN wms.outbound_shipments os ON os.order_id = wo.id
        WHERE oo.ordered_at > ${win}
          AND ${PHYSICAL_OMS_ORDER}
          AND oo.status IN ('shipped', 'partially_shipped')
          AND ${SHIPPED_DROPSHIP_PACKAGE}
        GROUP BY oo.id
      )
      SELECT COUNT(*)::int AS count
      FROM shipped_dropship_orders
      WHERE all_packages_written
    `));

    const channels = rows(await tx.execute(sql`SELECT COALESCE(c.provider,'unknown') AS provider, COUNT(*)::int AS entered FROM oms.oms_orders oo LEFT JOIN channels.channels c ON c.id = oo.channel_id WHERE oo.ordered_at > ${win} AND ${PHYSICAL_OMS_ORDER} GROUP BY 1 ORDER BY 2 DESC`)).map((r) => ({ provider: String(r.provider), entered: Number(r.entered) || 0 }));
    const channelIntake = rows(await tx.execute(sql`
      SELECT intake.channel_id AS "channelId",
             COALESCE(c.name, INITCAP(intake.provider)) AS "channelName",
             intake.provider,
             COUNT(*)::int AS observed,
             COUNT(*) FILTER (WHERE ${CHANNEL_INTAKE_HAS_OMS_ORDER})::int AS "omsReceived",
             COUNT(*) FILTER (
               WHERE NOT ${CHANNEL_INTAKE_HAS_OMS_ORDER}
                 AND intake.status <> 'ignored'
                 AND intake.source_observed_at >= NOW() - INTERVAL '10 minutes'
             )::int AS pending,
             COUNT(*) FILTER (
               WHERE NOT ${CHANNEL_INTAKE_HAS_OMS_ORDER}
                 AND intake.status <> 'ignored'
                 AND intake.source_observed_at < NOW() - INTERVAL '10 minutes'
             )::int AS missing,
             COUNT(*) FILTER (
               WHERE NOT ${CHANNEL_INTAKE_HAS_OMS_ORDER}
                 AND intake.status = 'failed'
             )::int AS failed,
             MAX(intake.last_observed_at) AS "lastObservedAt"
      FROM oms.channel_order_intakes intake
      LEFT JOIN channels.channels c ON c.id = intake.channel_id
      WHERE intake.source_observed_at IS NOT NULL
        AND COALESCE(intake.source_ordered_at, intake.source_observed_at) > ${win}
        AND intake.is_shippable IS TRUE
      GROUP BY intake.channel_id, COALESCE(c.name, INITCAP(intake.provider)), intake.provider
      ORDER BY missing DESC, observed DESC, "channelName"
    `)).map((r) => ({
      channelId: r.channelId === null || r.channelId === undefined ? null : Number(r.channelId),
      channelName: String(r.channelName),
      provider: String(r.provider),
      observed: Number(r.observed) || 0,
      omsReceived: Number(r.omsReceived) || 0,
      pending: Number(r.pending) || 0,
      missing: Number(r.missing) || 0,
      failed: Number(r.failed) || 0,
      lastObservedAt: r.lastObservedAt ? new Date(r.lastObservedAt).toISOString() : null,
    }));
    const sourceObserved = channelIntake.reduce((total, channel) => total + channel.observed, 0);
    const volumePerDay = rows(await tx.execute(sql`SELECT to_char(date_trunc('day', oo.ordered_at), 'YYYY-MM-DD') AS day, COUNT(*)::int AS orders FROM oms.oms_orders oo WHERE oo.ordered_at > ${win} AND ${PHYSICAL_OMS_ORDER} GROUP BY 1 ORDER BY 1`)).map((r) => ({ day: String(r.day), orders: Number(r.orders) || 0 }));
    const wmsBuckets = rows(await tx.execute(sql`SELECT warehouse_status AS status, COUNT(*)::int AS count FROM wms.orders WHERE created_at > ${win} GROUP BY 1 ORDER BY 2 DESC`)).map((r) => ({ status: String(r.status), count: Number(r.count) || 0 }));
    const eventSpine = rows(await tx.execute(sql`SELECT event_type AS "eventType", COUNT(*)::int AS count FROM oms.oms_order_events WHERE created_at > ${win} GROUP BY 1 ORDER BY 2 DESC LIMIT 12`)).map((r) => ({ eventType: String(r.eventType), count: Number(r.count) || 0 }));
    // Ship-by performance is an operational KPI, not evidence of a broken
    // integration or invalid technical state. Keep it visible without turning
    // warehouse backlog into an exception bucket or degraded system health.
    const slaBreached = num(await tx.execute(sql`
      SELECT COUNT(*)::int AS count
      FROM wms.orders
      WHERE sla_due_at IS NOT NULL
        AND warehouse_status NOT IN ('shipped','completed','cancelled')
        AND sla_due_at < NOW()
    `));

    // ---- dead-letter reason counts in ONE grouped pass (one query feeds every
    // queue_failure bucket AND the sidebar breakdown — keeps the tiny pool happy) ----
    const dlRows = rows(await tx.execute(sql`
      WITH dead_retry_scopes AS (
        SELECT
          ${DEAD_LETTER_REASON_CODE} AS code,
          ${DEAD_LETTER_SCOPE_KEY} AS scope_key
        FROM oms.webhook_retry_queue rq
        WHERE rq.status = 'dead'
          AND ${DEAD_LETTER_OBSERVED_AT} > ${win}
        GROUP BY 1, 2
      )
      SELECT code, COUNT(*)::int AS count
      FROM dead_retry_scopes
      GROUP BY code
    `));
    const dlMap: Record<string, number> = {};
    for (const r of dlRows) dlMap[String(r.code)] = Number(r.count) || 0;

    // ---- issues: iterate the ONE registry, counts only, SEQUENTIAL (pool-safe).
    // queue_failure (dead-letter) buckets read from dlMap; everything else self-counts. ----
    const bc: Record<string, number> = {};
    const allIssues: FlowIssue[] = [];
    // The correction buckets are a partition; a single SQL statement prevents
    // double-counting or omission when a picker answer/cancellation commits between counts.
    let correctionCounts: Record<PickCorrectionBucket, number> | undefined;
    for (const def of FLOW_ISSUES) {
      let count: number;
      if (def.kind === "queue_failure") count = dlMap[def.code] ?? 0;
      else if (isPickCorrectionBucket(def.code)) {
        correctionCounts ??= await withFlowQueryContext("issue:pick_correction_partition", () => getPickCorrectionBucketCounts(tx));
        count = correctionCounts[def.code];
      } else count = num(await withFlowQueryContext(`issue:${def.code}`, () => tx.execute(def.count(win))));
      bc[def.code] = count;
      allIssues.push({
        code: def.code, kind: def.kind, severity: def.severity, stage: def.stage,
        count, message: def.message, why: def.why, remediation: def.remediation,
        replaySafe: def.replaySafe, sample: [],
      });
    }
    const issues = allIssues.filter((i) => i.count > 0);
    const channelWriteback = await withFlowQueryContext("channel_writeback_health", () => (
      getBoundedChannelWritebackHealth(tx, {
        windowDays,
        sampleLimit: 50,
      }, true)
    )).catch(() => null);
    if (!channelWriteback) issues.push({
      code: "CHANNEL_WRITEBACK_HEALTH_UNAVAILABLE", kind: "stuck", severity: "critical", stage: "writeback",
      count: 1, message: "Channel writeback evidence unavailable; counts are unknown.",
      why: "The bounded observer failed; no missing/complete claim is made.", remediation: "CODE_FIX", replaySafe: false, sample: [],
    });
    const canonicalWriteback = await withFlowQueryContext("canonical_writeback_health", () =>
      getBoundedCanonicalWritebackHealth(tx, {windowDays, sampleLimit:50}, true)).catch(() => null);
    if (!canonicalWriteback) issues.push({
      code: "CANONICAL_WRITEBACK_HEALTH_UNAVAILABLE", kind: "stuck", severity: "critical", stage: "writeback",
      count: 1, message: "Canonical dispatched package evidence unavailable; counts are unknown.",
      why: "The bounded canonical observer failed; a legacy header cannot prove physical package coverage.",
      remediation: "CODE_FIX", replaySafe: false, sample: [],
    });
    else {
      if (canonicalWriteback.unresolvedIdentityItems) issues.push({
        code: "CANONICAL_WRITEBACK_IDENTITY_UNRESOLVED", kind: "stuck", severity: "warning", stage: "writeback",
        count: canonicalWriteback.unresolvedIdentityItems,
        message: "Dispatched physical items lack direct OMS/order/channel identity; channel eligibility and writeback coverage are unknown.",
        why: "These physical items cannot be assigned to a provider or counted in directly identified canonical package scopes.", remediation: "MANUAL_REVIEW", replaySafe: false, sample: [],
      });
      const attention = canonicalWriteback.dead + canonicalWriteback.review + canonicalWriteback.missing;
      if (attention > 0) issues.push({
        code: "CANONICAL_WRITEBACK_NEEDS_REVIEW", kind: "stuck", severity: "critical", stage: "writeback",
        count: attention, message: "Directly identified dispatched canonical package scopes lack exact terminal channel evidence and need review.",
        why: "Only matching physical item, order, provider and quantity evidence can prove a dispatched scope; do not replay a queued legacy parent.",
        remediation: "MANUAL_REVIEW", replaySafe: false, sample: canonicalWriteback.exceptions.filter(row => row.state !== "retrying"),
      });
      if (canonicalWriteback.retrying > 0) issues.push({
        code: "CANONICAL_WRITEBACK_RETRYING", kind: "stuck", severity: "warning", stage: "writeback",
        count: canonicalWriteback.retrying, message: "Canonical package writeback is still owned by pending channel commands.",
        why: "The existing canonical worker owns retry and lease recovery.", remediation: "INVESTIGATE",
        replaySafe: false, sample: canonicalWriteback.exceptions.filter(row => row.state === "retrying"),
      });
    }
    const counts = issues.reduce((a, i) => { (a as any)[i.severity] += i.count; return a; }, { critical: 0, warning: 0, info: 0 });

    // ---- dead-letter reason breakdown for the sidebar (from the same grouped pass) ----
    const deadLetterCauses = Object.entries(dlMap)
      .map(([code, count]) => ({ code, cause: DEAD_LETTER_LABELS[code] ?? code, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 14);

    const shopifyRecoveryEnabled = !schedulerIsDisabled("SYNC_RECOVERY_SCHEDULER_DISABLED");

    return {
      generatedAt: new Date().toISOString(),
      windowDays,
      funnel: {
        sourceObserved, entered, reachedWms, hasShipment, shipped,
        trackingConfirmed: trackingConfirmed + dropshipTrackingConfirmed,
      },
      channels,
      channelIntake,
      volumePerDay,
      wmsBuckets,
      eventSpine,
      intakeModel: [
        { provider: "ebay", model: "poll-primary", cadenceSeconds: 300, note: "eBay Fulfillment API is polled every 5 minutes with a 24-hour overlap and an hourly 30-day deep scan." },
        {
          provider: "shopify",
          model: "webhook-primary",
          cadenceSeconds: 900,
          note: shopifyRecoveryEnabled
            ? "Real-time intake plus a monitored 15-minute recovery sweep."
            : "Real-time intake is active, but the 15-minute recovery sweep is disabled; raw-to-OMS gaps remain critical.",
        },
      ],
      // Back-compat summary fields, now derived from the registry counts.
      duplicates: { omsToPicking: bc.OMS_DOUBLE_PICKING ?? 0, overShippedItems: bc.ITEM_OVER_SHIPPED ?? 0, unmappedEngineSplits: bc.UNMAPPED_ENGINE_SPLIT ?? 0, blockedDupOrders: bc.BLOCKED_DUP_INGEST ?? 0, sample: [] },
      deadLetterCauses,
      crossSystem: { wmsShippedOmsOpen: bc.WMS_SHIPPED_OMS_OPEN ?? 0, omsNotUpdated: bc.ORDER_FULFILLED_OMS_NOT_UPDATED ?? 0, sample: [] },
      sla: { breached: slaBreached, sample: [] },
      issues,
      health: { generatedAt: new Date().toISOString(), status: counts.critical > 0 ? "critical" : counts.warning > 0 ? "degraded" : "healthy", counts },
      channelWriteback,
      canonicalWriteback,
    };
  });
}

/**
 * On-demand drill-down: the offending rows for ONE issue. Kept out of
 * getFlowWaterfall so the waterfall stays counts-only and cheap; this fires a
 * single LIMIT-capped query for just the issue the user opened — same one
 * read-only transaction + statement_timeout contract, so still ≤1 pool connection.
 * The sample query is the registry entry's own `sample` builder (mirrors its count).
 */
export async function getFlowBucketSamples(
  db: any,
  code: string,
  opts: { windowDays?: number } = {},
): Promise<FlowBucketSamples> {
  const windowDays = Math.min(MAX_WINDOW_DAYS, Math.max(1, Math.floor(opts.windowDays || DEFAULT_WINDOW_DAYS)));
  return await db.transaction(async (tx: any) => {
    await tx.execute(sql`SET TRANSACTION READ ONLY`);
    await tx.execute(sql.raw(`SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT}'`));
    const win = sql`NOW() - make_interval(days => ${windowDays})`;
    if (code === "CANONICAL_WRITEBACK_NEEDS_REVIEW" || code === "CANONICAL_WRITEBACK_RETRYING") {
      const observation = await getBoundedCanonicalWritebackHealth(tx, {windowDays, sampleLimit:50}, true);
      return {code, rows: observation.exceptions.filter(row => code === "CANONICAL_WRITEBACK_RETRYING"
        ? row.state === "retrying" : row.state !== "retrying"), replayActivity: []};
    }
    const def = FLOW_ISSUES.find((i) => i.code === code);
    if (!def) return { code, rows: [], replayActivity: [] };
    const currentRows = rows(await tx.execute(def.sample(win)));
    const replayActivity = code === "OMS_PAID_WITHOUT_WMS"
      ? await getPaidReplayActivity(tx, win)
      : [];
    return { code, rows: currentRows, replayActivity };
  });
}
