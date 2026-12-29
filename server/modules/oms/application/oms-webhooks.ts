import { parseDecimalCents, readIntegerCents } from "@shared/money-read";

/**
 * OMS Shopify Webhooks — Direct Shopify → OMS order ingestion
 *
 * Registered BEFORE auth middleware and JSON body parser.
 * Uses express.raw() for HMAC verification, then parses JSON manually.
 *
 * Endpoints:
 *   POST /api/oms/webhooks/orders/paid       — New paid order
 *   POST /api/oms/webhooks/orders/updated     — Order updated
 *   POST /api/oms/webhooks/orders/cancelled   — Order cancelled
 *   POST /api/oms/webhooks/orders/fulfilled   — Order fulfilled
 *   POST /api/oms/webhooks/refunds/create     — Refund created
 */

import { createHmac } from "crypto";
import type { Request, Response, Express } from "express";
import * as crypto from "crypto";
import { sql, eq, and, ilike } from "drizzle-orm";
import { CountryCodeValidationError, parseCountryCode, resolveProviderCountryCode } from "@shared/country-code";
import type { OmsService, OrderData, ShopifyOrderData, LineItemData } from "./oms.service";
import { normalizeShopifyCustomerId } from "./shopify-customer-identity";
import { omsOrders, omsOrderLines, omsOrderEvents, channelConnections } from "@shared/schema";
import { db } from "../../../db";
import { pushToMissionControl } from "./mc-push";
import { enrichOrderWithMemberTier } from "./member-tier-enrichment";
import { buildChannelLineDisplayName, chooseBestLineDisplayName } from "./line-display-name";
import {
  deriveOmsLineAuthority,
  type OmsLineAuthorityState,
} from "./oms-line-authority";
import { guardOrderEditShopifyIngress } from "../../order-edits/oms-coordination.api";
import { syncWmsOrderAddressAndFinancialFromShopifyWebhookInWms } from "../../wms/wms-order-mutations.api";
import { recordOmsLineAuthorityEvent } from "./oms-line-authority-ledger";
import {
  isNonCancellableOmsOrderStatus,
  transitionOmsOrderStatus,
} from "./oms-order-status-core";
import {
  applyShopifyRefundCascade,
  extractRefundLineAdjustments,
  RefundsCreateBadPayloadError,
  __test__ as refundCascadeTest,
} from "./shopify-refund-cascade.service";
import { normalizeShopifyLineItems, readShopifyLineCurrentQuantity } from "./shopify-line-item-normalizer";
import { resolveOrderLineCatalogIdentity, recordOrderLineCatalogIdentity, orderLineInventoryIdentitySnapshot } from "./order-line-catalog-identity.service";
import {
  processShopifyFulfillmentIngress,
} from "../infrastructure/shopify-fulfillment-ingress.adapter";
import type {
  ChannelFulfillmentIngressService,
} from "./channel-fulfillment-ingress.service";
import rateLimit from "express-rate-limit";
import { createDefaultShopifyAdminClient, type ShopifyAdminGraphQLClient } from "../../shopify/admin-gql-client.api";
import type { EngineCancelResult, EngineRef, ShippingEngine } from "../../shipping/engine-and-reconcile.api";
import { toEngineRef } from "../../shipping/engine-and-reconcile.api";
import { pushShipmentThroughEngine } from "../../orders/shipment-rollup-and-context.api";
import {
  buildShopifyWebhookInboxInput,
  enqueueWebhookInboxRetry,
  markWebhookFailed,
  markWebhookProcessing,
  markWebhookSucceeded,
  recordWebhookReceived,
  type WebhookInboxReceipt,
} from "./webhook-inbox.service";
import {
  enqueueOmsWmsSyncRetry,
  enqueueShipStationShipmentPushRetry,
} from "./webhook-retry.worker";
import { recordShopifyRefundReturnCase } from "../../returns/shopify-return-intake.api";
import { deriveShopifyRefundFinancialStatus } from "../domain/shopify-refund-financial-status";
import { readChannelShopifyMerchandise } from "../infrastructure/channel-shopify-merchandise-reader";
import { deriveShopifyChannelPaymentSettled } from "../domain/channel-payment-settlement";
import { recordChannelAuthorityGap } from "../infrastructure/channel-authority-gap.repository";
import { applyVersionedShopifyOrderMoney } from "../infrastructure/shopify-order-money.repository";
import {
  createShopifyOrderIntakeAdapter,
  extractShopifyRisk,
  getShopifyExternalOrderId,
  mapShopifyOrderToOrderData,
  shopifyDollarsToCents,
  verifyShopifyHmacSignature,
  type ExtractedShopifyRisk as ExtractedRisk,
} from "../adapters/shopify-order-intake.adapter";
import {
  ensureChannelOrderQueuedForWmsSync,
  ingestAndRoute,
} from "./channel-order-ingest-and-route";
import { logger } from "../../../platform/observability/logger";
import { SHOPIFY_UPDATE_FAILURE_HEADER, shopifyUpdateFailure, type ShopifyUpdateFailureStage } from "./shopify-update-failure";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const LOG_PREFIX = "[OMS Shopify Webhook]";
const RETURN_CASE_SHOPIFY_RUNTIME_ENABLED = process.env.RETURN_CASE_SHOPIFY_RUNTIME_ENABLED === "true";
const shopifyOrderIntakeAdapter = createShopifyOrderIntakeAdapter();

function authorityLinePatch(state: OmsLineAuthorityState) {
  return {
    channelObservedQuantity: state.channelObservedQuantity,
    channelCurrentQuantity: state.channelCurrentQuantity,
    channelQuantityUpdatedAt: state.channelQuantityUpdatedAt,
    paidQuantity: state.paidQuantity,
    authorityFulfillableQuantity: state.authorityFulfillableQuantity,
    authorizationStatus: state.authorizationStatus,
    authorizedAt: state.authorizedAt,
    authorizedByEventId: state.authorizedByEventId,
    authoritySourceTopic: state.authoritySourceTopic,
    authoritySourceInboxId: state.authoritySourceInboxId,
  };
}

async function ensureOmsOrderQueuedForWmsSync(
  wmsSyncService: any,
  omsOrderId: number,
  label: string,
): Promise<void> {
  await ensureChannelOrderQueuedForWmsSync({
    db,
    wmsSyncService,
    omsOrderId,
    label,
    logPrefix: LOG_PREFIX,
  });
}

// ---------------------------------------------------------------------------
// Types for injected services
// ---------------------------------------------------------------------------

interface WmsServices {
  reservation: {
    reserveOrder: (orderId: number) => Promise<any>;
    releaseOrderReservation: (
      orderId: number,
      reason: string,
      userId?: string,
      options?: { disposition?: "release" | "cancel" },
    ) => Promise<any>;
    reconcileRefundOrderDemand: (args: {
      requiredAuthority?: "canonical";
      orderId: number;
      sourceEventId: string;
      releaseTargets: readonly { orderItemId: number; quantity: number }[];
      reason: string;
      userId?: string;
    }) => Promise<{ releasedReservationQuantity: number }>;
  };
  fulfillmentRouter: {
    routeOrder: (ctx: any) => Promise<any>;
    assignWarehouseToOrder: (orderId: number, routing: any) => Promise<void>;
  };
  slaMonitor?: {
    setSLAForOrder: (orderId: number) => Promise<void>;
  };
}

interface ShipStationService {
  isConfigured: () => boolean;
  pushShipment?: (shipmentId: number) => Promise<any>;
  markAsShipped: (shipstationOrderId: number, opts?: {
    shipDate?: Date | string;
    trackingNumber?: string | null;
    carrierCode?: string | null;
    notifyCustomer?: boolean;
  }) => Promise<{ alreadyInState: boolean } | void>;
  cancelOrder: (
    shipstationOrderId: number,
  ) => Promise<EngineCancelResult | { state: EngineCancelResult["state"]; alreadyInState?: boolean } | void>;
  /** Finds a shipment's ShipStation order by Echelon's order key when no id was saved. */
  resolveOrderForShipment?: (shipmentId: number) => Promise<
    | { state: "linked"; shipstationOrderId: number; orderKey: string }
    | { state: "not_in_shipstation"; orderKey: string }
  >;
}

// ---------------------------------------------------------------------------
// HMAC Verification
// ---------------------------------------------------------------------------

function verifyShopifyHmac(rawBody: Buffer, hmacHeader: string | undefined): boolean {
  return verifyShopifyHmacSignature(rawBody, hmacHeader);
}

// ---------------------------------------------------------------------------
// Shopify payload → OMS OrderData mapping (delegated to ShopifyOrderIntakeAdapter)
// ---------------------------------------------------------------------------

function requireMappedCents(value: number | undefined, field: string): number {
  if (value === undefined) throw new Error(`Shopify order mapping produced no ${field}`);
  return value;
}

function dollarsToCents(value: string | number | undefined | null): number {
  return shopifyDollarsToCents(value);
}

export type { ExtractedRisk };

// Exposed for unit testing the extractor in isolation. Keeping the
// helper private to the module avoids leaking an internal contract;
// `__test__` is the conventional escape hatch in this codebase
// (mirrors fulfillment-push.service.ts).
/**
 * Cascade a Shopify orders/cancelled event through the per-shipment C19
 * helpers. Pre-label shipments cancel cleanly (with SS removeFromList
 * if pushed). Post-label shipments are flagged `requires_review` +
 * `on_hold` per Overlord's "Option B" decision — operator decides
 * void/ship/intercept. After the cascade, recomputes order-level
 * warehouse_status from the shipment states.
 *
 * Plan ref: shipstation-flow-refactor-plan.md §6 Commit 28.
 *
 * Returns the per-shipment outcomes for logging + tests.
 */
export async function cascadeShopifyCancelToShipments(
  db: any,
  wmsOrderId: number,
  helpers: {
    handleCustomerCancelOnShipment: (
      db: any,
      shipmentId: number,
      opts?: any,
    ) => Promise<
      | { mode: "cancelled"; wmsOrderId: number }
      | { mode: "requires_review"; shipmentId: number }
      | { mode: "noop"; reason: string }
    >;
    recomputeOrderStatusFromShipments: (
      db: any,
      wmsOrderId: number,
    ) => Promise<{ warehouseStatus: string; changed: boolean }>;
  },
  opts: {
    now?: Date;
    shipstation?: {
      removeFromList?: (
        id: number,
      ) => Promise<EngineCancelResult | { state: EngineCancelResult["state"]; alreadyInState?: boolean } | void>;
    };
    /** Finds a shipment's engine order by its own identity when no ref was saved (#65805). */
    resolveEngineRef?: (shipmentId: number) => Promise<EngineRef | null>;
    logPrefix?: string;
  } = {},
): Promise<{
  hadShipments: boolean;
  cascadeResults: Array<{ shipmentId: number; mode: string; error?: string }>;
  rollupChanged?: boolean;
}> {
  const logPrefix = opts.logPrefix ?? "[cascadeShopifyCancelToShipments]";
  const now = opts.now ?? new Date();

  // Find all non-terminal shipments for this WMS order
  const shipmentsResult: any = await db.execute(sql`
    SELECT id
    FROM wms.outbound_shipments
    WHERE order_id = ${wmsOrderId}
      AND status NOT IN ('cancelled', 'voided', 'returned', 'lost')
    ORDER BY id ASC
  `);
  const shipmentRows: Array<{ id: number }> = shipmentsResult?.rows ?? [];

  if (shipmentRows.length === 0) {
    return { hadShipments: false, cascadeResults: [] };
  }

  const cascadeResults: Array<{ shipmentId: number; mode: string; error?: string }> = [];
  for (const { id: shipmentId } of shipmentRows) {
    try {
      const result = await helpers.handleCustomerCancelOnShipment(db, shipmentId, {
        shipstation: opts.shipstation,
        resolveEngineRef: opts.resolveEngineRef,
        now,
      });
      cascadeResults.push({ shipmentId, mode: result.mode });
    } catch (e: any) {
      logger.error("oms.webhooks", { message: `${logPrefix} handleCustomerCancelOnShipment failed for shipment ${shipmentId}: ${e.message}` });
      cascadeResults.push({ shipmentId, mode: "error", error: e.message });
    }
  }

  // Roll up order status from cascaded shipment states
  let rollupChanged: boolean | undefined;
  try {
    const result = await helpers.recomputeOrderStatusFromShipments(db, wmsOrderId);
    rollupChanged = result.changed;
  } catch (e: any) {
    logger.error("oms.webhooks", { message: `${logPrefix} recomputeOrderStatusFromShipments failed for order ${wmsOrderId}: ${e.message}` });
  }

  return { hadShipments: true, cascadeResults, rollupChanged };
}

/**
 * Full order cancellation cascade — single path used by orders/cancelled,
 * orders/updated (with cancelled_at), and the reconciliation sweep.
 *
 * Steps: release inventory reservations → cancel shipments (+ SS) →
 * cancel WMS order → log OMS event.
 */
export async function cancelOrderCascade(
  db: any,
  omsOrderId: number,
  opts: {
    wmsServices: WmsServices | null;
    shipStationService?: ShipStationService | null;
    shippingEngine?: Pick<ShippingEngine, "cancel" | "resolveShipmentRef"> | null;
    source: string;
    reason: string;
    logPrefix?: string;
  },
): Promise<{ cascadeDetails: Record<string, any> | undefined }> {
  const LOG = opts.logPrefix ?? "[CancelCascade]";
  const now = new Date();
  let cancelCascadeDetails: Record<string, any> | undefined;

  const wmsOrderResult = await db.execute(sql`
    SELECT id FROM wms.orders
    WHERE (source = 'oms' AND oms_fulfillment_order_id = ${String(omsOrderId)})
       OR (source = 'shopify' AND source_table_id = ${String(omsOrderId)})
  `) as { rows?: Array<{ id: number }> };
  const wmsOrderRows = wmsOrderResult.rows ?? [];

  if (wmsOrderRows.length === 0) {
    return { cascadeDetails: { noWmsOrder: true } };
  }

  const rollupModule = await import("../../orders/shipment-rollup-and-context.api");
  const { cancelOrder: cancelWmsOrder } = await import("../../orders/order-lifecycle-and-cancellation.api");

  const ssAdapter = opts.shippingEngine
    ? {
        removeFromList: async (ssOrderId: number) => {
          try {
            return await opts.shippingEngine!.cancel(toEngineRef(ssOrderId));
          } catch (e: any) {
            logger.error("oms.webhooks", { message: `${LOG} Engine cancel failed for orderRef=${ssOrderId}: ${e.message}` });
            throw e;
          }
        },
      }
    : opts.shipStationService
      ? {
          removeFromList: async (ssOrderId: number) => {
            try {
              return await opts.shipStationService!.cancelOrder(ssOrderId);
            } catch (e: any) {
              logger.error("oms.webhooks", { message: `${LOG} SS cancel failed for ssOrderId=${ssOrderId}: ${e.message}` });
              throw e;
            }
          },
        }
      : undefined;

  // Without a saved engine ref, cancel must still find the engine order by the
  // shipment's own identity: "no ref" is not proof it was never pushed (#65805).
  const resolveEngineRef = opts.shippingEngine?.resolveShipmentRef
    ? (shipmentId: number) => opts.shippingEngine!.resolveShipmentRef!(shipmentId)
    : opts.shipStationService?.resolveOrderForShipment
      ? async (shipmentId: number) => {
          const resolution = await opts.shipStationService!.resolveOrderForShipment!(shipmentId);
          return resolution.state === "linked"
            ? toEngineRef(resolution.shipstationOrderId, resolution.orderKey)
            : null;
        }
      : undefined;

  let hadShipmentCancelError = false;
  for (const wmsRow of wmsOrderRows) {
    if (opts.wmsServices) {
      try {
        await opts.wmsServices.reservation.releaseOrderReservation(
          wmsRow.id,
          opts.source,
          undefined,
          { disposition: "cancel" },
        );
        logger.info("oms.webhooks", { message: `${LOG} Released reservations for WMS order ${wmsRow.id}` });
      } catch (e: any) {
        logger.error("oms.webhooks", { message: `${LOG} Failed to release reservations for WMS ${wmsRow.id}: ${e.message}` });
        try {
          await db.insert(omsOrderEvents).values({
            orderId: omsOrderId,
            eventType: "cancel_release_failed",
            details: {
              wmsOrderId: wmsRow.id,
              error: e?.message ?? String(e),
              requiresReview: true,
            },
          });
        } catch (_dlErr) {}
      }
    }

    const cascade = await cascadeShopifyCancelToShipments(
      db,
      wmsRow.id,
      {
        handleCustomerCancelOnShipment: rollupModule.handleCustomerCancelOnShipment,
        recomputeOrderStatusFromShipments: rollupModule.recomputeOrderStatusFromShipments,
      },
      { now, shipstation: ssAdapter, resolveEngineRef, logPrefix: LOG },
    );

    if (cascade.hadShipments) {
      if (cascade.cascadeResults.some((r) => r.mode === "error")) {
        hadShipmentCancelError = true;
      }
      cancelCascadeDetails = {
        wmsOrderId: wmsRow.id,
        shipmentOutcomes: cascade.cascadeResults,
        rollupChanged: cascade.rollupChanged,
      };
      logger.info("oms.webhooks", { message: `${LOG} cancel cascade for WMS ${wmsRow.id}: ${JSON.stringify(cascade.cascadeResults)}` });
    } else {
      await cancelWmsOrder(db, wmsRow.id, opts.source);
      cancelCascadeDetails = { wmsOrderId: wmsRow.id, noShipments: true };
    }
  }

  if (hadShipmentCancelError) {
    await db.insert(omsOrderEvents).values({
      orderId: omsOrderId,
      eventType: "cancel_cascade_incomplete",
      details: {
        source: opts.source,
        reason: opts.reason,
        cancelledAt: now.toISOString(),
        ...cancelCascadeDetails,
      },
    });
  } else {
    await db.insert(omsOrderEvents).values({
      orderId: omsOrderId,
      eventType: "cancelled",
      details: {
        source: opts.source,
        reason: opts.reason,
        cancelledAt: now.toISOString(),
        ...cancelCascadeDetails,
      },
    });
  }

  return { cascadeDetails: cancelCascadeDetails };
}

/**
 * Decide, on a Shopify orders/updated webhook, whether the order is being
 * cancelled by the channel vs merely already-terminal on our side.
 *
 * `cancelNow` (drives cancelOrderCascade) is derived ONLY from the Shopify
 * payload and verified native merchandise cancellation. It must NEVER
 * depend on our own existing OMS status: doing so created a self-perpetuating
 * loop where an order wrongly cancelled by another path got RE-cancelled by
 * every subsequent orders/updated webhook (#57977 accumulated 8 cascades on a
 * paid+fulfilled order).
 *
 * `isFinal` (drives the reconcile / address-change SKIPS) still treats an
 * already-terminal OMS order as final so a routine update doesn't re-activate a
 * genuinely-cancelled order — but it does not trigger the cancel cascade.
 *
 * Pure: no DB, no network. Exported via __test__.
 */
export function deriveOmsUpdateFinality(
  payload: { cancelled_at?: unknown; financial_status?: string | null },
  existingStatus: string | null | undefined,
  channelMerchandise?: { verifiedCancelled: boolean | null },
): { cancelNow: boolean; isFinal: boolean } {
  if (payload.cancelled_at) return { cancelNow: true, isFinal: true };
  if (["refunded", "voided"].includes(payload.financial_status ?? "")
    && channelMerchandise?.verifiedCancelled == null)
    throw new Error("A fresh native merchandise observation is required before changing refunded warehouse work.");
  const cancelNow = channelMerchandise?.verifiedCancelled === true;
  return { cancelNow, isFinal: cancelNow || existingStatus === "cancelled" };
}

export const __test__ = {
  extractShopifyRisk,
  cascadeShopifyCancelToShipments,
  applyShopifyRefundCascade,
  extractRefundLineAdjustments,
  RefundsCreateBadPayloadError,
  ...refundCascadeTest,
  mapShopifyLineFulfillmentStatus,
  readShopifyLineCurrentQuantity,
  deriveOmsUpdateFinality,
  mapShopifyOrderToOrderData,
  canonicalShipToFromShopifyUpdate,
};

function mapShopifyLineFulfillmentStatus(
  lineItem: any,
  orderFulfillmentStatus?: string | null,
): "fulfilled" | "partial" | "unfulfilled" {
  const rawStatus = String(lineItem?.fulfillment_status ?? "").trim().toLowerCase();
  if (rawStatus === "fulfilled") return "fulfilled";
  if (rawStatus === "partial" || rawStatus === "partially_fulfilled") return "partial";
  if (rawStatus === "unfulfilled") return "unfulfilled";

  const rawOrderStatus = String(orderFulfillmentStatus ?? "").trim().toLowerCase();
  const fulfillableQuantity = Number(lineItem?.fulfillable_quantity);
  if (
    rawOrderStatus === "fulfilled" &&
    Number.isFinite(fulfillableQuantity) &&
    fulfillableQuantity <= 0
  ) {
    return "fulfilled";
  }

  return "unfulfilled";
}

// ---------------------------------------------------------------------------
/**
 * Return the numeric Shopify order ID from a webhook payload, stripping
 * the GID prefix if present.
 *
 * Background: the shopify-bridge path uses numeric format
 * (shopify_orders.id) and OMS's (channel_id, external_order_id) unique
 * constraint depends on consistent format. If we store GID here and
 * numeric there, we get duplicate OMS rows for the same Shopify order
 * (~470 historical dupes pre-fix).
 *
 * Plan ref: post-refactor C39 fix.
 */
export function getExternalOrderId(shopifyOrder: any): string {
  return getShopifyExternalOrderId(shopifyOrder);
}

type CanonicalShipTo = {
  name: string | null;
  company: string | null;
  address1: string | null;
  address2: string | null;
  city: string | null;
  state: string | null;
  zip: string | null;
  country: string | null;
};

function cleanString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function nullableString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function canonicalShipToFromShopifyUpdate(shopifyOrder: any, existing: any): CanonicalShipTo {
  const shipping = shopifyOrder?.shipping_address && typeof shopifyOrder.shipping_address === "object"
    ? shopifyOrder.shipping_address
    : {};
  // Omitted fields in a partial update preserve the existing country; an
  // explicit unknown destination clears it. Neither path invents a US address.
  const hasCountry = Object.prototype.hasOwnProperty.call(shipping, "country_code")
    || Object.prototype.hasOwnProperty.call(shipping, "country");
  const country = hasCountry
    ? resolveProviderCountryCode(shipping.country_code, shipping.country)
    : parseCountryCode(existing.shipToCountry);
  const customerName =
    `${shopifyOrder?.customer?.first_name || ""} ${shopifyOrder?.customer?.last_name || ""}`.trim();

  return {
    name: cleanString(shipping.name) || cleanString(customerName) || existing.shipToName || existing.customerName || null,
    company: nullableString(shipping.company) ?? existing.shipToCompany ?? null,
    address1: cleanString(shipping.address1) || existing.shipToAddress1 || null,
    address2: nullableString(shipping.address2) ?? existing.shipToAddress2 ?? null,
    city: cleanString(shipping.city) || existing.shipToCity || null,
    state: cleanString(shipping.province_code) || cleanString(shipping.province) || existing.shipToState || null,
    zip: cleanString(shipping.zip) || existing.shipToZip || null,
    country,
  };
}

function differentNullable(a: unknown, b: unknown): boolean {
  // Normalize so only a MATERIAL change registers: treat null/undefined/"" as equal,
  // trim, and case-fold. A raw !== flagged null-vs-empty (blank company/address2),
  // case, and whitespace as "changed" — the source of the false-positive
  // address-change reviews (≈93% of them were blank-field mismatches).
  const norm = (x: unknown) => String(x ?? "").trim().toLowerCase();
  return norm(a) !== norm(b);
}

function wmsAddressChanged(row: any, next: CanonicalShipTo): boolean {
  return (
    differentNullable(row.shipping_name, next.name) ||
    differentNullable(row.shipping_company, next.company) ||
    differentNullable(row.shipping_address, next.address1) ||
    differentNullable(row.shipping_address2, next.address2) ||
    differentNullable(row.shipping_city, next.city) ||
    differentNullable(row.shipping_state, next.state) ||
    differentNullable(row.shipping_postal_code, next.zip) ||
    differentNullable(row.shipping_country, next.country)
  );
}

// Register Webhook Routes
// ---------------------------------------------------------------------------
//
// §6 C9b: legacy `createWmsOrderFromShopify` direct-write helper was
// deleted. Shopify → WMS now goes exclusively through
// wmsSyncService.syncOmsOrderToWms. If wmsSyncService is unwired the
// webhook handlers throw loudly so the missing wiring is diagnosable.

export function registerOmsWebhooks(
  app: Express,
  omsService: OmsService,
  wmsServices: WmsServices | null,
  shipStationService: ShipStationService | null,
  wmsSyncService?: any, // WmsSyncService - will be set from server/index.ts
  shippingEngine?:
    | (Pick<ShippingEngine, "cancel" | "isConfigured" | "markShipped"> &
        Partial<Pick<ShippingEngine, "upsertShipment" | "syncOrderShipToAddress">>)
    | null,
  channelFulfillmentIngress?: ChannelFulfillmentIngressService | null,
) {
  const webhookLimiter = rateLimit({
    windowMs: 60 * 1000, // 1 minute
    max: 100, // Limit each IP to 100 webhook requests per `window`
    message: "Too many webhooks from this IP, please try again later",
    standardHeaders: true,
    legacyHeaders: false,
  });

  // C22b — lazily create a single default Shopify Admin GraphQL client
  // for FO ID population at ingest. Lazy because tests don't need it and
  // because the env may not be wired at module-load time.
  let _shopifyAdminClient: ShopifyAdminGraphQLClient | null = null;
  function getShopifyAdminClient(): ShopifyAdminGraphQLClient {
    if (_shopifyAdminClient === null) {
      _shopifyAdminClient = createDefaultShopifyAdminClient();
    }
    return _shopifyAdminClient;
  }

  // Helper: verify HMAC using rawBody from express.json verify callback, return parsed body or null
  function verifyAndParse(req: Request, res: Response): any | null {
    const hmac = req.headers["x-shopify-hmac-sha256"] as string | undefined;
    // rawBody is set by the global express.json({ verify }) middleware
    const rawBody = (req as any).rawBody as Buffer | undefined;

    // Allow internal worker bypass
    if (req.headers["x-internal-retry"] === process.env.SESSION_SECRET) {
      return req.body;
    }

    if (!rawBody || !Buffer.isBuffer(rawBody) || rawBody.length === 0) {
      logger.warn("oms.webhooks", { message: `${LOG_PREFIX} Empty or missing rawBody` });
      res.status(200).send("ok"); // Return 200 to prevent retries
      return null;
    }

    if (rawBody && !verifyShopifyHmac(rawBody as Buffer, hmac)) {
      const s = process.env.SHOPIFY_API_SECRET || process.env.SHOPIFY_WEBHOOK_SECRET;
      if (s) {
        const computed = crypto.createHmac("sha256", s).update(rawBody as Buffer).digest("base64");
        logger.warn("oms.webhooks", { message: `${LOG_PREFIX} HMAC debug: expected=${computed.substring(0,20)}... got=${(hmac||"").substring(0,20)}... secret_len=${s.length} body_len=${(rawBody as Buffer).length} rawBody_type=${typeof rawBody} is_buffer=${Buffer.isBuffer(rawBody)}` });
      }
      logger.warn("oms.webhooks", { message: `${LOG_PREFIX} HMAC verification failed` });
      res.status(401).send("Unauthorized");
      return null;
    }

    // Body is already parsed by express.json()
    if (req.body && typeof req.body === "object" && Object.keys(req.body).length > 0) {
      return req.body;
    }

    // Fallback: parse from raw
    try {
      return JSON.parse(rawBody.toString("utf8"));
    } catch (err) {
      logger.error("oms.webhooks", { message: `${LOG_PREFIX} JSON parse failed:`, error: err });
      res.status(200).send("ok");
      return null;
    }
  }


  function isInternalRetry(req: Request): boolean {
    return req.headers["x-internal-retry"] === process.env.SESSION_SECRET;
  }

  function acknowledgeAccepted(req: Request, res: Response): void {
    if (!isInternalRetry(req)) {
      res.status(200).send("ok");
    }
  }

  function acknowledgeProcessed(_req: Request, res: Response): void {
    if (!res.headersSent) {
      res.status(200).send("ok");
    }
  }

  async function handleProcessingFailure(
    req: Request,
    res: Response,
    args: { provider: string; topic: string; payload: any; error: any; sourceInboxId: number },
  ): Promise<void> {
    if (isInternalRetry(req)) {
      if (!res.headersSent) {
        if (args.topic === "orders/updated") {
          res.setHeader(SHOPIFY_UPDATE_FAILURE_HEADER, args.error.message);
          res.status(500).send("webhook retry failed");
        } else {
          res.status(500).send(args.error?.message || "webhook retry failed");
        }
      }
      return;
    }

    // sourceInboxId links the retry row back to its webhook_inbox row so the
    // retry worker can mirror the terminal outcome (succeeded/dead) onto the
    // inbox. Without it, the inbox row stays 'failed' forever even after a
    // successful retry, and ops dashboards report a permanent false positive.
    await enqueueWebhookInboxRetry(db, {
      provider: args.provider,
      topic: args.topic,
      payload: args.payload,
      sourceInboxId: args.sourceInboxId,
      lastError: args.error?.message || String(args.error),
    });
  }

  async function handleWmsAddressChange(
    wmsOrderId: number,
    now: Date,
    label: string,
  ): Promise<void> {
    const shipmentResult: any = await db.execute(sql`
      SELECT id
      FROM wms.outbound_shipments
      WHERE order_id = ${wmsOrderId}
        AND status NOT IN ('cancelled', 'voided', 'returned', 'lost', 'on_hold')
      ORDER BY id
    `);
    const shipments: Array<{ id: number }> = shipmentResult?.rows ?? [];
    if (shipments.length === 0) return;

    const rollupModule = await import("../../orders/shipment-rollup-and-context.api");
    let anyRequiresReview = false;
    for (const shipment of shipments) {
      const result = await rollupModule.handleAddressChangeOnShipment(db, shipment.id, { now });
      if (result.mode !== "can_repush") {
        if (result.mode === "requires_review") anyRequiresReview = true;
        logger.info("oms.webhooks", { message: `${LOG_PREFIX} address change for ${label} shipment ${shipment.id}: ${result.mode}` });
        continue;
      }

      const useEnginePush =
        shippingEngine?.isConfigured() === true &&
        typeof shippingEngine.upsertShipment === "function";
      const useLegacyPush =
        !useEnginePush &&
        shipStationService?.isConfigured() === true &&
        typeof shipStationService.pushShipment === "function";
      if (useEnginePush || useLegacyPush) {
        try {
          if (useEnginePush) {
            await pushShipmentThroughEngine(
              db,
              { upsertShipment: shippingEngine!.upsertShipment!.bind(shippingEngine) },
              shipment.id,
            );
          } else {
            await shipStationService!.pushShipment!(shipment.id);
          }
          logger.info("oms.webhooks", { message: `${LOG_PREFIX} re-pushed shipment ${shipment.id} after address change for ${label}` });
        } catch (err: any) {
          await enqueueShipStationShipmentPushRetry(
            db,
            shipment.id,
            err instanceof Error ? err : new Error(err?.message ?? String(err)),
          );
        }
      } else {
        await enqueueShipStationShipmentPushRetry(
          db,
          shipment.id,
          new Error(`address changed for ${label}; shipping engine push unavailable`),
        );
      }
    }

    // Already-pushed (queued/on-hold) shipments: push the corrected ship-to
    // straight onto the pre-label ShipStation order(s) via the non-clobbering
    // fetch-modify-writeback (2026-07 #58725: Address Guard corrections used
    // to strand the stale address in ShipStation behind an advisory flag).
    // Best-effort: on failure the requires_review flag set above remains as
    // the operator-facing fallback, so we log rather than fail the webhook.
    const syncShipToViaEngine =
      shippingEngine?.isConfigured() === true &&
      typeof shippingEngine.syncOrderShipToAddress === "function"
        ? (id: number) => shippingEngine.syncOrderShipToAddress!(id)
        : shipStationService?.isConfigured() === true &&
            typeof (shipStationService as any).syncWmsOrderShipStationShipToAddress === "function"
          ? (id: number) => (shipStationService as any).syncWmsOrderShipStationShipToAddress(id)
          : null;
    if (anyRequiresReview && syncShipToViaEngine) {
      try {
        const sync = await syncShipToViaEngine(wmsOrderId);
        logger.info("oms.webhooks", { message: `${LOG_PREFIX} address change for ${label}: shipping engine ship-to sync updated=${sync.updated} skipped=${sync.skipped}` });
      } catch (err: any) {
        logger.warn("oms.webhooks", { message: `${LOG_PREFIX} address change for ${label}: shipping engine ship-to sync failed (requires_review flag remains): ${err?.message ?? err}` });
      }
    }
  }

  async function receiveShopifyWebhook(
    req: Request,
    res: Response,
    topic: string,
    payload: any,
  ): Promise<{ receipt: WebhookInboxReceipt; shouldProcess: boolean } | null> {
    try {
      const receipt = await recordWebhookReceived(
        db,
        buildShopifyWebhookInboxInput(req, topic, payload),
      );

      if (!receipt.inserted && receipt.status === "succeeded" && !isInternalRetry(req)) {
        logger.info("oms.webhooks", { message: `${LOG_PREFIX} ${topic} duplicate already succeeded (inbox=${receipt.id}), skipping` });
        acknowledgeProcessed(req, res);
        return { receipt, shouldProcess: false };
      }

      if (!receipt.inserted && receipt.status === "succeeded" && isInternalRetry(req)) {
        logger.info("oms.webhooks", { message: `${LOG_PREFIX} ${topic} internal retry replaying succeeded inbox row (inbox=${receipt.id})` });
      }

      if (!receipt.inserted && receipt.status === "processing" && !isInternalRetry(req)) {
        logger.info("oms.webhooks", { message: `${LOG_PREFIX} ${topic} duplicate already processing (inbox=${receipt.id}), skipping` });
        acknowledgeProcessed(req, res);
        return { receipt, shouldProcess: false };
      }

      await markWebhookProcessing(db, receipt.id);
      return { receipt, shouldProcess: true };
    } catch (err: any) {
      if (topic === "orders/updated") {
        const diagnostic = shopifyUpdateFailure("inbox", err);
        logger.error("oms.webhooks", { topic, diagnostic });
        if (isInternalRetry(req) && !res.headersSent) res.setHeader(SHOPIFY_UPDATE_FAILURE_HEADER, diagnostic);
      } else {
        logger.error("oms.webhooks", { message: `${LOG_PREFIX} ${topic} inbox write failed: ${err?.message ?? String(err)}` });
      }
      if (!res.headersSent) {
        res.status(500).send("webhook inbox unavailable");
      }
      return null;
    }
  }

  async function markInboxSucceeded(receipt: WebhookInboxReceipt): Promise<void> {
    await markWebhookSucceeded(db, receipt.id);
  }

  async function markInboxFailed(receipt: WebhookInboxReceipt, err: any): Promise<void> {
    if (err instanceof CountryCodeValidationError) {
      logger.error("oms_country_validation_failed", { event: "oms_country_validation_failed", operation: "shopify_webhook", inboxId: receipt.id, code: err.code });
    }
    try {
      await markWebhookFailed(db, receipt.id, err);
    } catch (markErr: any) {
      logger.error("oms.webhooks", { message: `${LOG_PREFIX} failed to mark webhook inbox ${receipt.id} failed: ${markErr?.message ?? String(markErr)}` });
    }
  }



  // Helper: Get dynamic Channel ID
  async function getChannelId(req: Request, shopifyOrder?: any): Promise<number | null> {
    const domain = (req.headers["x-shopify-shop-domain"] as string) || (shopifyOrder && shopifyOrder.shop_domain) || "";
    if (!domain) return null;

    const [conn] = await db
      .select({ channelId: channelConnections.channelId })
      .from(channelConnections)
      .where(ilike(channelConnections.shopDomain, `%${domain}%`))
      .limit(1);

    return conn ? conn.channelId : null;
  }

  // =========================================================================
  // 1. POST /api/oms/webhooks/orders/paid
  // =========================================================================
  app.post("/api/oms/webhooks/orders/paid", webhookLimiter, async (req: Request, res: Response) => {
    const shopifyOrder = verifyAndParse(req, res);
    if (!shopifyOrder) return;

    // Persist before ACK so Shopify can retry if the durable inbox is down.
    const inbox = await receiveShopifyWebhook(req, res, "orders/paid", shopifyOrder);
    if (!inbox || !inbox.shouldProcess) return;

    acknowledgeAccepted(req, res);

    const externalOrderId = getExternalOrderId(shopifyOrder);
    logger.info("oms.webhooks", { message: `${LOG_PREFIX} orders/paid → ${shopifyOrder.name || externalOrderId}` });

    try {
      const channelId = await getChannelId(req, shopifyOrder);
      if (!channelId) throw new Error("Unknown Shopify channel domain");

      const normalizedOrder = shopifyOrderIntakeAdapter.normalizeOrder(shopifyOrder, {
        channelId,
        sourceTopic: "orders/paid",
        sourceEventId: `webhook_inbox:${inbox.receipt.id}`,
        sourceInboxId: inbox.receipt.id,
      });

      const outcome = await ingestAndRoute({
        db,
        omsService,
        wmsSyncService,
        order: normalizedOrder,
        logPrefix: LOG_PREFIX,
        label: shopifyOrder.name || externalOrderId,
        alwaysSyncExistingAssigned: true,
        afterIngested: async ({ omsOrder, isNew }) => {
          const guard = await db.transaction((tx: any) =>
            guardOrderEditShopifyIngress(tx, omsOrder.id, shopifyOrder, new Date()),
          );
          if (guard.skipOrder) {
            return { skipRouting: true };
          }
          if (isNew) {
            enrichOrderWithMemberTier(omsOrder.id, omsOrder.customerEmail || "").catch((err) => {
              logger.error("oms.webhooks", { message: `${LOG_PREFIX} Member tier enrichment failed:`, error: err });
            });
          }
          if (!wmsSyncService) {
            throw new Error("wmsSyncService required; legacy createWmsOrderFromShopify fallback removed (§6 C9b)");
          }
        },
        afterRouted: async ({ omsOrder, isNew }) => {
          try {
            const externalGid = String(
              shopifyOrder.admin_graphql_api_id ??
                (shopifyOrder.id ? `gid://shopify/Order/${shopifyOrder.id}` : externalOrderId),
            );
            const summary = await (omsService as any).populateShopifyFulfillmentOrderIds?.(
              omsOrder.id,
              externalGid,
              getShopifyAdminClient(),
            );
            if (summary) {
              logger.info("oms.webhooks", { message: `${LOG_PREFIX} FO IDs populated for ${shopifyOrder.name}: matched=${summary.matched} unmatched=${summary.unmatched} updates=${summary.updates}` });
            }
          } catch (err: any) {
            logger.error("oms.webhooks", { message: `${LOG_PREFIX} populateShopifyFulfillmentOrderIds failed for ${shopifyOrder.name}: ${err?.message ?? String(err)} (non-fatal; Path B fallback will retry at push)` });
          }

          logger.info("oms.webhooks", { message: `${LOG_PREFIX} ✅ Processed ${isNew ? "new" : "existing"} order ${shopifyOrder.name} (OMS id=${omsOrder.id})` });
          if (isNew) {
            pushToMissionControl(omsOrder.id, "order.created");
          }

          await db.execute(sql`NOTIFY shopify_order_ingested`);
        },
      });

      if (outcome.skippedByGuard) {
        await markInboxSucceeded(inbox.receipt);
        acknowledgeProcessed(req, res);
        return;
      }

      await markInboxSucceeded(inbox.receipt);
      acknowledgeProcessed(req, res);
    } catch (err: any) {
      logger.error("oms.webhooks", { message: `${LOG_PREFIX} orders/paid error for ${shopifyOrder.name}: ${err.message}` });
      await markInboxFailed(inbox.receipt, err);
      await handleProcessingFailure(req, res, {
        provider: "shopify",
        topic: "orders/paid",
        payload: shopifyOrder,
        error: err,
        sourceInboxId: inbox.receipt.id,
      });
    }
  });

  // =========================================================================
  // 2. POST /api/oms/webhooks/orders/updated
  // =========================================================================
  app.post("/api/oms/webhooks/orders/updated", webhookLimiter, async (req: Request, res: Response) => {
    const shopifyOrder = verifyAndParse(req, res);
    if (!shopifyOrder) return;

    const inbox = await receiveShopifyWebhook(req, res, "orders/updated", shopifyOrder);
    if (!inbox || !inbox.shouldProcess) return;

    acknowledgeAccepted(req, res);

    const externalOrderId = getExternalOrderId(shopifyOrder);
    logger.info("oms.webhooks", { message: `${LOG_PREFIX} orders/updated → ${shopifyOrder.name || externalOrderId}` });

    let stage: ShopifyUpdateFailureStage = "channel";
    try {
      const channelId = await getChannelId(req, shopifyOrder);
      if (!channelId) throw new Error("Unknown Shopify channel domain");

      // Find or create existing OMS order via ingestOrder (UPSERT behavior)
      stage = "ingest_map";
      const orderData = {
        ...mapShopifyOrderToOrderData(shopifyOrder),
        sourceTopic: "orders/updated",
        sourceEventId: `webhook_inbox:${inbox.receipt.id}`,
        sourceInboxId: inbox.receipt.id,
      };
      stage = "ingest";
      const existing = await omsService.ingestOrder(channelId, externalOrderId, orderData, (operation) => { stage = operation; });
      stage = "edit_guard";
      if ((await db.transaction((tx: any) => guardOrderEditShopifyIngress(tx,existing.id,shopifyOrder,new Date()))).skipOrder) {
        stage = "inbox_success";
        await markInboxSucceeded(inbox.receipt); acknowledgeProcessed(req,res); return;
      }

      stage = "payment";
      const nextShipTo = canonicalShipToFromShopifyUpdate(shopifyOrder, existing);
      const now = new Date();
      // Shopify's own statement that the order is fully paid for its current
      // contents. Lets a Shopify-admin edit that adds units without a new
      // payment (e.g. #65696) raise paid authority. A malformed amount throws
      // here, fails the inbox row, and is retried rather than authorizing.
      const channelPaymentSettled = deriveShopifyChannelPaymentSettled({
        financialStatus: shopifyOrder.financial_status,
        totalOutstanding: shopifyOrder.total_outstanding,
      });
      const isCancelledPayload = Boolean(shopifyOrder.cancelled_at);
      // cancelNow (channel truth) drives the cancel cascade; isFinalOmsState
      // (includes our existing terminal status) drives only the reconcile/
      // address-change skips. See deriveOmsUpdateFinality for why cancelNow must
      // never read existing.status (self-perpetuating re-cancel loop, #57977).
      const nativeMerchandise = !isCancelledPayload && ["refunded", "voided"].includes(shopifyOrder.financial_status)
        ? await readChannelShopifyMerchandise(db, { channelId, orderId: externalOrderId }) : null;
      const { cancelNow: isCancelledByChannel, isFinal: isFinalOmsState } =
        deriveOmsUpdateFinality(shopifyOrder, existing.status, { verifiedCancelled: nativeMerchandise?.cancelled ?? null });

      // Order money and the raw snapshot are channel facts that only a
      // same-or-newer Shopify version may replace. One conditional statement
      // keeps a late, older webhook from regressing them (the line ledger
      // guards quantities the same way via channel_quantity_updated_at).
      // Without a version the payload cannot be ordered, so money is left as is.
      stage = "money";
      const channelVersion = shopifyOrder.updated_at ? new Date(shopifyOrder.updated_at) : null;
      const hasChannelVersion = channelVersion !== null && Number.isFinite(channelVersion.getTime());
      if (hasChannelVersion) {
        await applyVersionedShopifyOrderMoney(db, {
          omsOrderId: existing.id,
          channelVersion: channelVersion!,
          money: {
            subtotalCents: requireMappedCents(orderData.subtotalCents, "subtotalCents"),
            shippingCents: requireMappedCents(orderData.shippingCents, "shippingCents"),
            taxCents: requireMappedCents(orderData.taxCents, "taxCents"),
            discountCents: requireMappedCents(orderData.discountCents, "discountCents"),
            totalCents: requireMappedCents(orderData.totalCents, "totalCents"),
          },
          rawPayload: shopifyOrder,
        });
      }

      // Update OMS order fields (P1.2: never regress dispatched/refunded orders to cancelled)
      stage = "order_header";
      const cancelledAtCandidate = shopifyOrder.cancelled_at
        ? new Date(shopifyOrder.cancelled_at)
        : now;
      await db
        .update(omsOrders)
        .set({
          ...(isCancelledPayload
            ? {
                status: sql`CASE WHEN ${omsOrders.status} NOT IN ('shipped', 'partially_shipped', 'delivered', 'refunded') AND ${omsOrders.shippedAt} IS NULL THEN 'cancelled' ELSE ${omsOrders.status} END`,
                cancelledAt: sql`CASE WHEN ${omsOrders.status} NOT IN ('shipped', 'partially_shipped', 'delivered', 'refunded') AND ${omsOrders.shippedAt} IS NULL THEN COALESCE(${omsOrders.cancelledAt}, ${cancelledAtCandidate}) ELSE ${omsOrders.cancelledAt} END`,
              }
            : {}),
          financialStatus: shopifyOrder.financial_status || existing.financialStatus,
          fulfillmentStatus: shopifyOrder.fulfillment_status || existing.fulfillmentStatus,
          customerName:
            nextShipTo.name ||
            `${shopifyOrder.customer?.first_name || ""} ${shopifyOrder.customer?.last_name || ""}`.trim() ||
            existing.customerName,
          customerEmail: shopifyOrder.email || existing.customerEmail,
          shipToName: nextShipTo.name,
          shipToCompany: nextShipTo.company,
          shipToAddress1: nextShipTo.address1,
          shipToAddress2: nextShipTo.address2,
          shipToCity: nextShipTo.city,
          shipToState: nextShipTo.state,
          shipToZip: nextShipTo.zip,
          shipToCountry: nextShipTo.country,
          notes: shopifyOrder.note ?? existing.notes,
          // Versioned payloads are written by the guarded statement above.
          ...(hasChannelVersion ? {} : { rawPayload: shopifyOrder as any }),
          updatedAt: now,
        })
        .where(eq(omsOrders.id, existing.id));

      stage = "warehouse_header";
      const wmsOrders = await db.execute<{
        id: number;
        shipping_name: string | null;
        shipping_company: string | null;
        shipping_address: string | null;
        shipping_address2: string | null;
        shipping_city: string | null;
        shipping_state: string | null;
        shipping_postal_code: string | null;
        shipping_country: string | null;
      }>(sql`
        SELECT
          id,
          shipping_name,
          shipping_company,
          shipping_address,
          shipping_address2,
          shipping_city,
          shipping_state,
          shipping_postal_code,
          shipping_country
        FROM wms.orders
        WHERE (source = 'oms' AND oms_fulfillment_order_id = ${String(existing.id)})
           OR (source = 'shopify' AND source_table_id = ${String(existing.id)})
      `);
      const wmsOrderRows = wmsOrders.rows;

      if (wmsOrderRows.length > 0) {
        const isPaidNow = shopifyOrder.financial_status === "paid" || shopifyOrder.financial_status === "partially_paid";
        await syncWmsOrderAddressAndFinancialFromShopifyWebhookInWms(db, {
          omsOrderIdText: String(existing.id),
          shippingName: nextShipTo.name,
          shippingCompany: nextShipTo.company,
          shippingAddress: nextShipTo.address1,
          shippingAddress2: nextShipTo.address2,
          shippingCity: nextShipTo.city,
          shippingState: nextShipTo.state,
          shippingPostalCode: nextShipTo.zip,
          shippingCountry: nextShipTo.country,
          financialStatus: shopifyOrder.financial_status || "paid",
          isPaidNow,
          customerName: nextShipTo.name || existing.customerName || null,
          customerEmail: shopifyOrder.email || existing.customerEmail || null,
        });

        if (
          isCancelledByChannel &&
          !isNonCancellableOmsOrderStatus(existing.status) &&
          !existing.shippedAt
        ) {
          await cancelOrderCascade(db, existing.id, {
            wmsServices,
            shipStationService,
            shippingEngine,
            source: "shopify_order_update_final",
            reason: shopifyOrder.cancel_reason || "order_updated_final_state",
            logPrefix: LOG_PREFIX,
          });
        }
      }

      stage = "warehouse_address";
      for (const wmsOrderRow of wmsOrderRows) {
        const didWmsAddressChange = wmsAddressChanged(wmsOrderRow, nextShipTo);

        if (didWmsAddressChange && !isFinalOmsState) {
          await handleWmsAddressChange(
            wmsOrderRow.id,
            now,
            shopifyOrder.name || externalOrderId,
          );
        }
      }

      // Update line items if changed
      stage = "line_observation";
      const newLineItems = (shopifyOrder.line_items || []) as any[];
      if (newLineItems.length > 0) {
        const normalizedLineItems = normalizeShopifyLineItems(
          newLineItems,
          shopifyOrder.discount_applications || [],
          shopifyOrder.order_number,
        );
        const normalizedLineMap = new Map(
          normalizedLineItems.map((line) => [line.externalLineItemId, line]),
        );

        // Get existing OMS lines
        const existingLines = await db
          .select()
          .from(omsOrderLines)
          .where(eq(omsOrderLines.orderId, existing.id));

        const existingLineMap = new Map(
          existingLines.map((l) => [l.externalLineItemId, l]),
        );

        for (const item of newLineItems) {
          const lineId = String(item.id);
          const existingLine = existingLineMap.get(lineId);
          const normalizedLine = normalizedLineMap.get(lineId);

          if (existingLine) {
            const fulfillmentStatus = mapShopifyLineFulfillmentStatus(
              item,
              shopifyOrder.fulfillment_status,
            );
            const incomingDisplayName = buildChannelLineDisplayName({
              name: normalizedLine?.name ?? item.name,
              title: normalizedLine?.title ?? item.title,
              variantTitle: normalizedLine?.variantTitle ?? item.variant_title,
            });
            const preservedTitle = chooseBestLineDisplayName(
              existingLine.title,
              incomingDisplayName,
            );
            const preservedName = chooseBestLineDisplayName(
              existingLine.name,
              incomingDisplayName,
            );
            // Update existing line and authority ledger atomically.
            //
            // RACE FIX (order #59930): derive authority from a FRESH, row-locked
            // read INSIDE the transaction — never from the `existingLine`
            // snapshot loaded before this handler ran. Reward/coupon orders make
            // Shopify emit orders/paid and orders/updated in the same
            // millisecond band; the old code read each line's authority BEFORE
            // orders/paid committed (paid_quantity=0), and the non-authorizing
            // orders/updated branch (paidQuantity = min(previous, observed) = 0)
            // wrote that stale value back, clobbering the `authorized` state
            // orders/paid had just written and reverting the line to `seen` — so
            // it never materialized to WMS/ShipStation. Re-reading the row FOR
            // UPDATE serializes this write-back against the concurrent
            // authorizing write on the same row, so `previous` is always the
            // latest committed authority (min(1,1)=1 preserves authorization).
            await db.transaction(async (tx: any) => {
              if ((await guardOrderEditShopifyIngress(tx,existing.id,shopifyOrder,new Date())).skipLines) return;
              const [lockedLine] = await tx
                .select()
                .from(omsOrderLines)
                .where(eq(omsOrderLines.id, existingLine.id))
                .for("update")
                .limit(1);
              const previousAuthority = lockedLine ?? existingLine;
              const authority = deriveOmsLineAuthority({
                sourceTopic: "orders/updated",
                sourceEventId: `webhook_inbox:${inbox.receipt.id}`,
                sourceInboxId: inbox.receipt.id,
                financialStatus: shopifyOrder.financial_status,
                quantity: item.quantity ?? previousAuthority.quantity,
                fulfillableQuantity: Number.isFinite(Number(item.fulfillable_quantity))
                  ? Number(item.fulfillable_quantity)
                  : previousAuthority.fulfillableQuantity,
                currentQuantity: readShopifyLineCurrentQuantity(item),
                channelUpdatedAt: shopifyOrder.updated_at ?? null,
                channelPaymentSettled,
                previous: previousAuthority,
              });
              if (authority.staleChannelObservation) return;
              // Match ingestion: only a line that will be written requires
              // current catalog identity resolution. Fresh conflicts still fail closed.
              const identity = await resolveOrderLineCatalogIdentity(tx, {
                channelId: existing.channelId, sku: item.sku,
                previousVariantId: previousAuthority.productVariantId, previousProductId: previousAuthority.catalogProductId,
                externalVariantId: normalizedLine?.externalVariantId,
                externalProductId: normalizedLine?.externalProductId,
              });
              const productVariantId = identity?.id ?? null;

              await tx
                .update(omsOrderLines)
                .set({
                  sku: item.sku || previousAuthority.sku,
                  title: preservedTitle,
                  name: preservedName,
                  variantTitle: (normalizedLine?.variantTitle ?? item.variant_title) || existingLine.variantTitle,
                  quantity: item.quantity ?? previousAuthority.quantity,
                  ...authorityLinePatch(authority),
                  fulfillableQuantity: Number.isFinite(Number(item.fulfillable_quantity))
                    ? Number(item.fulfillable_quantity)
                    : previousAuthority.fulfillableQuantity,
                  fulfillmentStatus,
                  requiresShipping: normalizedLine?.requiresShipping ?? item.requires_shipping ?? existingLine.requiresShipping,
                  paidPriceCents: normalizedLine?.paidPriceCents ?? existingLine.paidPriceCents,
                  retailPriceCents: normalizedLine?.retailPriceCents ?? existingLine.retailPriceCents,
                  totalPriceCents: normalizedLine?.totalCents ?? existingLine.totalPriceCents,
                  totalDiscountCents: normalizedLine?.discountCents ?? (item.total_discount ? dollarsToCents(item.total_discount) : 0),
                  planDiscountCents: normalizedLine?.planDiscountCents ?? existingLine.planDiscountCents,
                  couponDiscountCents: normalizedLine?.couponDiscountCents ?? existingLine.couponDiscountCents,
                  productVariantId: productVariantId ?? previousAuthority.productVariantId,
                  ...orderLineInventoryIdentitySnapshot(identity, previousAuthority),
                })
                .where(eq(omsOrderLines.id, existingLine.id));

              await recordOrderLineCatalogIdentity(tx, { orderId: existing.id, orderLineId: existingLine.id,
                channelId: existing.channelId, previousVariantId: previousAuthority.productVariantId, previousProductId: previousAuthority.catalogProductId, identity,
                source: { channelId: existing.channelId, sku: item.sku,
                  externalVariantId: normalizedLine?.externalVariantId, externalProductId: normalizedLine?.externalProductId },
                sourceEventId: `webhook_inbox:${inbox.receipt.id}` });
              await recordOmsLineAuthorityEvent({
                db: tx,
                orderId: existing.id,
                orderLineId: existingLine.id,
                eventType: "line_updated",
                sourceEventId: `webhook_inbox:${inbox.receipt.id}`,
                previous: previousAuthority,
                authority,
              });
            });
          } else {
            const fulfillmentStatus = mapShopifyLineFulfillmentStatus(
              item,
              shopifyOrder.fulfillment_status,
            );
            const displayName = buildChannelLineDisplayName({
              name: normalizedLine?.name ?? item.name,
              title: normalizedLine?.title ?? item.title,
              variantTitle: normalizedLine?.variantTitle ?? item.variant_title,
            });
            const authority = deriveOmsLineAuthority({
              sourceTopic: "orders/updated",
              sourceEventId: `webhook_inbox:${inbox.receipt.id}`,
              sourceInboxId: inbox.receipt.id,
              financialStatus: shopifyOrder.financial_status,
              quantity: item.quantity || 1,
              fulfillableQuantity: Number.isFinite(Number(item.fulfillable_quantity))
                ? Number(item.fulfillable_quantity)
                : null,
              currentQuantity: readShopifyLineCurrentQuantity(item),
              channelUpdatedAt: shopifyOrder.updated_at ?? null,
              channelPaymentSettled,
            });
            // Insert new line and authority ledger atomically.
            await db.transaction(async (tx: any) => {
              if ((await guardOrderEditShopifyIngress(tx,existing.id,shopifyOrder,new Date())).skipLines) return;
              const identity = await resolveOrderLineCatalogIdentity(tx, {
                channelId: existing.channelId, sku: item.sku,
                externalVariantId: normalizedLine?.externalVariantId,
                externalProductId: normalizedLine?.externalProductId,
              });
              const productVariantId = identity?.id ?? null;
              const [insertedLine] = await tx.insert(omsOrderLines).values({
                orderId: existing.id,
                productVariantId,
                ...orderLineInventoryIdentitySnapshot(identity),
                externalLineItemId: lineId,
                sku: item.sku,
                title: displayName,
                variantTitle: normalizedLine?.variantTitle ?? item.variant_title,
                name: displayName,
                vendor: normalizedLine?.vendor ?? item.vendor,
                externalProductId: normalizedLine?.externalProductId ?? (item.product_id ? String(item.product_id) : null),
                quantity: item.quantity || 1,
                ...authorityLinePatch(authority),
                fulfillableQuantity: Number.isFinite(Number(item.fulfillable_quantity))
                  ? Number(item.fulfillable_quantity)
                  : null,
                fulfillmentStatus,
                requiresShipping: normalizedLine?.requiresShipping ?? item.requires_shipping ?? true,
                paidPriceCents: normalizedLine?.paidPriceCents ?? 0,
                retailPriceCents: normalizedLine?.retailPriceCents ?? 0,
                totalPriceCents: normalizedLine?.totalCents ?? 0,
                totalDiscountCents: normalizedLine?.discountCents ?? (item.total_discount ? dollarsToCents(item.total_discount) : 0),
                planDiscountCents: normalizedLine?.planDiscountCents ?? 0,
                couponDiscountCents: normalizedLine?.couponDiscountCents ?? 0,
              }).onConflictDoNothing().returning({ id: omsOrderLines.id });

              if (insertedLine) {
                await recordOrderLineCatalogIdentity(tx, { orderId: existing.id, orderLineId: insertedLine.id,
                  channelId: existing.channelId, previousVariantId: null, identity,
                  source: { channelId: existing.channelId, sku: item.sku,
                    externalVariantId: normalizedLine?.externalVariantId, externalProductId: normalizedLine?.externalProductId },
                  sourceEventId: `webhook_inbox:${inbox.receipt.id}` });
                await recordOmsLineAuthorityEvent({
                  db: tx,
                  orderId: existing.id,
                  orderLineId: insertedLine.id,
                  eventType: "line_inserted",
                  sourceEventId: `webhook_inbox:${inbox.receipt.id}`,
                  authority,
                });
              }
            });
          }
        }

        // Zero-out OMS lines that were removed from the Shopify order
        const shopifyLineIds = new Set(newLineItems.map((item: any) => String(item.id)));
        for (const existingLine of existingLines) {
          if (existingLine.externalLineItemId && !shopifyLineIds.has(existingLine.externalLineItemId)) {
            if ((existingLine.quantity || 0) > 0) {
              await db.transaction(async (tx: any) => {
                if ((await guardOrderEditShopifyIngress(tx,existing.id,shopifyOrder,new Date())).skipLines) return;
                // A newer native observation or paid event may have committed
                // since the header snapshot. Removal uses the same row lock as
                // matched-line updates and cannot overwrite that newer state.
                const [lockedLine] = await tx.select().from(omsOrderLines)
                  .where(eq(omsOrderLines.id, existingLine.id)).for("update").limit(1);
                if (!lockedLine) throw new Error("The removed OMS line disappeared during channel reconciliation.");
                const authority = deriveOmsLineAuthority({
                  sourceTopic: "orders/updated",
                  sourceEventId: `webhook_inbox:${inbox.receipt.id}`,
                  sourceInboxId: inbox.receipt.id,
                  financialStatus: shopifyOrder.financial_status,
                  quantity: 0,
                  fulfillableQuantity: 0,
                  currentQuantity: 0,
                  channelUpdatedAt: shopifyOrder.updated_at ?? null,
                  previous: lockedLine,
                });
                if (authority.staleChannelObservation) return;
                await tx
                  .update(omsOrderLines)
                  .set({
                    quantity: 0,
                    fulfillableQuantity: 0,
                    ...authorityLinePatch(authority),
                  })
                  .where(eq(omsOrderLines.id, existingLine.id));

                await recordOmsLineAuthorityEvent({
                  db: tx,
                  orderId: existing.id,
                  orderLineId: existingLine.id,
                  eventType: "line_removed",
                  sourceEventId: `webhook_inbox:${inbox.receipt.id}`,
                  previous: lockedLine,
                  authority,
                });
              });
              logger.info("oms.webhooks", { message: `${LOG_PREFIX} Zeroed removed OMS line ${existingLine.externalLineItemId} (SKU: ${existingLine.sku}) for order ${shopifyOrder.name || externalOrderId}` });
            }
          }
        }

        stage = "warehouse_reconciliation";
        const authorizedDemandResult: any = await db.execute(sql`
          SELECT 1
          FROM oms.oms_order_lines
          WHERE order_id = ${existing.id}
            AND COALESCE(authority_fulfillable_quantity, quantity, 0) > 0
            AND requires_shipping IS DISTINCT FROM false
          LIMIT 1
        `);
        const hasAuthorizedShippableWork = (authorizedDemandResult?.rows ?? []).length > 0;

        // Update WMS order items if they exist
        if (wmsOrderRows.length > 0) {
          if (isFinalOmsState) {
            logger.info("oms.webhooks", { message: `${LOG_PREFIX} orders/updated skipped WMS reconcile for final order ${shopifyOrder.name || externalOrderId}` });
          } else if (wmsSyncService) {
            await ensureOmsOrderQueuedForWmsSync(
              wmsSyncService,
              existing.id,
              shopifyOrder.name || externalOrderId,
            );
            // Propagate line item edits (qty changes, new items, removed items) to WMS
            try {
              const propagation = await wmsSyncService.propagateOmsEditsToWms(
                existing.id,
                newLineItems,
                orderData.sourceEventId,
              );
              if (propagation.updated > 0 || propagation.added > 0 || propagation.removed > 0) {
                logger.info("oms.webhooks", { detail: `${LOG_PREFIX} Propagated edits to WMS order ${wmsOrderRows[0].id}: ` +
                  `${propagation.updated} updated, ${propagation.added} added, ${propagation.removed} removed` });
              }
              if (propagation.flaggedForReview.length > 0) {
                logger.warn("oms.webhooks", { message: `${LOG_PREFIX} Order ${shopifyOrder.name || externalOrderId} has items needing manual review:`, detail: propagation.flaggedForReview });
              }
            } catch (propErr: any) {
              if (propErr?.code === "CANONICAL_DEMAND_RECONCILIATION_FAILED") {
                throw propErr;
              }
              logger.error("oms.webhooks", { message: `${LOG_PREFIX} WMS edit propagation failed for order ${shopifyOrder.name || externalOrderId}: ${propErr.message}` });
              await enqueueOmsWmsSyncRetry(
                db,
                existing.id,
                propErr instanceof Error ? propErr : new Error(propErr?.message ?? String(propErr)),
              );
            }
          } else {
            await enqueueOmsWmsSyncRetry(
              db,
              existing.id,
              new Error("orders/updated could not reconcile WMS lines because wmsSyncService is unavailable"),
            );
          }
        } else if (
          !isFinalOmsState &&
          hasAuthorizedShippableWork &&
          (shopifyOrder.financial_status === "paid" || shopifyOrder.financial_status === "partially_paid")
        ) {
          if (wmsSyncService) {
            await ensureOmsOrderQueuedForWmsSync(
              wmsSyncService,
              existing.id,
              shopifyOrder.name || externalOrderId,
            );
          } else {
            await enqueueOmsWmsSyncRetry(
              db,
              existing.id,
              new Error("orders/updated saw paid shippable work but wmsSyncService is unavailable"),
            );
          }
        }
      }

      // Units Shopify sold that OMS still will not ship are never silent:
      // awaiting payment is recorded as a visible state, and a fully paid
      // order with unshippable units is an error for a human.
      stage = "authority_gap";
      await recordChannelAuthorityGap(db, {
        omsOrderId: existing.id,
        externalOrderNumber: shopifyOrder.name ?? null,
        channelPaymentSettled,
        sourceEventId: orderData.sourceEventId,
      });

      // Log event
      stage = "event";
      await db.insert(omsOrderEvents).values({
        orderId: existing.id,
        eventType: "updated",
        details: {
          source: "shopify_webhook",
          financialStatus: shopifyOrder.financial_status,
          fulfillmentStatus: shopifyOrder.fulfillment_status,
        },
      });

      logger.info("oms.webhooks", { message: `${LOG_PREFIX} ✅ Updated order ${shopifyOrder.name} (OMS id=${existing.id})` });
      stage = "notification";
      pushToMissionControl(existing.id, "order.updated");

      // M18: Trigger real-time backfill bridge
      await db.execute(sql`NOTIFY shopify_order_ingested`);
      stage = "inbox_success";
      await markInboxSucceeded(inbox.receipt);
      acknowledgeProcessed(req, res);
    } catch (err: any) {
      const diagnostic = shopifyUpdateFailure(stage, err);
      logger.error("oms.webhooks", { topic: "orders/updated", inboxId: inbox.receipt.id, diagnostic });
      const safeError = err instanceof CountryCodeValidationError
        ? new CountryCodeValidationError(err.code) : new Error(diagnostic);
      safeError.message = diagnostic;
      await markInboxFailed(inbox.receipt, safeError);
      await handleProcessingFailure(req, res, {
        provider: "shopify",
        topic: "orders/updated",
        payload: shopifyOrder,
        error: safeError,
        sourceInboxId: inbox.receipt.id,
      });
    }
  });

  // =========================================================================
  // 3. POST /api/oms/webhooks/orders/cancelled
  // =========================================================================
  app.post("/api/oms/webhooks/orders/cancelled", webhookLimiter, async (req: Request, res: Response) => {
    const shopifyOrder = verifyAndParse(req, res);
    if (!shopifyOrder) return;

    const inbox = await receiveShopifyWebhook(req, res, "orders/cancelled", shopifyOrder);
    if (!inbox || !inbox.shouldProcess) return;

    acknowledgeAccepted(req, res);

    const externalOrderId = getExternalOrderId(shopifyOrder);
    logger.info("oms.webhooks", { message: `${LOG_PREFIX} orders/cancelled → ${shopifyOrder.name || externalOrderId}` });

    try {
      const channelId = await getChannelId(req, shopifyOrder);
      if (!channelId) throw new Error("Unknown Shopify channel domain");

      // P3.1: Validate & normalize cancel event through the canonical ChannelOrderAdapter boundary
      const normalizedCancel = shopifyOrderIntakeAdapter.normalizeCancel(
        shopifyOrder.cancelled_at
          ? shopifyOrder
          : { ...shopifyOrder, cancelled_at: new Date().toISOString() },
        { channelId },
      );
      if (!normalizedCancel) {
        throw new Error("Shopify orders/cancelled payload failed ChannelOrderAdapter.normalizeCancel");
      }
      const cancelReason = normalizedCancel.reason || "cancelled_by_shopify";

      // Find or create existing OMS order via ingestOrder
      const orderData = {
        ...mapShopifyOrderToOrderData(shopifyOrder),
        sourceTopic: "orders/cancelled",
        sourceEventId: `webhook_inbox:${inbox.receipt.id}`,
        sourceInboxId: inbox.receipt.id,
      };
      const existing = await omsService.ingestOrder(
        channelId,
        normalizedCancel.externalOrderId,
        orderData,
      );

      if (existing.status === "cancelled") {
        // P0.5 (audit F5b): "already cancelled" must NOT blind-skip. The
        // status is written BEFORE the cascade (deliberately — it blocks
        // concurrent sync/push while the cascade runs), so a cascade failure
        // followed by a webhook retry used to land here and return early —
        // reservations/WMS cleanup never re-ran, and recovery leaned
        // entirely on the 15-min reconciler. The completion marker is the
        // 'cancelled' event: cancelOrderCascade writes it LAST and is its
        // only writer, so its existence proves the cascade finished.
        const cascadeDone: any = await db.execute(sql`
          SELECT 1 FROM oms.oms_order_events
          WHERE order_id = ${existing.id}
            AND event_type = 'cancelled'
          LIMIT 1
        `);
        if ((cascadeDone?.rows?.length ?? 0) > 0) {
          logger.info("oms.webhooks", { message: `${LOG_PREFIX} Order ${shopifyOrder.name} already cancelled (cascade complete)` });
          await markInboxSucceeded(inbox.receipt);
          acknowledgeProcessed(req, res);
          return;
        }
        logger.warn("oms.webhooks", { message: `${LOG_PREFIX} Order ${shopifyOrder.name} is cancelled but the cascade never completed — re-running cascade` });
        await cancelOrderCascade(db, existing.id, {
          wmsServices,
          shipStationService,
          shippingEngine,
          source: "shopify_cancel_webhook_retry",
          reason: cancelReason,
          logPrefix: LOG_PREFIX,
        });
        await markInboxSucceeded(inbox.receipt);
        acknowledgeProcessed(req, res);
        return;
      }

      const now = new Date();
      const nextFinancialStatus = shopifyOrder.financial_status || existing.financialStatus;

      // P1.2: Route OMS status transition through the state-machine chokepoint
      const cancelVerdict = await transitionOmsOrderStatus(db, existing.id, {
        to: "cancelled",
        driver: "channel",
        reason: cancelReason,
        financialStatus: nextFinancialStatus,
        now,
      });

      if (cancelVerdict.outcome === "blocked_by_state") {
        if (nextFinancialStatus && nextFinancialStatus !== cancelVerdict.financialStatus) {
          await db
            .update(omsOrders)
            .set({ financialStatus: nextFinancialStatus, updatedAt: now })
            .where(eq(omsOrders.id, existing.id));
        }
        logger.warn("oms.webhooks", { message: `${LOG_PREFIX} Blocked orders/cancelled regression on OMS order ${existing.id} (${shopifyOrder.name}): ${cancelVerdict.reason}` });
        await markInboxSucceeded(inbox.receipt);
        acknowledgeProcessed(req, res);
        return;
      }

      await cancelOrderCascade(db, existing.id, {
        wmsServices,
        shipStationService,
        shippingEngine,
        source: "shopify_cancel_webhook",
        reason: cancelReason,
        logPrefix: LOG_PREFIX,
      });

      logger.info("oms.webhooks", { message: `${LOG_PREFIX} ✅ Cancelled order ${shopifyOrder.name} (OMS id=${existing.id})` });
      pushToMissionControl(existing.id, "order.cancelled");

      // M18: Trigger real-time backfill bridge
      await db.execute(sql`NOTIFY shopify_order_ingested`);
      await markInboxSucceeded(inbox.receipt);
      acknowledgeProcessed(req, res);
    } catch (err: any) {
      logger.error("oms.webhooks", { message: `${LOG_PREFIX} orders/cancelled error for ${shopifyOrder.name}: ${err.message}` });
      await markInboxFailed(inbox.receipt, err);
      await handleProcessingFailure(req, res, {
        provider: "shopify",
        topic: "orders/cancelled",
        payload: shopifyOrder,
        error: err,
        sourceInboxId: inbox.receipt.id,
      });
    }
  });

  // =========================================================================
  // 4. POST /api/oms/webhooks/orders/fulfilled
  // =========================================================================
  app.post("/api/oms/webhooks/orders/fulfilled", webhookLimiter, async (req: Request, res: Response) => {
    const shopifyOrder = verifyAndParse(req, res);
    if (!shopifyOrder) return;

    const inbox = await receiveShopifyWebhook(req, res, "orders/fulfilled", shopifyOrder);
    if (!inbox || !inbox.shouldProcess) return;

    acknowledgeAccepted(req, res);

    const externalOrderId = getExternalOrderId(shopifyOrder);
    logger.info("oms.webhooks", { message: `${LOG_PREFIX} orders/fulfilled → ${shopifyOrder.name || externalOrderId}` });

    try {
      const channelId = await getChannelId(req, shopifyOrder);
      if (!channelId) throw new Error("Unknown Shopify channel domain");

      // Find or create existing OMS order via ingestOrder
      const orderData = {
        ...mapShopifyOrderToOrderData(shopifyOrder),
        sourceTopic: "orders/fulfilled",
        sourceEventId: `webhook_inbox:${inbox.receipt.id}`,
        sourceInboxId: inbox.receipt.id,
      };
      const existing = await omsService.ingestOrder(channelId, externalOrderId, orderData);

      const fulfillments = Array.isArray(shopifyOrder.fulfillments)
        ? shopifyOrder.fulfillments
        : [];
      if (!channelFulfillmentIngress) {
        throw Object.assign(new Error("Channel fulfillment ingress service is unavailable"), {
          code: "CHANNEL_FULFILLMENT_INGRESS_UNAVAILABLE",
        });
      }
      if (fulfillments.length === 0) {
        throw Object.assign(
          new Error("Shopify orders/fulfilled payload contains no fulfillment packages"),
          { code: "SHOPIFY_FULFILLMENT_PACKAGES_MISSING" },
        );
      }

      const packageResults: Array<Record<string, unknown>> = [];
      for (const fulfillment of fulfillments) {
        const sourceFulfillmentId = String(fulfillment?.id ?? "").trim();
        if (!sourceFulfillmentId) {
          throw Object.assign(new Error("Shopify fulfillment package is missing its id"), {
            code: "SHOPIFY_FULFILLMENT_ID_MISSING",
          });
        }
        const outcome = await processShopifyFulfillmentIngress(
          channelFulfillmentIngress,
          {
            ...fulfillment,
            order_id: externalOrderId,
          },
          {
            sourceChannelId: channelId,
            sourceEventId: `webhook_inbox:${inbox.receipt.id}:fulfillment:${sourceFulfillmentId}`,
            sourceInboxId: inbox.receipt.id,
            eventKind: "reconciled",
            source: "shopify_orders_fulfilled",
            correlationId: `webhook_inbox:${inbox.receipt.id}`,
            causationId: `webhook_inbox:${inbox.receipt.id}`,
          },
        );
        packageResults.push({
          fulfillmentId: sourceFulfillmentId,
          actionable: outcome.actionable,
          processingStatus: outcome.result?.processingStatus ?? "ignored",
          receiptId: outcome.result?.receiptId ?? null,
          physicalShipmentId: outcome.result?.physicalShipmentId ?? null,
          replayed: outcome.result?.replayed ?? false,
        });
      }

      logger.info("shopify_order_fulfillment_packages_ingested", { event: "shopify_order_fulfillment_packages_ingested", omsOrderId: existing.id, externalOrderId, packageCount: packageResults.length, packages: packageResults });
      pushToMissionControl(existing.id, "order.fulfilled");

      // M18: Trigger real-time backfill bridge
      await db.execute(sql`NOTIFY shopify_order_ingested`);
      await markInboxSucceeded(inbox.receipt);
      acknowledgeProcessed(req, res);
    } catch (err: any) {
      logger.error("oms.webhooks", { message: `${LOG_PREFIX} orders/fulfilled error for ${shopifyOrder.name}: ${err.message}` });
      await markInboxFailed(inbox.receipt, err);
      await handleProcessingFailure(req, res, {
        provider: "shopify",
        topic: "orders/fulfilled",
        payload: shopifyOrder,
        error: err,
        sourceInboxId: inbox.receipt.id,
      });
    }
  });

  // =========================================================================
  // 5. POST /api/oms/webhooks/refunds/create
  // =========================================================================
  app.post("/api/oms/webhooks/refunds/create", webhookLimiter, async (req: Request, res: Response) => {
    const refundPayload = verifyAndParse(req, res);
    if (!refundPayload) return;

    const inbox = await receiveShopifyWebhook(req, res, "refunds/create", refundPayload);
    if (!inbox || !inbox.shouldProcess) return;

    acknowledgeAccepted(req, res);

    // Shopify refund payload has order_id at top level
    const shopifyOrderId = refundPayload.order_id;
    const shopifyOrderGid = `gid://shopify/Order/${shopifyOrderId}`;
    logger.info("oms.webhooks", { message: `${LOG_PREFIX} refunds/create → order ${shopifyOrderId}` });

    try {
      const channelId = await getChannelId(req, refundPayload);
      if (!channelId) throw new Error("Unknown Shopify channel domain");

      // P3.1: Validate & normalize refund event through the canonical ChannelOrderAdapter boundary
      const normalizedRefund = shopifyOrderIntakeAdapter.normalizeRefund(
        refundPayload,
        { channelId },
      );
      if (!normalizedRefund) {
        throw new Error("Shopify refunds/create payload missing order_id");
      }
      const refundOrderGid = normalizedRefund.externalOrderId.startsWith("gid://shopify/Order/")
        ? normalizedRefund.externalOrderId
        : `gid://shopify/Order/${normalizedRefund.externalOrderId}`;
      const refundOrderNumericId = normalizedRefund.externalOrderId.startsWith("gid://shopify/Order/")
        ? normalizedRefund.externalOrderId.slice("gid://shopify/Order/".length)
        : normalizedRefund.externalOrderId;

      // Find OMS order — try GID first, then numeric ID
      let existing = await db
        .select()
        .from(omsOrders)
        .where(
          and(
            eq(omsOrders.channelId, channelId),
            eq(omsOrders.externalOrderId, refundOrderGid),
          ),
        )
        .limit(1)
        .then((r: any[]) => r[0]);

      if (!existing) {
        existing = await db
          .select()
          .from(omsOrders)
          .where(
            and(
              eq(omsOrders.channelId, channelId),
              eq(omsOrders.externalOrderId, refundOrderNumericId),
            ),
          )
          .limit(1)
          .then((r: any[]) => r[0]);
      }

      if (!existing) {
        logger.info("oms.webhooks", { message: `${LOG_PREFIX} Order ${shopifyOrderId} not in OMS, skipping refund` });
        await markInboxSucceeded(inbox.receipt);
        acknowledgeProcessed(req, res);
        return;
      }

      const now = new Date();

      // Determine financial status
      const refundLineItems = refundPayload.refund_line_items || [];
      // Replacing an order-edit line can create a transaction-free bookkeeping
      // refund for its entire old quantity. Physical disposition is owned by the
      // cascade; quantities are never evidence that money was fully refunded.

      // Compute refund amount from Zod-validated ChannelOrderAdapter.normalizeRefund
      const thisRefundCents = normalizedRefund.refundAmountCents;

      // P0.5 (audit F5): refund financial updates are SERIALIZED per order and
      // applied ATOMICALLY in SQL.
      //  - The advisory xact lock closes both races the old JS
      //    read-modify-write had: two DIFFERENT refunds landing concurrently
      //    (each read the same stale prior → one amount silently lost), and
      //    the SAME refund replayed concurrently (both passed the marker
      //    check before either committed → double count).
      //  - The increment is `refund_amount_cents = COALESCE(...) + this`, so
      //    it is correct even against a stale `existing` row.
      //  - financial_status is derived from the CUMULATIVE amount vs the
      //    order total (not per-payload), so stacked partial refunds and
      //    money-only refunds resolve to 'refunded' exactly when the order
      //    is fully refunded.
      let refundSkippedAsReplay = false;
      let cumulative = { refundAmountCents: 0, financialStatus: "partially_refunded" };
      await db.transaction(async (tx: any) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(918411, ${existing.id})`);

        const refundAlreadyApplied: any = await tx.execute(sql`
          SELECT 1 FROM oms.oms_order_events
          WHERE order_id = ${existing.id}
            AND event_type = 'refunded'
            AND details->>'refundId' = ${String(refundPayload.id)}
          LIMIT 1
        `);
        if ((refundAlreadyApplied?.rows?.length ?? 0) > 0) {
          refundSkippedAsReplay = true;
          return;
        }

        const financialEvidence: {
          rows: Array<{
            total_cents: number | string | null;
            refund_amount_cents: number | string | null;
            financial_status: string | null;
          }>;
        } = await tx.execute(sql`
          SELECT total_cents,refund_amount_cents,financial_status
          FROM oms.oms_orders WHERE id=${existing.id} FOR UPDATE
        `);
        const financialRow = financialEvidence?.rows?.[0];
        if (!financialRow) throw new Error("The refunded order no longer exists.");
        const financialStatus = deriveShopifyRefundFinancialStatus({
          totalCents: financialRow.total_cents,
          previousRefundCents: financialRow.refund_amount_cents,
          refundCents: thisRefundCents,
          previousFinancialStatus: financialRow.financial_status,
        });
        const updated: any = await tx.execute(sql`
          UPDATE oms.oms_orders SET
            refund_amount_cents = COALESCE(refund_amount_cents, 0) + ${thisRefundCents},
            financial_status = ${financialStatus},
            refunded_at = CASE WHEN ${thisRefundCents} > 0 THEN ${now} ELSE refunded_at END,
            updated_at = ${now}
          WHERE id = ${existing.id}
          RETURNING refund_amount_cents, financial_status
        `);
        cumulative = {
          refundAmountCents: readIntegerCents(updated?.rows?.[0]?.refund_amount_cents ?? 0, "refund amount", true),
          financialStatus: String(updated?.rows?.[0]?.financial_status ?? "partially_refunded"),
        };

        await tx.insert(omsOrderEvents).values({
          orderId: existing.id,
          eventType: "refunded",
          details: {
            source: "shopify_webhook",
            refundId: refundPayload.id,
            financialStatus: cumulative.financialStatus,
            thisRefundCents,
            cumulativeRefundCents: cumulative.refundAmountCents,
            refundedLineItems: refundLineItems.length,
            restockedItems: refundLineItems.filter((li: any) => li.restock === true).length,
          },
        });
      });

      if (refundSkippedAsReplay) {
        logger.info("oms.webhooks", { message: `${LOG_PREFIX} refund ${refundPayload.id} already applied to order ${existing.externalOrderNumber} — skipping financial update, re-running cascade only` });
      }

      // The line cascade owns commercial authority, WMS work reduction,
      // expected-return creation, and event-keyed reservation release. A
      // failure propagates so the same inbox record retries; every leg is
      // idempotent by the Shopify refund id.
      const cascade = await applyShopifyRefundCascade(
        db,
        refundPayload,
        {
          // OMS already resolved above — short-circuit the helper.
          resolveOmsOrder: async () => ({ id: existing.id }),
          readMerchandiseSnapshot: () => readChannelShopifyMerchandise(db, {
            channelId, orderId: String(shopifyOrderId),
          }),
          reconcileRefundOrderDemand: wmsServices
            ? async (args) => wmsServices.reservation.reconcileRefundOrderDemand(args)
            : undefined,
          shipstation:
            !shippingEngine && shipStationService
              ? {
                  cancelOrder: async (shipstationOrderId: number) =>
                    shipStationService.cancelOrder(shipstationOrderId),
                }
              : undefined,
          shippingEngine: shippingEngine ?? undefined,
          pushShipment:
            shippingEngine?.isConfigured() === true &&
            typeof shippingEngine.upsertShipment === "function"
              ? async (shipmentId: number) => {
                  try {
                    await pushShipmentThroughEngine(
                      db,
                      { upsertShipment: shippingEngine.upsertShipment!.bind(shippingEngine) },
                      shipmentId,
                    );
                  } catch (err: any) {
                    await enqueueShipStationShipmentPushRetry(
                      db,
                      shipmentId,
                      err instanceof Error ? err : new Error(err?.message ?? String(err)),
                    );
                  }
                }
              : shipStationService?.isConfigured() === true &&
                  typeof shipStationService.pushShipment === "function"
                ? async (shipmentId: number) => {
                    try {
                      await shipStationService!.pushShipment!(shipmentId);
                    } catch (err: any) {
                      await enqueueShipStationShipmentPushRetry(
                        db,
                        shipmentId,
                        err instanceof Error ? err : new Error(err?.message ?? String(err)),
                      );
                    }
                  }
                : undefined,
          recordReturnCase: RETURN_CASE_SHOPIFY_RUNTIME_ENABLED
            ? recordShopifyRefundReturnCase
            : undefined,
        },
        {
          channelId,
          sourceInboxId: inbox.receipt.id,
          now,
          logPrefix: LOG_PREFIX,
        },
      );
      logger.info("oms.webhooks", { detail: `${LOG_PREFIX} refunds/create cascade for order ${existing.externalOrderNumber}: ` +
          `outcome=${cascade.outcome} returnExpected=${cascade.returnExpected} ` +
          `returnId=${cascade.returnId ?? "null"} adjustedLines=${cascade.adjustedLines} ` +
          `releasedReservations=${cascade.releasedReservationQuantity} ` +
          `cancelled=${cascade.cancelledShipments} repushed=${cascade.repushedShipments} ` +
          `flagged=${cascade.flaggedShipments} warnings=${cascade.warnings.length}` });

      logger.info("oms.webhooks", { detail: `${LOG_PREFIX} ✅ Processed refund for order ${existing.externalOrderNumber} → ` +
          `${refundSkippedAsReplay ? "replay (financials unchanged)" : `${cumulative.financialStatus} (cumulative ${cumulative.refundAmountCents}¢)`}` });
      pushToMissionControl(existing.id, "order.refunded");
      await markInboxSucceeded(inbox.receipt);
      acknowledgeProcessed(req, res);
    } catch (err: any) {
      logger.error("oms.webhooks", { message: `${LOG_PREFIX} refunds/create error for order ${shopifyOrderId}: ${err.message}` });
      await markInboxFailed(inbox.receipt, err);
      await handleProcessingFailure(req, res, {
        provider: "shopify",
        topic: "refunds/create",
        payload: refundPayload,
        error: err,
        sourceInboxId: inbox.receipt.id,
      });
    }
  });

  logger.info("oms.webhooks", { message: `${LOG_PREFIX} Registered 5 webhook endpoints` });
}
