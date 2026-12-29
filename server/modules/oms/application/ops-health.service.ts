import { sql } from "drizzle-orm";
import { omsWarehouseCancellationSql } from "../infrastructure/order-merchandise-state.sql";
import {
  prepareOmsFlowReconciliationIssues,
  getOmsFlowReconciliationSchedulerHeartbeat,
} from "./oms-flow-reconciliation.service";
import {
  dropshipTrackingNotSentCountSql,
  dropshipTrackingNotSentSampleSql,
  getBoundedOpsChannelWritebackHealth,
  getBoundedCanonicalWritebackHealth,
  type ChannelWritebackHealth,
  type CanonicalWritebackHealth,
} from "./channel-writeback.service";
import { getOmsOpsAlertSchedulerHeartbeat } from "./oms-ops-alert-heartbeat";
import { getEbayOrderPollHeartbeat } from "./ebay-order-poll-heartbeat";
import { getWebhookRetryWorkerHeartbeat } from "./webhook-retry.worker";
import {
  DROPSHIP_EBAY_STOCK_OFFER_UNVERIFIED_CODE,
  DROPSHIP_EBAY_STOCK_OFFER_UNVERIFIED_MESSAGE,
  DROPSHIP_STOCK_DESTINATION_HELD_CODE,
  DROPSHIP_STOCK_DESTINATION_HELD_MESSAGE,
  dropshipEbayStockOfferUnverifiedCountSql,
  dropshipEbayStockOfferUnverifiedSampleSql,
  DROPSHIP_STOCK_DESTINATION_MISSING_CODE,
  DROPSHIP_STOCK_DESTINATION_MISSING_MESSAGE,
  dropshipStockDestinationHeldCountSql,
  dropshipStockDestinationHeldSampleSql,
  dropshipStockDestinationMissingCountSql,
  dropshipStockDestinationMissingSampleSql,
} from "./dropship-stock-destination-health";
import {
  channelStockUpdateDeadLetterDestinationCountSql,
  channelStockUpdateDeadLetterDestinationSampleSql,
} from "../../inventory-planning/channel-stock-update-dead-letters.api";
import { DROPSHIP_MARKETPLACE_SYNC_HEALTH_CHECKS } from "../../dropship/marketplace-sync-health.api";
import { stockLinkHealthChecksForProcess } from "../../inventory-planning/stock-link-health.api";
import { QUANTITY_CATCHUP_HEALTH_CHECKS } from "../../inventory-planning/quantity-catchup-health.api";
import {
  HELD_LINE_AGING_DAYS,
  allLinesHeldCountQuery,
  allLinesHeldSampleQuery,
  heldLineAgingCountQuery,
  heldLineAgingSampleQuery,
} from "./line-item-hold-monitoring";

// P5 (LINE-ITEM-HOLD-DESIGN.md §6.8/§7): a held pre-order line older than this
// is surfaced as an aging exception — by then the PO was most likely cancelled or
// the stock never arrived ("held forever"), so a human should chase the PO or
// cancel the line. Deliberately conservative: pre-orders can legitimately run
// weeks out, and this threshold also drives an ops alert, so keep it low-noise.

/**
 * A store's stock updates were refused for good and stopped (Channels PR1,
 * PLAN-CH-v3 section 6): the canonical outbox dead-lettered a stock update of one or
 * more sizes on a live channel store (for example Shopify answered 404/422 for the
 * item), so those store items keep their last quantity while stock moves. Critical,
 * so it reaches the ops alert. Counted per store (destination); the sample lists each
 * store with its refused-size count, error codes, size ids and outbox ids (the
 * correlation ids of the outbox's dead-letter log lines). Read through
 * inventory-planning's published reader. It clears only when the store accepts a
 * newer stock update of that size; a newer update that is merely queued is not enough.
 */
export const CHANNEL_STOCK_UPDATE_DEAD_LETTER_CODE = "CHANNEL_STOCK_UPDATE_DEAD_LETTER";
export const CHANNEL_STOCK_UPDATE_DEAD_LETTER_MESSAGE =
  "Some stock updates to a store were refused and stopped. Review them.";

export interface OmsOpsIssue {
  code: string;
  severity: "critical" | "warning" | "info";
  count: number;
  message: string;
  sample: unknown[];
}

export interface OmsOpsHealthSummary {
  generatedAt: string;
  status: "healthy" | "degraded" | "critical";
  workers: {
    webhookRetry: ReturnType<typeof getWebhookRetryWorkerHeartbeat>;
    omsFlowReconciliation: ReturnType<typeof getOmsFlowReconciliationSchedulerHeartbeat>;
    omsOpsAlert: ReturnType<typeof getOmsOpsAlertSchedulerHeartbeat>;
    ebayOrderPoll: ReturnType<typeof getEbayOrderPollHeartbeat>;
  };
  counts: {
    critical: number;
    warning: number;
    info: number;
  };
  issues: OmsOpsIssue[];
  channelWriteback: ChannelWritebackHealth | null;
  canonicalWriteback?: CanonicalWritebackHealth | null;
}

function rows(result: any): any[] {
  return Array.isArray(result?.rows) ? result.rows : [];
}

function countFrom(result: any): number {
  const value = rows(result)[0]?.count ?? 0;
  return Number(value) || 0;
}

function issue(input: OmsOpsIssue): OmsOpsIssue {
  return input;
}

async function countAndSample(
  db: any,
  countQuery: any,
  sampleQuery: any,
): Promise<{ count: number; sample: unknown[] }> {
  const [countResult, sampleResult] = await Promise.all([
    db.execute(countQuery),
    db.execute(sampleQuery),
  ]);
  return {
    count: countFrom(countResult),
    sample: rows(sampleResult),
  };
}

export async function getOmsOpsHealth(db: any): Promise<OmsOpsHealthSummary> {
  const webhookRetryHeartbeat = getWebhookRetryWorkerHeartbeat();
  const reconciliationHeartbeat = getOmsFlowReconciliationSchedulerHeartbeat();
  const alertHeartbeat = getOmsOpsAlertSchedulerHeartbeat();
  const ebayOrderPollHeartbeat = getEbayOrderPollHeartbeat();
  const nowMs = Date.now();
  const webhookRetryWorkerStartedMs = webhookRetryHeartbeat.startedAt
    ? new Date(webhookRetryHeartbeat.startedAt).getTime()
    : null;
  const webhookRetryWorkerLastRunMs = webhookRetryHeartbeat.lastRunAt
    ? new Date(webhookRetryHeartbeat.lastRunAt).getTime()
    : null;
  const webhookRetryWorkerIsStale =
    webhookRetryWorkerStartedMs !== null &&
    nowMs - webhookRetryWorkerStartedMs > 5 * 60_000 &&
    (webhookRetryWorkerLastRunMs === null || nowMs - webhookRetryWorkerLastRunMs > 5 * 60_000);
  const schedulerIsStale = (
    heartbeat: { startedAt: string | null; lastRunAt: string | null },
    graceMs: number,
    staleMs: number,
  ): boolean => {
    const startedMs = heartbeat.startedAt ? new Date(heartbeat.startedAt).getTime() : null;
    const lastRunMs = heartbeat.lastRunAt ? new Date(heartbeat.lastRunAt).getTime() : null;
    return (
      startedMs !== null &&
      nowMs - startedMs > graceMs &&
      (lastRunMs === null || nowMs - lastRunMs > staleMs)
    );
  };
  const reconciliationSchedulerIsStale = schedulerIsStale(
    reconciliationHeartbeat,
    20 * 60_000,
    30 * 60_000,
  );
  const alertSchedulerIsStale = schedulerIsStale(alertHeartbeat, 10 * 60_000, 15 * 60_000);
  const ebayOrderPollIsStale = schedulerIsStale(
    ebayOrderPollHeartbeat,
    15 * 60_000,
    15 * 60_000,
  );
  const [
    completeFlowReconciliationIssues,
    failedInbox,
    duplicateShipStationOrderIds,
    duplicateShipStationOrderKeys,
    duplicateShippingEngineOrderRefs,
    activeWmsItemsWithoutOmsAuthority,
    omsLineAuthorityOverMaterialized,
    reconciliationManualReviews,
    wmsPendingItemsWithoutShipment,
    staleProcessingInbox,
    deadRetries,
    staleDueRetries,
    pendingRetries,
    omsWithoutWms,
    wmsWithoutShipment,
    unpushedShipments,
    reviewShipments,
    onHoldShipments,
    shippedTrackingNotPushed,
    heldLineAging,
    allLinesHeldOrders,
    dropshipTrackingNotSent,
    channelListingPublicationBlocked,
    dropshipStockDestinationMissing,
    dropshipStockDestinationHeld,
    dropshipEbayStockOfferUnverified,
    channelStockUpdateDeadLetter,
  ] = await Promise.all([
    prepareOmsFlowReconciliationIssues(db),
    countAndSample(
      db,
      sql`
        SELECT COUNT(*)::int AS count
        FROM oms.webhook_inbox
        WHERE status IN ('failed', 'dead')
      `,
      sql`
        SELECT id, provider, topic, event_id, source_domain, status, attempts,
               last_error, updated_at
        FROM oms.webhook_inbox
        WHERE status IN ('failed', 'dead')
        ORDER BY updated_at DESC NULLS LAST, id DESC
        LIMIT 10
      `,
    ),
    countAndSample(
      db,
      sql`
        SELECT COUNT(*)::int AS count
        FROM (
          SELECT s.shipstation_order_id
          FROM wms.outbound_shipments s
          WHERE s.status IN ('planned', 'queued', 'labeled', 'on_hold')
            AND COALESCE(s.source, '') NOT IN ('echelon_combined_child', 'shipstation_combined_child')
            AND s.shipstation_order_id IS NOT NULL
          GROUP BY s.shipstation_order_id
          HAVING COUNT(*) > 1
        ) duplicate_identity
      `,
      sql`
        SELECT s.shipstation_order_id,
               COUNT(*)::int AS shipment_count,
               ARRAY_AGG(s.id ORDER BY s.id) AS shipment_ids,
               ARRAY_AGG(s.order_id ORDER BY s.id) AS wms_order_ids,
               ARRAY_AGG(o.order_number ORDER BY s.id) AS order_numbers,
               ARRAY_AGG(COALESCE(s.source, '') ORDER BY s.id) AS sources,
               ARRAY_AGG(s.status ORDER BY s.id) AS statuses
        FROM wms.outbound_shipments s
        LEFT JOIN wms.orders o ON o.id = s.order_id
        WHERE s.status IN ('planned', 'queued', 'labeled', 'on_hold')
          AND COALESCE(s.source, '') NOT IN ('echelon_combined_child', 'shipstation_combined_child')
          AND s.shipstation_order_id IS NOT NULL
        GROUP BY s.shipstation_order_id
        HAVING COUNT(*) > 1
        ORDER BY shipment_count DESC, s.shipstation_order_id DESC
        LIMIT 10
      `,
    ),
    countAndSample(
      db,
      sql`
        SELECT COUNT(*)::int AS count
        FROM (
          SELECT s.shipstation_order_key
          FROM wms.outbound_shipments s
          WHERE s.status IN ('planned', 'queued', 'labeled', 'on_hold')
            AND COALESCE(s.source, '') NOT IN ('echelon_combined_child', 'shipstation_combined_child')
            AND NULLIF(TRIM(s.shipstation_order_key), '') IS NOT NULL
          GROUP BY s.shipstation_order_key
          HAVING COUNT(*) > 1
        ) duplicate_identity
      `,
      sql`
        SELECT s.shipstation_order_key,
               COUNT(*)::int AS shipment_count,
               ARRAY_AGG(s.id ORDER BY s.id) AS shipment_ids,
               ARRAY_AGG(s.order_id ORDER BY s.id) AS wms_order_ids,
               ARRAY_AGG(o.order_number ORDER BY s.id) AS order_numbers,
               ARRAY_AGG(COALESCE(s.source, '') ORDER BY s.id) AS sources,
               ARRAY_AGG(s.status ORDER BY s.id) AS statuses
        FROM wms.outbound_shipments s
        LEFT JOIN wms.orders o ON o.id = s.order_id
        WHERE s.status IN ('planned', 'queued', 'labeled', 'on_hold')
          AND COALESCE(s.source, '') NOT IN ('echelon_combined_child', 'shipstation_combined_child')
          AND NULLIF(TRIM(s.shipstation_order_key), '') IS NOT NULL
        GROUP BY s.shipstation_order_key
        HAVING COUNT(*) > 1
        ORDER BY shipment_count DESC, s.shipstation_order_key DESC
        LIMIT 10
      `,
    ),
    countAndSample(
      db,
      sql`
        SELECT COUNT(*)::int AS count
        FROM (
          SELECT s.shipping_engine, s.engine_order_ref
          FROM wms.outbound_shipments s
          WHERE s.status IN ('planned', 'queued', 'labeled', 'on_hold')
            AND COALESCE(s.source, '') NOT IN ('echelon_combined_child', 'shipstation_combined_child')
            AND NULLIF(TRIM(s.shipping_engine), '') IS NOT NULL
            AND NULLIF(TRIM(s.engine_order_ref), '') IS NOT NULL
          GROUP BY s.shipping_engine, s.engine_order_ref
          HAVING COUNT(*) > 1
        ) duplicate_identity
      `,
      sql`
        SELECT s.shipping_engine,
               s.engine_order_ref,
               COUNT(*)::int AS shipment_count,
               ARRAY_AGG(s.id ORDER BY s.id) AS shipment_ids,
               ARRAY_AGG(s.order_id ORDER BY s.id) AS wms_order_ids,
               ARRAY_AGG(o.order_number ORDER BY s.id) AS order_numbers,
               ARRAY_AGG(COALESCE(s.source, '') ORDER BY s.id) AS sources,
               ARRAY_AGG(s.status ORDER BY s.id) AS statuses
        FROM wms.outbound_shipments s
        LEFT JOIN wms.orders o ON o.id = s.order_id
        WHERE s.status IN ('planned', 'queued', 'labeled', 'on_hold')
          AND COALESCE(s.source, '') NOT IN ('echelon_combined_child', 'shipstation_combined_child')
          AND NULLIF(TRIM(s.shipping_engine), '') IS NOT NULL
          AND NULLIF(TRIM(s.engine_order_ref), '') IS NOT NULL
        GROUP BY s.shipping_engine, s.engine_order_ref
        HAVING COUNT(*) > 1
        ORDER BY shipment_count DESC, s.shipping_engine, s.engine_order_ref
        LIMIT 10
      `,
    ),
    countAndSample(
      db,
      sql`
        SELECT COUNT(*)::int AS count
        FROM wms.order_items oi
        JOIN wms.orders wo ON wo.id = oi.order_id
        LEFT JOIN oms.oms_order_lines ol ON ol.id = oi.oms_order_line_id
        WHERE COALESCE(wo.source, '') IN ('oms', 'shopify', 'ebay')
          AND wo.warehouse_status IN ('ready', 'in_progress', 'partially_shipped', 'ready_to_ship')
          AND wo.cancelled_at IS NULL
          AND wo.completed_at IS NULL
          AND COALESCE(oi.status, '') NOT IN ('cancelled', 'completed', 'short')
          AND COALESCE(oi.quantity, 0) > 0
          AND (
            oi.oms_order_line_id IS NULL
            OR ol.id IS NULL
          )
      `,
      sql`
        SELECT wo.id AS wms_order_id,
               wo.order_number,
               wo.source,
               wo.warehouse_status,
               oi.id AS wms_order_item_id,
               oi.oms_order_line_id,
               oi.sku,
               oi.quantity,
               oi.status AS item_status,
               CASE
                 WHEN oi.oms_order_line_id IS NULL THEN 'missing_oms_order_line_id'
                 WHEN ol.id IS NULL THEN 'orphan_oms_order_line_id'
                 ELSE 'unknown'
               END AS authority_gap
        FROM wms.order_items oi
        JOIN wms.orders wo ON wo.id = oi.order_id
        LEFT JOIN oms.oms_order_lines ol ON ol.id = oi.oms_order_line_id
        WHERE COALESCE(wo.source, '') IN ('oms', 'shopify', 'ebay')
          AND wo.warehouse_status IN ('ready', 'in_progress', 'partially_shipped', 'ready_to_ship')
          AND wo.cancelled_at IS NULL
          AND wo.completed_at IS NULL
          AND COALESCE(oi.status, '') NOT IN ('cancelled', 'completed', 'short')
          AND COALESCE(oi.quantity, 0) > 0
          AND (
            oi.oms_order_line_id IS NULL
            OR ol.id IS NULL
          )
        ORDER BY wo.updated_at DESC NULLS LAST, oi.id DESC
        LIMIT 10
      `,
    ),
    countAndSample(
      db,
      sql`
        WITH active_materialized AS (
          SELECT
            oi.oms_order_line_id,
            SUM(oi.quantity)::int AS materialized_quantity
          FROM wms.order_items oi
          JOIN wms.orders wo ON wo.id = oi.order_id
          WHERE oi.oms_order_line_id IS NOT NULL
            AND wo.warehouse_status IN ('ready', 'in_progress', 'partially_shipped', 'ready_to_ship')
            AND wo.cancelled_at IS NULL
            AND wo.completed_at IS NULL
            AND COALESCE(oi.status, '') NOT IN ('cancelled', 'completed', 'short')
          GROUP BY oi.oms_order_line_id
        )
        SELECT COUNT(*)::int AS count
        FROM active_materialized am
        JOIN oms.oms_order_lines ol ON ol.id = am.oms_order_line_id
        WHERE am.materialized_quantity > COALESCE(ol.authority_fulfillable_quantity, 0)
      `,
      sql`
        WITH active_materialized AS (
          SELECT
            oi.oms_order_line_id,
            SUM(oi.quantity)::int AS materialized_quantity,
            ARRAY_AGG(oi.id ORDER BY oi.id) AS wms_order_item_ids,
            ARRAY_AGG(DISTINCT wo.id ORDER BY wo.id) AS wms_order_ids
          FROM wms.order_items oi
          JOIN wms.orders wo ON wo.id = oi.order_id
          WHERE oi.oms_order_line_id IS NOT NULL
            AND wo.warehouse_status IN ('ready', 'in_progress', 'partially_shipped', 'ready_to_ship')
            AND wo.cancelled_at IS NULL
            AND wo.completed_at IS NULL
            AND COALESCE(oi.status, '') NOT IN ('cancelled', 'completed', 'short')
          GROUP BY oi.oms_order_line_id
        )
        SELECT ol.order_id AS oms_order_id,
               ol.id AS oms_order_line_id,
               ol.sku,
               ol.quantity AS oms_quantity,
               ol.authority_fulfillable_quantity,
               am.materialized_quantity,
               am.materialized_quantity - COALESCE(ol.authority_fulfillable_quantity, 0) AS over_materialized_quantity,
               am.wms_order_ids,
               am.wms_order_item_ids
        FROM active_materialized am
        JOIN oms.oms_order_lines ol ON ol.id = am.oms_order_line_id
        WHERE am.materialized_quantity > COALESCE(ol.authority_fulfillable_quantity, 0)
        ORDER BY (am.materialized_quantity - COALESCE(ol.authority_fulfillable_quantity, 0)) DESC,
                 ol.id DESC
        LIMIT 10
      `,
    ),
    countAndSample(
      db,
      sql`
        SELECT COUNT(*)::int AS count
        FROM wms.reconciliation_exceptions
        WHERE classification = 'manual_review'
          AND status IN ('open', 'acknowledged')
      `,
      sql`
        SELECT rule,
               COUNT(*)::int AS count,
               MAX(last_seen_at) AS last_seen_at
        FROM wms.reconciliation_exceptions
        WHERE classification = 'manual_review'
          AND status IN ('open', 'acknowledged')
        GROUP BY rule
        ORDER BY COUNT(*) DESC, rule
        LIMIT 10
      `,
    ),
    countAndSample(
      db,
      sql`
        SELECT COUNT(*)::int AS count
        FROM wms.order_items oi
        JOIN wms.orders wo ON wo.id = oi.order_id
        WHERE COALESCE(oi.requires_shipping, 1) <> 0
          AND COALESCE(oi.quantity, 0) > COALESCE(oi.fulfilled_quantity, 0)
          AND oi.status NOT IN ('cancelled', 'completed')
          AND wo.warehouse_status NOT IN ('cancelled')
          AND NOT EXISTS (
            SELECT 1
            FROM oms.oms_orders oo
            WHERE (
                (wo.source = 'oms' AND wo.oms_fulfillment_order_id = oo.id::text)
                OR (wo.source_table_id = oo.id::text)
              )
              AND (
                ${omsWarehouseCancellationSql("oo", { legacyFinancialStatuses: ["refunded"], includeShipped: true })}
              )
          )
          AND NOT EXISTS (
            SELECT 1
            FROM wms.outbound_shipment_items osi
            JOIN wms.outbound_shipments os ON os.id = osi.shipment_id
            WHERE osi.order_item_id = oi.id
              AND os.status NOT IN ('voided', 'cancelled')
          )
      `,
      sql`
        SELECT oi.id AS wms_item_id,
               oi.order_id AS wms_order_id,
               wo.order_number,
               wo.warehouse_status,
               oi.oms_order_line_id,
               oi.sku,
               oi.quantity,
               oi.fulfilled_quantity,
               oi.status,
               oi.requires_shipping
        FROM wms.order_items oi
        JOIN wms.orders wo ON wo.id = oi.order_id
        WHERE COALESCE(oi.requires_shipping, 1) <> 0
          AND COALESCE(oi.quantity, 0) > COALESCE(oi.fulfilled_quantity, 0)
          AND oi.status NOT IN ('cancelled', 'completed')
          AND wo.warehouse_status NOT IN ('cancelled')
          AND NOT EXISTS (
            SELECT 1
            FROM oms.oms_orders oo
            WHERE (
                (wo.source = 'oms' AND wo.oms_fulfillment_order_id = oo.id::text)
                OR (wo.source_table_id = oo.id::text)
              )
              AND (
                ${omsWarehouseCancellationSql("oo", { legacyFinancialStatuses: ["refunded"], includeShipped: true })}
              )
          )
          AND NOT EXISTS (
            SELECT 1
            FROM wms.outbound_shipment_items osi
            JOIN wms.outbound_shipments os ON os.id = osi.shipment_id
            WHERE osi.order_item_id = oi.id
              AND os.status NOT IN ('voided', 'cancelled')
          )
        ORDER BY wo.updated_at DESC NULLS LAST, oi.id DESC
        LIMIT 10
      `,
    ),
    countAndSample(
      db,
      sql`
        SELECT COUNT(*)::int AS count
        FROM oms.webhook_inbox
        WHERE status = 'processing'
          AND updated_at < NOW() - INTERVAL '10 minutes'
      `,
      sql`
        SELECT id, provider, topic, event_id, source_domain, attempts,
               last_attempt_at, updated_at
        FROM oms.webhook_inbox
        WHERE status = 'processing'
          AND updated_at < NOW() - INTERVAL '10 minutes'
        ORDER BY updated_at ASC, id ASC
        LIMIT 10
      `,
    ),
    countAndSample(
      db,
      sql`
        SELECT COUNT(*)::int AS count
        FROM oms.webhook_retry_queue
        WHERE status = 'dead'
      `,
      sql`
        SELECT id, provider, topic, source_inbox_id, attempts, last_error, updated_at
        FROM oms.webhook_retry_queue
        WHERE status = 'dead'
        ORDER BY updated_at DESC NULLS LAST, id DESC
        LIMIT 10
      `,
    ),
    countAndSample(
      db,
      sql`
        SELECT COUNT(*)::int AS count
        FROM oms.webhook_retry_queue
        WHERE status = 'pending'
          AND next_retry_at <= NOW() - INTERVAL '15 minutes'
      `,
      sql`
        SELECT id, provider, topic, source_inbox_id, attempts, next_retry_at, last_error
        FROM oms.webhook_retry_queue
        WHERE status = 'pending'
          AND next_retry_at <= NOW() - INTERVAL '15 minutes'
        ORDER BY next_retry_at ASC, id ASC
        LIMIT 10
      `,
    ),
    countAndSample(
      db,
      sql`
        SELECT COUNT(*)::int AS count
        FROM oms.webhook_retry_queue
        WHERE status = 'pending'
          AND next_retry_at <= NOW()
          AND next_retry_at > NOW() - INTERVAL '15 minutes'
      `,
      sql`
        SELECT id, provider, topic, source_inbox_id, attempts, next_retry_at, last_error
        FROM oms.webhook_retry_queue
        WHERE status = 'pending'
          AND next_retry_at <= NOW()
          AND next_retry_at > NOW() - INTERVAL '15 minutes'
        ORDER BY next_retry_at ASC, id ASC
        LIMIT 10
      `,
    ),
    countAndSample(
      db,
      sql`
        SELECT COUNT(*)::int AS count
        FROM oms.oms_orders oo
        WHERE oo.status NOT IN ('cancelled', 'shipped')
          AND oo.financial_status IN ('paid', 'partially_paid')
          AND oo.created_at > NOW() - INTERVAL '14 days'
          AND NOT EXISTS (
            SELECT 1
            FROM wms.orders wo
            WHERE (wo.source = 'oms' AND wo.oms_fulfillment_order_id = oo.id::text)
               OR (wo.source_table_id = oo.id::text)
          )
      `,
      sql`
        SELECT oo.id, oo.external_order_number, oo.external_order_id, oo.status,
               oo.financial_status, oo.created_at
        FROM oms.oms_orders oo
        WHERE oo.status NOT IN ('cancelled', 'shipped')
          AND oo.financial_status IN ('paid', 'partially_paid')
          AND oo.created_at > NOW() - INTERVAL '14 days'
          AND NOT EXISTS (
            SELECT 1
            FROM wms.orders wo
            WHERE (wo.source = 'oms' AND wo.oms_fulfillment_order_id = oo.id::text)
               OR (wo.source_table_id = oo.id::text)
          )
        ORDER BY oo.created_at DESC
        LIMIT 10
      `,
    ),
    countAndSample(
      db,
      sql`
        SELECT COUNT(*)::int AS count
        FROM wms.orders wo
        WHERE wo.warehouse_status IN ('ready', 'in_progress', 'ready_to_ship')
          AND wo.created_at > NOW() - INTERVAL '14 days'
          AND EXISTS (
            SELECT 1
            FROM wms.order_items oi
            WHERE oi.order_id = wo.id
              AND COALESCE(oi.requires_shipping, 1) <> 0
              AND COALESCE(oi.quantity, 0) > COALESCE(oi.fulfilled_quantity, 0)
          )
          AND NOT EXISTS (
            SELECT 1
            FROM oms.oms_orders oo
            WHERE (
                (wo.source = 'oms' AND wo.oms_fulfillment_order_id = oo.id::text)
                OR (wo.source_table_id = oo.id::text)
              )
              AND (
                ${omsWarehouseCancellationSql("oo", { legacyFinancialStatuses: ["refunded"], includeShipped: true })}
              )
          )
          AND NOT EXISTS (
            SELECT 1
            FROM wms.outbound_shipments os
            WHERE os.order_id = wo.id
              AND os.status <> 'voided'
          )
      `,
      sql`
        SELECT wo.id, wo.order_number, wo.warehouse_status, wo.created_at,
               wo.oms_fulfillment_order_id
        FROM wms.orders wo
        WHERE wo.warehouse_status IN ('ready', 'in_progress', 'ready_to_ship')
          AND wo.created_at > NOW() - INTERVAL '14 days'
          AND EXISTS (
            SELECT 1
            FROM wms.order_items oi
            WHERE oi.order_id = wo.id
              AND COALESCE(oi.requires_shipping, 1) <> 0
              AND COALESCE(oi.quantity, 0) > COALESCE(oi.fulfilled_quantity, 0)
          )
          AND NOT EXISTS (
            SELECT 1
            FROM oms.oms_orders oo
            WHERE (
                (wo.source = 'oms' AND wo.oms_fulfillment_order_id = oo.id::text)
                OR (wo.source_table_id = oo.id::text)
              )
              AND (
                ${omsWarehouseCancellationSql("oo", { legacyFinancialStatuses: ["refunded"], includeShipped: true })}
              )
          )
          AND NOT EXISTS (
            SELECT 1
            FROM wms.outbound_shipments os
            WHERE os.order_id = wo.id
              AND os.status <> 'voided'
          )
        ORDER BY wo.created_at DESC
        LIMIT 10
      `,
    ),
    countAndSample(
      db,
      sql`
        SELECT COUNT(*)::int AS count
        FROM wms.outbound_shipments os
        JOIN wms.orders wo ON wo.id = os.order_id
        WHERE os.status IN ('planned', 'queued')
          AND os.created_at < NOW() - INTERVAL '15 minutes'
          AND os.engine_order_ref IS NULL
          -- Exclude shipments already flagged for operator review: a permanent
          -- push failure (e.g. bad address/total/country) stamps requires_review
          -- and must NOT be auto-re-enqueued (it surfaces in the requires-review
          -- bucket instead). Prevents the permanent-error dead-letter loop.
          AND COALESCE(os.requires_review, false) = false
          AND COALESCE(os.held, false) = false
          AND wo.warehouse_status NOT IN ('cancelled', 'shipped')
          AND EXISTS (
            SELECT 1
            FROM wms.outbound_shipment_items osi
            JOIN wms.order_items oi ON oi.id = osi.order_item_id
            WHERE osi.shipment_id = os.id
              AND COALESCE(oi.requires_shipping, 1) <> 0
              AND COALESCE(osi.qty, 0) > 0
          )
          AND NOT EXISTS (
            SELECT 1
            FROM oms.oms_orders oo
            WHERE (
                (wo.source = 'oms' AND wo.oms_fulfillment_order_id = oo.id::text)
                OR (wo.source_table_id = oo.id::text)
              )
              AND (
                ${omsWarehouseCancellationSql("oo", { legacyFinancialStatuses: ["refunded"], includeShipped: true })}
              )
          )
      `,
      sql`
        SELECT os.id AS shipment_id, os.order_id, wo.order_number,
               os.status, os.created_at
        FROM wms.outbound_shipments os
        JOIN wms.orders wo ON wo.id = os.order_id
        WHERE os.status IN ('planned', 'queued')
          AND os.created_at < NOW() - INTERVAL '15 minutes'
          AND os.engine_order_ref IS NULL
          -- Exclude shipments already flagged for operator review: a permanent
          -- push failure (e.g. bad address/total/country) stamps requires_review
          -- and must NOT be auto-re-enqueued (it surfaces in the requires-review
          -- bucket instead). Prevents the permanent-error dead-letter loop.
          AND COALESCE(os.requires_review, false) = false
          AND COALESCE(os.held, false) = false
          AND wo.warehouse_status NOT IN ('cancelled', 'shipped')
          AND EXISTS (
            SELECT 1
            FROM wms.outbound_shipment_items osi
            JOIN wms.order_items oi ON oi.id = osi.order_item_id
            WHERE osi.shipment_id = os.id
              AND COALESCE(oi.requires_shipping, 1) <> 0
              AND COALESCE(osi.qty, 0) > 0
          )
          AND NOT EXISTS (
            SELECT 1
            FROM oms.oms_orders oo
            WHERE (
                (wo.source = 'oms' AND wo.oms_fulfillment_order_id = oo.id::text)
                OR (wo.source_table_id = oo.id::text)
              )
              AND (
                ${omsWarehouseCancellationSql("oo", { legacyFinancialStatuses: ["refunded"], includeShipped: true })}
              )
          )
        ORDER BY os.created_at ASC
        LIMIT 10
      `,
    ),
    countAndSample(
      db,
      sql`
        SELECT COUNT(*)::int AS count
        FROM wms.outbound_shipments
        WHERE requires_review = true
          AND status NOT IN ('cancelled', 'voided', 'shipped')
      `,
      sql`
        SELECT id AS shipment_id, order_id, status, review_reason, updated_at
        FROM wms.outbound_shipments
        WHERE requires_review = true
          AND status NOT IN ('cancelled', 'voided', 'shipped')
        ORDER BY updated_at DESC NULLS LAST, id DESC
        LIMIT 10
      `,
    ),
    countAndSample(
      db,
      sql`
        SELECT COUNT(*)::int AS count
        FROM wms.outbound_shipments
        WHERE held = true
          AND COALESCE(source, '') <> 'line_item_hold'
      `,
      sql`
        SELECT id AS shipment_id, order_id, status, on_hold_reason, review_reason,
               requires_review, updated_at
        FROM wms.outbound_shipments
        WHERE held = true
          AND COALESCE(source, '') <> 'line_item_hold'
        ORDER BY updated_at DESC NULLS LAST, id DESC
        LIMIT 10
      `,
    ),
    countAndSample(
      db,
      sql`
        SELECT COUNT(*)::int AS count
        FROM wms.outbound_shipments os
        JOIN wms.orders wo ON wo.id = os.order_id
        JOIN oms.oms_orders oo ON (
             (wo.source = 'oms' AND wo.oms_fulfillment_order_id = oo.id::text)
          OR (wo.source_table_id = oo.id::text)
        )
        JOIN channels.channels c ON c.id = oo.channel_id
        WHERE oo.status IN ('shipped', 'partially_shipped')
          AND os.status = 'shipped'
          AND os.shipped_at < NOW() - INTERVAL '1 hour'
          AND os.shipped_at > NOW() - INTERVAL '14 days'
          AND c.provider IN ('ebay', 'shopify')
          AND EXISTS (
            SELECT 1
            FROM wms.outbound_shipment_items osi
            JOIN wms.order_items oi ON oi.id = osi.order_item_id
            WHERE osi.shipment_id = os.id
              AND COALESCE(oi.requires_shipping, 1) <> 0
              AND COALESCE(osi.qty, 0) > 0
          )
          AND NOT (
            (
              c.provider = 'shopify'
              AND NULLIF(os.shopify_fulfillment_id, '') IS NOT NULL
            )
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
      `,
      sql`
        SELECT oo.id, os.id AS shipment_id, oo.external_order_number,
               c.provider, os.shipped_at, os.tracking_number,
               os.carrier, oo.status AS oms_status
        FROM wms.outbound_shipments os
        JOIN wms.orders wo ON wo.id = os.order_id
        JOIN oms.oms_orders oo ON (
             (wo.source = 'oms' AND wo.oms_fulfillment_order_id = oo.id::text)
          OR (wo.source_table_id = oo.id::text)
        )
        JOIN channels.channels c ON c.id = oo.channel_id
        WHERE oo.status IN ('shipped', 'partially_shipped')
          AND os.status = 'shipped'
          AND os.shipped_at < NOW() - INTERVAL '1 hour'
          AND os.shipped_at > NOW() - INTERVAL '14 days'
          AND c.provider IN ('ebay', 'shopify')
          AND EXISTS (
            SELECT 1
            FROM wms.outbound_shipment_items osi
            JOIN wms.order_items oi ON oi.id = osi.order_item_id
            WHERE osi.shipment_id = os.id
              AND COALESCE(oi.requires_shipping, 1) <> 0
              AND COALESCE(osi.qty, 0) > 0
          )
          AND NOT (
            (
              c.provider = 'shopify'
              AND NULLIF(os.shopify_fulfillment_id, '') IS NOT NULL
            )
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
        ORDER BY os.shipped_at ASC, os.id ASC
        LIMIT 10
      `,
    ),
    // P5: line-item (pre-order) holds aged past HELD_LINE_AGING_DAYS. Each held
    // line lives in its own held shipment (source='line_item_hold', held=true,
    // held_at set at hold time); once released, held flips false and it ships. A
    // still-held line this old likely means the PO was cancelled or never landed.
    countAndSample(
      db,
      heldLineAgingCountQuery(),
      heldLineAgingSampleQuery(10),
    ),
    // P5: whole-order pre-order exception — every shippable line is held and
    // nothing has shipped yet, so there is no ship-now shipment and the order
    // silently sits. Informational (an all-pre-order order is a valid state), but
    // surfaced so ops can confirm it is intended rather than a mis-hold.
    countAndSample(
      db,
      allLinesHeldCountQuery(),
      allLinesHeldSampleQuery(10),
    ),
    // Dropship packages are written back to the vendor's store, which the
    // Shopify/eBay check above never looks at. Same 14-day window.
    countAndSample(
      db,
      dropshipTrackingNotSentCountSql(sql`NOW() - INTERVAL '14 days'`),
      dropshipTrackingNotSentSampleSql(sql`NOW() - INTERVAL '14 days'`, 10),
    ),
    // A destination the publication worker isolated: its listing data is not
    // safe to publish, so that channel's quantity is frozen until it is fixed.
    // Other channels and warehouse operations are unaffected.
    countAndSample(
      db,
      sql`
        SELECT COUNT(*)::int AS count
        FROM inventory.publication_selection_work
        WHERE last_error_code IS NOT NULL
      `,
      sql`
        SELECT w.product_id, p.sku AS product_sku, p.name AS product_name,
               w.last_error_code AS error_code, w.attempt_count, w.updated_at
        FROM inventory.publication_selection_work w
        LEFT JOIN catalog.products p ON p.id = w.product_id
        WHERE w.last_error_code IS NOT NULL
        ORDER BY w.updated_at DESC, w.product_id
        LIMIT 10
      `,
    ),
    // A Dropship eBay store that should publish Card Shellz stock has no single
    // live stock destination: its pushes are refused before any eBay write and
    // its quantities are frozen until someone sets the destination up (Q1).
    countAndSample(
      db,
      dropshipStockDestinationMissingCountSql(sql`NOW() - INTERVAL '14 days'`),
      dropshipStockDestinationMissingSampleSql(sql`NOW() - INTERVAL '14 days'`, 10),
    ),
    // The same store's one live destination is on hold: shown, not paged (a deliberate operator pause).
    countAndSample(
      db,
      dropshipStockDestinationHeldCountSql(sql`NOW() - INTERVAL '14 days'`),
      dropshipStockDestinationHeldSampleSql(sql`NOW() - INTERVAL '14 days'`, 10),
    ),
    // A published Dropship eBay offer whose stock updates the outbox refuses for good (offer identity): frozen quantity.
    countAndSample(db, dropshipEbayStockOfferUnverifiedCountSql(), dropshipEbayStockOfferUnverifiedSampleSql(10)),
    // Channel stores with a stock update the outbox refused for good and no later update the store accepted.
    countAndSample(db, channelStockUpdateDeadLetterDestinationCountSql(), channelStockUpdateDeadLetterDestinationSampleSql(10)),
  ]);
  // Dropship eBay sync-back, through dropship's published read port (dropship/marketplace-sync-health.ts): one count and sample each.
  const marketplaceSyncIssues = await Promise.all(DROPSHIP_MARKETPLACE_SYNC_HEALTH_CHECKS.map(async (check) => issue({
    code: check.code,
    severity: check.severity,
    message: check.message,
    ...(await countAndSample(db, check.countSql, check.sampleSql)),
  })));
  // Channels PR2 stock links (Card Shellz's own Shopify stores), through inventory planning's published read port
  // (inventory-planning/stock-link-health.ts): one count and sample each. STOCK_LINK_UNLINKED is info: it never alerts.
  // With the runner's kill switch on, the checks a stopped runner can never clear are left out (review CMP-1).
  const stockLinkIssues = await Promise.all(stockLinkHealthChecksForProcess().map(async (check) => issue({
    code: check.code,
    severity: check.severity,
    message: check.message,
    ...(await countAndSample(db, check.countSql, check.sampleSql)),
  })));
  // Channels PR5 catch-up parking, through inventory planning's published read port: stock updates waiting for a
  // link over an hour (warning) and stock updates stopped for review (critical, reaches the alert).
  const quantityCatchupIssues = await Promise.all(QUANTITY_CATCHUP_HEALTH_CHECKS.map(async (check) => issue({
    code: check.code,
    severity: check.severity,
    message: check.message,
    ...(await countAndSample(db, check.countSql, check.sampleSql)),
  })));
  // One read, after this request's independent DB fan-out. The shared
  // observation preserves each view's sample budget and failure semantics.
  const writebackObservation = getBoundedOpsChannelWritebackHealth(db);
  const [channelWriteback, flowReconciliationIssues] = await Promise.all([
    writebackObservation.then(view => view.health, () => null),
    completeFlowReconciliationIssues(writebackObservation.then(view => view.shopifyFlow)),
  ]);

  const canonicalWriteback = await getBoundedCanonicalWritebackHealth(db, { windowDays: 14, sampleLimit: 50 }).catch(() => null);

  const issues: OmsOpsIssue[] = [
    ...flowReconciliationIssues,
    ...(process.env.DISABLE_SCHEDULERS === "true"
      ? []
      : [
          issue({
            code: "WEBHOOK_RETRY_WORKER_NOT_STARTED",
            severity: "critical",
            count: webhookRetryHeartbeat.startedAt ? 0 : 1,
            message: "Webhook retry worker has not started in this process.",
            sample: [webhookRetryHeartbeat],
          }),
          issue({
            code: "WEBHOOK_RETRY_WORKER_STALE",
            severity: "critical",
            count: webhookRetryWorkerIsStale ? 1 : 0,
            message: "Webhook retry worker has not run in more than 5 minutes.",
            sample: [webhookRetryHeartbeat],
          }),
          issue({
            code: "OMS_FLOW_RECONCILIATION_SCHEDULER_NOT_STARTED",
            severity: "critical",
            count: reconciliationHeartbeat.startedAt ? 0 : 1,
            message: "OMS flow reconciliation scheduler has not started in this process.",
            sample: [reconciliationHeartbeat],
          }),
          issue({
            code: "OMS_FLOW_RECONCILIATION_SCHEDULER_STALE",
            severity: "critical",
            count: reconciliationSchedulerIsStale ? 1 : 0,
            message: "OMS flow reconciliation scheduler has not run in more than 30 minutes.",
            sample: [reconciliationHeartbeat],
          }),
          issue({
            code: "OMS_OPS_ALERT_SCHEDULER_NOT_STARTED",
            severity: "critical",
            count: alertHeartbeat.startedAt ? 0 : 1,
            message: "OMS ops alert scheduler has not started in this process.",
            sample: [alertHeartbeat],
          }),
          issue({
            code: "OMS_OPS_ALERT_SCHEDULER_STALE",
            severity: "critical",
            count: alertSchedulerIsStale ? 1 : 0,
            message: "OMS ops alert scheduler has not run in more than 15 minutes.",
            sample: [alertHeartbeat],
          }),
          issue({
            code: "EBAY_ORDER_POLL_NOT_STARTED",
            severity: "critical",
            count: ebayOrderPollHeartbeat.startedAt ? 0 : 1,
            message: "The eBay order safety-net poller has not started in this process.",
            sample: [ebayOrderPollHeartbeat],
          }),
          issue({
            code: "EBAY_ORDER_POLL_STALE",
            severity: "critical",
            count: ebayOrderPollIsStale ? 1 : 0,
            message: "The eBay order safety-net poller has not run in more than 15 minutes.",
            sample: [ebayOrderPollHeartbeat],
          }),
          issue({
            code: "EBAY_ORDER_POLL_FAILED",
            severity: "critical",
            count: ebayOrderPollHeartbeat.lastError ? 1 : 0,
            message: "The latest eBay order safety-net poll failed; durable order retries may be pending.",
            sample: [ebayOrderPollHeartbeat],
          }),
        ]),
    issue({
      code: "WEBHOOK_INBOX_FAILED",
      severity: "critical",
      count: failedInbox.count,
      message: "Webhook inbox rows failed or dead-lettered after receipt.",
      sample: failedInbox.sample,
    }),
    issue({
      code: "WEBHOOK_INBOX_STALE_PROCESSING",
      severity: "critical",
      count: staleProcessingInbox.count,
      message: "Webhook inbox rows are stuck in processing and need replay or operator action.",
      sample: staleProcessingInbox.sample,
    }),
    issue({
      code: "WEBHOOK_RETRY_DEAD",
      severity: "critical",
      count: deadRetries.count,
      message: "Webhook retry rows are dead-lettered and need operator action.",
      sample: deadRetries.sample,
    }),
    issue({
      code: "WEBHOOK_RETRY_STALE_DUE",
      severity: "critical",
      count: staleDueRetries.count,
      message: "Webhook retry rows are overdue by more than 15 minutes; the retry worker may be stalled.",
      sample: staleDueRetries.sample,
    }),
    issue({
      code: "WEBHOOK_RETRY_DUE",
      severity: "warning",
      count: pendingRetries.count,
      message: "Webhook retry rows are due now and waiting for the worker.",
      sample: pendingRetries.sample,
    }),
    issue({
      code: "OMS_PAID_WITHOUT_WMS",
      severity: "critical",
      count: omsWithoutWms.count,
      message: "Paid OMS orders have not reached WMS.",
      sample: omsWithoutWms.sample,
    }),
    issue({
      code: "WMS_READY_WITHOUT_SHIPMENT",
      severity: "critical",
      count: wmsWithoutShipment.count,
      message: "Ready WMS orders have no outbound shipment row.",
      sample: wmsWithoutShipment.sample,
    }),
    issue({
      code: "WMS_PENDING_ITEM_WITHOUT_SHIPMENT",
      severity: "critical",
      count: wmsPendingItemsWithoutShipment.count,
      message: "Shippable WMS order items are pending but not attached to an active shipment.",
      sample: wmsPendingItemsWithoutShipment.sample,
    }),
    issue({
      code: "WMS_ITEM_WITHOUT_OMS_AUTHORITY",
      severity: "critical",
      count: activeWmsItemsWithoutOmsAuthority.count,
      message: "Active OMS-origin WMS items lack a valid OMS line authority reference.",
      sample: activeWmsItemsWithoutOmsAuthority.sample,
    }),
    issue({
      code: "OMS_LINE_AUTHORITY_OVER_MATERIALIZED",
      severity: "critical",
      count: omsLineAuthorityOverMaterialized.count,
      message: "Active WMS materialized quantity exceeds OMS line authority.",
      sample: omsLineAuthorityOverMaterialized.sample,
    }),
    issue({
      code: "WMS_RECONCILIATION_MANUAL_REVIEW",
      severity: "warning",
      count: reconciliationManualReviews.count,
      message: "Open OMS/WMS reconciliation exceptions need manual review, grouped by rule.",
      sample: reconciliationManualReviews.sample,
    }),
    issue({
      code: "SHIPSTATION_ORDER_ID_DUPLICATE",
      severity: "critical",
      count: duplicateShipStationOrderIds.count,
      message: "Active standalone shipments share a ShipStation order id.",
      sample: duplicateShipStationOrderIds.sample,
    }),
    issue({
      code: "SHIPSTATION_ORDER_KEY_DUPLICATE",
      severity: "critical",
      count: duplicateShipStationOrderKeys.count,
      message: "Active standalone shipments share a ShipStation order key.",
      sample: duplicateShipStationOrderKeys.sample,
    }),
    issue({
      code: "SHIPPING_ENGINE_ORDER_REF_DUPLICATE",
      severity: "critical",
      count: duplicateShippingEngineOrderRefs.count,
      message: "Active standalone shipments share a shipping-engine order reference.",
      sample: duplicateShippingEngineOrderRefs.sample,
    }),
    issue({
      code: "SHIPMENT_NOT_PUSHED_TO_SHIPSTATION",
      severity: "critical",
      count: unpushedShipments.count,
      message: "Outbound shipments are old enough to have been pushed but have no ShipStation id.",
      sample: unpushedShipments.sample,
    }),
    issue({
      code: "SHIPMENT_REQUIRES_REVIEW",
      severity: "warning",
      count: reviewShipments.count,
      message: "WMS shipments are flagged for warehouse-ops review.",
      sample: reviewShipments.sample,
    }),
    issue({
      code: "SHIPMENT_ON_HOLD",
      severity: "warning",
      count: onHoldShipments.count,
      message: "Whole-shipment holds need warehouse-ops review (pre-order line holds excluded).",
      sample: onHoldShipments.sample,
    }),
    issue({
      code: "LINE_HELD_AGING",
      severity: "warning",
      count: heldLineAging.count,
      message: `Pre-order line holds have aged past ${HELD_LINE_AGING_DAYS} days — chase the PO or cancel the line.`,
      sample: heldLineAging.sample,
    }),
    issue({
      code: "ORDER_ALL_LINES_HELD",
      severity: "info",
      count: allLinesHeldOrders.count,
      message: "Orders have every shippable line held with nothing shipped yet — no ship-now shipment exists.",
      sample: allLinesHeldOrders.sample,
    }),
    issue({
      code: "SHIPPED_TRACKING_NOT_CONFIRMED_PUSHED",
      severity: "critical",
      count: shippedTrackingNotPushed.count,
      message: "Shipped WMS shipments do not have a tracking/fulfillment push success event.",
      sample: shippedTrackingNotPushed.sample,
    }),
    issue({
      code: "DROPSHIP_TRACKING_NOT_SENT",
      severity: "critical",
      count: dropshipTrackingNotSent.count,
      message: "Shipped dropship packages have no tracking in the vendor's store.",
      sample: dropshipTrackingNotSent.sample,
    }),
    issue({
      code: "CHANNEL_LISTING_PUBLICATION_BLOCKED",
      severity: "warning",
      count: channelListingPublicationBlocked.count,
      message: "A channel listing is not safe to publish, so its stock is not updating. Fix the listing mapping; other channels still update.",
      sample: channelListingPublicationBlocked.sample,
    }),
    issue({
      code: DROPSHIP_STOCK_DESTINATION_MISSING_CODE,
      severity: "critical",
      count: dropshipStockDestinationMissing.count,
      message: DROPSHIP_STOCK_DESTINATION_MISSING_MESSAGE,
      sample: dropshipStockDestinationMissing.sample,
    }),
    issue({
      code: DROPSHIP_STOCK_DESTINATION_HELD_CODE,
      severity: "warning",
      count: dropshipStockDestinationHeld.count,
      message: DROPSHIP_STOCK_DESTINATION_HELD_MESSAGE,
      sample: dropshipStockDestinationHeld.sample,
    }),
    issue({
      code: DROPSHIP_EBAY_STOCK_OFFER_UNVERIFIED_CODE,
      severity: "critical",
      count: dropshipEbayStockOfferUnverified.count,
      message: DROPSHIP_EBAY_STOCK_OFFER_UNVERIFIED_MESSAGE,
      sample: dropshipEbayStockOfferUnverified.sample,
    }),
    issue({
      code: CHANNEL_STOCK_UPDATE_DEAD_LETTER_CODE,
      severity: "critical",
      count: channelStockUpdateDeadLetter.count,
      message: CHANNEL_STOCK_UPDATE_DEAD_LETTER_MESSAGE,
      sample: channelStockUpdateDeadLetter.sample,
    }),
    ...marketplaceSyncIssues,
    ...stockLinkIssues,
    ...quantityCatchupIssues,
    ...(channelWriteback ? [issue({
      code: "CHANNEL_WRITEBACK_MASKED_SPLIT",
      severity: "critical",
      count: channelWriteback.masked,
      message: "A channel writeback is missing but another shipment made the order look complete.",
      sample: channelWriteback.exceptions.filter((row) => row.state === "masked"),
    })] : [issue({
      code: "CHANNEL_WRITEBACK_HEALTH_UNAVAILABLE", severity: "critical", count: 1,
      message: "Channel shipment writeback evidence is unavailable; counts are unknown.", sample: [],
    })]),
    ...(canonicalWriteback ? [
      issue({code: "CANONICAL_WRITEBACK_IDENTITY_UNRESOLVED", severity: "warning",
        count: canonicalWriteback.unresolvedIdentityItems ?? 0,
        message: "Dispatched physical items lack direct OMS/order/channel identity; channel eligibility and writeback coverage are unknown.", sample: [],
      }),
      issue({ code: "CANONICAL_WRITEBACK_NEEDS_REVIEW", severity: "critical",
        count: canonicalWriteback.dead + canonicalWriteback.review + canonicalWriteback.missing,
        message: "Directly identified dispatched canonical package scopes lack exact terminal channel writeback evidence and need review; they are not legacy shipment retries.",
        sample: canonicalWriteback.exceptions.filter(row => row.state !== "retrying"),
      }),
      issue({ code: "CANONICAL_WRITEBACK_RETRYING", severity: "warning",
        count: canonicalWriteback.retrying, message: "Canonical package writeback remains owned by pending channel commands.",
        sample: canonicalWriteback.exceptions.filter(row => row.state === "retrying"),
      }),
    ] : [issue({ code: "CANONICAL_WRITEBACK_HEALTH_UNAVAILABLE", severity: "critical", count: 1,
      message: "Canonical dispatched package evidence is unavailable; counts are unknown.", sample: [],
    })]),
  ].filter((entry) => entry.count > 0);

  const counts = issues.reduce(
    (acc, entry) => {
      acc[entry.severity] += entry.count;
      return acc;
    },
    { critical: 0, warning: 0, info: 0 },
  );

  return {
    generatedAt: new Date().toISOString(),
    status: counts.critical > 0 ? "critical" : counts.warning > 0 ? "degraded" : "healthy",
    workers: {
      webhookRetry: webhookRetryHeartbeat,
      omsFlowReconciliation: reconciliationHeartbeat,
      omsOpsAlert: alertHeartbeat,
      ebayOrderPoll: ebayOrderPollHeartbeat,
    },
    counts,
    issues,
    channelWriteback,
    canonicalWriteback,
  };
}
