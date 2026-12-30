import { sql, type SQL } from "drizzle-orm";
import { logger } from "../../../platform/observability/logger";
import { wmsOmsOrderLinkSql } from "../infrastructure/oms-wms-order-link.sql";
import {
  currentChannelPackageEvidenceSql,
} from "../infrastructure/channel-fulfillment-package-coverage.sql";
import {
  DROPSHIP_LINE_FULFILLMENT_PROVIDER,
  DROPSHIP_ORDER_CHANNEL_PROVIDER,
  DROPSHIP_WRITEBACK_PROVIDER,
} from "../domain/channel-fulfillment-authority.policy";

const DEFAULT_WINDOW_DAYS = 30;
const MAX_WINDOW_DAYS = 365;
const DEFAULT_SAMPLE_LIMIT = 50;
const MAX_SAMPLE_LIMIT = 500;

export type ChannelWritebackState =
  | "retrying"
  | "dead"
  | "masked"
  | "partial_order"
  | "missing";

export interface ChannelWritebackException {
  shipment_id: number;
  wms_order_id: number;
  oms_order_id: number | string;
  order_number: string | null;
  provider: string;
  oms_status: string | null;
  shipped_at: string | Date | null;
  tracking_number: string | null;
  carrier: string | null;
  shopify_fulfillment_id: string | null;
  has_per_shipment_success: boolean;
  has_order_level_success: boolean;
  pending_retry: boolean;
  dead_retry: boolean;
  state: ChannelWritebackState;
}

export interface ChannelWritebackProviderSummary {
  provider: string;
  shipped: number;
  complete: number;
  missing: number;
  masked: number;
  partialOrders: number;
  retrying: number;
  dead: number;
}

export interface ChannelWritebackHealth {
  generatedAt: string;
  windowDays: number;
  shipped: number;
  complete: number;
  missing: number;
  masked: number;
  partialOrders: number;
  retrying: number;
  dead: number;
  byProvider: ChannelWritebackProviderSummary[];
  exceptions: ChannelWritebackException[];
}

export interface ChannelWritebackCandidateOptions {
  minAgeMinutes?: number;
  /** Null removes the historical lower bound for durable debt repair. */
  maxAgeDays?: number | null;
  limit?: number;
  excludeRetryStates?: boolean;
  /** Exclude already-owned pending retry work before the output cap. */
  excludePendingRetries?: boolean;
  /** Exclusive recent/historical boundary. */
  minAgeDays?: number;
  provider?: "shopify" | "ebay";
}

function rows(result: any): any[] {
  return Array.isArray(result?.rows) ? result.rows : [];
}

function positiveBound(value: unknown, fallback: number, max: number): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) return fallback;
  return Math.min(parsed, max);
}

function normalizedWindowDays(value: unknown): number {
  return positiveBound(value, DEFAULT_WINDOW_DAYS, MAX_WINDOW_DAYS);
}

function normalizedLimit(value: unknown): number {
  return positiveBound(value, DEFAULT_SAMPLE_LIMIT, MAX_SAMPLE_LIMIT);
}

/**
 * One row represents one physical WMS shipment. An order-level event is kept
 * only as diagnostic context; it never makes another shipment complete.
 */
function shippedChannelShipmentsCte(
  windowDays: number | null,
  minAgeMinutes: number,
  provider?: "shopify" | "ebay",
  minAgeDays?: number,
  page?: { afterId: number; throughId: number; pageSize: number },
) {
  const windowPredicate = windowDays === null
    ? sql``
    : sql`AND os.shipped_at > NOW() - make_interval(days => ${windowDays})`;
  const historicalPredicate = minAgeDays === undefined ? sql`` :
    sql`AND os.shipped_at <= NOW() - make_interval(days => ${normalizedWindowDays(minAgeDays)})`;
  const minAge = sql`${minAgeMinutes} * INTERVAL '1 minute'`;
  const providerPredicate = provider
    ? sql`AND c.provider = ${provider}`
    : sql`AND c.provider IN ('shopify', 'ebay')`;

  // Classify the scoped shipment/line identities once. In particular, the
  // legacy/replacement/allocation lineage must not be re-scanned from the
  // entire physical item ledger for each eligible line or success event.
  return sql`
    WITH ${page ? sql`shipment_page AS MATERIALIZED (
      SELECT id FROM wms.outbound_shipments WHERE id > ${page.afterId} AND id <= ${page.throughId} ORDER BY id LIMIT ${page.pageSize}
    ),` : sql``} scoped_shipments AS MATERIALIZED (
      SELECT os.id AS shipment_id, os.order_id AS wms_order_id, oo.id AS oms_order_id,
        wo.order_number, c.provider, oo.status AS oms_status, os.shipped_at,
        NULLIF(os.tracking_number, '') AS tracking_number,
        NULLIF(os.carrier, '') AS carrier,
        NULLIF(os.shopify_fulfillment_id, '') AS shopify_fulfillment_id
      FROM wms.outbound_shipments os
      ${page ? sql`JOIN shipment_page page_scope ON page_scope.id = os.id` : sql``}
      JOIN wms.orders wo ON wo.id = os.order_id
      JOIN oms.oms_orders oo ON ${wmsOmsOrderLinkSql(sql`oo.id`, {
        source: sql`wo.source`,
        omsFulfillmentOrderId: sql`wo.oms_fulfillment_order_id`,
        legacySourceTableId: sql`wo.source_table_id`,
      })}
      JOIN channels.channels c ON c.id = oo.channel_id
      WHERE os.status = 'shipped'
        AND os.shipped_at IS NOT NULL
        AND os.shipped_at < NOW() - ${minAge}
        ${windowPredicate}
        ${historicalPredicate}
        ${providerPredicate}
        AND EXISTS (
          SELECT 1 FROM wms.outbound_shipment_items osi
          JOIN wms.order_items oi ON oi.id = osi.order_item_id
          WHERE osi.shipment_id = os.id AND COALESCE(oi.requires_shipping, 1) <> 0
            AND COALESCE(osi.qty, 0) > 0
        )
    ),
    scoped_items AS MATERIALIZED (
      SELECT si.id, si.shipment_id, si.order_item_id, si.qty, si.shipment_item_purpose,
        s.oms_order_id, s.provider, oi.id AS actual_order_item_id,
        COALESCE(oi.status, 'pending') AS line_status,
        LOWER(NULLIF(BTRIM(ol.fulfillment_provider), '')) AS line_provider
      FROM scoped_shipments s
      JOIN wms.outbound_shipment_items si ON si.shipment_id = s.shipment_id
      LEFT JOIN wms.order_items oi ON oi.id = si.order_item_id
      LEFT JOIN oms.oms_order_lines ol ON ol.id = oi.oms_order_line_id
    ),
    eligible_items AS MATERIALIZED (
      SELECT * FROM scoped_items
      WHERE actual_order_item_id IS NOT NULL AND shipment_item_purpose = 'customer_fulfillment'
        AND qty > 0 AND line_status <> 'cancelled'
        AND COALESCE(line_provider, provider) = provider
    ),
    package_signatures AS (
      SELECT shipment_id, 'v2|' || string_agg(
        id::text || ':' || COALESCE(order_item_id::text, '0') || ':' || qty::int::text,
        ',' ORDER BY id
      ) AS signature
      FROM scoped_items
      WHERE line_status <> 'cancelled' AND qty > 0 AND COALESCE(line_provider, 'shopify') = 'shopify'
      GROUP BY shipment_id
    ),
    -- Preserve precedence exactly: legacy, then replacement, then allocation.
    -- Raw items (including retired ones) establish retired-package history.
    physical_lineage AS MATERIALIZED (
      SELECT physical_item.id AS physical_item_id, physical_item.physical_shipment_id,
        source_item.id AS source_item_id, source_item.shipment_id, source_item.oms_order_id,
        source_item.provider
      FROM wms.physical_shipment_items physical_item
      LEFT JOIN wms.package_allocation_entries allocation_entry
        ON allocation_entry.id = physical_item.package_allocation_entry_id
      LEFT JOIN wms.package_allocation_source_lines allocation_source
        ON allocation_source.id = allocation_entry.package_allocation_source_line_id
      JOIN scoped_items source_item ON source_item.id = COALESCE(physical_item.legacy_wms_shipment_item_id,
        physical_item.label_replacement_source_item_id, allocation_source.source_wms_shipment_item_id)
    ),
    retired_shipments AS MATERIALIZED (
      SELECT DISTINCT lineage.shipment_id
      FROM physical_lineage lineage
      WHERE NOT ${currentChannelPackageEvidenceSql({
        physicalShipmentId: sql`lineage.physical_shipment_id`, omsOrderId: sql`lineage.oms_order_id`,
      })}
    ),
    -- Count the same current physical item once even after duplicate pushes.
    covered_physical_items AS (
      SELECT lineage.source_item_id, physical_item.id, MAX(push_item.quantity_pushed)::int AS quantity
      FROM physical_lineage lineage
      JOIN eligible_items eligible ON eligible.id = lineage.source_item_id
      JOIN wms.effective_physical_shipment_items physical_item ON physical_item.id = lineage.physical_item_id
      JOIN oms.channel_fulfillment_push_items push_item ON push_item.physical_shipment_item_id = physical_item.id
      JOIN oms.channel_fulfillment_pushes push ON push.id = push_item.channel_fulfillment_push_id
      WHERE push.oms_order_id = lineage.oms_order_id AND push.channel_provider = lineage.provider
        AND push.push_status IN ('success', 'ignored')
        AND ${currentChannelPackageEvidenceSql({ physicalShipmentId: sql`push.physical_shipment_id`, omsOrderId: sql`lineage.oms_order_id` })}
        AND push_item.quantity_pushed = physical_item.quantity_shipped
      GROUP BY lineage.source_item_id, physical_item.id
    ),
    covered_quantities AS (
      SELECT source_item_id, SUM(quantity)::int AS quantity
      FROM covered_physical_items GROUP BY source_item_id
    ),
    eligible_coverage AS (
      SELECT eligible.shipment_id, BOOL_AND(
        COALESCE(covered.quantity, 0) = eligible.qty OR EXISTS (
          SELECT 1
          FROM oms.channel_fulfillment_receipt_items receipt_item
          JOIN oms.channel_fulfillment_receipts receipt ON receipt.id = receipt_item.receipt_id
          WHERE receipt_item.legacy_wms_shipment_item_id = eligible.id
            AND receipt.oms_order_id = eligible.oms_order_id
            AND receipt.source_provider = eligible.provider
            AND receipt.processing_status IN ('processed', 'ignored')
            AND ${currentChannelPackageEvidenceSql({
              physicalShipmentId: sql`receipt.physical_shipment_id`, omsOrderId: sql`eligible.oms_order_id`,
            })}
            AND (receipt.physical_shipment_id IS NOT NULL OR retired.shipment_id IS NULL)
            AND LOWER(COALESCE(receipt.raw_payload->>'status', '')) NOT IN ('cancelled', 'canceled', 'failure', 'error')
            AND receipt_item.quantity = eligible.qty
        )
      ) AS complete
      FROM eligible_items eligible
      LEFT JOIN covered_quantities covered ON covered.source_item_id = eligible.id
      LEFT JOIN retired_shipments retired ON retired.shipment_id = eligible.shipment_id
      GROUP BY eligible.shipment_id
    ),
    -- The label-replacement gate uses its direct source pointer, not the
    -- coalesced legacy lineage. A historical tracking event cannot settle it.
    blocked_replacements AS (
      SELECT DISTINCT source_item.shipment_id
      FROM wms.effective_physical_shipment_items replacement_item
      JOIN wms.ebay_label_replacement_work replacement
        ON replacement.physical_shipment_id = replacement_item.physical_shipment_id
        AND replacement.state = 'applied'
      JOIN scoped_items source_item ON source_item.id = replacement_item.label_replacement_source_item_id
      WHERE source_item.provider = 'ebay'
        AND NOT EXISTS (
          SELECT 1 FROM oms.channel_fulfillment_push_items current_push_item
          JOIN oms.channel_fulfillment_pushes current_push ON current_push.id = current_push_item.channel_fulfillment_push_id
          WHERE current_push_item.physical_shipment_item_id = replacement_item.id
            AND current_push.oms_order_id = source_item.oms_order_id AND current_push.channel_provider = 'ebay'
            AND current_push.push_status = 'success'
            AND current_push_item.quantity_pushed = replacement_item.quantity_shipped
        )
    ),
    -- Constant predicates match the deployed partial indexes. Avoid a dynamic
    -- topic CASE inside correlated retry probes over the historical ledger.
    retry_states AS MATERIALIZED (
      SELECT q.payload->>'shipmentId' AS shipment_key,
        CASE q.topic WHEN 'shopify_fulfillment_push' THEN 'shopify' ELSE 'ebay' END AS provider,
        BOOL_OR(q.status = 'pending') AS pending_retry,
        BOOL_OR(q.status = 'dead') AS dead_retry
      FROM oms.webhook_retry_queue q
      WHERE q.provider = 'internal'
        AND q.topic IN ('shopify_fulfillment_push', 'delayed_tracking_push')
        AND q.status IN ('pending', 'dead')
        AND q.payload->>'shipmentId' IS NOT NULL
      GROUP BY 1, 2
    ),
    scoped_events AS MATERIALIZED (
      SELECT e.order_id, e.event_type, e.details
      FROM (SELECT DISTINCT oms_order_id FROM scoped_shipments) target
      JOIN oms.oms_order_events e ON e.order_id = target.oms_order_id
      WHERE e.event_type IN ('tracking_pushed', 'shopify_fulfillment_pushed', 'shopify_fulfillment_reconciled')
    ),
    successful_orders AS (
      SELECT DISTINCT order_id FROM scoped_events
    ),
    shopify_success AS MATERIALIZED (
      SELECT DISTINCT order_id, details->>'wmsShipmentId' AS shipment_key,
        details->>'packageSignature' AS package_signature
      FROM scoped_events
      WHERE event_type IN ('shopify_fulfillment_pushed', 'shopify_fulfillment_reconciled')
        AND details->>'coverageVersion' = '2' AND details->>'writebackComplete' = 'true'
    ),
    ebay_success AS MATERIALIZED (
      SELECT DISTINCT order_id, details->>'wmsShipmentId' AS shipment_key
      FROM scoped_events WHERE event_type = 'tracking_pushed'
    ),
    shipped_channel_shipments AS MATERIALIZED (
      SELECT s.*,
        ((shopify.order_id IS NOT NULL AND retired.shipment_id IS NULL) OR ebay.order_id IS NOT NULL
          OR COALESCE(coverage.complete, false))
          AND blocked.shipment_id IS NULL AS has_per_shipment_success,
        success_order.order_id IS NOT NULL AS has_order_level_success,
        COALESCE(retry.pending_retry, false) AS pending_retry,
        COALESCE(retry.dead_retry, false) AS dead_retry
      FROM scoped_shipments s
      LEFT JOIN package_signatures signature ON signature.shipment_id = s.shipment_id
      LEFT JOIN retired_shipments retired ON retired.shipment_id = s.shipment_id
      LEFT JOIN shopify_success shopify ON shopify.order_id = s.oms_order_id AND shopify.shipment_key = s.shipment_id::text
        AND shopify.package_signature = COALESCE(signature.signature, 'v2|') AND s.provider = 'shopify'
      LEFT JOIN ebay_success ebay ON ebay.order_id = s.oms_order_id AND ebay.shipment_key = s.shipment_id::text AND s.provider = 'ebay'
      LEFT JOIN successful_orders success_order ON success_order.order_id = s.oms_order_id
      LEFT JOIN retry_states retry ON retry.shipment_key = s.shipment_id::text AND retry.provider = s.provider
      LEFT JOIN eligible_coverage coverage ON coverage.shipment_id = s.shipment_id
      LEFT JOIN blocked_replacements blocked ON blocked.shipment_id = s.shipment_id
    )
  `;
}

function missingPredicate() {
  return sql`has_per_shipment_success = false`;
}

function countValue(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

async function readChannelWritebackHealth(
  db: any,
  options: { windowDays?: number; sampleLimit?: number; provider?: "shopify" | "ebay" } = {},
  projection: "global" | "global_with_shopify_sample" | "shopify_only" = "global",
): Promise<{ health: ChannelWritebackHealth; shopifyExceptions: ChannelWritebackException[] }> {
  const includeShopifySample = projection === "global_with_shopify_sample";
  const shopifyOnly = projection === "shopify_only";
  const windowDays = normalizedWindowDays(options.windowDays);
  const sampleLimit = normalizedLimit(options.sampleLimit);
  const cte = shippedChannelShipmentsCte(windowDays, 10, options.provider);

  const result = await db.execute(sql`
      ${cte}, summary AS (
      SELECT
        provider,
        COUNT(*)::int AS shipped,
        COUNT(*) FILTER (WHERE has_per_shipment_success)::int AS complete,
        COUNT(*) FILTER (WHERE ${missingPredicate()})::int AS missing,
        COUNT(*) FILTER (WHERE ${missingPredicate()} AND has_order_level_success)::int AS masked,
        COUNT(DISTINCT oms_order_id) FILTER (
          WHERE ${missingPredicate()} AND oms_status = 'partially_shipped'
        )::int AS partial_orders,
        COUNT(*) FILTER (WHERE ${missingPredicate()} AND pending_retry)::int AS retrying,
        COUNT(*) FILTER (WHERE ${missingPredicate()} AND dead_retry)::int AS dead
      FROM shipped_channel_shipments
      ${shopifyOnly ? sql`WHERE provider = 'shopify'` : sql``}
      GROUP BY provider
      ORDER BY provider
      ), missing_projection AS NOT MATERIALIZED (
      SELECT
        shipment_id,
        wms_order_id,
        oms_order_id::text AS oms_order_id,
        order_number,
        provider,
        oms_status,
        shipped_at,
        tracking_number,
        carrier,
        shopify_fulfillment_id,
        has_per_shipment_success,
        has_order_level_success,
        pending_retry,
        dead_retry,
        CASE
          WHEN dead_retry THEN 'dead'
          WHEN pending_retry THEN 'retrying'
          WHEN has_order_level_success THEN 'masked'
          WHEN oms_status = 'partially_shipped' THEN 'partial_order'
          ELSE 'missing'
        END AS state
      FROM shipped_channel_shipments
      WHERE ${missingPredicate()}
      ${shopifyOnly ? sql`AND provider = 'shopify'` : sql``}
      ), sample AS (
        SELECT * FROM missing_projection ORDER BY shipped_at ASC, shipment_id ASC LIMIT ${sampleLimit}
      )
      ${includeShopifySample ? sql`, shopify_sample AS (
        SELECT * FROM missing_projection WHERE provider = 'shopify' ORDER BY shipped_at ASC, shipment_id ASC LIMIT 10
      )` : sql``}
      SELECT COALESCE((SELECT jsonb_agg(summary ORDER BY provider) FROM summary), '[]'::jsonb) AS summary,
             COALESCE((SELECT jsonb_agg(sample ORDER BY shipped_at, shipment_id) FROM sample), '[]'::jsonb) AS exceptions
             ${includeShopifySample ? sql`, COALESCE((SELECT jsonb_agg(shopify_sample ORDER BY shipped_at, shipment_id) FROM shopify_sample), '[]'::jsonb) AS shopify_exceptions` : sql``}
    `);

  const payload = rows(result)[0];
  if (!payload || !Array.isArray(payload.summary) || !Array.isArray(payload.exceptions)
      || (includeShopifySample && !Array.isArray(payload.shopify_exceptions))) {
    throw new Error("Channel writeback health returned incomplete evidence");
  }
  const byProvider = (payload.summary as any[])
    .filter((row) => row.provider != null && String(row.provider).trim().length > 0)
    .map((row) => ({
      provider: String(row.provider),
      shipped: countValue(row.shipped),
      complete: countValue(row.complete),
      missing: countValue(row.missing),
      masked: countValue(row.masked),
      partialOrders: countValue(row.partial_orders),
      retrying: countValue(row.retrying),
      dead: countValue(row.dead),
    }));

  const parseExceptions = (entries: any[]): ChannelWritebackException[] => entries.filter((row) => {
    const shipmentId = Number(row.shipment_id);
    return Number.isInteger(shipmentId) && shipmentId > 0;
  }).map(row => {
    // JSON aggregation returns a string rather than the pg timestamp parser's
    // Date. Preserve the old UTC interpretation of a naive WMS timestamp.
    const raw = row.shipped_at;
    const date = typeof raw === "string"
      ? new Date(/(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw) ? raw : raw + "Z")
      : raw;
    if (date instanceof Date && !Number.isFinite(date.getTime())) throw new Error("Invalid writeback shipment timestamp");
    return { ...row, shipped_at: date };
  }) as ChannelWritebackException[];

  const exceptions = parseExceptions(payload.exceptions);
  const shopifyExceptions = includeShopifySample ? parseExceptions(payload.shopify_exceptions) : [];
  if (includeShopifySample && (shopifyExceptions.some(row => row.provider !== "shopify") ||
    shopifyExceptions.length !== Math.min(10, byProvider.find(row => row.provider === "shopify")?.missing ?? 0))) {
    throw new Error("Channel writeback health returned incomplete Shopify sample");
  }
  if (shopifyOnly && (
    payload.summary.length > 1 || byProvider.length !== payload.summary.length ||
    byProvider.some(row => row.provider !== "shopify") ||
    (payload.summary as any[]).some(row => row.missing == null || !Number.isSafeInteger(Number(row.missing)) || Number(row.missing) < 0) ||
    exceptions.some(row => row.provider !== "shopify") ||
    exceptions.length !== Math.min(sampleLimit, byProvider[0]?.missing ?? 0)
  )) {
    throw new Error("Channel writeback health returned incomplete Shopify projection");
  }
  return { shopifyExceptions, health: {
    generatedAt: new Date().toISOString(),
    windowDays,
    shipped: byProvider.reduce((sum, row) => sum + row.shipped, 0),
    complete: byProvider.reduce((sum, row) => sum + row.complete, 0),
    missing: byProvider.reduce((sum, row) => sum + row.missing, 0),
    masked: byProvider.reduce((sum, row) => sum + row.masked, 0),
    partialOrders: byProvider.reduce((sum, row) => sum + row.partialOrders, 0),
    retrying: byProvider.reduce((sum, row) => sum + row.retrying, 0),
    dead: byProvider.reduce((sum, row) => sum + row.dead, 0),
    byProvider,
    exceptions,
  } };
}

export async function getChannelWritebackHealth(
  db: any,
  options: Parameters<typeof readChannelWritebackHealth>[1] = {},
): Promise<ChannelWritebackHealth> {
  return (await readChannelWritebackHealth(db, options)).health;
}

/** Database-side cancellation, not an HTTP timeout. In an existing read-only
 * transaction the nested savepoint prevents a cancelled observer poisoning it.
 * Emit only bounded scope, outcome and latency, no SQL or provider payload.
 */
async function withWritebackDeadline<T>(
  db: any, timeout: "5s" | "15s", operation: "health" | "candidates" | "canonical_health",
  scope: "shopify" | "ebay" | "all", historical: boolean,
  read: (tx: any) => Promise<T>, alreadyReadOnly = false,
  context?: { caller: "ops_health_shared" | "flow_reconciliation" | "standalone_health"; window_days: number; sample_limit: number; shopify_sample_limit?: number; projection_scope?: "shopify" },
): Promise<T> {
  const started = performance.now();
  // These are distinct wall clocks, not PostgreSQL execution/wait statistics.
  // Transaction-ready includes connection acquisition and BEGIN; observer-read
  // includes the evidence SQL and decoding/validation, not just server CPU.
  let transactionReadyMs: number | null = null;
  let observerReadMs: number | null = null;
  const timing = () => ({
    elapsed_ms: Math.round(performance.now() - started),
    transaction_ready_ms: transactionReadyMs,
    observer_read_ms: observerReadMs,
  });
  try {
    const result = await db.transaction(async (tx: any) => {
      transactionReadyMs = Math.round(performance.now() - started);
      if (!alreadyReadOnly) await tx.execute(sql`SET TRANSACTION READ ONLY`);
      await tx.execute(timeout === "5s" ? sql`SET LOCAL statement_timeout = '5s'` : sql`SET LOCAL statement_timeout = '15s'`);
      const readStarted = performance.now();
      try {
        return await read(tx);
      } finally {
        observerReadMs = Math.round(performance.now() - readStarted);
      }
    });
    logger.info("oms.channel_writeback_query", { operation, scope, historical, ...context, outcome: "completed", ...timing() });
    return result;
  } catch (error) {
    const code = (error as { code?: unknown; cause?: { code?: unknown } } | null)?.code ??
      (error as { cause?: { code?: unknown } } | null)?.cause?.code;
    logger.warn("oms.channel_writeback_query", { operation, scope, historical, ...context, outcome: "unavailable",
      error_code: code === "57014" ? "statement_timeout" : "read_failed", ...timing() });
    throw error;
  }
}

export async function getBoundedChannelWritebackHealth(
  db: any,
  options: Parameters<typeof getChannelWritebackHealth>[1] & { caller?: "flow_reconciliation" } = {},
  alreadyReadOnly = false,
): Promise<ChannelWritebackHealth> {
  return withWritebackDeadline(db, "5s", "health", options.provider ?? "all", false,
    tx => getChannelWritebackHealth(tx, options), alreadyReadOnly,
    { caller: options.caller ?? "standalone_health", window_days: normalizedWindowDays(options.windowDays), sample_limit: normalizedLimit(options.sampleLimit) });
}

/** Ops Health needs two independently limited views of the same 14-day
 * classification. Keep the global oldest 50 and Shopify oldest 10; filtering
 * the global sample could hide Shopify behind older eBay exceptions. */
export async function getBoundedOpsChannelWritebackHealth(db: any): Promise<{
  health: ChannelWritebackHealth;
  shopifyFlow: { count: number; sample: ChannelWritebackException[] };
}> {
  const view = await withWritebackDeadline(db, "5s", "health", "all", false,
    tx => readChannelWritebackHealth(tx, { windowDays: 14, sampleLimit: 50 }, "global_with_shopify_sample"), false,
    { caller: "ops_health_shared", window_days: 14, sample_limit: 50, shopify_sample_limit: 10 });
  return { health: view.health, shopifyFlow: {
    count: view.health.byProvider.find(row => row.provider === "shopify")?.missing ?? 0,
    sample: view.shopifyExceptions,
  } };
}

/** Standalone flow observes only Shopify. Use the same bounded all-provider
 * classification shape as Ops Health, then project Shopify in the final
 * summary/sample (after the materialized classification). On our synthetic
 * production-shaped fixture, narrowing the initial provider predicate led
 * PostgreSQL to underestimate the Shopify-heavy cohort and repeat thousands
 * of index probes.
 * This returns no eBay or global sample, creates no second read, and leaves
 * the existing separately bounded canonical/repair observers independent. */
export async function getBoundedShopifyFlowWritebackHealth(db: any): Promise<{
  count: number; sample: ChannelWritebackException[];
}> {
  const { health } = await withWritebackDeadline(db, "5s", "health", "all", false,
    tx => readChannelWritebackHealth(tx, { windowDays: 14, sampleLimit: 10 }, "shopify_only"), false,
    { caller: "flow_reconciliation", window_days: 14, sample_limit: 10, projection_scope: "shopify" });
  return { count: health.byProvider[0]?.missing ?? 0, sample: health.exceptions };
}

/** Exact canonical package/order/channel scopes omitted by the legacy
 * shipped-header observer. A combined parcel may contain several orders, so
 * these are scopes, not a second count of physical parcels. Read-only; existing
 * canonical command workers own retries. Never hand these IDs to legacy repair.
 */
export interface CanonicalWritebackException {
  physical_shipment_id: string;
  oms_order_id: string;
  provider: string;
  observed_at: string;
  expected_items: number;
  unconfirmed_items: number;
  state: "retrying" | "dead" | "review" | "missing";
}
export interface CanonicalWritebackHealth {
  windowDays: number;
  scope: "directly_identified_canonical_only";
  unresolvedIdentityItems: number | null;
  scopes: number;
  complete: number;
  unconfirmed: number;
  retrying: number;
  dead: number;
  review: number;
  missing: number;
  exceptions: CanonicalWritebackException[];
}

async function getCanonicalWritebackHealth(
  db: any,
  options: { windowDays?: number; sampleLimit?: number; provider?: "shopify" | "ebay" },
): Promise<CanonicalWritebackHealth> {
  const windowDays = normalizedWindowDays(options.windowDays);
  const sampleLimit = normalizedLimit(options.sampleLimit);
  const providerPredicate = options.provider
    ? sql`AND channel.provider = ${options.provider}`
    : sql`AND channel.provider IN ('shopify', 'ebay')`;
  const result = await db.execute(sql`
    WITH observed_items AS MATERIALIZED (
      SELECT item.id AS item_id, item.physical_shipment_id, oo.id AS oms_order_id,
        ol.id AS oms_order_line_id, channel.provider, item.quantity_shipped,
        oi.id AS order_item_id, channel.id AS channel_id, ol.fulfillment_provider,
        legacy.status AS legacy_status, legacy.shipped_at, legacy_item.order_item_id AS legacy_order_item_id, legacy_item.qty AS legacy_qty,
        COALESCE(package.ship_date, package.created_at) AS observed_at
      FROM wms.effective_physical_shipment_items item
      JOIN wms.physical_shipments package ON package.id = item.physical_shipment_id
      LEFT JOIN wms.order_items oi ON oi.id = item.wms_order_item_id
      LEFT JOIN oms.oms_order_lines ol ON ol.id = oi.oms_order_line_id
      LEFT JOIN oms.oms_orders oo ON oo.id = ol.order_id
      LEFT JOIN channels.channels channel ON channel.id = oo.channel_id
      LEFT JOIN wms.package_allocation_entries entry ON entry.id = item.package_allocation_entry_id
      LEFT JOIN wms.package_allocation_source_lines source ON source.id = entry.package_allocation_source_line_id
      LEFT JOIN wms.outbound_shipment_items legacy_item ON legacy_item.id =
        COALESCE(item.legacy_wms_shipment_item_id, item.label_replacement_source_item_id, source.source_wms_shipment_item_id)
      LEFT JOIN wms.outbound_shipments legacy ON legacy.id = legacy_item.shipment_id
      WHERE package.status = 'shipped'
        AND COALESCE(package.ship_date, package.created_at) > NOW() - make_interval(days => ${windowDays})
        AND COALESCE(package.ship_date, package.created_at) < NOW() - interval '10 minutes'
        AND item.shipment_item_purpose = 'customer_fulfillment'
        AND item.quantity_shipped > 0 AND COALESCE(oi.requires_shipping, 1) <> 0
        AND COALESCE(oi.status, 'pending') <> 'cancelled'
        AND ${currentChannelPackageEvidenceSql({
          physicalShipmentId: sql`item.physical_shipment_id`, omsOrderId: sql`oo.id`,
        })}
    ),
    canonical_only_items AS MATERIALIZED (
      SELECT item_id, physical_shipment_id, oms_order_id, oms_order_line_id, provider, quantity_shipped, observed_at
      FROM observed_items channel
      WHERE order_item_id IS NOT NULL AND oms_order_line_id IS NOT NULL AND oms_order_id IS NOT NULL AND channel_id IS NOT NULL
        AND COALESCE(LOWER(NULLIF(BTRIM(fulfillment_provider), '')), provider) = provider
        ${providerPredicate}
        AND NOT COALESCE(legacy_status = 'shipped'
          AND shipped_at > NOW() - make_interval(days => ${windowDays})
          AND shipped_at < NOW() - interval '10 minutes'
          AND legacy_order_item_id = order_item_id AND legacy_qty > 0, false)
    ),
    unresolved AS (
      SELECT COUNT(*)::int AS items FROM observed_items
      WHERE order_item_id IS NULL OR oms_order_line_id IS NULL OR oms_order_id IS NULL OR channel_id IS NULL
    ),
    command_evidence AS MATERIALIZED (
      SELECT target.item_id,
        BOOL_OR(push.push_status IN ('success', 'ignored')) AS complete,
        BOOL_OR(push.push_status IN ('pending', 'retry', 'processing')) AS retrying,
        BOOL_OR(push.push_status = 'dead') AS dead,
        BOOL_OR(push.push_status = 'review') AS review
      FROM canonical_only_items target
      JOIN oms.channel_fulfillment_push_items pushed ON pushed.physical_shipment_item_id = target.item_id
        AND pushed.oms_order_line_id = target.oms_order_line_id
        AND pushed.quantity_pushed = target.quantity_shipped
      JOIN oms.channel_fulfillment_pushes push ON push.id = pushed.channel_fulfillment_push_id
        AND push.physical_shipment_id = target.physical_shipment_id
        AND push.oms_order_id = target.oms_order_id AND push.channel_provider = target.provider
      GROUP BY target.item_id
    ),
    receipt_evidence AS MATERIALIZED (
      SELECT DISTINCT target.item_id
      FROM canonical_only_items target
      JOIN oms.channel_fulfillment_receipt_items received ON received.physical_shipment_item_id = target.item_id
        AND received.oms_order_line_id = target.oms_order_line_id AND received.quantity = target.quantity_shipped
      JOIN oms.channel_fulfillment_receipts receipt ON receipt.id = received.receipt_id
        AND receipt.physical_shipment_id = target.physical_shipment_id
        AND receipt.oms_order_id = target.oms_order_id AND receipt.source_provider = target.provider
      WHERE receipt.processing_status IN ('processed', 'ignored')
        AND LOWER(COALESCE(receipt.raw_payload->>'status', '')) NOT IN ('cancelled', 'canceled', 'failure', 'error')
    ),
    item_evidence AS (
      SELECT target.*,
        COALESCE(command.complete, false) OR receipt.item_id IS NOT NULL AS complete,
        COALESCE(command.retrying, false) AS retrying, COALESCE(command.dead, false) AS dead,
        COALESCE(command.review, false) AS review
      FROM canonical_only_items target
      LEFT JOIN command_evidence command USING (item_id)
      LEFT JOIN receipt_evidence receipt USING (item_id)
    ),
    canonical_scopes AS MATERIALIZED (
      SELECT physical_shipment_id::text, oms_order_id::text, provider, MAX(observed_at) AS observed_at,
        COUNT(*)::int AS expected_items, COUNT(*) FILTER (WHERE NOT complete)::int AS unconfirmed_items,
        CASE WHEN BOOL_AND(complete) THEN 'complete'
          WHEN BOOL_OR(NOT complete AND NOT (retrying OR dead OR review)) THEN 'missing'
          WHEN BOOL_OR(NOT complete AND dead) THEN 'dead'
          WHEN BOOL_OR(NOT complete AND review) THEN 'review'
          ELSE 'retrying' END AS state
      FROM item_evidence GROUP BY physical_shipment_id, oms_order_id, provider
    ),
    canonical_summary AS (
      SELECT COUNT(*)::int AS scopes, COUNT(*) FILTER(WHERE state = 'complete')::int AS complete,
        COUNT(*) FILTER(WHERE state <> 'complete')::int AS unconfirmed,
        COUNT(*) FILTER(WHERE state = 'retrying')::int AS retrying,
        COUNT(*) FILTER(WHERE state = 'dead')::int AS dead,
        COUNT(*) FILTER(WHERE state = 'review')::int AS review,
        COUNT(*) FILTER(WHERE state = 'missing')::int AS missing
      FROM canonical_scopes
    ),
    canonical_sample AS (
      SELECT physical_shipment_id, oms_order_id, provider, observed_at, expected_items, unconfirmed_items, state
      FROM (
        SELECT *, ROW_NUMBER() OVER (PARTITION BY state = 'retrying' ORDER BY observed_at, physical_shipment_id, oms_order_id, provider) AS sample_rank
        FROM canonical_scopes WHERE state <> 'complete'
      ) ranked WHERE sample_rank <= ${sampleLimit}
    )
    SELECT to_jsonb(canonical_summary) AS canonical_summary,
      ${options.provider ? sql`NULL::int` : sql`(SELECT items FROM unresolved)`} AS unresolved_identity_items,
      COALESCE((SELECT jsonb_agg(canonical_sample ORDER BY observed_at, physical_shipment_id, oms_order_id, provider)
        FROM canonical_sample), '[]'::jsonb) AS canonical_exceptions
    FROM canonical_summary
  `);
  const payload = rows(result)[0];
  if (!payload?.canonical_summary || !Array.isArray(payload.canonical_exceptions) ||
      (!options.provider && (payload.unresolved_identity_items == null || !Number.isSafeInteger(Number(payload.unresolved_identity_items))))) {
    throw new Error("Canonical package writeback health returned incomplete evidence");
  }
  const summary = payload.canonical_summary;
  return {windowDays, scope: "directly_identified_canonical_only",
    unresolvedIdentityItems: options.provider ? null : countValue(payload.unresolved_identity_items),
    scopes: countValue(summary.scopes), complete: countValue(summary.complete),
    unconfirmed: countValue(summary.unconfirmed), retrying: countValue(summary.retrying),
    dead: countValue(summary.dead), review: countValue(summary.review), missing: countValue(summary.missing),
    exceptions: payload.canonical_exceptions as CanonicalWritebackException[]};
}

export async function getBoundedCanonicalWritebackHealth(
  db: any,
  options: Parameters<typeof getCanonicalWritebackHealth>[1] = {},
  alreadyReadOnly = false,
): Promise<CanonicalWritebackHealth> {
  return withWritebackDeadline(db, "5s", "canonical_health", options.provider ?? "all", false,
    tx => getCanonicalWritebackHealth(tx, options), alreadyReadOnly);
}

const writebackCandidateProjection = sql`
    SELECT
      shipment_id,
      wms_order_id,
      oms_order_id,
      order_number,
      provider,
      oms_status,
      shipped_at,
      tracking_number,
      carrier,
      shopify_fulfillment_id,
      has_per_shipment_success,
      has_order_level_success,
      pending_retry,
      dead_retry,
      CASE
        WHEN dead_retry THEN 'dead'
        WHEN pending_retry THEN 'retrying'
        WHEN has_order_level_success THEN 'masked'
        WHEN oms_status = 'partially_shipped' THEN 'partial_order'
        ELSE 'missing'
      END AS state
`;

export interface HistoricalWritebackPage {
  candidates: ChannelWritebackException[];
  afterId: number;
  throughId: number;
  nextId: number;
  nextThroughId: number;
  scanned: number;
  wrapped: boolean;
}

const HISTORICAL_PAGE_SIZE = 1000;

/** Durable scan progress is independent per provider. The immutable shipment PK,
 * rather than mutable shipped_at, bounds the *raw* page before expensive joins.
 * A full traversal wraps; old failures and newly historical rows are revisited.
 * The page cursor may advance only after the returned candidates were attempted.
 */
export async function findBoundedHistoricalWritebackPage(
  db: any,
  options: { provider: "shopify" | "ebay"; afterId: number; throughId?: number; minAgeDays: number; limit: number },
): Promise<HistoricalWritebackPage> {
  if (!Number.isSafeInteger(options.afterId) || options.afterId < 0) throw new Error("Invalid historical writeback cursor");
  const limit = normalizedLimit(options.limit);
  return withWritebackDeadline(db, "15s", "candidates", options.provider, true, async tx => {
    // Freeze a cycle ceiling so continual new shipments cannot prevent wrap.
    const priorThroughId = options.throughId ?? 0;
    const throughId = priorThroughId || Number(rows(await tx.execute(sql`
      SELECT COALESCE(MAX(id), 0)::int AS through_id FROM wms.outbound_shipments
    `))[0]?.through_id ?? 0);
    if (!Number.isSafeInteger(throughId) || throughId < options.afterId) throw new Error("Invalid historical writeback cycle ceiling");
    const cte = shippedChannelShipmentsCte(null, 60, options.provider, options.minAgeDays, { afterId: options.afterId, throughId, pageSize: HISTORICAL_PAGE_SIZE });
    const payload = rows(await tx.execute(sql`
      ${cte},
      page_candidates AS (
        ${writebackCandidateProjection}
        FROM shipped_channel_shipments
        WHERE ${missingPredicate()} AND pending_retry = false
        ORDER BY shipment_id LIMIT ${limit + 1}
      )
      SELECT (SELECT COUNT(*)::int FROM shipment_page) AS scanned,
        (SELECT MAX(id)::int FROM shipment_page) AS last_id,
        COALESCE((SELECT jsonb_agg(page_candidates ORDER BY shipment_id) FROM page_candidates), '[]'::jsonb) AS candidates
    `))[0];
    if (!payload || !Array.isArray(payload.candidates) || !Number.isSafeInteger(Number(payload.scanned))) {
      throw new Error("Historical writeback page returned incomplete evidence");
    }
    const scanned = Number(payload.scanned);
    const candidates = payload.candidates.slice(0, limit) as ChannelWritebackException[];
    // If the repair cap cuts the page short, don't advance beyond the last
    // returned missing candidate; its unattempted siblings remain in range.
    const truncated = payload.candidates.length > limit;
    const wrapped = !truncated && (scanned < HISTORICAL_PAGE_SIZE || Number(payload.last_id) === throughId);
    const nextId = truncated ? candidates[candidates.length - 1].shipment_id : wrapped ? 0 : Number(payload.last_id);
    if (!Number.isSafeInteger(nextId) || nextId < 0 || (!wrapped && nextId <= options.afterId)) throw new Error("Historical writeback page did not advance");
    return { candidates, afterId: options.afterId, throughId: priorThroughId, nextId, nextThroughId: wrapped ? 0 : throughId, scanned, wrapped };
  });
}

/** Sweeper advisory lock serializes writers; compare-and-set also rejects stale
 * completion if invocation bypassed its scheduler's lock. */
export async function getHistoricalWritebackCursor(db: any, provider: "shopify" | "ebay"): Promise<{ afterId:number; throughId:number }> {
  const row = rows(await db.execute(sql`SELECT after_shipment_id, through_shipment_id FROM oms.channel_writeback_scan_checkpoint WHERE provider = ${provider}`))[0];
  const afterId = Number(row?.after_shipment_id ?? 0);
  const throughId = Number(row?.through_shipment_id ?? 0);
  if (!Number.isSafeInteger(afterId) || afterId < 0 || !Number.isSafeInteger(throughId) || throughId < afterId) throw new Error("Invalid historical writeback checkpoint");
  return { afterId, throughId };
}

export async function advanceHistoricalWritebackCursor(db: any, provider: "shopify" | "ebay", page: HistoricalWritebackPage): Promise<void> {
  const updated = page.afterId === 0 ? rows(await db.execute(sql`
    INSERT INTO oms.channel_writeback_scan_checkpoint(provider, after_shipment_id, through_shipment_id)
      VALUES (${provider}, ${page.nextId}, ${page.nextThroughId})
    ON CONFLICT (provider) DO UPDATE
      SET after_shipment_id = EXCLUDED.after_shipment_id, through_shipment_id = EXCLUDED.through_shipment_id, updated_at = NOW()
      WHERE oms.channel_writeback_scan_checkpoint.after_shipment_id = ${page.afterId}
        AND oms.channel_writeback_scan_checkpoint.through_shipment_id = ${page.throughId}
    RETURNING provider
  `)) : [];
  // Noninitial advance must update existing row, not insert an orphan checkpoint.
  if (page.afterId !== 0) {
    const existing = rows(await db.execute(sql`
      UPDATE oms.channel_writeback_scan_checkpoint
      SET after_shipment_id = ${page.nextId}, through_shipment_id = ${page.nextThroughId}, updated_at = NOW()
      WHERE provider = ${provider} AND after_shipment_id = ${page.afterId} AND through_shipment_id = ${page.throughId}
      RETURNING provider
    `));
    if (existing.length !== 1) throw new Error("Historical writeback checkpoint changed before completion");
  } else if (updated.length !== 1) throw new Error("Historical writeback checkpoint changed before completion");
  logger.info("oms.channel_writeback_history_progress", {
    provider, scanned: page.scanned, attempted: page.candidates.length,
    after_id: page.afterId, next_id: page.nextId, through_id: page.nextThroughId, wrapped: page.wrapped,
  });
}

export async function findChannelWritebackCandidates(
  db: any,
  options: ChannelWritebackCandidateOptions = {},
): Promise<ChannelWritebackException[]> {
  const minAgeMinutes = positiveBound(options.minAgeMinutes, 60, 7 * 24 * 60);
  const maxAgeDays = options.maxAgeDays === null
    ? null
    : normalizedWindowDays(options.maxAgeDays);
  const limit = normalizedLimit(options.limit);
  const cte = shippedChannelShipmentsCte(maxAgeDays, minAgeMinutes, options.provider, options.minAgeDays);
  const retryStatePredicate = options.excludeRetryStates
    ? sql` AND pending_retry = false AND dead_retry = false`
    : options.excludePendingRetries ? sql` AND pending_retry = false` : sql``;

  const result = await db.execute(sql`
    ${cte}
    ${writebackCandidateProjection}
    FROM shipped_channel_shipments
    WHERE ${missingPredicate()}${retryStatePredicate}
    ORDER BY shipped_at ASC, shipment_id ASC
    LIMIT ${limit}
  `);

  return rows(result) as ChannelWritebackException[];
}

/** Read candidates under a database-side deadline as well. Failure rejects;
 * the scheduler must not treat a timed-out historical scan as convergence. */
export async function findBoundedChannelWritebackCandidates(
  db: any,
  options: ChannelWritebackCandidateOptions = {},
): Promise<ChannelWritebackException[]> {
  return withWritebackDeadline(db, "15s", "candidates", options.provider ?? "all", options.maxAgeDays === null,
    tx => findChannelWritebackCandidates(tx, options));
}

export interface DropshipWritebackCandidate {
  shipment_id: number;
  wms_order_id: number;
  oms_order_id: number;
  order_number: string | null;
  shipped_at: string | Date | null;
}

export interface DropshipWritebackCandidateOptions {
  minAgeMinutes?: number;
  maxAgeDays?: number;
  limit?: number;
}

/** One WMS package and its orders. Aliases: os, wo, oo, c. */
const PACKAGE_ORDER_JOINS = sql`
  FROM wms.outbound_shipments os
  JOIN wms.orders wo ON wo.id = os.order_id
  JOIN oms.oms_orders oo ON ${wmsOmsOrderLinkSql(sql`oo.id`, {
    source: sql`wo.source`,
    omsFulfillmentOrderId: sql`wo.oms_fulfillment_order_id`,
    legacySourceTableId: sql`wo.source_table_id`,
  })}
  JOIN channels.channels c ON c.id = oo.channel_id
`;

/**
 * A shipped dropship package, using the PACKAGE_ORDER_JOINS aliases: an order
 * on the internal Dropship OMS channel ('manual') with a live 'dropship'
 * customer line in the package, and tracking and carrier recorded. This
 * mirrors resolveChannelWritebackProvider; the writeback policy still decides
 * each line when the package is materialized.
 */
export const SHIPPED_DROPSHIP_PACKAGE = sql`
  os.status = 'shipped'
  AND os.shipped_at IS NOT NULL
  AND NULLIF(BTRIM(os.tracking_number), '') IS NOT NULL
  AND NULLIF(BTRIM(os.carrier), '') IS NOT NULL
  AND LOWER(BTRIM(c.provider)) = ${DROPSHIP_ORDER_CHANNEL_PROVIDER}
  AND EXISTS (
    SELECT 1
    FROM wms.outbound_shipment_items osi
    JOIN wms.order_items oi ON oi.id = osi.order_item_id
    JOIN oms.oms_order_lines ol ON ol.id = oi.oms_order_line_id
    WHERE osi.shipment_id = os.id
      AND osi.shipment_item_purpose = 'customer_fulfillment'
      AND osi.qty > 0
      AND COALESCE(oi.status, 'pending') <> 'cancelled'
      AND ol.order_id = oo.id
      AND LOWER(BTRIM(ol.fulfillment_provider)) = ${DROPSHIP_LINE_FULFILLMENT_PROVIDER}
  )
`;

/** Any dropship writeback command for the package, whatever its status. */
const DROPSHIP_COMMAND_EXISTS = sql`
  EXISTS (
    SELECT 1
    FROM oms.channel_fulfillment_pushes push
    WHERE push.oms_order_id = oo.id
      AND push.channel_provider = ${DROPSHIP_WRITEBACK_PROVIDER}
      AND push.metadata->'legacyWmsShipmentIds' @> jsonb_build_array(os.id)
  )
`;

/** The vendor's store was updated for the package: its dropship command finished. */
export const DROPSHIP_PACKAGE_WRITTEN_BACK = sql`
  EXISTS (
    SELECT 1
    FROM oms.channel_fulfillment_pushes push
    WHERE push.oms_order_id = oo.id
      AND push.channel_provider = ${DROPSHIP_WRITEBACK_PROVIDER}
      AND push.metadata->'legacyWmsShipmentIds' @> jsonb_build_array(os.id)
      AND push.push_status IN ('success', 'ignored')
  )
`;

/**
 * Shipped dropship packages that have no dropship writeback command at all,
 * e.g. packages that shipped before dropship lines were written back to the
 * vendor's store. A package with any dropship command, whatever its status,
 * belongs to the command worker and is never picked up here, so a command in
 * review or dead-lettered is not retried by the sweep.
 */
export async function findDropshipWritebackCandidates(
  db: any,
  options: DropshipWritebackCandidateOptions = {},
): Promise<DropshipWritebackCandidate[]> {
  const minAgeMinutes = positiveBound(options.minAgeMinutes, 60, 7 * 24 * 60);
  const maxAgeDays = normalizedWindowDays(options.maxAgeDays);
  const limit = normalizedLimit(options.limit);

  const result = await db.execute(sql`
    SELECT
      os.id AS shipment_id,
      os.order_id AS wms_order_id,
      oo.id AS oms_order_id,
      wo.order_number,
      os.shipped_at
    ${PACKAGE_ORDER_JOINS}
    WHERE ${SHIPPED_DROPSHIP_PACKAGE}
      AND os.shipped_at < NOW() - (${minAgeMinutes} * INTERVAL '1 minute')
      AND os.shipped_at > NOW() - make_interval(days => ${maxAgeDays})
      AND NOT ${DROPSHIP_COMMAND_EXISTS}
    ORDER BY os.shipped_at ASC, os.id ASC
    LIMIT ${limit}
  `);

  return rows(result)
    .filter((row) => Number.isSafeInteger(Number(row.shipment_id)) && Number(row.shipment_id) > 0)
    .map((row) => ({
      shipment_id: Number(row.shipment_id),
      wms_order_id: Number(row.wms_order_id),
      oms_order_id: Number(row.oms_order_id),
      order_number: row.order_number ?? null,
      shipped_at: row.shipped_at ?? null,
    }));
}

/**
 * Shipped dropship packages, shipped after `since` and over an hour ago (the
 * same grace as the Shopify and eBay check), whose vendor store has not been
 * updated. Cancelled and refunded orders are left out, as in that check.
 */
function dropshipTrackingNotSentWhere(since: SQL): SQL {
  return sql`
    ${SHIPPED_DROPSHIP_PACKAGE}
    AND oo.status IN ('shipped', 'partially_shipped')
    AND os.shipped_at < NOW() - INTERVAL '1 hour'
    AND os.shipped_at > ${since}
    AND NOT ${DROPSHIP_PACKAGE_WRITTEN_BACK}
  `;
}

export function dropshipTrackingNotSentCountSql(since: SQL): SQL {
  return sql`
    SELECT COUNT(*)::int AS count
    ${PACKAGE_ORDER_JOINS}
    WHERE ${dropshipTrackingNotSentWhere(since)}
  `;
}

/**
 * The same packages with where each one stands: command_status is 'none'
 * before the catch-up creates a command, otherwise the latest command's status
 * (pending, retry, processing, review or dead) and its last error. order_number
 * is the vendor's marketplace order number; wms_order_number is the warehouse's.
 */
export function dropshipTrackingNotSentSampleSql(since: SQL, limit: number): SQL {
  return sql`
    SELECT
      os.id AS shipment_id,
      oo.id AS oms_order_id,
      oo.external_order_number AS order_number,
      wo.order_number AS wms_order_number,
      os.tracking_number,
      os.shipped_at AS at,
      COALESCE(latest_command.push_status, 'none') AS command_status,
      latest_command.attempt_count AS command_attempts,
      latest_command.last_error_code,
      LEFT(latest_command.last_error, 300) AS last_error
    ${PACKAGE_ORDER_JOINS}
    LEFT JOIN LATERAL (
      SELECT push.push_status, push.attempt_count, push.last_error_code, push.last_error
      FROM oms.channel_fulfillment_pushes push
      WHERE push.oms_order_id = oo.id
        AND push.channel_provider = ${DROPSHIP_WRITEBACK_PROVIDER}
        AND push.metadata->'legacyWmsShipmentIds' @> jsonb_build_array(os.id)
      ORDER BY push.id DESC
      LIMIT 1
    ) latest_command ON TRUE
    WHERE ${dropshipTrackingNotSentWhere(since)}
    ORDER BY os.shipped_at ASC, os.id ASC
    LIMIT ${normalizedLimit(limit)}
  `;
}
