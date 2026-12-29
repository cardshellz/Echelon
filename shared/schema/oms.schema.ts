/**
 * OMS (Order Management System) Schema
 *
 * Unified, channel-agnostic order model for Echelon.
 * All channels (Shopify, eBay, Amazon, etc.) normalize into these tables.
 * The existing WMS pick/pack/ship flow (orders, order_items) is NOT modified.
 */

import { pgTable, varchar, integer, bigint, timestamp, jsonb, text, boolean, uniqueIndex, index, pgSchema, numeric, uuid, check } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod";
import { channels } from "./channels.schema";
import { productVariants, products } from "./catalog.schema";
import { warehouses } from "./warehouse.schema";
import { orders, orderItems } from "./orders.schema";
import { vendors } from "./procurement.schema";

// Create the explicit PostgreSQL Namespace
export const omsSchema = pgSchema("oms");

/** Independent two-row historical scan bookkeeping; OMS is the sole writer. */
export const channelWritebackScanCheckpoint = omsSchema.table("channel_writeback_scan_checkpoint", {
  provider: text("provider").primaryKey(),
  afterShipmentId: integer("after_shipment_id").notNull(),
  throughShipmentId: integer("through_shipment_id").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  check("channel_writeback_scan_checkpoint_provider_check", sql`${table.provider} IN ('shopify', 'ebay')`),
  check("channel_writeback_scan_checkpoint_after_shipment_id_check", sql`${table.afterShipmentId} >= 0`),
  check("channel_writeback_scan_checkpoint_check", sql`${table.throughShipmentId} >= ${table.afterShipmentId}`),
]);


// ============================================
// OMS ORDERS — Unified order header
// ============================================

export const omsOrders = omsSchema.table("oms_orders", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  channelId: integer("channel_id").notNull().references(() => channels.id),
  externalOrderId: varchar("external_order_id", { length: 100 }).notNull(),
  externalOrderNumber: varchar("external_order_number", { length: 50 }),

  // Status workflow: pending → confirmed → processing → shipped → delivered → cancelled
  status: varchar("status", { length: 30 }).notNull().default("pending"),
  financialStatus: varchar("financial_status", { length: 30 }).default("paid"),
  fulfillmentStatus: varchar("fulfillment_status", { length: 30 }).default("unfulfilled"),

  // Customer
  customerName: varchar("customer_name", { length: 200 }),
  customerEmail: varchar("customer_email", { length: 200 }),
  customerPhone: varchar("customer_phone", { length: 50 }),
  // Channel-agnostic customer identity: the customer's id IN this channel
  // (Shopify customer id, eBay buyer id, …), interpreted via channel_id —
  // mirrors the (channel_id, external_order_id) pattern. The stable key for
  // member resolution + pick-priority; NOT Shopify-specific. (Path C, Phase 0.)
  externalCustomerId: varchar("external_customer_id", { length: 100 }),

  // ===== FRAUD / RISK (migration 063 — §6 Group E D3) =====
  // Captured at OMS ingest from Shopify webhook. No behavior gating in
  // this commit; data is collected so future commits / reports can act
  // on it. NULL for non-Shopify channels.
  riskLevel: varchar("risk_level", { length: 20 }),
  riskScore: numeric("risk_score", { precision: 5, scale: 4 }),
  riskRecommendation: varchar("risk_recommendation", { length: 20 }),
  riskFacts: jsonb("risk_facts"),

  // Shipping address
  shipToName: varchar("ship_to_name", { length: 200 }),
  shipToCompany: varchar("ship_to_company", { length: 200 }),
  shipToAddress1: varchar("ship_to_address1", { length: 300 }),
  shipToAddress2: varchar("ship_to_address2", { length: 300 }),
  shipToCity: varchar("ship_to_city", { length: 100 }),
  shipToState: varchar("ship_to_state", { length: 100 }),
  shipToZip: varchar("ship_to_zip", { length: 20 }),
  shipToCountry: varchar("ship_to_country", { length: 100 }),

  // Delivery SLA & Shipping logic
  shippingMethod: varchar("shipping_method", { length: 200 }), // free-form customer-facing label (do NOT use for routing)
  shippingMethodCode: varchar("shipping_method_code", { length: 100 }), // platform code
  shippingServiceLevel: varchar("shipping_service_level", { length: 20 }).notNull().default("standard"), // normalized: standard | expedited | overnight
  memberPlanName: varchar("member_plan_name", { length: 20 }),
  memberPlanColor: varchar("member_plan_color", { length: 20 }),
  channelShipByDate: timestamp("channel_ship_by_date"), // platform-provided ship-by deadline (eBay shipByDate, etc.)

  // Totals (cents)
  // subtotal_cents is the POST-discount merchandise subtotal (mirrors
  // Shopify's subtotal_price). gross_subtotal_cents is the PRE-discount
  // merchandise subtotal (= sum of line retail_price_cents × quantity).
  // Stored explicitly so consumers don't have to derive it as
  // subtotal_cents + discount_cents (migration 093 / #58276).
  subtotalCents: bigint("subtotal_cents", { mode: "number" }).notNull().default(0),
  grossSubtotalCents: bigint("gross_subtotal_cents", { mode: "number" }).notNull().default(0),
  shippingCents: bigint("shipping_cents", { mode: "number" }).notNull().default(0),
  taxCents: bigint("tax_cents", { mode: "number" }).notNull().default(0),
  taxExempt: boolean("tax_exempt").default(false),
  discountCents: bigint("discount_cents", { mode: "number" }).notNull().default(0),
  totalCents: bigint("total_cents", { mode: "number" }).notNull().default(0),
  currency: varchar("currency", { length: 3 }).notNull().default("USD"),

  // Fulfillment
  warehouseId: integer("warehouse_id").references(() => warehouses.id),
  trackingNumber: varchar("tracking_number", { length: 100 }),
  trackingCarrier: varchar("tracking_carrier", { length: 50 }),
  shippedAt: timestamp("shipped_at"),

  // Cancellation / Refund
  cancelledAt: timestamp("cancelled_at"),
  refundedAt: timestamp("refunded_at"),
  refundAmountCents: bigint("refund_amount_cents", { mode: "number" }).notNull().default(0),

  // ShipStation integration (legacy — use engine columns for new code)
  shipstationOrderId: integer("shipstation_order_id"),
  shipstationOrderKey: varchar("shipstation_order_key", { length: 100 }),

  // Engine-agnostic shipping reference
  shippingEngine: varchar("shipping_engine", { length: 30 }),
  engineOrderRef: varchar("engine_order_ref", { length: 200 }),

  // Member enrichment (historical snapshot for analytics)
  memberTier: varchar("member_tier", { length: 50 }), // Tier at time of order

  // Metadata
  rawPayload: jsonb("raw_payload"),
  notes: text("notes"),
  tags: text("tags"), // stored as JSON array string

  // Timestamps
  orderedAt: timestamp("ordered_at").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => [
  uniqueIndex("oms_orders_channel_external_idx").on(table.channelId, table.externalOrderId),
  index("idx_oms_orders_status").on(table.status),
  index("idx_oms_orders_channel").on(table.channelId),
  index("idx_oms_orders_ordered").on(table.orderedAt),
  index("idx_oms_orders_external").on(table.externalOrderId),
]);

export const insertOmsOrderSchema = createInsertSchema(omsOrders).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export type InsertOmsOrder = z.infer<typeof insertOmsOrderSchema>;
export type OmsOrder = typeof omsOrders.$inferSelect;

// ============================================
// OMS ORDER LINES — Line items
// ============================================

export const omsOrderLines = omsSchema.table("oms_order_lines", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  orderId: bigint("order_id", { mode: "number" }).notNull().references(() => omsOrders.id, { onDelete: "cascade" }),
  productVariantId: integer("product_variant_id").references(() => productVariants.id),
  catalogProductId: integer("catalog_product_id").references(() => products.id),
  inventoryTracking: boolean("inventory_tracking"), // Resolved policy snapshot; NULL is unresolved/legacy.
  externalLineItemId: varchar("external_line_item_id", { length: 100 }),
  externalProductId: varchar("external_product_id", { length: 100 }),

  // ===== SHOPIFY FULFILLMENT-ORDER LINKAGE (migration 063 — §6 Group E D2/D4) =====
  // Populated at ingest by C22b. Used by pushShopifyFulfillment (C22c)
  // as the primary path for resolving Shopify FO line item IDs.
  // Fallback to live Shopify query (Path B) when null.
  shopifyFulfillmentOrderId: varchar("shopify_fulfillment_order_id", { length: 100 }),
  shopifyFulfillmentOrderLineItemId: varchar("shopify_fulfillment_order_line_item_id", { length: 100 }),
  // Provider-neutral fulfillment references. Shopify aliases remain during migration.
  fulfillmentProvider: varchar("fulfillment_provider", { length: 40 }),
  providerFulfillmentOrderId: varchar("provider_fulfillment_order_id", { length: 200 }),
  providerFulfillmentOrderLineItemId: varchar("provider_fulfillment_order_line_item_id", { length: 200 }),
  sku: varchar("sku", { length: 100 }),
  title: varchar("title", { length: 300 }),
  variantTitle: varchar("variant_title", { length: 200 }),
  name: text("name"),
  vendor: varchar("vendor", { length: 200 }),
  quantity: integer("quantity").notNull(),
  channelObservedQuantity: integer("channel_observed_quantity").notNull().default(0),
  // Native current merchandise, independently of receipts, refunds and dispatch readiness.
  // Null means this channel has not supplied a verified current quantity.
  channelCurrentQuantity: integer("channel_current_quantity"),
  channelQuantityUpdatedAt: timestamp("channel_quantity_updated_at", { withTimezone: true }),
  paidQuantity: integer("paid_quantity").notNull().default(0),
  authorityFulfillableQuantity: integer("authority_fulfillable_quantity").notNull().default(0),
  cancelledQuantity: integer("cancelled_quantity").notNull().default(0),
  refundedQuantity: integer("refunded_quantity").notNull().default(0),
  wmsMaterializedQuantity: integer("wms_materialized_quantity").notNull().default(0),
  authorizationStatus: varchar("authorization_status", { length: 30 }).notNull().default("authorized"),
  authorizedAt: timestamp("authorized_at"),
  authorizedByEventId: varchar("authorized_by_event_id", { length: 100 }),
  authoritySourceTopic: varchar("authority_source_topic", { length: 50 }),
  authoritySourceInboxId: integer("authority_source_inbox_id"),
  // paid_price_cents / total_price_cents are POST-discount (net) — what the
  // customer paid. retail_price_cents is the PRE-discount UNIT price (mirrors
  // Shopify line_items[].price); gross line total = retail_price_cents × qty.
  // Stored explicitly so pre-discount value isn't derived as
  // total_price_cents + total_discount_cents (migration 093 / #58276).
  paidPriceCents: bigint("paid_price_cents", { mode: "number" }).notNull().default(0),
  retailPriceCents: bigint("retail_price_cents", { mode: "number" }).notNull().default(0),
  totalPriceCents: bigint("total_price_cents", { mode: "number" }).notNull().default(0),
  totalDiscountCents: bigint("total_discount_cents", { mode: "number" }).notNull().default(0),
  planDiscountCents: bigint("plan_discount_cents", { mode: "number" }).notNull().default(0),
  couponDiscountCents: bigint("coupon_discount_cents", { mode: "number" }).notNull().default(0),
  discountAllocations: jsonb("discount_allocations"),
  taxable: boolean("taxable").default(true),
  taxLines: jsonb("tax_lines"),
  requiresShipping: boolean("requires_shipping").default(true),
  giftCard: boolean("gift_card").default(false),
  productExists: boolean("product_exists").default(true),
  fulfillableQuantity: integer("fulfillable_quantity"),
  fulfillmentService: varchar("fulfillment_service", { length: 100 }),
  fulfillmentStatus: varchar("fulfillment_status", { length: 30 }).default("unfulfilled"),
  properties: jsonb("properties"),
  compareAtPriceCents: bigint("compare_at_price_cents", { mode: "number" }),
  orderNumber: varchar("order_number", { length: 50 }),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at"),
}, (table) => [
  index("idx_oms_lines_order").on(table.orderId),
  index("idx_oms_lines_variant").on(table.productVariantId),
]);

export const insertOmsOrderLineSchema = createInsertSchema(omsOrderLines).omit({
  id: true,
  createdAt: true,
});

export type InsertOmsOrderLine = z.infer<typeof insertOmsOrderLineSchema>;
export type OmsOrderLine = typeof omsOrderLines.$inferSelect;

// ============================================
// OMS ORDER LINE AUTHORITY EVENTS - Append-only authority audit ledger
// ============================================

export const omsOrderLineAuthorityEvents = omsSchema.table("oms_order_line_authority_events", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  eventKey: varchar("event_key", { length: 500 }).notNull(),
  eventType: varchar("event_type", { length: 50 }).notNull(),
  orderId: bigint("order_id", { mode: "number" }).notNull().references(() => omsOrders.id, { onDelete: "cascade" }),
  orderLineId: bigint("order_line_id", { mode: "number" }).notNull().references(() => omsOrderLines.id, { onDelete: "cascade" }),
  sourceTopic: varchar("source_topic", { length: 50 }).notNull(),
  sourceEventId: varchar("source_event_id", { length: 100 }),
  sourceInboxId: integer("source_inbox_id"),
  previousChannelObservedQuantity: integer("previous_channel_observed_quantity"),
  previousChannelCurrentQuantity: integer("previous_channel_current_quantity"),
  previousPaidQuantity: integer("previous_paid_quantity"),
  previousAuthorityFulfillableQuantity: integer("previous_authority_fulfillable_quantity"),
  previousAuthorizationStatus: varchar("previous_authorization_status", { length: 30 }),
  channelObservedQuantity: integer("channel_observed_quantity").notNull(),
  channelCurrentQuantity: integer("channel_current_quantity"),
  channelQuantityUpdatedAt: timestamp("channel_quantity_updated_at", { withTimezone: true }),
  paidQuantity: integer("paid_quantity").notNull(),
  authorityFulfillableQuantity: integer("authority_fulfillable_quantity").notNull(),
  cancelledQuantity: integer("cancelled_quantity").notNull().default(0),
  refundedQuantity: integer("refunded_quantity").notNull().default(0),
  authorizationStatus: varchar("authorization_status", { length: 30 }).notNull(),
  authorizedAt: timestamp("authorized_at"),
  authorizedByEventId: varchar("authorized_by_event_id", { length: 100 }),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => [
  uniqueIndex("oms_line_authority_events_event_key_uidx").on(table.eventKey),
  index("idx_oms_line_authority_events_order").on(table.orderId),
  index("idx_oms_line_authority_events_line").on(table.orderLineId),
  index("idx_oms_line_authority_events_source").on(table.sourceTopic, table.sourceEventId),
]);

export const insertOmsOrderLineAuthorityEventSchema = createInsertSchema(omsOrderLineAuthorityEvents).omit({
  id: true,
  createdAt: true,
});

export type InsertOmsOrderLineAuthorityEvent = z.infer<typeof insertOmsOrderLineAuthorityEventSchema>;
export type OmsOrderLineAuthorityEvent = typeof omsOrderLineAuthorityEvents.$inferSelect;

// ============================================
// OMS ORDER LINE ADJUSTMENTS - Marketplace line-level cancel/refund facts
// ============================================

export const omsOrderLineAdjustments = omsSchema.table("order_line_adjustments", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  orderId: bigint("order_id", { mode: "number" }).notNull().references(() => omsOrders.id, { onDelete: "cascade" }),
  orderLineId: bigint("order_line_id", { mode: "number" }).references(() => omsOrderLines.id, { onDelete: "cascade" }),
  externalLineItemId: varchar("external_line_item_id", { length: 100 }).notNull(),
  source: varchar("source", { length: 30 }).notNull().default("shopify_webhook"),
  sourceEventId: varchar("source_event_id", { length: 100 }).notNull(),
  adjustmentType: varchar("adjustment_type", { length: 30 }).notNull(),
  restockPolicy: varchar("restock_policy", { length: 30 }).notNull().default("no_restock"),
  quantity: integer("quantity").notNull(),
  merchandiseReductionQuantity: integer("merchandise_reduction_quantity"),
  reason: text("reason"),
  rawPayload: jsonb("raw_payload"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => [
  uniqueIndex("order_line_adjustments_event_line_uidx").on(table.source, table.sourceEventId, table.externalLineItemId, table.adjustmentType),
  index("idx_order_line_adjustments_order").on(table.orderId),
  index("idx_order_line_adjustments_line").on(table.orderLineId),
]);

export const insertOmsOrderLineAdjustmentSchema = createInsertSchema(omsOrderLineAdjustments).omit({
  id: true,
  createdAt: true,
});

export type InsertOmsOrderLineAdjustment = z.infer<typeof insertOmsOrderLineAdjustmentSchema>;
export type OmsOrderLineAdjustment = typeof omsOrderLineAdjustments.$inferSelect;

// ============================================
// OMS ORDER EVENTS — Audit trail
// ============================================

export const omsOrderEvents = omsSchema.table("oms_order_events", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  orderId: bigint("order_id", { mode: "number" }).notNull().references(() => omsOrders.id, { onDelete: "restrict" }),
  eventType: varchar("event_type", { length: 50 }).notNull(),
  details: jsonb("details"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => [
  index("idx_oms_events_order").on(table.orderId),
]);

export const insertOmsOrderEventSchema = createInsertSchema(omsOrderEvents).omit({
  id: true,
  createdAt: true,
});

export type InsertOmsOrderEvent = z.infer<typeof insertOmsOrderEventSchema>;
export type OmsOrderEvent = typeof omsOrderEvents.$inferSelect;

// ============================================
// HISTORICAL ORDER-LINE IDENTITY REPAIR COMMANDS
// ============================================

/**
 * Durable control record for the operator-gated repair of historical OMS/WMS
 * lines that predate canonical channel-variant identity resolution.
 *
 * Deploying this table performs no repair. A command is created only after a
 * reviewed preview hash is revalidated under locks. `claim_pending` is a
 * deliberate durable handoff: OMS/WMS identity changes commit atomically, then
 * the canonical whole-order claim owner is invoked with the command's stable
 * identity. A failed or interrupted handoff can therefore resume safely.
 */
export const omsHistoricalLineIdentityRepairCommands = omsSchema.table(
  "historical_order_line_identity_repair_commands",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    omsOrderId: bigint("oms_order_id", { mode: "number" }).notNull()
      .references(() => omsOrders.id, { onDelete: "restrict" }),
    wmsOrderId: integer("wms_order_id").notNull()
      .references(() => orders.id, { onDelete: "restrict" }),
    idempotencyKey: uuid("idempotency_key").notNull(),
    requestHash: varchar("request_hash", { length: 64 }).notNull(),
    previewHash: varchar("preview_hash", { length: 64 }).notNull(),
    operator: varchar("operator", { length: 120 }).notNull(),
    reason: varchar("reason", { length: 500 }).notNull(),
    status: varchar("status", { length: 24 }).notNull().default("claim_pending"),
    targetOmsLineIds: jsonb("target_oms_line_ids").notNull(),
    repairResult: jsonb("repair_result").notNull(),
    claimResult: jsonb("claim_result"),
    lastErrorCode: varchar("last_error_code", { length: 100 }),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("oms_hist_line_identity_repair_idempotency_uidx").on(table.idempotencyKey),
    index("oms_hist_line_identity_repair_order_idx").on(table.omsOrderId, table.createdAt),
    index("oms_hist_line_identity_repair_status_idx").on(table.status, table.updatedAt),
  ],
);

export type OmsHistoricalLineIdentityRepairCommand =
  typeof omsHistoricalLineIdentityRepairCommands.$inferSelect;

// ============================================
// FULFILLMENT ROUTING RULES
// ============================================

export const fulfillmentRoutingRules = omsSchema.table("fulfillment_routing_rules", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  channelId: integer("channel_id").references(() => channels.id, { onDelete: "cascade" }),
  matchType: varchar("match_type", { length: 20 }).notNull(),
  matchValue: varchar("match_value", { length: 255 }),
  warehouseId: integer("warehouse_id").notNull().references(() => warehouses.id, { onDelete: "cascade" }),
  priority: integer("priority").notNull().default(0),
  isActive: integer("is_active").notNull().default(1),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const insertFulfillmentRoutingRuleSchema = createInsertSchema(fulfillmentRoutingRules).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export type InsertFulfillmentRoutingRule = z.infer<typeof insertFulfillmentRoutingRuleSchema>;
export type FulfillmentRoutingRule = typeof fulfillmentRoutingRules.$inferSelect;

// ============================================================================
// ORDER ITEM COSTS — COGS per shipment calculation
// ============================================================================

export const orderItemCosts = omsSchema.table("order_item_costs", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  orderId: integer("order_id").notNull().references(() => orders.id, { onDelete: "cascade" }),
  orderItemId: integer("order_item_id").notNull().references(() => orderItems.id, { onDelete: "cascade" }),
  inventoryLotId: integer("inventory_lot_id").notNull(),
  productVariantId: integer("product_variant_id").notNull().references(() => productVariants.id),
  qty: integer("qty").notNull(),
  unitCostCents: bigint("unit_cost_cents", { mode: "number" }).notNull(),
  totalCostCents: bigint("total_cost_cents", { mode: "number" }).notNull(),
  // Mills mirrors (1/100 cent) — authoritative COGS precision. Backfilled from
  // *_cents (× 100) on startup; written authoritatively by the FIFO pick path
  // (lot mills × qty) in a later PR. *_cents stay as derived display mirrors.
  unitCostMills: bigint("unit_cost_mills", { mode: "number" }).notNull().default(0),
  totalCostMills: bigint("total_cost_mills", { mode: "number" }).notNull().default(0),
  costQuantityAllocationId: bigint("cost_quantity_allocation_id", { mode: "number" }),
  productTotalCostMills: bigint("product_total_cost_mills", { mode: "number" }),
  packagingTotalCostMills: bigint("packaging_total_cost_mills", { mode: "number" }),
  landedTotalCostMills: bigint("landed_total_cost_mills", { mode: "number" }),
  costPrecisionVersion: integer("cost_precision_version").notNull().default(0),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const insertOrderItemCostSchema = createInsertSchema(orderItemCosts).omit({
  id: true,
  createdAt: true,
});

export type InsertOrderItemCost = z.infer<typeof insertOrderItemCostSchema>;
export type OrderItemCost = typeof orderItemCosts.$inferSelect;

// ============================================================================
// ORDER ITEM FINANCIALS — Contribution profit per shipped line item
// ============================================================================

export const orderItemFinancials = omsSchema.table("order_item_financials", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  orderId: integer("order_id").notNull().references(() => orders.id, { onDelete: "cascade" }),
  orderItemId: integer("order_item_id").notNull().references(() => orderItems.id, { onDelete: "cascade" }),
  productId: integer("product_id").references(() => products.id, { onDelete: "set null" }),
  productVariantId: integer("product_variant_id").references(() => productVariants.id, { onDelete: "set null" }),
  sku: varchar("sku", { length: 100 }),
  productName: text("product_name"),
  qtyShipped: integer("qty_shipped").notNull(),
  revenueCents: bigint("revenue_cents", { mode: "number" }).notNull(),
  cogsCents: bigint("cogs_cents", { mode: "number" }).notNull(),
  grossProfitCents: bigint("gross_profit_cents", { mode: "number" }).notNull(),
  marginPercent: numeric("margin_percent", { precision: 5, scale: 2 }),
  avgSellingPriceCents: bigint("avg_selling_price_cents", { mode: "number" }),
  avgUnitCostCents: bigint("avg_unit_cost_cents", { mode: "number" }),
  vendorId: integer("vendor_id").references(() => vendors.id, { onDelete: "set null" }),
  channelId: integer("channel_id").references(() => channels.id, { onDelete: "set null" }),
  shippedAt: timestamp("shipped_at").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const insertOrderItemFinancialSchema = createInsertSchema(orderItemFinancials).omit({
  id: true,
  createdAt: true,
});

export type InsertOrderItemFinancial = z.infer<typeof insertOrderItemFinancialSchema>;
export type OrderItemFinancial = typeof orderItemFinancials.$inferSelect;

// ============================================================================
// WEBHOOK RETRY QUEUE
// ============================================================================

export const webhookRetryQueue = omsSchema.table("webhook_retry_queue", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  provider: varchar("provider", { length: 50 }).notNull(), // 'shopify', 'ebay', 'shipstation'
  topic: varchar("topic", { length: 100 }).notNull(),
  payload: jsonb("payload").notNull(),
  retryKey: varchar("retry_key", { length: 1000 }),
  sourceInboxId: integer("source_inbox_id"),
  attempts: integer("attempts").notNull().default(0),
  lastError: text("last_error"),
  nextRetryAt: timestamp("next_retry_at", { withTimezone: true }).notNull().defaultNow(),
  status: varchar("status", { length: 20 }).notNull().default('pending'), // 'pending', 'dead', 'success'
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow(),
}, (table) => {
  return {
    statusNextRetryIdx: index("idx_webhook_retry_queue_status_next_retry").on(table.status, table.nextRetryAt).where(sql`status = 'pending'`),
    pendingSourceInboxUnique: uniqueIndex("uq_webhook_retry_pending_source_inbox")
      .on(table.sourceInboxId)
      .where(sql`status = 'pending' AND source_inbox_id IS NOT NULL`),
  };
});

export const insertWebhookRetryQueueSchema = createInsertSchema(webhookRetryQueue).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export type InsertWebhookRetryQueue = z.infer<typeof insertWebhookRetryQueueSchema>;
export type WebhookRetryQueue = typeof webhookRetryQueue.$inferSelect;

// ============================================================================
// WEBHOOK INBOX
// ============================================================================

export const webhookInbox = omsSchema.table("webhook_inbox", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  provider: varchar("provider", { length: 50 }).notNull(),
  topic: varchar("topic", { length: 100 }).notNull(),
  eventId: varchar("event_id", { length: 200 }).notNull(),
  idempotencyKey: varchar("idempotency_key", { length: 300 }).notNull(),
  sourceDomain: varchar("source_domain", { length: 255 }),
  payload: jsonb("payload").notNull(),
  headers: jsonb("headers"),
  status: varchar("status", { length: 20 }).notNull().default("received"),
  attempts: integer("attempts").notNull().default(0),
  lastError: text("last_error"),
  firstReceivedAt: timestamp("first_received_at", { withTimezone: true }).defaultNow(),
  lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true }),
  processedAt: timestamp("processed_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow(),
}, (table) => {
  return {
    idempotencyKeyIdx: uniqueIndex("webhook_inbox_idempotency_key_uidx").on(table.idempotencyKey),
    statusUpdatedIdx: index("idx_webhook_inbox_status_updated").on(table.status, table.updatedAt),
    providerTopicEventIdx: index("idx_webhook_inbox_provider_topic_event").on(table.provider, table.topic, table.eventId),
    shopifyPaidOrderIdx: index("idx_webhook_inbox_shopify_paid_order")
      .on(sql`COALESCE(${table.payload}->>'id', ${table.payload}->>'order_id')`, table.sourceDomain)
      .where(sql`${table.provider} = 'shopify' AND ${table.topic} = 'orders/paid' AND ${table.status} = 'succeeded'`),
  };
});

export const insertWebhookInboxSchema = createInsertSchema(webhookInbox).omit({
  id: true,
  attempts: true,
  firstReceivedAt: true,
  lastAttemptAt: true,
  processedAt: true,
  createdAt: true,
  updatedAt: true,
});

export type InsertWebhookInbox = z.infer<typeof insertWebhookInboxSchema>;
export type WebhookInbox = typeof webhookInbox.$inferSelect;

// ============================================================================
// CHANNEL ORDER INTAKES - Source observation to OMS ingestion ledger
// ============================================================================

export const channelOrderIntakes = omsSchema.table("channel_order_intakes", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  provider: varchar("provider", { length: 50 }).notNull(),
  channelId: integer("channel_id").references(() => channels.id, { onDelete: "set null" }),
  sourceDomain: varchar("source_domain", { length: 255 }),
  externalOrderId: varchar("external_order_id", { length: 200 }).notNull(),
  externalOrderNumber: varchar("external_order_number", { length: 100 }),
  firstObservationMethod: varchar("first_observation_method", { length: 50 }).notNull(),
  lastObservationMethod: varchar("last_observation_method", { length: 50 }).notNull(),
  sourceInboxId: integer("source_inbox_id").references(() => webhookInbox.id, { onDelete: "set null" }),
  sourceEventId: varchar("source_event_id", { length: 200 }),
  rawPayload: jsonb("raw_payload"),
  isShippable: boolean("is_shippable"),
  status: varchar("status", { length: 20 }).notNull().default("observed"),
  observationCount: integer("observation_count").notNull().default(1),
  attemptCount: integer("attempt_count").notNull().default(0),
  sourceOrderedAt: timestamp("source_ordered_at", { withTimezone: true }),
  sourceObservedAt: timestamp("source_observed_at", { withTimezone: true }),
  firstObservedAt: timestamp("first_observed_at", { withTimezone: true }).defaultNow().notNull(),
  lastObservedAt: timestamp("last_observed_at", { withTimezone: true }).defaultNow().notNull(),
  processingAt: timestamp("processing_at", { withTimezone: true }),
  ingestedAt: timestamp("ingested_at", { withTimezone: true }),
  failedAt: timestamp("failed_at", { withTimezone: true }),
  omsOrderId: bigint("oms_order_id", { mode: "number" }).references(() => omsOrders.id, { onDelete: "set null" }),
  lastError: text("last_error"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  uniqueIndex("channel_order_intakes_provider_external_idx").on(table.provider, table.externalOrderId),
  index("idx_channel_order_intakes_status_observed").on(table.status, table.lastObservedAt),
  index("idx_channel_order_intakes_channel_ordered").on(table.channelId, table.sourceOrderedAt),
  index("idx_channel_order_intakes_provider_ordered").on(table.provider, table.sourceOrderedAt),
  index("idx_channel_order_intakes_oms_order").on(table.omsOrderId),
  index("idx_channel_order_intakes_source_inbox").on(table.sourceInboxId),
]);

export const insertChannelOrderIntakeSchema = createInsertSchema(channelOrderIntakes).omit({
  id: true,
  observationCount: true,
  attemptCount: true,
  sourceObservedAt: true,
  firstObservedAt: true,
  lastObservedAt: true,
  processingAt: true,
  ingestedAt: true,
  failedAt: true,
  createdAt: true,
  updatedAt: true,
});

export type InsertChannelOrderIntake = z.infer<typeof insertChannelOrderIntakeSchema>;
export type ChannelOrderIntake = typeof channelOrderIntakes.$inferSelect;
