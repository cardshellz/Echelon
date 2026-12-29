/**
 * OMS Service — Unified Order Management
 *
 * Channel-agnostic order ingestion, inventory reservation, warehouse routing,
 * and fulfillment tracking. All channel orders normalize through this service.
 */

import { eq, and, sql, desc, asc, gte, lte, or, ilike, count, inArray } from "drizzle-orm";
import { CountryCodeValidationError, parseCountryCode } from "@shared/country-code";
import {
  omsOrders, omsOrderLines, omsOrderEvents,
  type InsertOmsOrder, type InsertOmsOrderLine, type OmsOrder, type OmsOrderLine,
  channels,
} from "@shared/schema";
import type { ShopifyAdminGraphQLClient } from "../../shopify/admin-gql-client.api";
import {
  deriveOmsLineAuthority,
  type OmsLineAuthorityState,
} from "./oms-line-authority";
import { recordOmsLineAuthorityEvent } from "./oms-line-authority-ledger";
import {
  allowedOmsOrderFromStatuses,
  isTerminalOmsOrderStatus,
  recordShipmentOutcome,
} from "./oms-order-status-core";
import { guardOrderEditShopifyIngress } from "../../order-edits/oms-coordination.api";
import { resolveOrderLineCatalogIdentity, recordOrderLineCatalogIdentity, orderLineInventoryIdentitySnapshot } from "./order-line-catalog-identity.service";
import { isShopifyOrderSource, normalizeShopifyCustomerId, ShopifyCustomerIdentityError, validateShopifyCustomerIdentityCopy } from "./shopify-customer-identity";
import { logger } from "../../../platform/observability/logger";
import type { OmsIngestStage } from "./oms-ingest-stage";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface OrderData {
  externalOrderNumber?: string;
  status?: string;
  financialStatus?: string;
  fulfillmentStatus?: string;
  customerName?: string;
  customerEmail?: string;
  customerPhone?: string;
  /** Channel-agnostic customer id in the source channel (Shopify customer id, eBay buyer id, …). */
  externalCustomerId?: string | null;
  shipToName?: string;
  shipToCompany?: string | null;
  shipToAddress1?: string;
  shipToAddress2?: string;
  shipToCity?: string;
  shipToState?: string;
  shipToZip?: string;
  shipToCountry?: string | null;
  shippingMethod?: string | null;
  shippingMethodCode?: string | null;
  shippingServiceLevel?: "standard" | "expedited" | "overnight";
  channelShipByDate?: Date | string | null;
  subtotalCents?: number;
  grossSubtotalCents?: number; // pre-discount merchandise subtotal
  shippingCents?: number;
  taxCents?: number;
  discountCents?: number;
  totalCents?: number;
  currency?: string;
  taxExempt?: boolean;
  rawPayload?: unknown;
  notes?: string;
  tags?: string[];
  // C22b — fraud risk fields captured at OMS ingest from Shopify webhook
  // payloads (§6 Group E, Decision D3). NULL for non-Shopify channels and
  // for older orders ingested via the bridge path that does not carry the
  // raw payload. Risk score is stored as a string to match the DB numeric
  // column and avoid float precision loss (coding-standards Rule #3).
  riskLevel?: string | null;
  riskScore?: string | null;
  riskRecommendation?: string | null;
  riskFacts?: unknown;
  orderedAt: Date;
  lineItems: LineItemData[];
  sourceTopic?: string;
  sourceEventId?: string | null;
  sourceInboxId?: number | null;
  channelUpdatedAt?: Date | string | null;
}

/** Shopify mappers must explicitly copy an ID or declare a genuine guest order. */
export interface ShopifyOrderData extends OrderData {
  externalCustomerId: string | null;
}

export interface LineItemData {
  externalLineItemId?: string;
  externalProductId?: string | null;
  externalVariantId?: string | null;
  sku?: string | null;
  title?: string;
  name?: string | null;
  variantTitle?: string | null;
  quantity: number;
  paidPriceCents?: number;
  retailPriceCents?: number; // pre-discount unit price (Shopify line price)
  totalCents?: number;
  taxCents?: number;
  discountCents?: number;
  planDiscountCents?: number;
  couponDiscountCents?: number;
  taxable?: boolean;
  requiresShipping?: boolean;
  /** Explicit channel commercial quantity; never inferred from remaining work. */
  currentQuantity?: number | null;
  fulfillableQuantity?: number | null;
  fulfillmentService?: string | null;
  fulfillmentProvider?: string | null;
  providerFulfillmentOrderId?: string | null;
  providerFulfillmentOrderLineItemId?: string | null;
  properties?: any | null;
  compareAtPriceCents?: number | null;
  taxLines?: any | null;
  discountAllocations?: any | null;
}

export interface OmsOrderWithLines extends OmsOrder {
  lines: OmsOrderLine[];
  events?: Array<{ id: number; eventType: string; details: unknown; createdAt: Date }>;
  channelName?: string;
}

export interface OmsOrderFlowHistoryEntry {
  id: string;
  source: "webhook_inbox" | "webhook_retry" | "reconciliation" | "alert" | "event";
  status: string;
  label: string;
  details: unknown;
  createdAt: Date | string | null;
}

function coerceValidDate(value: Date | string | null | undefined): Date | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function sameDateTime(
  left: Date | string | null | undefined,
  right: Date | string | null | undefined,
): boolean {
  const leftDate = coerceValidDate(left);
  const rightDate = coerceValidDate(right);
  if (!leftDate && !rightDate) return true;
  if (!leftDate || !rightDate) return false;
  return leftDate.getTime() === rightDate.getTime();
}

function authorityValues(state: OmsLineAuthorityState) {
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

function buildLineAuthorityState(
  data: OrderData,
  item: LineItemData,
  previous?: {
    channelObservedQuantity?: number | null;
    channelCurrentQuantity?: number | null;
    channelQuantityUpdatedAt?: Date | string | null;
    paidQuantity?: number | null;
    authorityFulfillableQuantity?: number | null;
    authorizationStatus?: string | null;
    authorizedAt?: Date | string | null;
    authorizedByEventId?: string | null;
  } | null,
) {
  return deriveOmsLineAuthority({
    sourceTopic: data.sourceTopic ?? "unknown",
    sourceEventId: data.sourceEventId ?? null,
    sourceInboxId: data.sourceInboxId ?? null,
    financialStatus: data.financialStatus,
    quantity: item.quantity,
    currentQuantity: item.currentQuantity ?? null,
    channelUpdatedAt: data.channelUpdatedAt,
    fulfillableQuantity: item.fulfillableQuantity ?? null,
    previous,
  });
}

// ---------------------------------------------------------------------------
// External order id normalization
// ---------------------------------------------------------------------------

const SHOPIFY_ORDER_GID_PREFIX = "gid://shopify/Order/";

/**
 * Canonicalize a Shopify external order id to its bare numeric form.
 *
 * Two ingestion paths historically stored different formats in
 * oms_orders.external_order_id for the SAME Shopify order:
 *   - webhook path (getExternalOrderId): numeric "12011890671775"
 *   - bridge path  (shopify_orders.id):  GID "gid://shopify/Order/12011890671775"
 *
 * Because the OMS dedup key is (channel_id, external_order_id), the two
 * formats never collided — so a bridged order + a later webhook for the
 * same order produced TWO oms_orders rows, and a cancel webhook (numeric)
 * could cancel an empty duplicate while the real order (GID, with the WMS
 * order + shipment) stayed active. Normalizing at the chokepoint makes both
 * paths converge on the numeric form. Non-Shopify ids pass through unchanged.
 */
export function normalizeExternalOrderId(externalOrderId: string): string {
  const s = String(externalOrderId).trim();
  if (s.startsWith(SHOPIFY_ORDER_GID_PREFIX)) {
    return s.substring(SHOPIFY_ORDER_GID_PREFIX.length);
  }
  return s;
}

// ---------------------------------------------------------------------------
// Service Factory
// ---------------------------------------------------------------------------

export function createOmsService(db: any, reservationService?: any, options: { clock?: () => Date } = {}) {
  const clock = options.clock ?? (() => new Date());
  /**
   * Ingest an order from any channel — idempotent by (channel_id, external_order_id).
   * Returns existing order if already ingested.
   */
  async function ingestOrder(
    channelId: number,
    externalOrderIdRaw: string,
    data: OrderData,
    observeStage?: (stage: OmsIngestStage) => void,
  ): Promise<OmsOrder> {
    // Reject malformed destinations before order, line, or audit writes. A
    // missing country is stored as unknown and must be supplied before shipping.
    observeStage?.("ingest_country");
    let shipToCountry: string | null;
    try {
      shipToCountry = parseCountryCode(data.shipToCountry);
    } catch (error) {
      if (error instanceof CountryCodeValidationError) {
        logger.error("oms_country_validation_failed", { event: "oms_country_validation_failed", operation: "ingest_order", channelId, code: error.code });
      }
      throw error;
    }
    // Canonicalize the external id so the bridge (GID) and webhook (numeric)
    // paths converge on a single dedup key. See normalizeExternalOrderId.
    const externalOrderId = normalizeExternalOrderId(externalOrderIdRaw);
    observeStage?.("ingest_customer_validate");
    let shopifyCustomerId: string | null;
    try {
      validateShopifyCustomerIdentityCopy(data);
      shopifyCustomerId = isShopifyOrderSource(data.sourceTopic)
        ? normalizeShopifyCustomerId(data.externalCustomerId)
        : null;
    } catch (error) {
      if (error instanceof ShopifyCustomerIdentityError) {
        logger.error("oms_customer_identity_validation_failed", { event: "oms_customer_identity_validation_failed", channelId, externalOrderId, code: error.code });
      }
      throw error;
    }
    // Atomic ingestion: order row + line items + created event in one transaction.
    // Without this, a concurrent webhook can see the order row before lines exist
    // and trigger a WMS sync against an incomplete order (zero line items).
    observeStage?.("ingest_order_transaction");
    const order = await db.transaction(async (tx: any) => {
      observeStage?.("ingest_order_insert");
      const [inserted] = await tx
        .insert(omsOrders)
        .values({
          channelId,
          externalOrderId,
          externalOrderNumber: data.externalOrderNumber || externalOrderId,
          status: data.status || "pending",
          financialStatus: data.financialStatus || "paid",
          fulfillmentStatus: data.fulfillmentStatus || "unfulfilled",
          customerName: data.customerName,
          customerEmail: data.customerEmail,
          customerPhone: data.customerPhone,
          externalCustomerId: isShopifyOrderSource(data.sourceTopic) ? shopifyCustomerId : data.externalCustomerId,
          shipToName: data.shipToName,
          shipToCompany: data.shipToCompany ?? null,
          shipToAddress1: data.shipToAddress1,
          shipToAddress2: data.shipToAddress2,
          shipToCity: data.shipToCity,
          shipToState: data.shipToState,
          shipToZip: data.shipToZip,
          shipToCountry,
          subtotalCents: data.subtotalCents || 0,
          grossSubtotalCents: data.grossSubtotalCents || 0,
          shippingCents: data.shippingCents || 0,
          taxCents: data.taxCents || 0,
          discountCents: data.discountCents || 0,
          totalCents: data.totalCents || 0,
          currency: data.currency || "USD",
          taxExempt: data.taxExempt || false,
          rawPayload: data.rawPayload as any,
          notes: data.notes,
          tags: data.tags ? JSON.stringify(data.tags) : null,
          riskLevel: data.riskLevel ?? null,
          riskScore: data.riskScore ?? null,
          riskRecommendation: data.riskRecommendation ?? null,
          riskFacts: (data.riskFacts ?? null) as any,
          shippingMethod: data.shippingMethod || null,
          shippingMethodCode: data.shippingMethodCode || null,
          shippingServiceLevel: data.shippingServiceLevel || "standard",
          channelShipByDate: data.channelShipByDate
            ? (data.channelShipByDate instanceof Date
                ? data.channelShipByDate
                : new Date(data.channelShipByDate))
            : null,
          orderedAt: data.orderedAt,
        } satisfies InsertOmsOrder)
        .onConflictDoNothing({ target: [omsOrders.channelId, omsOrders.externalOrderId] })
        .returning();

      if (!inserted) {
        if (shopifyCustomerId !== null) {
          // Lock the deduplicated order before filling a missing identity. A
          // concurrent replay must never replace an already assigned customer.
          observeStage?.("ingest_customer_lock");
          const [existing] = await tx.select().from(omsOrders)
            .where(and(eq(omsOrders.channelId, channelId), eq(omsOrders.externalOrderId, externalOrderId)))
            .for("update").limit(1);
          if (!existing) throw new ShopifyCustomerIdentityError("OMS_ORDER_IDENTITY_UNAVAILABLE",
            "The OMS order could not be resolved after an ingestion conflict.", { channelId, externalOrderId });
          const existingCustomerId = normalizeShopifyCustomerId(existing.externalCustomerId);
          if (existingCustomerId !== null && existingCustomerId !== shopifyCustomerId) {
            logger.error("oms_customer_identity_conflict", { event: "oms_customer_identity_conflict", orderId: existing.id, channelId, externalOrderId, code: "OMS_CUSTOMER_ID_CONFLICT" });
            throw new ShopifyCustomerIdentityError("OMS_CUSTOMER_ID_CONFLICT", "The existing OMS order belongs to a different Shopify customer.",
              { orderId: existing.id, channelId, externalOrderId });
          }
          if (existingCustomerId === null) {
            const observedAt = clock();
            observeStage?.("ingest_customer_backfill");
            await tx.update(omsOrders).set({ externalCustomerId: shopifyCustomerId, updatedAt: observedAt })
              .where(eq(omsOrders.id, existing.id));
            observeStage?.("ingest_customer_audit");
            await tx.insert(omsOrderEvents).values({
              orderId: existing.id,
              eventType: "external_customer_identity_backfilled",
              createdAt: observedAt,
              details: {
                actor: "shopify_order_ingestion", source: data.sourceTopic,
                sourceEventId: data.sourceEventId ?? null, sourceInboxId: data.sourceInboxId ?? null,
                channelId, externalOrderId, before: null, after: shopifyCustomerId,
              },
            });
          }
        }
        observeStage?.("ingest_order_transaction");
        return null;
      }

      for (const item of data.lineItems) {
        observeStage?.("ingest_line_identity");
        const identity = await resolveOrderLineCatalogIdentity(tx, { ...item, channelId });
        const productVariantId = identity?.id ?? null;
        const variantCompareAtPrice = identity?.compareAtPriceCents ?? null;

        observeStage?.("ingest_line_authority");
        const authority = buildLineAuthorityState(data, item);
        observeStage?.("ingest_line_write");
        const [insertedLine] = await tx.insert(omsOrderLines).values({
          orderId: inserted.id,
          productVariantId,
          ...orderLineInventoryIdentitySnapshot(identity),
          externalLineItemId: item.externalLineItemId,
          externalProductId: item.externalProductId || null,
          sku: item.sku,
          title: item.title,
          name: item.name ?? item.title ?? null,
          variantTitle: item.variantTitle,
          quantity: item.quantity,
          ...authorityValues(authority),
          paidPriceCents: item.paidPriceCents || 0,
          retailPriceCents: item.retailPriceCents || 0,
          totalPriceCents: item.totalCents || 0,
          totalDiscountCents: item.discountCents || 0,
          planDiscountCents: item.planDiscountCents || 0,
          couponDiscountCents: item.couponDiscountCents || 0,
          taxable: item.taxable ?? true,
          requiresShipping: item.requiresShipping ?? true,
          fulfillableQuantity: item.fulfillableQuantity ?? null,
          fulfillmentService: item.fulfillmentService ?? null,
          fulfillmentProvider: item.fulfillmentProvider ?? null,
          providerFulfillmentOrderId: item.providerFulfillmentOrderId ?? null,
          providerFulfillmentOrderLineItemId: item.providerFulfillmentOrderLineItemId ?? null,
          properties: item.properties ?? null,
          compareAtPriceCents: item.compareAtPriceCents ?? variantCompareAtPrice,
          taxLines: item.taxLines ?? null,
          discountAllocations: item.discountAllocations ?? null,
          orderNumber: data.externalOrderNumber || null,
        } satisfies InsertOmsOrderLine).onConflictDoNothing().returning({ id: omsOrderLines.id });

        if (insertedLine) {
          observeStage?.("ingest_line_identity_audit");
          await recordOrderLineCatalogIdentity(tx, { orderId: inserted.id, orderLineId: insertedLine.id,
            channelId, previousVariantId: null, identity, source: { ...item, channelId }, sourceEventId: data.sourceEventId });
          observeStage?.("ingest_line_authority_audit");
          await recordOmsLineAuthorityEvent({
            db: tx,
            orderId: inserted.id,
            orderLineId: insertedLine.id,
            eventType: "line_inserted",
            sourceEventId: data.sourceEventId ?? null,
            authority,
          });
        }
      }

      observeStage?.("ingest_created_audit");
      await tx.insert(omsOrderEvents).values({
        orderId: inserted.id,
        eventType: "created",
        details: { channelId, externalOrderId, lineItemCount: data.lineItems.length },
      });

      logger.info("oms.service", { message: `[OMS] Ingested order ${data.externalOrderNumber || externalOrderId} from channel ${channelId}` });
      observeStage?.("ingest_order_transaction");
      return inserted;
    });

    if (!order) {
      logger.info("oms.service", { message: `[METRIC] oms.duplicate_ingest_avoided_total=1 (channel_id=${channelId}, external_order_id=${externalOrderId})` });

      observeStage?.("ingest_order_lookup");
      const existing = await db
        .select()
        .from(omsOrders)
        .where(
          and(
            eq(omsOrders.channelId, channelId),
            eq(omsOrders.externalOrderId, externalOrderId),
          ),
        )
        .limit(1);

      if (existing.length === 0) {
        throw new Error(`[OMS] Unresolved race condition hit avoiding duplicate for ${externalOrderId}. Order not found after conflict.`);
      }

      let existingOrder = existing[0];
      observeStage?.("ingest_edit_guard");
      if ((await db.transaction((tx: any) => guardOrderEditShopifyIngress(tx,existingOrder.id,data.rawPayload,new Date()))).skipLines) return existingOrder;
      const incomingChannelShipByDate = coerceValidDate(data.channelShipByDate);
      if (
        incomingChannelShipByDate &&
        !sameDateTime(existingOrder.channelShipByDate as Date | string | null, incomingChannelShipByDate)
      ) {
        observeStage?.("ingest_ship_by");
        const [updatedExistingOrder] = await db
          .update(omsOrders)
          .set({
            channelShipByDate: incomingChannelShipByDate,
            updatedAt: new Date(),
          })
          .where(eq(omsOrders.id, existingOrder.id))
          .returning();

        existingOrder = updatedExistingOrder ?? existingOrder;

        observeStage?.("ingest_ship_by_audit");
        await db.insert(omsOrderEvents).values({
          orderId: existingOrder.id,
          eventType: "channel_ship_by_date_updated",
          details: {
            source: "duplicate_ingest",
            previous: coerceValidDate(existing[0].channelShipByDate as Date | string | null)?.toISOString() ?? null,
            next: incomingChannelShipByDate.toISOString(),
          },
        });
      }

      let insertedLines = 0;
      let updatedLines = 0;

      // One transaction for the whole order. Committing line by line let a
      // concurrent sync see a half-authorized order: on #63964 (2026-10-06)
      // orders/paid authorized line 1, failed before lines 2-4, and an
      // orders/updated sync pushed a 1-item ShipStation order in between.
      // Lines are locked in id order up front so concurrent ingests of the
      // same order queue behind each other instead of interleaving.
      observeStage?.("ingest_lines_transaction");
      await db.transaction(async (tx: any) => {
        observeStage?.("ingest_edit_guard");
        if ((await guardOrderEditShopifyIngress(tx,existingOrder.id,data.rawPayload,new Date())).skipLines) {
          observeStage?.("ingest_lines_transaction");
          return;
        }
        observeStage?.("ingest_lines_lock");
        const existingLines: OmsOrderLine[] = await tx
          .select()
          .from(omsOrderLines)
          .where(eq(omsOrderLines.orderId, existingOrder.id))
          .orderBy(omsOrderLines.id)
          .for("update");
        const existingLineByExternalId = new Map<string, OmsOrderLine>(
          existingLines
            .filter((line: OmsOrderLine) => line.externalLineItemId)
            .map((line: OmsOrderLine) => [line.externalLineItemId!, line]),
        );
        for (const item of data.lineItems) {
          const existingLine = item.externalLineItemId
            ? existingLineByExternalId.get(item.externalLineItemId)
            : undefined;

          if (existingLine) {
            observeStage?.("ingest_lines_lock");
            const [lockedLine] = await tx
              .select()
              .from(omsOrderLines)
              .where(eq(omsOrderLines.id, existingLine.id))
              .for("update")
              .limit(1);
            const previousAuthority = lockedLine ?? existingLine;
            // The locked authority already makes a stale observation a no-op.
            // Do not re-resolve historical catalog identity for a line we will not write.
            observeStage?.("ingest_line_authority");
            const authority = buildLineAuthorityState(data, item, previousAuthority);
            if (authority.staleChannelObservation) continue;
            observeStage?.("ingest_line_identity");
            const identity = await resolveOrderLineCatalogIdentity(tx, {
              ...item, channelId, previousVariantId: previousAuthority.productVariantId, previousProductId: previousAuthority.catalogProductId,
            });
            const productVariantId = identity?.id ?? null;
            const variantCompareAtPrice = identity?.compareAtPriceCents ?? null;

            observeStage?.("ingest_line_write");
            await tx
              .update(omsOrderLines)
              .set({
                productVariantId: productVariantId ?? previousAuthority.productVariantId,
                ...orderLineInventoryIdentitySnapshot(identity, previousAuthority),
                externalProductId: item.externalProductId ?? previousAuthority.externalProductId ?? null,
                sku: item.sku ?? previousAuthority.sku,
                title: item.title ?? previousAuthority.title,
                name: item.name ?? previousAuthority.name ?? item.title ?? null,
                variantTitle: item.variantTitle ?? previousAuthority.variantTitle,
                quantity: item.quantity,
                ...authorityValues(authority),
                paidPriceCents: item.paidPriceCents ?? previousAuthority.paidPriceCents ?? 0,
                retailPriceCents: item.retailPriceCents ?? previousAuthority.retailPriceCents ?? 0,
                totalPriceCents: item.totalCents ?? previousAuthority.totalPriceCents ?? 0,
                totalDiscountCents: item.discountCents ?? previousAuthority.totalDiscountCents ?? 0,
                planDiscountCents: item.planDiscountCents ?? previousAuthority.planDiscountCents ?? 0,
                couponDiscountCents: item.couponDiscountCents ?? previousAuthority.couponDiscountCents ?? 0,
                taxable: item.taxable ?? previousAuthority.taxable ?? true,
                requiresShipping: item.requiresShipping ?? previousAuthority.requiresShipping ?? true,
                fulfillableQuantity: item.fulfillableQuantity ?? previousAuthority.fulfillableQuantity ?? null,
                fulfillmentService: item.fulfillmentService ?? previousAuthority.fulfillmentService ?? null,
                fulfillmentProvider: item.fulfillmentProvider ?? previousAuthority.fulfillmentProvider ?? null,
                providerFulfillmentOrderId: item.providerFulfillmentOrderId ?? previousAuthority.providerFulfillmentOrderId ?? null,
                providerFulfillmentOrderLineItemId: item.providerFulfillmentOrderLineItemId ?? previousAuthority.providerFulfillmentOrderLineItemId ?? null,
                properties: item.properties ?? previousAuthority.properties ?? null,
                compareAtPriceCents: item.compareAtPriceCents ?? variantCompareAtPrice ?? previousAuthority.compareAtPriceCents,
                taxLines: item.taxLines ?? previousAuthority.taxLines ?? null,
                discountAllocations: item.discountAllocations ?? previousAuthority.discountAllocations ?? null,
                orderNumber: data.externalOrderNumber || previousAuthority.orderNumber || null,
                updatedAt: new Date(),
              })
              .where(eq(omsOrderLines.id, existingLine.id));

            observeStage?.("ingest_line_identity_audit");
            await recordOrderLineCatalogIdentity(tx, { orderId: existingOrder.id, orderLineId: existingLine.id,
              channelId, previousVariantId: previousAuthority.productVariantId, previousProductId: previousAuthority.catalogProductId, identity,
              source: { ...item, channelId }, sourceEventId: data.sourceEventId });
            observeStage?.("ingest_line_authority_audit");
            await recordOmsLineAuthorityEvent({
              db: tx,
              orderId: existingOrder.id,
              orderLineId: existingLine.id,
              eventType: "line_updated",
              sourceEventId: data.sourceEventId ?? null,
              previous: previousAuthority,
              authority,
            });
            updatedLines += 1;
            continue;
          }

          observeStage?.("ingest_line_authority");
          const authority = buildLineAuthorityState(data, item);
          observeStage?.("ingest_line_identity");
          const identity = await resolveOrderLineCatalogIdentity(tx, { ...item, channelId });
          const productVariantId = identity?.id ?? null;
          const variantCompareAtPrice = identity?.compareAtPriceCents ?? null;
          observeStage?.("ingest_line_write");
          const [insertedLine] = await tx.insert(omsOrderLines).values({
            orderId: existingOrder.id,
            productVariantId,
            ...orderLineInventoryIdentitySnapshot(identity),
            externalLineItemId: item.externalLineItemId,
            externalProductId: item.externalProductId || null,
            sku: item.sku,
            title: item.title,
            name: item.name ?? item.title ?? null,
            variantTitle: item.variantTitle,
            quantity: item.quantity,
            ...authorityValues(authority),
            paidPriceCents: item.paidPriceCents || 0,
            retailPriceCents: item.retailPriceCents || 0,
            totalPriceCents: item.totalCents || 0,
            totalDiscountCents: item.discountCents || 0,
            planDiscountCents: item.planDiscountCents || 0,
            couponDiscountCents: item.couponDiscountCents || 0,
            taxable: item.taxable ?? true,
            requiresShipping: item.requiresShipping ?? true,
            fulfillableQuantity: item.fulfillableQuantity ?? null,
            fulfillmentService: item.fulfillmentService ?? null,
            fulfillmentProvider: item.fulfillmentProvider ?? null,
            providerFulfillmentOrderId: item.providerFulfillmentOrderId ?? null,
            providerFulfillmentOrderLineItemId: item.providerFulfillmentOrderLineItemId ?? null,
            properties: item.properties ?? null,
            compareAtPriceCents: item.compareAtPriceCents ?? variantCompareAtPrice,
            taxLines: item.taxLines ?? null,
            discountAllocations: item.discountAllocations ?? null,
            orderNumber: data.externalOrderNumber || null,
          } satisfies InsertOmsOrderLine).onConflictDoNothing().returning({ id: omsOrderLines.id });

          if (insertedLine) {
            observeStage?.("ingest_line_identity_audit");
            await recordOrderLineCatalogIdentity(tx, { orderId: existingOrder.id, orderLineId: insertedLine.id,
              channelId, previousVariantId: null, identity, source: { ...item, channelId }, sourceEventId: data.sourceEventId });
            observeStage?.("ingest_line_authority_audit");
            await recordOmsLineAuthorityEvent({
              db: tx,
              orderId: existingOrder.id,
              orderLineId: insertedLine.id,
              eventType: "line_inserted",
              sourceEventId: data.sourceEventId ?? null,
              authority,
            });
          }
          insertedLines += 1;
        }
        observeStage?.("ingest_lines_transaction");
      });

      if (insertedLines > 0 || updatedLines > 0) {
        logger.info("oms.service", { message: `[OMS] Reconciled duplicate ingest lines for order ${existingOrder.id}: inserted=${insertedLines} updated=${updatedLines}` });
      }

      return existingOrder;
    }

    return order;
  }

  /**
   * Reserve inventory for an OMS order's line items.
   * Delegates to the WMS ReservationService which gates on fungible ATP,
   * writes audit trail, tracks lots, and triggers channel sync.
   * Idempotent — checks for prior reservation event.
   */
  async function reserveInventory(orderId: number): Promise<{ reserved: number; failed: string[] }> {
    // Idempotency: check if already reserved
    const priorEvent = await db
      .select()
      .from(omsOrderEvents)
      .where(
        and(
          eq(omsOrderEvents.orderId, orderId),
          eq(omsOrderEvents.eventType, "inventory_reserved"),
        ),
      )
      .limit(1);

    if (priorEvent.length > 0) {
      return { reserved: 0, failed: [] };
    }

    // P0.1a — SINGLE-WRITER RESERVATION.
    // This function no longer places reservations of its own. Historically it
    // reserved keyed by (oms_order_id, oms_order_line_id) while WMS sync
    // reserved the same demand keyed by (wms_order_id, wms_order_item_id);
    // the per-item dedup guard cannot match across the two id schemes, so
    // every order that hit both paths was double-reserved — and the OMS-keyed
    // half leaked forever, because picks consume the WMS-keyed one and no
    // release path knew about the other (prod-confirmed 2026-07-02: 5,372
    // orphan reserves across 197 variants).
    //
    // Reservations now happen in exactly ONE place: the WMS-side
    // reserveOrder(wmsOrderId), which is ATP-gated and idempotent per item.
    // If the WMS order does not exist yet, we do nothing — WMS sync reserves
    // as part of creating it.
    if (!reservationService?.reserveOrder) {
      logger.error("oms.service", { message: `[OMS] reserveInventory called but no ReservationService wired. Order ${orderId} not reserved.` });
      return { reserved: 0, failed: ["no_reservation_service"] };
    }

    const wmsRows: any = await db.execute(sql`
      SELECT id FROM wms.orders
      WHERE (source IN ('oms', 'ebay') AND oms_fulfillment_order_id = ${String(orderId)})
         OR (source = 'shopify' AND source_table_id = ${String(orderId)})
      ORDER BY id DESC
      LIMIT 1
    `);
    const wmsOrder = wmsRows?.rows?.[0];
    if (!wmsOrder) {
      logger.info("oms.service", { message: `[OMS] reserveInventory(${orderId}): no WMS order yet — reservation happens at WMS sync (single-writer)` });
      return { reserved: 0, failed: [] };
    }

    const result = await reservationService.reserveOrder(Number(wmsOrder.id));
    const reserved = Number(result?.reserved ?? 0);
    const failed = (result?.failed ?? []).map((f: any) => f?.sku ?? String(f));

    await db.insert(omsOrderEvents).values({
      orderId,
      eventType: "inventory_reserved",
      details: {
        delegatedToWmsOrderId: Number(wmsOrder.id),
        reserved,
        failed,
        singleWriter: true,
      },
    });

    return { reserved, failed };
  }

  /**
   * Assign a warehouse to fulfill the order.
   * For now: assigns warehouse_id=1 (LEON) by default.
   */
  async function assignWarehouse(orderId: number, warehouseId: number = 1): Promise<void> {
    const whereChain = db
      .update(omsOrders)
      .set({ warehouseId, status: "confirmed", updatedAt: new Date() })
      .where(
        and(
          eq(omsOrders.id, orderId),
          sql`${omsOrders.status} NOT IN ('cancelled', 'shipped', 'partially_shipped', 'delivered', 'refunded')`,
        ),
      );
    const updated =
      typeof whereChain?.returning === "function"
        ? await whereChain.returning({ id: omsOrders.id })
        : await whereChain;
    if (Array.isArray(updated) && updated.length === 0) {
      return;
    }

    await db.insert(omsOrderEvents).values({
      orderId,
      eventType: "assigned_warehouse",
      details: { warehouseId },
    });
  }

  /**
   * Mark an order as shipped with tracking info (P1.2: delegates to `recordShipmentOutcome`).
   */
  async function markShipped(
    orderId: number,
    trackingNumber: string,
    carrier: string,
  ): Promise<OmsOrder> {
    const now = new Date();

    if (typeof db.execute === "function") {
      const outcome = await recordShipmentOutcome(db, {
        omsOrderId: orderId,
        status: "shipped",
        trackingNumber,
        carrier,
        shippedAt: now,
        now,
        markAllLinesFulfilled: true,
      });
      if (outcome.outcome === "not_found") {
        throw new Error(`OMS order ${orderId} not found`);
      }
      const [reloaded] = await db
        .select()
        .from(omsOrders)
        .where(eq(omsOrders.id, orderId))
        .limit(1);
      if (!reloaded) {
        throw new Error(`OMS order ${orderId} not found`);
      }
      return reloaded;
    }

    const legalFrom = allowedOmsOrderFromStatuses("shipped", "engine");
    const [updated] = await db
      .update(omsOrders)
      .set({
        status: "shipped",
        fulfillmentStatus: "fulfilled",
        trackingNumber,
        trackingCarrier: carrier,
        shippedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(omsOrders.id, orderId),
          inArray(omsOrders.status, legalFrom),
        ),
      )
      .returning();

    if (!updated) {
      const [existing] = await db
        .select()
        .from(omsOrders)
        .where(eq(omsOrders.id, orderId))
        .limit(1);
      if (existing) {
        return existing;
      }
      throw new Error(`OMS order ${orderId} not found`);
    }

    // Update all line items to fulfilled
    await db
      .update(omsOrderLines)
      .set({ fulfillmentStatus: "fulfilled" })
      .where(eq(omsOrderLines.orderId, orderId));

    await db.insert(omsOrderEvents).values({
      orderId,
      eventType: "shipped",
      details: { trackingNumber, carrier },
    });

    return updated;
  }

  /**
   * Get a single order with lines and events.
   */
  async function getOrderById(orderId: number): Promise<OmsOrderWithLines | null> {
    const [order] = await db
      .select()
      .from(omsOrders)
      .where(eq(omsOrders.id, orderId))
      .limit(1);

    if (!order) return null;

    const lines = await db
      .select()
      .from(omsOrderLines)
      .where(eq(omsOrderLines.orderId, orderId));

    const events = await db
      .select()
      .from(omsOrderEvents)
      .where(eq(omsOrderEvents.orderId, orderId))
      .orderBy(asc(omsOrderEvents.createdAt));

    // Get channel name
    const [channel] = await db
      .select({ name: channels.name })
      .from(channels)
      .where(eq(channels.id, order.channelId))
      .limit(1);

    return { ...order, lines, events, channelName: channel?.name };
  }

  /**
   * Load optional audit history separately from the core order detail. The
   * admin order modal must remain usable if an audit source is unavailable.
   */
  async function getOrderFlowHistoryById(
    orderId: number,
  ): Promise<OmsOrderFlowHistoryEntry[] | null> {
    const order = await getOrderById(orderId);
    if (!order) return null;
    return getOrderFlowHistory(order, order.lines, order.events ?? []);
  }

  async function getOrderFlowHistory(
    order: OmsOrder,
    lines: OmsOrderLine[],
    events: Array<{ id: number; eventType: string; details: unknown; createdAt: Date }>,
  ): Promise<OmsOrderFlowHistoryEntry[]> {
    const sourceInboxIds = new Set<number>();
    const addSourceInboxId = (value: unknown): void => {
      const parsed = Number(value);
      if (Number.isSafeInteger(parsed) && parsed > 0) {
        sourceInboxIds.add(parsed);
      }
    };
    const addSourceEventReference = (value: unknown): void => {
      if (typeof value !== "string") return;
      const match = /^webhook_inbox:(\d+)$/.exec(value.trim());
      if (match) addSourceInboxId(match[1]);
    };

    for (const line of lines) {
      addSourceInboxId(line.authoritySourceInboxId);
      addSourceEventReference(line.authorizedByEventId);
    }
    for (const event of events) {
      if (!event.details || typeof event.details !== "object" || Array.isArray(event.details)) continue;
      const details = event.details as Record<string, unknown>;
      addSourceInboxId(details.sourceInboxId);
      addSourceInboxId(details.source_inbox_id);
      addSourceEventReference(details.sourceEventId);
    }

    // The intake ledger is the canonical indexed link from an OMS order to its
    // source webhook. Searching arbitrary JSON payload fields here caused full
    // scans of both webhook tables and blocked the entire order-detail response.
    const intakeLinks = await db.execute(sql`
      SELECT source_inbox_id
      FROM oms.channel_order_intakes
      WHERE oms_order_id = ${order.id}
        AND source_inbox_id IS NOT NULL
      ORDER BY updated_at DESC
      LIMIT 20
    `);
    for (const row of Array.isArray(intakeLinks?.rows) ? intakeLinks.rows : []) {
      addSourceInboxId(row.source_inbox_id);
    }

    const linkedInboxIds = [...sourceInboxIds].sort((left, right) => left - right);
    let webhooks: any = { rows: [] };
    let retries: any = { rows: [] };
    if (linkedInboxIds.length > 0) {
      const inboxIdList = sql.join(
        linkedInboxIds.map((sourceInboxId) => sql`${sourceInboxId}`),
        sql`, `,
      );
      webhooks = await db.execute(sql`
        SELECT id, provider, topic, event_id, status, attempts, last_error,
               first_received_at, last_attempt_at, processed_at, updated_at
        FROM oms.webhook_inbox
        WHERE id IN (${inboxIdList})
        ORDER BY COALESCE(processed_at, last_attempt_at, first_received_at, updated_at) DESC NULLS LAST
        LIMIT 20
      `);
      retries = await db.execute(sql`
        SELECT id, provider, topic, attempts, status, last_error, source_inbox_id,
               next_retry_at, created_at, updated_at
        FROM oms.webhook_retry_queue
        WHERE source_inbox_id IN (${inboxIdList})
        ORDER BY updated_at DESC NULLS LAST, created_at DESC NULLS LAST
        LIMIT 20
      `);
    }

    const entries: OmsOrderFlowHistoryEntry[] = [];

    for (const row of Array.isArray(webhooks?.rows) ? webhooks.rows : []) {
      entries.push({
        id: `webhook_inbox:${row.id}`,
        source: "webhook_inbox",
        status: row.status,
        label: `${row.provider}/${row.topic}`,
        details: {
          eventId: row.event_id,
          attempts: row.attempts,
          lastError: row.last_error,
        },
        createdAt: row.processed_at ?? row.last_attempt_at ?? row.first_received_at ?? row.updated_at ?? null,
      });
    }

    for (const row of Array.isArray(retries?.rows) ? retries.rows : []) {
      entries.push({
        id: `webhook_retry:${row.id}`,
        source: "webhook_retry",
        status: row.status,
        label: `${row.provider}/${row.topic}`,
        details: {
          attempts: row.attempts,
          lastError: row.last_error,
          sourceInboxId: row.source_inbox_id,
          nextRetryAt: row.next_retry_at,
        },
        createdAt: row.updated_at ?? row.created_at ?? null,
      });
    }

    const flowEventTypes = new Set([
      "flow_reconciliation_remediated",
      "tracking_push_failed",
      "shopify_fulfillment_push_failed",
      "shopify_fulfillment_pushed",
      "shopify_fulfillment_reconciled",
      "tracking_pushed",
    ]);
    for (const row of events.filter((event) => flowEventTypes.has(event.eventType)).slice(-20)) {
      const source =
        row.eventType === "flow_reconciliation_remediated"
          ? "reconciliation"
          : row.eventType.includes("failed")
            ? "alert"
            : "event";
      entries.push({
        id: `event:${row.id}`,
        source,
        status: row.eventType,
        label: row.eventType,
        details: row.details,
        createdAt: row.createdAt ?? null,
      });
    }

    return entries.sort((a, b) => {
      const aTime = a.createdAt ? new Date(a.createdAt).getTime() : 0;
      const bTime = b.createdAt ? new Date(b.createdAt).getTime() : 0;
      return bTime - aTime;
    });
  }

  /**
   * List orders with filters and pagination.
   */
  async function listOrders(params: {
    channelId?: number;
    status?: string;
    search?: string;
    startDate?: string;
    endDate?: string;
    page?: number;
    limit?: number;
  }): Promise<{ orders: OmsOrderWithLines[]; total: number }> {
    const page = params.page || 1;
    const limit = params.limit || 50;
    const offset = (page - 1) * limit;

    const conditions: any[] = [];

    if (params.channelId) {
      conditions.push(eq(omsOrders.channelId, params.channelId));
    }
    if (params.status) {
      conditions.push(eq(omsOrders.status, params.status));
    }
    if (params.startDate) {
      conditions.push(gte(omsOrders.orderedAt, new Date(params.startDate)));
    }
    if (params.endDate) {
      conditions.push(lte(omsOrders.orderedAt, new Date(params.endDate)));
    }
    if (params.search) {
      const term = `%${params.search}%`;
      conditions.push(
        or(
          ilike(omsOrders.externalOrderNumber, term),
          ilike(omsOrders.customerName, term),
          ilike(omsOrders.externalOrderId, term),
        ),
      );
    }

    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    // Get total count
    const [{ value: total }] = await db
      .select({ value: count() })
      .from(omsOrders)
      .where(whereClause);

    // Get orders
    const orders = await db
      .select()
      .from(omsOrders)
      .where(whereClause)
      .orderBy(desc(omsOrders.orderedAt))
      .limit(limit)
      .offset(offset);

    // Hydrate with lines and channel names
    const result: OmsOrderWithLines[] = [];
    for (const order of orders) {
      const lines = await db
        .select()
        .from(omsOrderLines)
        .where(eq(omsOrderLines.orderId, order.id));

      const [channel] = await db
        .select({ name: channels.name })
        .from(channels)
        .where(eq(channels.id, order.channelId))
        .limit(1);

      result.push({ ...order, lines, channelName: channel?.name });
    }

    return { orders: result, total: Number(total) };
  }

  /**
   * Get order stats summary.
   */
  async function getStats(): Promise<{
    total: number;
    byStatus: Record<string, number>;
    byChannel: Record<string, number>;
    todayCount: number;
  }> {
    // Total
    const [{ value: total }] = await db.select({ value: count() }).from(omsOrders);

    // By status
    const statusRows = await db
      .select({ status: omsOrders.status, cnt: count() })
      .from(omsOrders)
      .groupBy(omsOrders.status);
    const byStatus: Record<string, number> = {};
    for (const r of statusRows) {
      byStatus[r.status] = Number(r.cnt);
    }

    // By channel
    const channelRows = await db.execute(sql`
      SELECT c.name, COUNT(o.id) as cnt
      FROM oms.oms_orders o
      JOIN channels c ON o.channel_id = c.id
      GROUP BY c.name
    `);
    const byChannel: Record<string, number> = {};
    for (const r of channelRows.rows) {
      byChannel[(r as any).name] = Number((r as any).cnt);
    }

    // Today
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const [{ value: todayCount }] = await db
      .select({ value: count() })
      .from(omsOrders)
      .where(gte(omsOrders.orderedAt, todayStart));

    return {
      total: Number(total),
      byStatus,
      byChannel,
      todayCount: Number(todayCount),
    };
  }

  /**
   * Mark an order as shipped by its external (Shopify/eBay) order ID.
   * Finds the matching oms_orders row and delegates to markShipped().
   * No-op if order not found or already shipped.
   */
  async function markShippedByExternalId(
    externalOrderId: string,
    trackingNumber: string,
    carrier: string,
    channelId?: number,
  ): Promise<OmsOrder | null> {
    const [order] = await db
      .select()
      .from(omsOrders)
      .where(
        channelId != null
          ? and(
              eq(omsOrders.channelId, channelId),
              eq(omsOrders.externalOrderId, externalOrderId),
            )
          : eq(omsOrders.externalOrderId, externalOrderId),
      )
      .limit(1);

    if (!order) {
      return null; // Order not in OMS yet (possible if bridge hasn't run)
    }

    // Skip if already shipped or terminal
    if (order.status === "shipped" || isTerminalOmsOrderStatus(order.status)) {
      return order;
    }

    return markShipped(order.id, trackingNumber, carrier);
  }

  // -----------------------------------------------------------------
  // C22b — Populate Shopify fulfillment-order line item IDs at ingest
  // -----------------------------------------------------------------
  //
  // Shopify's `orders/paid` (and `orders/create`) webhook payload does
  // NOT include `fulfillment_orders` directly — they must be fetched
  // separately via the Admin GraphQL API. This helper performs that
  // fetch and writes the resolved IDs onto each `oms_order_lines` row
  // by matching SKU + quantity (greedy allocation, similar to C21's
  // Path B resolver, but populating instead of consuming).
  //
  // Failure is non-fatal: callers wrap in try/catch. C22c's Path B
  // fallback re-resolves at fulfillment-push time for any line that
  // didn't get populated here.
  //
  // Returns a summary so callers can log/observe (Rule #8).
  async function populateShopifyFulfillmentOrderIds(
    omsOrderId: number,
    shopifyOrderGid: string,
    client: ShopifyAdminGraphQLClient,
  ): Promise<{ matched: number; unmatched: number; updates: number }> {
    const lines: Array<{
      id: number;
      sku: string | null;
      quantity: number;
      fulfillmentProvider: string | null;
      shopifyFulfillmentOrderLineItemId: string | null;
    }> = await db
      .select({
        id: omsOrderLines.id,
        sku: omsOrderLines.sku,
        quantity: omsOrderLines.quantity,
        fulfillmentProvider: omsOrderLines.fulfillmentProvider,
        shopifyFulfillmentOrderLineItemId:
          omsOrderLines.shopifyFulfillmentOrderLineItemId,
      })
      .from(omsOrderLines)
      .where(eq(omsOrderLines.orderId, omsOrderId));

    if (lines.length === 0) {
      return { matched: 0, unmatched: 0, updates: 0 };
    }

    const response = await client.request<any>(
      `query fulfillmentOrdersForOrder($id: ID!) {
        order(id: $id) {
          id
          fulfillmentOrders(first: 50) {
            edges {
              node {
                id
                status
                lineItems(first: 100) {
                  edges {
                    node {
                      id
                      sku
                      remainingQuantity
                    }
                  }
                }
              }
            }
          }
        }
      }`,
      { id: shopifyOrderGid },
    );

    interface FoCandidate {
      fulfillmentOrderId: string;
      fulfillmentOrderLineItemId: string;
      sku: string | null;
      remaining: number;
      status: string;
    }

    const candidates: FoCandidate[] = [];
    const fos = response?.order?.fulfillmentOrders?.edges ?? [];
    for (const foEdge of fos) {
      const fo = foEdge?.node;
      if (!fo) continue;
      const status = String(fo.status ?? "").toUpperCase();
      // Skip terminal-state FOs: they cannot accept new fulfillments and
      // their lineItems no longer represent unfulfilled work.
      if (status === "CLOSED" || status === "CANCELLED") continue;
      const liEdges = fo?.lineItems?.edges ?? [];
      for (const liEdge of liEdges) {
        const li = liEdge?.node;
        if (!li) continue;
        candidates.push({
          fulfillmentOrderId: String(fo.id),
          fulfillmentOrderLineItemId: String(li.id),
          sku: li.sku ?? null,
          remaining: Number.isInteger(li.remainingQuantity)
            ? li.remainingQuantity
            : 0,
          status,
        });
      }
    }

    if (candidates.length === 0) {
      // No FOs returned — edge case (very new order, or non-fulfillable
      // composition). Logged so it's visible; C22c's Path B will retry
      // at fulfillment-push time.
      logger.info("oms.service", { message: `[OMS] populateShopifyFulfillmentOrderIds: order ${omsOrderId} (${shopifyOrderGid}) has no fulfillment orders yet` });
      return { matched: 0, unmatched: lines.length, updates: 0 };
    }

    let matched = 0;
    let unmatched = 0;
    let updates = 0;
    for (const line of lines) {
      const provider = String(line.fulfillmentProvider ?? "").trim();
      if (provider.length > 0 && provider.toLowerCase() !== "shopify") {
        unmatched++;
        logger.info("oms.service", { message: `[OMS] populateShopifyFulfillmentOrderIds: skipping line ${line.id} provider=${provider} (not Shopify)` });
        continue;
      }

      const sku = (line.sku ?? "").trim();
      if (sku.length === 0) {
        unmatched++;
        continue;
      }
      const candidate = candidates.find(
        (c) => c.sku === sku && c.remaining >= line.quantity,
      );
      if (!candidate) {
        unmatched++;
        logger.info("oms.service", { message: `[OMS] populateShopifyFulfillmentOrderIds: no FO match for line ${line.id} sku=${sku} qty=${line.quantity} (will be retried via Path B)` });
        continue;
      }
      candidate.remaining -= line.quantity;
      matched++;

      // Idempotent overwrite. Shopify is authoritative for FO IDs, so we
      // always write — but using a guarded WHERE means a parallel
      // populator (e.g. retry) does not silently overwrite a value that
      // is already correct.
      const result = await db
        .update(omsOrderLines)
        .set({
          fulfillmentProvider: "shopify",
          providerFulfillmentOrderId: candidate.fulfillmentOrderId,
          providerFulfillmentOrderLineItemId: candidate.fulfillmentOrderLineItemId,
          shopifyFulfillmentOrderId: candidate.fulfillmentOrderId,
          shopifyFulfillmentOrderLineItemId: candidate.fulfillmentOrderLineItemId,
          updatedAt: new Date(),
        })
        .where(eq(omsOrderLines.id, line.id))
        .returning({ id: omsOrderLines.id });
      if (Array.isArray(result) && result.length > 0) {
        updates++;
      } else if (!result) {
        // Some drizzle/db mocks may not implement .returning(); count the
        // attempt as an update so observability isn't misleading.
        updates++;
      }
    }

    return { matched, unmatched, updates };
  }

  return {
    ingestOrder,
    reserveInventory,
    assignWarehouse,
    markShipped,
    markShippedByExternalId,
    getOrderById,
    getOrderFlowHistoryById,
    listOrders,
    getStats,
    populateShopifyFulfillmentOrderIds,
  };
}

export type OmsService = ReturnType<typeof createOmsService>;

export async function recordOmsReconcileReviewEvent(
  db: any,
  orderId: number,
  eventType:
    | "engine_order_not_found"
    | "engine_cancel_flagged_for_review"
    | "pushed_to_shipping_engine"
    | "shipped_via_shipping_engine"
    | "cancelled_via_shipping_engine"
    | "voided_via_shipping_engine"
    | "shipped_via_shipstation"
    | "cancelled_via_shipstation"
    | "voided_via_shipstation",
  details: Record<string, unknown>,
): Promise<void> {
  await db.execute(sql`
    INSERT INTO oms.oms_order_events (order_id, event_type, details, created_at)
    VALUES (
      ${orderId},
      ${eventType},
      ${JSON.stringify(details)}::jsonb,
      NOW()
    )
  `);
}
