import type { Pool, PoolClient } from "pg";
import { pool as defaultPool } from "../../../db";
import { DropshipError } from "../domain/errors";
import {
  decideDropshipCatalogOrderAvailability,
  type DropshipCatalogExposureRule,
} from "../domain/catalog-exposure";
import { listActiveDropshipCatalogRules } from "./dropship-catalog-exposure.repository";
import { canCancelFlaggedIntakeAtClaim } from "../domain/marketplace-order-cancel";
import {
  admittedWhilePushing,
  decideListingOrderAcceptability,
  assertNoMarketplaceVariationLines,
  listingEndedBeforeOrderError,
  parseIntakeOrderedAt,
} from "../domain/order-listing-acceptability";
import { logger } from "../../../platform/observability/logger";
import { cancelIntakeOnMarketplaceWithClient } from "./dropship-marketplace-order-cancel.repository";
import type {
  DropshipOrderProcessingClaim,
  DropshipOrderProcessingConfig,
  DropshipOrderProcessingIntakeRecord,
  DropshipOrderProcessingQuoteItem,
  DropshipOrderProcessingRepository,
} from "../application/dropship-order-processing-service";
import type {
  DropshipOrderIntakeStatus,
  NormalizedDropshipOrderPayload,
} from "../application/dropship-order-intake-service";

interface ProcessingIntakeRow {
  id: number;
  vendor_id: number;
  store_connection_id: number;
  platform: "ebay" | "shopify";
  external_order_id: string;
  status: DropshipOrderIntakeStatus;
  payment_hold_expires_at: Date | null;
  normalized_payload: NormalizedDropshipOrderPayload | null;
  store_config: Record<string, unknown> | null;
  processing_attempt_count: number;
  marketplace_cancelled_at?: Date | null;
}

/** Statuses a flagged intake (eBay cancelled it) is cancelled from at claim time, once nothing is held (plan v4 §7.2). */
const CANCEL_AT_CLAIM_STATUSES: ReadonlySet<string> = new Set(["received", "retrying", "payment_hold"]);
/** // PROPOSED (sync-back): the skip reason of an intake cancelled at claim because eBay cancelled the order. */
const CANCELLED_ON_MARKETPLACE_SKIP_REASON = "The order was cancelled on eBay.";

interface ListingCandidateRow {
  listing_id: number;
  product_id: number;
  product_variant_id: number;
  product_line_ids: number[] | null;
  category: string | null;
  listing_status: string;
  external_listing_id: string | null;
  external_offer_id: string | null;
  product_sku: string | null;
  variant_sku: string | null;
  product_is_active: boolean;
  variant_is_active: boolean;
  sales_eligibility: "sellable" | "internal_only";
  marketplace_ended_at: Date | null;
  /** PR C: when Card Shellz's newest end of this listing finished (its ended end request), or null. */
  listing_end_ended_at: Date | null;
  /** Item numbers the listing had before a relist (dropship_listing_previous_marketplace_ids, plan v4 §7.3 step 7). */
  previous_external_listing_ids: string[] | null;
}

const PAYMENT_HOLD_EXPIRED_REASON = "Payment hold expired before wallet funds were available.";

export class PgDropshipOrderProcessingRepository implements DropshipOrderProcessingRepository {
  constructor(private readonly dbPool: Pool = defaultPool) {}

  async claimIntake(input: {
    intakeId: number;
    workerId: string;
    now: Date;
  }): Promise<DropshipOrderProcessingClaim> {
    const client = await this.dbPool.connect();
    try {
      await client.query("BEGIN");
      const row = await loadIntakeForUpdate(client, input.intakeId);
      if (!row) {
        throw new DropshipError(
          "DROPSHIP_ORDER_PROCESSING_INTAKE_NOT_FOUND",
          "Dropship order intake was not found for processing.",
          { intakeId: input.intakeId },
        );
      }

      if (row.marketplace_cancelled_at && CANCEL_AT_CLAIM_STATUSES.has(row.status)
        && canCancelFlaggedIntakeAtClaim(await loadAcceptanceStageState(client, input.intakeId))) {
        // eBay cancelled it and nothing is held for it: cancel instead of processing (plan v4 §7.2, the flagged row).
        await cancelIntakeOnMarketplaceWithClient(client, {
          intakeId: input.intakeId, at: input.now, actor: { actorType: "job", actorId: input.workerId },
        });
        await client.query("COMMIT");
        return {
          claimed: false,
          skipReason: CANCELLED_ON_MARKETPLACE_SKIP_REASON,
          intake: mapProcessingIntakeRow({ ...row, status: "cancelled" }),
          config: mapProcessingConfig(row.store_config),
          stagedShippingQuoteSnapshotId: null,
        };
      }

      const skipReason = claimSkipReason(row, input.now);
      if (skipReason) {
        await client.query("COMMIT");
        return {
          claimed: false,
          skipReason,
          intake: mapProcessingIntakeRow(row),
          config: mapProcessingConfig(row.store_config),
          stagedShippingQuoteSnapshotId: null,
        };
      }

      const updated = await client.query<ProcessingIntakeRow>(
        `UPDATE dropship.dropship_order_intake AS oi
         SET status = 'processing',
             rejection_reason = NULL,
             updated_at = $2
         WHERE oi.id = $1
         RETURNING oi.id, oi.vendor_id, oi.store_connection_id, oi.platform,
                   oi.external_order_id, oi.status, oi.payment_hold_expires_at,
                   oi.normalized_payload, oi.processing_attempt_count,
                   (SELECT sc.config
                    FROM dropship.dropship_store_connections sc
                    WHERE sc.id = oi.store_connection_id) AS store_config`,
        [input.intakeId, input.now],
      );
      const claimed = requiredRow(updated.rows[0], "Dropship order intake claim did not return a row.");
      const stagedShippingQuoteSnapshotId = await loadStagedShippingQuoteSnapshotId(client, input.intakeId);
      await recordProcessingAuditEvent(client, {
        intake: claimed,
        eventType: "order_processing_claimed",
        severity: "info",
        workerId: input.workerId,
        payload: { previousStatus: row.status, stagedShippingQuoteSnapshotId },
        occurredAt: input.now,
      });
      await client.query("COMMIT");
      return {
        claimed: true,
        skipReason: null,
        intake: mapProcessingIntakeRow(claimed),
        config: mapProcessingConfig(claimed.store_config),
        stagedShippingQuoteSnapshotId,
      };
    } catch (error) {
      await rollbackQuietly(client);
      throw error;
    } finally {
      client.release();
    }
  }

  async resolveQuoteItems<T extends Pick<DropshipOrderProcessingIntakeRecord,
    "intakeId" | "vendorId" | "storeConnectionId" | "normalizedPayload"
  >>(input: {
    intake: T;
    now: Date;
  }): Promise<DropshipOrderProcessingQuoteItem[]> {
    const rawLines = input.intake.normalizedPayload.lines;
    if (rawLines.length === 0) {
      throw new DropshipError(
        "DROPSHIP_ORDER_PROCESSING_ITEMS_REQUIRED",
        "Dropship order intake has no lines to quote.",
        { intakeId: input.intake.intakeId },
      );
    }

    const productVariantIds = uniquePositiveIntegers(
      rawLines.map((line) => line.productVariantId).filter((value): value is number => Number.isInteger(value)),
    );
    const externalListingIds = uniqueStrings(rawLines.map((line) => line.externalListingId));
    const externalOfferIds = uniqueStrings(rawLines.map((line) => line.externalOfferId));
    const skus = uniqueStrings(rawLines.map((line) => line.sku?.toUpperCase()));

    assertNoMarketplaceVariationLines(rawLines, { intakeId: input.intake.intakeId });

    const result = await this.dbPool.query<ListingCandidateRow>(
      `SELECT
         dl.id AS listing_id,
         p.id AS product_id,
         dl.product_variant_id,
         ARRAY_REMOVE(ARRAY_AGG(DISTINCT plp.product_line_id), NULL) AS product_line_ids,
         p.category,
         dl.status AS listing_status,
         dl.external_listing_id,
         dl.external_offer_id,
         dl.marketplace_ended_at,
         (SELECT er.ended_at FROM dropship.dropship_listing_end_requests er
          WHERE er.listing_id = dl.id AND er.state = 'ended'
          ORDER BY er.ended_at DESC, er.id DESC LIMIT 1) AS listing_end_ended_at,
         ARRAY(SELECT prev.external_listing_id FROM dropship.dropship_listing_previous_marketplace_ids prev
               WHERE prev.listing_id = dl.id ORDER BY prev.id)::text[] AS previous_external_listing_ids,
         p.sku AS product_sku,
         pv.sku AS variant_sku,
         p.is_active AS product_is_active,
         pv.is_active AS variant_is_active,
         pv.sales_eligibility
       FROM dropship.dropship_vendor_listings dl
       INNER JOIN catalog.product_variants pv ON pv.id = dl.product_variant_id
       INNER JOIN catalog.products p ON p.id = pv.product_id
       LEFT JOIN catalog.product_line_products plp ON plp.product_id = p.id
       WHERE dl.vendor_id = $1
         AND dl.store_connection_id = $2
         AND (
           dl.product_variant_id = ANY($3::int[])
           OR dl.external_listing_id = ANY($4::text[])
           OR EXISTS (SELECT 1 FROM dropship.dropship_listing_previous_marketplace_ids prev
                      WHERE prev.listing_id = dl.id AND prev.external_listing_id = ANY($4::text[]))
           OR dl.external_offer_id = ANY($5::text[])
           OR UPPER(pv.sku) = ANY($6::text[])
           OR UPPER(p.sku) = ANY($6::text[])
         )
       GROUP BY dl.id, p.id, pv.id`,
      [
        input.intake.vendorId,
        input.intake.storeConnectionId,
        productVariantIds,
        externalListingIds,
        externalOfferIds,
        skus,
      ],
    );
    const candidates = result.rows;
    const catalogRules = await listActiveDropshipCatalogRules(this.dbPool);

    return rawLines.map((line, lineIndex) => {
      const candidate = findCandidateForOrderLine(candidates, line);
      if (!candidate) {
        throw new DropshipError(
          "DROPSHIP_ORDER_PROCESSING_LINE_LISTING_REQUIRED",
          "Dropship order line must resolve to a vendor-owned listing before shipping can be quoted.",
          {
            intakeId: input.intake.intakeId,
            lineIndex,
            productVariantId: line.productVariantId,
            externalListingId: line.externalListingId,
            externalOfferId: line.externalOfferId,
            sku: line.sku,
          },
        );
      }
      assertCandidateCanQuote(candidate, {
        intakeId: input.intake.intakeId,
        lineIndex,
        catalogRules,
        now: input.now,
        orderedAt: parseIntakeOrderedAt(input.intake.normalizedPayload.orderedAt),
      });
      return {
        lineIndex,
        productVariantId: candidate.product_variant_id,
        quantity: line.quantity,
      };
    });
  }

  async markIntakeFailure(input: {
    intakeId: number;
    vendorId: number;
    storeConnectionId: number;
    workerId: string;
    status: "failed" | "retrying";
    errorCode: string;
    errorMessage: string;
    retryable: boolean;
    attemptCount: number;
    nextAttemptAt: Date | null;
    lastErrorCode?: string;
    lastErrorMessage?: string;
    now: Date;
  }): Promise<void> {
    const client = await this.dbPool.connect();
    try {
      await client.query("BEGIN");
      // The count and the next attempt's time come from decideOrderProcessingFailure (plan v4 §7.1): the queue skips
      // the intake until then, so a stuck intake never takes every pass.
      const updated = await client.query<ProcessingIntakeRow>(
        `UPDATE dropship.dropship_order_intake AS oi
         SET status = $2,
             rejection_reason = $3,
             processing_attempt_count = $5,
             next_processing_attempt_at = $6,
             updated_at = $4
         WHERE oi.id = $1
           AND oi.status = 'processing'
         RETURNING oi.id, oi.vendor_id, oi.store_connection_id, oi.platform,
                   oi.external_order_id, oi.status, oi.payment_hold_expires_at,
                   oi.normalized_payload, oi.processing_attempt_count,
                   (SELECT sc.config
                    FROM dropship.dropship_store_connections sc
                    WHERE sc.id = oi.store_connection_id) AS store_config`,
        [
          input.intakeId,
          input.status,
          `${input.errorCode}: ${input.errorMessage}`,
          input.now,
          input.attemptCount,
          input.nextAttemptAt,
        ],
      );
      const row = updated.rows[0];
      if (row) {
        await recordProcessingAuditEvent(client, {
          intake: row,
          eventType: input.status === "retrying"
            ? "order_processing_retry_scheduled"
            : "order_processing_failed",
          severity: input.retryable ? "warning" : "error",
          workerId: input.workerId,
          payload: {
            errorCode: input.errorCode,
            errorMessage: input.errorMessage,
            retryable: input.retryable,
            attemptCount: input.attemptCount,
            nextAttemptAt: input.nextAttemptAt?.toISOString() ?? null,
            ...(input.lastErrorCode ? { lastErrorCode: input.lastErrorCode, lastErrorMessage: input.lastErrorMessage ?? null } : {}),
          },
          occurredAt: input.now,
        });
      }
      await client.query("COMMIT");
    } catch (error) {
      await rollbackQuietly(client);
      throw error;
    } finally {
      client.release();
    }
  }

  async markPaymentHoldExpired(input: {
    intakeId: number;
    vendorId: number;
    storeConnectionId: number;
    workerId: string;
    now: Date;
  }): Promise<boolean> {
    const client = await this.dbPool.connect();
    try {
      await client.query("BEGIN");
      const updated = await client.query<ProcessingIntakeRow>(
        `UPDATE dropship.dropship_order_intake AS oi
         SET status = 'cancelled',
             cancellation_status = 'payment_hold_expired',
             rejection_reason = $4,
             updated_at = $5
         WHERE oi.id = $1
           AND oi.vendor_id = $2
           AND oi.store_connection_id = $3
           AND oi.status = 'processing'
           AND oi.payment_hold_expires_at IS NOT NULL
           AND oi.payment_hold_expires_at <= $5
         RETURNING oi.id, oi.vendor_id, oi.store_connection_id, oi.platform,
                   oi.external_order_id, oi.status, oi.payment_hold_expires_at,
                   oi.normalized_payload, oi.processing_attempt_count,
                   (SELECT sc.config
                    FROM dropship.dropship_store_connections sc
                    WHERE sc.id = oi.store_connection_id) AS store_config`,
        [
          input.intakeId,
          input.vendorId,
          input.storeConnectionId,
          PAYMENT_HOLD_EXPIRED_REASON,
          input.now,
        ],
      );
      const row = updated.rows[0];
      if (row) {
        await recordProcessingAuditEvent(client, {
          intake: row,
          eventType: "order_payment_hold_expired",
          severity: "warning",
          workerId: input.workerId,
          payload: {
            previousStatus: "processing",
            cancellationStatus: "payment_hold_expired",
            paymentHoldExpiresAt: row.payment_hold_expires_at?.toISOString() ?? null,
            reason: PAYMENT_HOLD_EXPIRED_REASON,
          },
          occurredAt: input.now,
        });
      }
      await client.query("COMMIT");
      return Boolean(row);
    } catch (error) {
      await rollbackQuietly(client);
      throw error;
    } finally {
      client.release();
    }
  }
}

async function loadIntakeForUpdate(
  client: PoolClient,
  intakeId: number,
): Promise<ProcessingIntakeRow | null> {
  const result = await client.query<ProcessingIntakeRow>(
    `SELECT oi.id, oi.vendor_id, oi.store_connection_id, oi.platform,
            oi.external_order_id, oi.status, oi.payment_hold_expires_at,
            oi.normalized_payload, oi.processing_attempt_count, oi.marketplace_cancelled_at,
            sc.config AS store_config
     FROM dropship.dropship_order_intake oi
     INNER JOIN dropship.dropship_store_connections sc ON sc.id = oi.store_connection_id
     WHERE oi.id = $1
     LIMIT 1
     FOR UPDATE OF oi`,
    [intakeId],
  );
  return result.rows[0] ?? null;
}

/**
 * The shipping quote that acceptance froze when it staged this intake, or null
 * before acceptance has staged it. The stage's quote id never changes once
 * written (guard_dropship_order_acceptance_stage_update, migration 0667).
 */
async function loadStagedShippingQuoteSnapshotId(
  client: PoolClient,
  intakeId: number,
): Promise<number | null> {
  const result = await client.query<{ shipping_quote_snapshot_id: number | string }>(
    `SELECT shipping_quote_snapshot_id
     FROM dropship.dropship_order_acceptance_stages
     WHERE intake_id = $1
     LIMIT 1`,
    [intakeId],
  );
  const row = result.rows[0];
  if (!row) return null;
  const quoteSnapshotId = Number(row.shipping_quote_snapshot_id);
  if (!Number.isSafeInteger(quoteSnapshotId) || quoteSnapshotId <= 0) {
    throw new DropshipError(
      "DROPSHIP_ORDER_PROCESSING_STAGED_QUOTE_INVALID",
      "The acceptance stage for this intake names an invalid shipping quote.",
      { intakeId, shippingQuoteSnapshotId: String(row.shipping_quote_snapshot_id) },
    );
  }
  return quoteSnapshotId;
}

/** The canonical acceptance stage's state, or null when the intake has none. */
async function loadAcceptanceStageState(client: PoolClient, intakeId: number): Promise<string | null> {
  const result = await client.query<{ state: string }>(
    `SELECT state FROM dropship.dropship_order_acceptance_stages WHERE intake_id = $1 LIMIT 1`,
    [intakeId],
  );
  return result.rows[0]?.state ?? null;
}

function claimSkipReason(row: ProcessingIntakeRow, _now: Date): string | null {
  if (row.status === "payment_hold") {
    // Expired holds must still be claimed so order acceptance can classify the
    // expiry and mark the intake cancelled through the audited processing path.
    return null;
  }
  if (row.status === "received" || row.status === "retrying") {
    return null;
  }
  return `Status ${row.status} is not claimable for order processing.`;
}

function mapProcessingIntakeRow(row: ProcessingIntakeRow): DropshipOrderProcessingIntakeRecord {
  if (!row.normalized_payload) {
    throw new DropshipError(
      "DROPSHIP_ORDER_PROCESSING_PAYLOAD_REQUIRED",
      "Dropship order processing requires normalized intake payload.",
      { intakeId: row.id },
    );
  }
  if (row.platform !== "ebay" && row.platform !== "shopify") {
    throw new DropshipError(
      "DROPSHIP_ORDER_PROCESSING_PLATFORM_UNSUPPORTED",
      "Dropship order processing only supports launch marketplace platforms.",
      { intakeId: row.id, platform: row.platform },
    );
  }
  return {
    intakeId: row.id,
    vendorId: row.vendor_id,
    storeConnectionId: row.store_connection_id,
    platform: row.platform,
    externalOrderId: row.external_order_id,
    status: row.status,
    paymentHoldExpiresAt: row.payment_hold_expires_at,
    normalizedPayload: row.normalized_payload,
    processingAttemptCount: row.processing_attempt_count ?? 0,
  };
}

export function mapProcessingConfig(config: Record<string, unknown> | null): DropshipOrderProcessingConfig {
  const result = readDefaultWarehouseId(config ?? {});
  return result.ok
    ? { defaultWarehouseId: result.defaultWarehouseId, warehouseConfigError: null }
    : {
      defaultWarehouseId: null,
      warehouseConfigError: {
        code: "DROPSHIP_ORDER_PROCESSING_WAREHOUSE_CONFIG_INVALID",
        message: "Dropship order processing warehouse config must be a positive integer.",
        context: { value: result.invalidValue },
      },
    };
}

function readDefaultWarehouseId(config: Record<string, unknown>): {
  ok: true;
  defaultWarehouseId: number | null;
} | {
  ok: false;
  invalidValue: unknown;
} {
  const candidates = [
    config.defaultWarehouseId,
    config.warehouseId,
    readNestedConfigNumber(config, "orderProcessing", "defaultWarehouseId"),
    readNestedConfigNumber(config, "dropshipOrderProcessing", "defaultWarehouseId"),
  ];
  for (const candidate of candidates) {
    const parsed = parseOptionalPositiveInteger(candidate);
    if (parsed === "invalid") {
      return { ok: false, invalidValue: candidate };
    }
    if (typeof parsed === "number") {
      return { ok: true, defaultWarehouseId: parsed };
    }
  }
  return { ok: true, defaultWarehouseId: null };
}

function readNestedConfigNumber(
  config: Record<string, unknown>,
  parentKey: string,
  childKey: string,
): unknown {
  const parent = config[parentKey];
  return parent && typeof parent === "object"
    ? (parent as Record<string, unknown>)[childKey]
    : undefined;
}

function parseOptionalPositiveInteger(value: unknown): number | null | "invalid" {
  if (value === null || typeof value === "undefined" || value === "") {
    return null;
  }
  const parsed = typeof value === "number" ? value : Number(value);
  if (Number.isInteger(parsed) && parsed > 0) {
    return parsed;
  }
  return "invalid";
}

function findCandidateForOrderLine(
  candidates: readonly ListingCandidateRow[],
  line: NormalizedDropshipOrderPayload["lines"][number],
): ListingCandidateRow | null {
  // A reused SKU must never select whichever row the database returns first.
  const normalizedSku = line.sku?.trim().toUpperCase();
  const matches = candidates.filter(candidate => {
    if (line.productVariantId && candidate.product_variant_id !== line.productVariantId) return false;
    if (line.externalOfferId && candidate.external_offer_id !== line.externalOfferId) return false;
    if (line.externalListingId && candidate.external_listing_id !== line.externalListingId
        && !candidate.previous_external_listing_ids?.includes(line.externalListingId)) return false;
    if (line.productVariantId || line.externalOfferId || line.externalListingId) return true;
    return Boolean(normalizedSku && (candidate.variant_sku?.toUpperCase() === normalizedSku
      || candidate.product_sku?.toUpperCase() === normalizedSku));
  });
  return matches.length === 1 ? matches[0] : null;
}

function assertCandidateCanQuote(
  candidate: ListingCandidateRow,
  input: {
    intakeId: number;
    lineIndex: number;
    catalogRules: readonly DropshipCatalogExposureRule[];
    now: Date;
    orderedAt: Date | null;
  },
): void {
  const { intakeId, lineIndex } = input;
  // A listing being re-sent is live on the marketplace while its Echelon status
  // shows push progress (step 1 plan S2-5 §4.7); an ended listing takes an order
  // placed before its end (plan v4 §7.3 step 8); see decideListingOrderAcceptability.
  const listingEndedAt = candidate.listing_end_ended_at ?? null;
  const acceptability = decideListingOrderAcceptability({
    status: candidate.listing_status,
    externalListingId: candidate.external_listing_id,
    marketplaceEndedAt: candidate.marketplace_ended_at,
    listingEndedAt,
    orderedAt: input.orderedAt,
  });
  if (!acceptability.acceptable && acceptability.reason === "listing_ended") {
    // DC14 (PLAN-C v4.1 §8 step 3): eBay sold on a listing recorded as ended. ERROR: a person decides the order.
    const refusal = listingEndedBeforeOrderError({ context: { intakeId }, lineIndex, listingId: candidate.listing_id,
      listingStatus: candidate.listing_status, marketplaceEndedAt: candidate.marketplace_ended_at ?? null, listingEndedAt,
      orderedAt: input.orderedAt });
    logger.error("dropship.order.listing_ended_before_order", {
      outcome: "requires_review",
      error_code: refusal.code,
      listing_id: candidate.listing_id,
      intake_id: intakeId,
      line_index: lineIndex,
      ended_at: refusal.context?.endedAt ?? null,
      ordered_at: refusal.context?.orderedAt ?? null,
      end_source: refusal.context?.endSource ?? null,
      path: "quote",
    });
    throw refusal;
  }
  if (!acceptability.acceptable) {
    throw new DropshipError(
      "DROPSHIP_ORDER_PROCESSING_LISTING_NOT_QUOTABLE",
      "Dropship order line listing is not in a quotable status.",
      {
        intakeId,
        lineIndex,
        listingId: candidate.listing_id,
        listingStatus: candidate.listing_status,
      },
    );
  }
  // The rule vendors list under, and nothing else: see
  // decideDropshipCatalogOrderAvailability.
  const availability = decideDropshipCatalogOrderAvailability({
    subject: {
      productId: candidate.product_id,
      productVariantId: candidate.product_variant_id,
      productLineIds: candidate.product_line_ids ?? [],
      category: candidate.category,
      productIsActive: candidate.product_is_active,
      variantIsActive: candidate.variant_is_active,
    },
    customerSellable: candidate.sales_eligibility === "sellable",
    rules: input.catalogRules,
    now: input.now,
  });
  if (!availability.available) {
    throw new DropshipError(
      "DROPSHIP_ORDER_PROCESSING_VARIANT_NOT_ELIGIBLE",
      "Dropship order line variant is not in the dropship catalog vendors list from.",
      {
        intakeId,
        lineIndex,
        productVariantId: candidate.product_variant_id,
        productIsActive: candidate.product_is_active,
        variantIsActive: candidate.variant_is_active,
        customerSellable: candidate.sales_eligibility === "sellable",
        catalogReason: availability.reason,
      },
    );
  }
  if (admittedWhilePushing(acceptability)) {
    // INFO: the line passed only because of the push-progress rule (CLAUDE.md §10).
    logger.info("dropship.order.listing_acceptable_while_pushing", {
      outcome: "listing_check_passed",
      listing_id: candidate.listing_id,
      status: candidate.listing_status,
      intake_id: intakeId,
      line_index: lineIndex,
      path: "quote",
    });
  }
  if (acceptability.acceptable && acceptability.reason === "ordered_before_listing_ended") {
    // INFO: an ended listing took the order only because it was placed before the end (plan v4 §7.3 step 8).
    logger.info("dropship.order.listing_acceptable_before_end", {
      outcome: "listing_check_passed",
      listing_id: candidate.listing_id,
      intake_id: intakeId,
      line_index: lineIndex,
      marketplace_ended_at: candidate.marketplace_ended_at?.toISOString() ?? null,
      listing_end_ended_at: listingEndedAt?.toISOString() ?? null,
      path: "quote",
    });
  }
}

async function recordProcessingAuditEvent(
  client: PoolClient,
  input: {
    intake: ProcessingIntakeRow;
    eventType: string;
    severity: "info" | "warning" | "error";
    workerId: string;
    payload: Record<string, unknown>;
    occurredAt: Date;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO dropship.dropship_audit_events
      (vendor_id, store_connection_id, entity_type, entity_id, event_type,
       actor_type, actor_id, severity, payload, created_at)
     VALUES ($1, $2, 'dropship_order_intake', $3, $4,
             'job', $5, $6, $7::jsonb, $8)`,
    [
      input.intake.vendor_id,
      input.intake.store_connection_id,
      String(input.intake.id),
      input.eventType,
      input.workerId,
      input.severity,
      JSON.stringify({
        status: input.intake.status,
        externalOrderId: input.intake.external_order_id,
        ...input.payload,
      }),
      input.occurredAt,
    ],
  );
}

function uniquePositiveIntegers(values: readonly number[]): number[] {
  return [...new Set(values.filter((value) => Number.isInteger(value) && value > 0))];
}

function uniqueStrings(values: ReadonlyArray<string | undefined>): string[] {
  return [...new Set(values.map((value) => value?.trim()).filter((value): value is string => Boolean(value)))];
}

function requiredRow<T>(row: T | undefined, message: string): T {
  if (!row) {
    throw new Error(message);
  }
  return row;
}

async function rollbackQuietly(client: PoolClient): Promise<void> {
  try {
    await client.query("ROLLBACK");
  } catch {
    // Preserve the original error.
  }
}
