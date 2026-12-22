import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgSchema,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  varchar,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod";
import { channels } from "./channels.schema";
import { productCategories, productLines, products, productVariants } from "./catalog.schema";
import { members, memberSubscriptions, plans } from "./membership.schema";
import { omsOrders } from "./oms.schema";
import { orders as wmsOrders, outboundShipments } from "./orders.schema";
import { warehouses } from "./warehouse.schema";

export const dropshipSchema = pgSchema("dropship");

/**
 * 24 hours (owner decision, 2026-09-20; migration 0683). The active wallet
 * policy row governs at acceptance time; this constant is the fallback for a
 * database that row has not reached, and the column default for new vendor
 * auto-reload rows.
 */
export const DROPSHIP_DEFAULT_PAYMENT_HOLD_TIMEOUT_MINUTES = 24 * 60;
export const DROPSHIP_DEFAULT_RETURN_WINDOW_DAYS = 30;
export const DROPSHIP_DEFAULT_INSURANCE_POOL_FEE_BPS = 200;
export const DROPSHIP_DEFAULT_SHIPPING_MARKUP_BPS = 0;

export const dropshipVendorStatusEnum = [
  "onboarding",
  "active",
  "paused",
  "lapsed",
  "suspended",
  "closed",
] as const;
export type DropshipVendorStatus = (typeof dropshipVendorStatusEnum)[number];

/**
 * Why a vendor is paused. The two funding reasons clear on their own when a
 * settled credit restores the balance; an operator pause needs an operator.
 */
export const dropshipVendorStandingReasonEnum = [
  "card_declined",
  "funding_returned",
  "operator",
  "membership_grace",
] as const;
export type DropshipVendorStandingReason = (typeof dropshipVendorStandingReasonEnum)[number];

/** Whether inventory planning currently holds the vendor's store connections at zero. */
export const dropshipListingHoldStateEnum = ["released", "held"] as const;
export type DropshipListingHoldState = (typeof dropshipListingHoldStateEnum)[number];

export const dropshipSourcePlatformEnum = [
  "ebay",
  "shopify",
  "tiktok",
  "instagram",
  "bigcommerce",
] as const;
export type DropshipSourcePlatform =
  (typeof dropshipSourcePlatformEnum)[number];

export const dropshipChannelConnectionBrandingStatusEnum = [
  "pending_external_update",
  "manually_verified",
  "provider_applied",
  "provider_failed",
] as const;
export type DropshipChannelConnectionBrandingStatus =
  (typeof dropshipChannelConnectionBrandingStatusEnum)[number];

export const dropshipChannelConnectionBrandingActionEnum = [
  "name_requested",
  "external_update_verified",
  "provider_update_applied",
  "provider_update_failed",
] as const;
export type DropshipChannelConnectionBrandingAction =
  (typeof dropshipChannelConnectionBrandingActionEnum)[number];

export const dropshipStoreConnectionStatusEnum = [
  "connected",
  "needs_reauth",
  "refresh_failed",
  "grace_period",
  "paused",
  "disconnected",
] as const;
export type DropshipStoreConnectionStatus =
  (typeof dropshipStoreConnectionStatusEnum)[number];

export const dropshipScopeTypeEnum = [
  "catalog",
  "product_line",
  "category",
  "product",
  "variant",
] as const;
export type DropshipScopeType = (typeof dropshipScopeTypeEnum)[number];

export const dropshipRuleActionEnum = ["include", "exclude"] as const;
export type DropshipRuleAction = (typeof dropshipRuleActionEnum)[number];

export const dropshipListingStatusEnum = [
  "not_listed",
  "preview_ready",
  "queued",
  "pushing",
  "active",
  "paused",
  "ended",
  "failed",
  "blocked",
  "drift_detected",
] as const;
export type DropshipListingStatus = (typeof dropshipListingStatusEnum)[number];

export const dropshipPricingPolicyModeEnum = [
  "off",
  "warn_only",
  "block_listing_push",
  "block_order_acceptance",
] as const;
export type DropshipPricingPolicyMode =
  (typeof dropshipPricingPolicyModeEnum)[number];

export const dropshipWalletLedgerTypeEnum = [
  "funding",
  "order_debit",
  "refund_credit",
  "return_credit",
  "return_fee",
  "insurance_pool_credit",
  "manual_adjustment",
  // The service fee on an order accepted against pending ACH (migration 0688).
  "advance_fee",
  // A settled credit taken back by a dispute or ACH return, and its return
  // when the dispute is won (migration 0689).
  "funding_reversal",
  "funding_reinstated",
  // Rewards points (migration 0702): earned on a settled transfer, spent on
  // an order debit, taken back with the transfer that earned them and
  // returned when that dispute is won; expired when unused past their date
  // (migration 0705, which also retired the never-written coupon kind).
  "rewards_earned",
  "rewards_spent",
  "rewards_reversed",
  "rewards_reinstated",
  "rewards_expired",
] as const;
export type DropshipWalletLedgerType =
  (typeof dropshipWalletLedgerTypeEnum)[number];

export const dropshipWalletLedgerStatusEnum = [
  "pending",
  "settled",
  "failed",
  "voided",
] as const;
export type DropshipWalletLedgerStatus =
  (typeof dropshipWalletLedgerStatusEnum)[number];

export const dropshipFundingRailEnum = [
  "stripe_ach",
  "stripe_card",
  "usdc_base",
  "manual",
] as const;
export type DropshipFundingRail = (typeof dropshipFundingRailEnum)[number];

export const dropshipOrderIntakeStatusEnum = [
  "received",
  "processing",
  "accepted",
  "rejected",
  "retrying",
  "failed",
  "payment_hold",
  "cancelled",
  "exception",
] as const;
export type DropshipOrderIntakeStatus =
  (typeof dropshipOrderIntakeStatusEnum)[number];

export const dropshipRmaStatusEnum = [
  "requested",
  "in_transit",
  "received",
  "inspecting",
  "approved",
  "rejected",
  "credited",
  "closed",
] as const;
export type DropshipRmaStatus = (typeof dropshipRmaStatusEnum)[number];

export const dropshipFaultCategoryEnum = [
  "card_shellz",
  "vendor",
  "customer",
  "marketplace",
  "carrier",
] as const;
export type DropshipFaultCategory = (typeof dropshipFaultCategoryEnum)[number];

export const dropshipNotificationChannelEnum = [
  "email",
  "in_app",
  "sms",
  "webhook",
] as const;
export type DropshipNotificationChannel =
  (typeof dropshipNotificationChannelEnum)[number];

export const dropshipAuthIdentityStatusEnum = [
  "active",
  "locked",
  "disabled",
] as const;
export type DropshipAuthIdentityStatus =
  (typeof dropshipAuthIdentityStatusEnum)[number];

export const dropshipSensitiveActionEnum = [
  "account_bootstrap",
  "connect_store",
  "disconnect_store",
  "change_password",
  "change_contact_email",
  "password_reset",
  "register_passkey",
  "activate_account",
  "add_funding_method",
  "remove_funding_method",
  "wallet_funding_high_value",
  "manage_catalog_selection",
  "bulk_listing_push",
  "high_risk_order_acceptance",
  "manage_notification_preferences",
] as const;
export type DropshipSensitiveAction =
  (typeof dropshipSensitiveActionEnum)[number];

export const dropshipStepUpMethodEnum = ["passkey", "email_mfa"] as const;
export type DropshipStepUpMethod = (typeof dropshipStepUpMethodEnum)[number];

export const dropshipVendors = dropshipSchema.table(
  "dropship_vendors",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    memberId: varchar("member_id", { length: 255 })
      .notNull()
      .references(() => members.id),
    currentSubscriptionId: varchar("current_subscription_id", {
      length: 255,
    }).references(() => memberSubscriptions.id),
    currentPlanId: varchar("current_plan_id", { length: 255 }).references(
      () => plans.id,
    ),
    businessName: varchar("business_name", { length: 200 }),
    contactName: varchar("contact_name", { length: 200 }),
    email: varchar("email", { length: 255 }),
    phone: varchar("phone", { length: 50 }),
    status: varchar("status", { length: 30 }).notNull().default("onboarding"),
    entitlementStatus: varchar("entitlement_status", { length: 30 })
      .notNull()
      .default("unknown"),
    entitlementCheckedAt: timestamp("entitlement_checked_at", {
      withTimezone: true,
    }),
    membershipGraceEndsAt: timestamp("membership_grace_ends_at", {
      withTimezone: true,
    }),
    includedStoreConnections: integer("included_store_connections")
      .notNull()
      // One eBay and one Shopify connection during paid testing (G02).
      .default(2),
    // Vendor standing (migration 0678): why and when the vendor was paused,
    // and whether inventory planning currently holds their stores at zero.
    standingReason: varchar("standing_reason", { length: 60 }),
    pausedAt: timestamp("paused_at", { withTimezone: true }),
    standingRevision: integer("standing_revision").notNull().default(0),
    listingHoldState: varchar("listing_hold_state", { length: 20 })
      .notNull()
      .default("released"),
    listingHoldReconciledAt: timestamp("listing_hold_reconciled_at", { withTimezone: true }),
    listingHoldDetail: text("listing_hold_detail"),
    metadata: jsonb("metadata"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("dropship_vendors_member_idx").on(table.memberId),
    index("dropship_vendors_status_idx").on(table.status),
    check(
      "dropship_vendors_status_chk",
      sql`${table.status} IN ('onboarding','active','paused','lapsed','suspended','closed')`,
    ),
    check(
      "dropship_vendors_store_count_chk",
      sql`${table.includedStoreConnections} >= 1`,
    ),
    index("dropship_vendors_listing_hold_mismatch_idx").on(table.status, table.listingHoldState),
    check(
      "dropship_vendors_standing_chk",
      sql`(${table.status} <> 'paused' AND ${table.standingReason} IS NULL AND ${table.pausedAt} IS NULL)
        OR (${table.status} = 'paused' AND ${table.standingReason} IS NOT NULL AND ${table.pausedAt} IS NOT NULL)`,
    ),
    check(
      "dropship_vendors_standing_reason_chk",
      sql`${table.standingReason} IS NULL OR ${table.standingReason} IN ('card_declined', 'funding_returned', 'operator', 'membership_grace')`,
    ),
    check(
      "dropship_vendors_standing_revision_chk",
      sql`${table.standingRevision} >= 0`,
    ),
    check(
      "dropship_vendors_listing_hold_state_chk",
      sql`${table.listingHoldState} IN ('released', 'held')`,
    ),
  ],
);

export const dropshipAuthIdentities = dropshipSchema.table(
  "dropship_auth_identities",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    memberId: varchar("member_id", { length: 255 })
      .notNull()
      .references(() => members.id, { onDelete: "cascade" }),
    primaryEmail: varchar("primary_email", { length: 255 }).notNull(),
    passwordHash: text("password_hash"),
    passwordHashAlgorithm: varchar("password_hash_algorithm", { length: 40 }),
    passwordUpdatedAt: timestamp("password_updated_at", { withTimezone: true }),
    lastCardShellzProofAt: timestamp("last_card_shellz_proof_at", {
      withTimezone: true,
    }),
    passkeyEnrolledAt: timestamp("passkey_enrolled_at", { withTimezone: true }),
    status: varchar("status", { length: 30 }).notNull().default("active"),
    lastLoginAt: timestamp("last_login_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("dropship_auth_identity_member_idx").on(table.memberId),
    uniqueIndex("dropship_auth_identity_email_idx").on(table.primaryEmail),
    check(
      "dropship_auth_identity_status_chk",
      sql`${table.status} IN ('active','locked','disabled')`,
    ),
    check(
      "dropship_auth_identity_password_chk",
      sql`
    (${table.passwordHash} IS NULL AND ${table.passwordHashAlgorithm} IS NULL AND ${table.passwordUpdatedAt} IS NULL)
    OR (${table.passwordHash} IS NOT NULL AND ${table.passwordHashAlgorithm} IS NOT NULL AND ${table.passwordUpdatedAt} IS NOT NULL)
  `,
    ),
  ],
);

export const dropshipPasskeyCredentials = dropshipSchema.table(
  "dropship_passkey_credentials",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    authIdentityId: integer("auth_identity_id")
      .notNull()
      .references(() => dropshipAuthIdentities.id, { onDelete: "cascade" }),
    memberId: varchar("member_id", { length: 255 })
      .notNull()
      .references(() => members.id, { onDelete: "cascade" }),
    credentialId: varchar("credential_id", { length: 512 }).notNull(),
    publicKey: text("public_key").notNull(),
    signCount: integer("sign_count").notNull().default(0),
    transports: jsonb("transports"),
    aaguid: varchar("aaguid", { length: 80 }),
    backupEligible: boolean("backup_eligible"),
    backupState: boolean("backup_state"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("dropship_passkey_credential_idx").on(table.credentialId),
    index("dropship_passkey_member_idx").on(table.memberId),
    check("dropship_passkey_sign_count_chk", sql`${table.signCount} >= 0`),
  ],
);

export const dropshipSensitiveActionChallenges = dropshipSchema.table(
  "dropship_sensitive_action_challenges",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    memberId: varchar("member_id", { length: 255 })
      .notNull()
      .references(() => members.id, { onDelete: "cascade" }),
    action: varchar("action", { length: 80 }).notNull(),
    method: varchar("method", { length: 30 }).notNull(),
    challengeHash: varchar("challenge_hash", { length: 255 }).notNull(),
    idempotencyKey: varchar("idempotency_key", { length: 200 }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    attempts: integer("attempts").notNull().default(0),
    metadata: jsonb("metadata"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("dropship_sensitive_challenge_idem_idx").on(
      table.idempotencyKey,
    ),
    index("dropship_sensitive_challenge_member_idx").on(
      table.memberId,
      table.createdAt,
    ),
    check(
      "dropship_sensitive_challenge_action_chk",
      sql`${table.action} IN ('account_bootstrap','connect_store','disconnect_store','change_password','change_contact_email','password_reset','register_passkey','activate_account','add_funding_method','remove_funding_method','wallet_funding_high_value','manage_catalog_selection','bulk_listing_push','high_risk_order_acceptance','manage_notification_preferences')`,
    ),
    check(
      "dropship_sensitive_challenge_method_chk",
      sql`${table.method} IN ('passkey','email_mfa')`,
    ),
    check(
      "dropship_sensitive_challenge_attempts_chk",
      sql`${table.attempts} >= 0`,
    ),
  ],
);

export const dropshipStoreConnections = dropshipSchema.table(
  "dropship_store_connections",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    vendorId: integer("vendor_id")
      .notNull()
      .references(() => dropshipVendors.id, { onDelete: "cascade" }),
    platform: varchar("platform", { length: 30 }).notNull(),
    externalAccountId: varchar("external_account_id", { length: 255 }),
    providerEnvironment: varchar("provider_environment", { length: 30 }),
    externalAccountIdentityScheme: varchar("external_account_identity_scheme", {
      length: 40,
    }),
    externalAccountVerifiedAt: timestamp("external_account_verified_at", {
      withTimezone: true,
    }),
    externalDisplayName: varchar("external_display_name", { length: 255 }),
    shopDomain: varchar("shop_domain", { length: 255 }),
    accessTokenRef: text("access_token_ref"),
    refreshTokenRef: text("refresh_token_ref"),
    tokenExpiresAt: timestamp("token_expires_at", { withTimezone: true }),
    status: varchar("status", { length: 30 }).notNull().default("disconnected"),
    setupStatus: varchar("setup_status", { length: 30 })
      .notNull()
      .default("pending"),
    disconnectReason: text("disconnect_reason"),
    disconnectedAt: timestamp("disconnected_at", { withTimezone: true }),
    graceEndsAt: timestamp("grace_ends_at", { withTimezone: true }),
    lastSyncAt: timestamp("last_sync_at", { withTimezone: true }),
    lastOrderSyncAt: timestamp("last_order_sync_at", { withTimezone: true }),
    lastReturnSyncAt: timestamp("last_return_sync_at", { withTimezone: true }),
    lastInventorySyncAt: timestamp("last_inventory_sync_at", {
      withTimezone: true,
    }),
    /** When the order poll's sales ledger started for this store (set once; eBay sync-back). */
    marketplaceSalesLedgerSince: timestamp("marketplace_sales_ledger_since", { withTimezone: true }),
    config: jsonb("config"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("dropship_store_conn_vendor_idx").on(table.vendorId),
    uniqueIndex("dropship_store_conn_owner_identity_idx").on(table.id, table.vendorId),
    index("dropship_store_conn_platform_idx").on(table.platform),
    uniqueIndex("dropship_store_conn_active_vendor_platform_idx")
      .on(table.vendorId, table.platform)
      .where(
        sql`status IN ('connected','needs_reauth','refresh_failed','grace_period','paused')`,
      ),
    check(
      "dropship_store_conn_platform_chk",
      sql`${table.platform} IN ('ebay','shopify','tiktok','instagram','bigcommerce')`,
    ),
    check(
      "dropship_store_conn_status_chk",
      sql`${table.status} IN ('connected','needs_reauth','refresh_failed','grace_period','paused','disconnected')`,
    ),
  ],
);
export const dropshipStoreOrderIntakeHealth = dropshipSchema.table(
  "dropship_store_order_intake_health",
  {
    storeConnectionId: integer("store_connection_id")
      .primaryKey()
      .references(() => dropshipStoreConnections.id, { onDelete: "cascade" }),
    mode: varchar("mode", { length: 20 }).notNull(),
    status: varchar("status", { length: 20 }).notNull(),
    consecutiveFailures: integer("consecutive_failures").notNull().default(0),
    lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true }),
    lastSuccessAt: timestamp("last_success_at", { withTimezone: true }),
    lastFailureAt: timestamp("last_failure_at", { withTimezone: true }),
    lastFailureCode: varchar("last_failure_code", { length: 100 }),
    lastFailureMessage: text("last_failure_message"),
    statusChangedAt: timestamp("status_changed_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("dropship_order_intake_health_status_idx").on(table.status),
    index("dropship_order_intake_health_attempt_idx").on(table.lastAttemptAt),
    check(
      "dropship_order_intake_health_mode_chk",
      sql`${table.mode} IN ('poll','webhook')`,
    ),
    check(
      "dropship_order_intake_health_status_chk",
      sql`${table.status} IN ('healthy','warning','degraded','stopped')`,
    ),
    check(
      "dropship_order_intake_health_failure_count_chk",
      sql`${table.consecutiveFailures} >= 0`,
    ),
    check(
      "dropship_order_intake_health_failure_evidence_chk",
      sql`(${table.lastFailureCode} IS NULL) = (${table.lastFailureMessage} IS NULL)`,
    ),
    check(
      "dropship_order_intake_health_healthy_chk",
      sql`${table.status} <> 'healthy' OR (${table.lastSuccessAt} IS NOT NULL AND ${table.consecutiveFailures} = 0)`,
    ),
  ],
);



export const dropshipStoreConnectionTokens = dropshipSchema.table(
  "dropship_store_connection_tokens",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    storeConnectionId: integer("store_connection_id")
      .notNull()
      .references(() => dropshipStoreConnections.id, { onDelete: "cascade" }),
    tokenKind: varchar("token_kind", { length: 30 }).notNull(),
    tokenRef: varchar("token_ref", { length: 160 }).notNull(),
    keyId: varchar("key_id", { length: 120 }).notNull(),
    ciphertext: text("ciphertext").notNull(),
    iv: text("iv").notNull(),
    authTag: text("auth_tag").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("dropship_store_token_ref_idx").on(table.tokenRef),
    uniqueIndex("dropship_store_token_connection_kind_idx").on(
      table.storeConnectionId,
      table.tokenKind,
    ),
    check(
      "dropship_store_token_kind_chk",
      sql`${table.tokenKind} IN ('access','refresh')`,
    ),
    check("dropship_store_token_ref_chk", sql`length(${table.tokenRef}) >= 24`),
  ],
);

export const dropshipStoreListingConfigs = dropshipSchema.table(
  "dropship_store_listing_configs",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    storeConnectionId: integer("store_connection_id")
      .notNull()
      .references(() => dropshipStoreConnections.id, { onDelete: "cascade" }),
    platform: varchar("platform", { length: 30 }).notNull(),
    listingMode: varchar("listing_mode", { length: 40 }).notNull(),
    inventoryMode: varchar("inventory_mode", { length: 40 })
      .notNull()
      .default("managed_quantity_sync"),
    priceMode: varchar("price_mode", { length: 40 })
      .notNull()
      .default("vendor_defined"),
    marketplaceConfig: jsonb("marketplace_config").notNull().default({}),
    requiredConfigKeys: jsonb("required_config_keys").notNull().default([]),
    requiredProductFields: jsonb("required_product_fields")
      .notNull()
      .default([]),
    isActive: boolean("is_active").notNull().default(true),
    // Compare-and-set version, owned by a trigger: 1 on insert, +1 on every
    // update that changes the config (migration 0728).
    revision: integer("revision").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("dropship_store_listing_config_store_idx").on(
      table.storeConnectionId,
    ),
    index("dropship_store_listing_config_platform_idx").on(
      table.platform,
      table.isActive,
    ),
    check(
      "dropship_store_listing_config_platform_chk",
      sql`${table.platform} IN ('ebay','shopify','tiktok','instagram','bigcommerce')`,
    ),
    check(
      "dropship_store_listing_config_mode_chk",
      sql`${table.listingMode} IN ('draft_first','live','manual_only')`,
    ),
    check(
      "dropship_store_listing_config_inventory_chk",
      sql`${table.inventoryMode} IN ('managed_quantity_sync','manual_quantity','disabled')`,
    ),
    check(
      "dropship_store_listing_config_price_chk",
      sql`${table.priceMode} IN ('vendor_defined','connection_default','disabled')`,
    ),
    check(
      "dropship_store_listing_config_revision_chk",
      sql`${table.revision} > 0`,
    ),
  ],
);

export const dropshipEbayStoreCategoryAssignmentRevisions = dropshipSchema.table(
  "dropship_ebay_store_category_assignment_revisions",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    vendorId: integer("vendor_id")
      .notNull()
      .references(() => dropshipVendors.id, { onDelete: "cascade" }),
    storeConnectionId: integer("store_connection_id")
      .notNull()
      .references(() => dropshipStoreConnections.id, { onDelete: "cascade" }),
    productVariantId: integer("product_variant_id")
      .notNull()
      .references(() => productVariants.id, { onDelete: "cascade" }),
    idempotencyKey: varchar("idempotency_key", { length: 200 }).notNull(),
    requestHash: varchar("request_hash", { length: 64 }).notNull(),
    storeCategoryIds: jsonb("store_category_ids").notNull().default([]),
    storeCategoryNames: jsonb("store_category_names").notNull().default([]),
    actorType: varchar("actor_type", { length: 40 }).notNull(),
    actorId: varchar("actor_id", { length: 255 }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("dropship_ebay_store_category_revision_idem_idx").on(
      table.vendorId,
      table.idempotencyKey,
    ),
    index("dropship_ebay_store_category_revision_target_idx").on(
      table.storeConnectionId,
      table.productVariantId,
      table.createdAt,
    ),
    check(
      "dropship_ebay_store_category_revision_actor_chk",
      sql`${table.actorType} IN ('vendor','admin','system')`,
    ),
    check(
      "dropship_ebay_store_category_revision_ids_chk",
      sql`jsonb_typeof(${table.storeCategoryIds}) = 'array'
          AND jsonb_array_length(${table.storeCategoryIds}) BETWEEN 0 AND 2`,
    ),
    check(
      "dropship_ebay_store_category_revision_names_chk",
      sql`jsonb_typeof(${table.storeCategoryNames}) = 'array'
          AND jsonb_array_length(${table.storeCategoryNames}) = jsonb_array_length(${table.storeCategoryIds})`,
    ),
  ],
);

export const dropshipEbayStoreCategoryAssignments = dropshipSchema.table(
  "dropship_ebay_store_category_assignments",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    vendorId: integer("vendor_id")
      .notNull()
      .references(() => dropshipVendors.id, { onDelete: "cascade" }),
    storeConnectionId: integer("store_connection_id")
      .notNull()
      .references(() => dropshipStoreConnections.id, { onDelete: "cascade" }),
    productVariantId: integer("product_variant_id")
      .notNull()
      .references(() => productVariants.id, { onDelete: "cascade" }),
    revisionId: integer("revision_id")
      .notNull()
      .references(() => dropshipEbayStoreCategoryAssignmentRevisions.id),
    storeCategoryIds: jsonb("store_category_ids").notNull().default([]),
    storeCategoryNames: jsonb("store_category_names").notNull().default([]),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("dropship_ebay_store_category_assignment_target_idx").on(
      table.storeConnectionId,
      table.productVariantId,
    ),
    index("dropship_ebay_store_category_assignment_vendor_idx").on(
      table.vendorId,
      table.storeConnectionId,
    ),
    check(
      "dropship_ebay_store_category_assignment_ids_chk",
      sql`jsonb_typeof(${table.storeCategoryIds}) = 'array'
          AND jsonb_array_length(${table.storeCategoryIds}) BETWEEN 1 AND 2`,
    ),
    check(
      "dropship_ebay_store_category_assignment_names_chk",
      sql`jsonb_typeof(${table.storeCategoryNames}) = 'array'
          AND jsonb_array_length(${table.storeCategoryNames}) = jsonb_array_length(${table.storeCategoryIds})`,
    ),
  ],
);

export const dropshipEbayListingPolicyOverrideRevisions = dropshipSchema.table(
  "dropship_ebay_listing_policy_override_revisions",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    vendorId: integer("vendor_id")
      .notNull()
      .references(() => dropshipVendors.id, { onDelete: "cascade" }),
    storeConnectionId: integer("store_connection_id")
      .notNull()
      .references(() => dropshipStoreConnections.id, { onDelete: "cascade" }),
    productVariantId: integer("product_variant_id")
      .notNull()
      .references(() => productVariants.id, { onDelete: "cascade" }),
    idempotencyKey: varchar("idempotency_key", { length: 200 }).notNull(),
    requestHash: varchar("request_hash", { length: 64 }).notNull(),
    fulfillmentPolicyId: varchar("fulfillment_policy_id", { length: 100 }),
    returnPolicyId: varchar("return_policy_id", { length: 100 }),
    paymentPolicyId: varchar("payment_policy_id", { length: 100 }),
    actorType: varchar("actor_type", { length: 40 }).notNull(),
    actorId: varchar("actor_id", { length: 255 }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("dropship_ebay_listing_policy_override_revision_idem_idx").on(
      table.vendorId,
      table.idempotencyKey,
    ),
    index("dropship_ebay_listing_policy_override_revision_target_idx").on(
      table.storeConnectionId,
      table.productVariantId,
      table.createdAt,
    ),
    check(
      "dropship_ebay_listing_policy_override_revision_actor_chk",
      sql`${table.actorType} IN ('vendor','admin','system')`,
    ),
    check(
      "dropship_ebay_listing_policy_override_revision_fulfillment_chk",
      sql`${table.fulfillmentPolicyId} IS NULL OR btrim(${table.fulfillmentPolicyId}) <> ''`,
    ),
    check(
      "dropship_ebay_listing_policy_override_revision_return_chk",
      sql`${table.returnPolicyId} IS NULL OR btrim(${table.returnPolicyId}) <> ''`,
    ),
    check(
      "dropship_ebay_listing_policy_override_revision_payment_chk",
      sql`${table.paymentPolicyId} IS NULL OR btrim(${table.paymentPolicyId}) <> ''`,
    ),
  ],
);

export const dropshipEbayListingPolicyOverrides = dropshipSchema.table(
  "dropship_ebay_listing_policy_overrides",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    vendorId: integer("vendor_id")
      .notNull()
      .references(() => dropshipVendors.id, { onDelete: "cascade" }),
    storeConnectionId: integer("store_connection_id")
      .notNull()
      .references(() => dropshipStoreConnections.id, { onDelete: "cascade" }),
    productVariantId: integer("product_variant_id")
      .notNull()
      .references(() => productVariants.id, { onDelete: "cascade" }),
    revisionId: integer("revision_id")
      .notNull()
      .references(() => dropshipEbayListingPolicyOverrideRevisions.id),
    fulfillmentPolicyId: varchar("fulfillment_policy_id", { length: 100 }),
    returnPolicyId: varchar("return_policy_id", { length: 100 }),
    paymentPolicyId: varchar("payment_policy_id", { length: 100 }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("dropship_ebay_listing_policy_override_target_idx").on(
      table.storeConnectionId,
      table.productVariantId,
    ),
    index("dropship_ebay_listing_policy_override_vendor_idx").on(
      table.vendorId,
      table.storeConnectionId,
    ),
    check(
      "dropship_ebay_listing_policy_override_nonempty_chk",
      sql`${table.fulfillmentPolicyId} IS NOT NULL
          OR ${table.returnPolicyId} IS NOT NULL
          OR ${table.paymentPolicyId} IS NOT NULL`,
    ),
    check(
      "dropship_ebay_listing_policy_override_fulfillment_chk",
      sql`${table.fulfillmentPolicyId} IS NULL OR btrim(${table.fulfillmentPolicyId}) <> ''`,
    ),
    check(
      "dropship_ebay_listing_policy_override_return_chk",
      sql`${table.returnPolicyId} IS NULL OR btrim(${table.returnPolicyId}) <> ''`,
    ),
    check(
      "dropship_ebay_listing_policy_override_payment_chk",
      sql`${table.paymentPolicyId} IS NULL OR btrim(${table.paymentPolicyId}) <> ''`,
    ),
  ],
);

export const dropshipListingPriceRevisions = dropshipSchema.table("dropship_listing_price_revisions", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  vendorId: integer("vendor_id").notNull().references(() => dropshipVendors.id),
  storeConnectionId: integer("store_connection_id").notNull(),
  productVariantId: integer("product_variant_id").notNull().references(() => productVariants.id),
  previousRevisionId: integer("previous_revision_id"),
  overridePriceCents: integer("override_price_cents"),
  idempotencyKey: varchar("idempotency_key", { length: 200 }).notNull(),
  requestHash: varchar("request_hash", { length: 64 }).notNull(),
  actorId: varchar("actor_id", { length: 255 }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
}, (table) => [
  foreignKey({ name: "dropship_listing_price_revision_owner_fk", columns: [table.storeConnectionId, table.vendorId],
    foreignColumns: [dropshipStoreConnections.id, dropshipStoreConnections.vendorId] }),
  foreignKey({ name: "dropship_listing_price_revision_previous_fk",
    columns: [table.previousRevisionId, table.vendorId, table.storeConnectionId, table.productVariantId],
    foreignColumns: [table.id, table.vendorId, table.storeConnectionId, table.productVariantId] }),
  uniqueIndex("dropship_listing_price_revision_identity_uk").on(table.id, table.vendorId, table.storeConnectionId, table.productVariantId),
  uniqueIndex("dropship_listing_price_revision_idempotency_uk").on(table.vendorId, table.idempotencyKey),
  index("dropship_listing_price_revision_target_idx").on(table.storeConnectionId, table.productVariantId, table.id),
  check("dropship_listing_price_revision_cents_chk", sql`${table.overridePriceCents} IS NULL OR ${table.overridePriceCents} > 0`),
  check("dropship_listing_price_revision_key_chk", sql`${table.idempotencyKey} ~ '^[A-Za-z0-9:_-]+$'`),
  check("dropship_listing_price_revision_hash_chk", sql`${table.requestHash} ~ '^[a-f0-9]{64}$'`),
  check("dropship_listing_price_revision_actor_chk", sql`btrim(${table.actorId}) <> ''`),
]);

/**
 * Append-only ledger of keyed listing config requests (migration 0728): one
 * row per vendor and request key, so a retried request is answered from its
 * first outcome. A trigger refuses UPDATE and DELETE.
 */
export const dropshipListingConfigRequests = dropshipSchema.table("dropship_listing_config_requests", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  vendorId: integer("vendor_id").notNull().references(() => dropshipVendors.id),
  storeConnectionId: integer("store_connection_id").notNull(),
  operation: varchar("operation", { length: 60 }).notNull(),
  idempotencyKey: varchar("idempotency_key", { length: 200 }).notNull(),
  requestHash: varchar("request_hash", { length: 64 }).notNull(),
  actorType: varchar("actor_type", { length: 40 }).notNull(),
  actorId: varchar("actor_id", { length: 255 }).notNull(),
  revisionBefore: integer("revision_before").notNull(),
  revisionAfter: integer("revision_after").notNull(),
  outcome: varchar("outcome", { length: 20 }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
}, (table) => [
  foreignKey({ name: "dropship_listing_config_requests_owner_fk", columns: [table.storeConnectionId, table.vendorId],
    foreignColumns: [dropshipStoreConnections.id, dropshipStoreConnections.vendorId] }),
  uniqueIndex("dropship_listing_config_requests_key_idx").on(table.vendorId, table.idempotencyKey),
  index("dropship_listing_config_requests_store_idx").on(table.storeConnectionId, table.createdAt),
  check("dropship_listing_config_requests_actor_id_chk", sql`btrim(${table.actorId}) <> ''`),
  check("dropship_listing_config_requests_operation_chk",
    sql`${table.operation} IN ('ebay_listing_setup_save', 'ebay_ship_from_repair')`),
  check("dropship_listing_config_requests_key_chk", sql`${table.idempotencyKey} ~ '^[A-Za-z0-9:_-]{8,200}$'`),
  check("dropship_listing_config_requests_hash_chk", sql`${table.requestHash} ~ '^[a-f0-9]{64}$'`),
  check("dropship_listing_config_requests_actor_chk", sql`${table.actorType} IN ('vendor', 'admin', 'system')`),
  check("dropship_listing_config_requests_outcome_chk", sql`${table.revisionBefore} > 0 AND (
    (${table.outcome} = 'changed' AND ${table.revisionAfter} = ${table.revisionBefore} + 1)
    OR (${table.outcome} = 'unchanged' AND ${table.revisionAfter} = ${table.revisionBefore}))`),
]);

export const dropshipListingPriceSettings = dropshipSchema.table("dropship_listing_price_settings", {
  vendorId: integer("vendor_id").notNull().references(() => dropshipVendors.id),
  storeConnectionId: integer("store_connection_id").notNull(),
  productVariantId: integer("product_variant_id").notNull().references(() => productVariants.id),
  revisionId: integer("revision_id").notNull(),
  overridePriceCents: integer("override_price_cents"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
}, (table) => [
  primaryKey({ columns: [table.storeConnectionId, table.productVariantId] }),
  foreignKey({ name: "dropship_listing_price_setting_owner_fk", columns: [table.storeConnectionId, table.vendorId],
    foreignColumns: [dropshipStoreConnections.id, dropshipStoreConnections.vendorId] }),
  foreignKey({ name: "dropship_listing_price_setting_revision_fk",
    columns: [table.revisionId, table.vendorId, table.storeConnectionId, table.productVariantId],
    foreignColumns: [dropshipListingPriceRevisions.id, dropshipListingPriceRevisions.vendorId,
      dropshipListingPriceRevisions.storeConnectionId, dropshipListingPriceRevisions.productVariantId] }),
  index("dropship_listing_price_setting_vendor_idx").on(table.vendorId, table.storeConnectionId),
  check("dropship_listing_price_setting_cents_chk", sql`${table.overridePriceCents} IS NULL OR ${table.overridePriceCents} > 0`),
]);

/**
 * The value columns product and category listing setting revisions share
 * (migrations 0738, 0739), in the migrations' column order. A null value
 * follows the default. A function, because a Drizzle column belongs to one table.
 */
function listingSettingValueColumns() {
  return {
    priceBasis: varchar("price_basis", { length: 20 }),
    priceMarkupBps: integer("price_markup_bps"),
    priceFlatCents: integer("price_flat_cents"),
    priceRounding: varchar("price_rounding", { length: 10 }),
    ebayCategoryId: varchar("ebay_category_id", { length: 20 }),
    ebayCategoryName: varchar("ebay_category_name", { length: 200 }),
    ebayCategoryPath: jsonb("ebay_category_path"),
    shelfMode: varchar("shelf_mode", { length: 10 }),
    shelfIds: jsonb("shelf_ids"),
    shelfNames: jsonb("shelf_names"),
    fulfillmentPolicyId: varchar("fulfillment_policy_id", { length: 100 }),
    fulfillmentPolicyName: varchar("fulfillment_policy_name", { length: 200 }),
    returnPolicyId: varchar("return_policy_id", { length: 100 }),
    returnPolicyName: varchar("return_policy_name", { length: 200 }),
    paymentPolicyId: varchar("payment_policy_id", { length: 100 }),
    paymentPolicyName: varchar("payment_policy_name", { length: 200 }),
    textAboveMode: varchar("text_above_mode", { length: 10 }),
    textAbove: text("text_above"),
    textBelowMode: varchar("text_below_mode", { length: 10 }),
    textBelow: text("text_below"),
  };
}

type ListingSettingValueTable = { [K in keyof ReturnType<typeof listingSettingValueColumns>]: AnyPgColumn };

/**
 * The value CHECKs both revision tables share, named `<prefix>_<purpose>_chk`
 * as in the migrations. Each group is all or none, counted with num_nonnulls,
 * and each "set" branch tests IS NOT NULL first: a CHECK that evaluates to
 * NULL accepts the row. The PostgreSQL suite proves what they refuse.
 */
function listingSettingValueChecks(prefix: string, table: ListingSettingValueTable) {
  const price = sql`${table.priceBasis}, ${table.priceMarkupBps}, ${table.priceFlatCents}, ${table.priceRounding}`;
  const ebayCategory = sql`${table.ebayCategoryId}, ${table.ebayCategoryName}, ${table.ebayCategoryPath}`;
  return [
    check(`${prefix}_price_chk`, sql`num_nonnulls(${price}) = 0
      OR (num_nonnulls(${price}) = 4
        AND ${table.priceBasis} IN ('product_cost', 'catalog_retail')
        AND ${table.priceMarkupBps} BETWEEN 0 AND 1000000
        AND ${table.priceFlatCents} BETWEEN 0 AND 2147483647
        AND ${table.priceRounding} IN ('cent', 'up_99'))`),
    check(`${prefix}_ebay_category_chk`, sql`num_nonnulls(${ebayCategory}) = 0
      OR (num_nonnulls(${ebayCategory}) = 3
        AND ${table.ebayCategoryId} ~ '^[1-9][0-9]{0,19}$'
        AND btrim(${table.ebayCategoryName}) <> ''
        AND jsonb_typeof(${table.ebayCategoryPath}) = 'array'
        AND jsonb_array_length(${table.ebayCategoryPath}) BETWEEN 1 AND 12)`),
    check(`${prefix}_shelf_chk`, sql`((${table.shelfMode} IS NULL OR ${table.shelfMode} = 'none')
        AND ${table.shelfIds} IS NULL AND ${table.shelfNames} IS NULL)
      OR (${table.shelfMode} IS NOT NULL AND ${table.shelfMode} = 'own'
        AND ${table.shelfIds} IS NOT NULL AND ${table.shelfNames} IS NOT NULL
        AND jsonb_typeof(${table.shelfIds}) = 'array' AND jsonb_array_length(${table.shelfIds}) BETWEEN 1 AND 2
        AND jsonb_typeof(${table.shelfNames}) = 'array'
        AND jsonb_array_length(${table.shelfNames}) = jsonb_array_length(${table.shelfIds}))`),
    check(`${prefix}_policy_chk`, sql`(${table.fulfillmentPolicyId} IS NOT NULL OR ${table.fulfillmentPolicyName} IS NULL)
      AND (${table.returnPolicyId} IS NOT NULL OR ${table.returnPolicyName} IS NULL)
      AND (${table.paymentPolicyId} IS NOT NULL OR ${table.paymentPolicyName} IS NULL)
      AND (${table.fulfillmentPolicyId} IS NULL OR btrim(${table.fulfillmentPolicyId}) <> '')
      AND (${table.returnPolicyId} IS NULL OR btrim(${table.returnPolicyId}) <> '')
      AND (${table.paymentPolicyId} IS NULL OR btrim(${table.paymentPolicyId}) <> '')
      AND (${table.fulfillmentPolicyName} IS NULL OR btrim(${table.fulfillmentPolicyName}) <> '')
      AND (${table.returnPolicyName} IS NULL OR btrim(${table.returnPolicyName}) <> '')
      AND (${table.paymentPolicyName} IS NULL OR btrim(${table.paymentPolicyName}) <> '')`),
    check(`${prefix}_text_chk`, sql`(((${table.textAboveMode} IS NULL OR ${table.textAboveMode} = 'none') AND ${table.textAbove} IS NULL)
        OR (${table.textAboveMode} IS NOT NULL AND ${table.textAboveMode} = 'own' AND ${table.textAbove} IS NOT NULL
          AND length(btrim(${table.textAbove})) > 0 AND length(${table.textAbove}) <= 4000))
      AND (((${table.textBelowMode} IS NULL OR ${table.textBelowMode} = 'none') AND ${table.textBelow} IS NULL)
        OR (${table.textBelowMode} IS NOT NULL AND ${table.textBelowMode} = 'own' AND ${table.textBelow} IS NOT NULL
          AND length(btrim(${table.textBelow})) > 0 AND length(${table.textBelow}) <= 4000))`),
  ];
}

/**
 * Append-only ledger of keyed many-products listing setting requests
 * (migration 0738): one row per vendor and request key, so a retried request
 * is answered from its first outcome. A trigger refuses UPDATE and DELETE.
 *
 * Migration 0750 adds W7's `price_change_apply` to the operation CHECK, the
 * `review_id` column, its pairing CHECK, its foreign key to the pricing
 * reviews and its one-apply-per-review index. None of that is declared here
 * (PR 9 plan 9.12 #6: no Drizzle `review_id`; only the apply-only insert and
 * the by-review read name it), so this declaration is 0738's. A forced
 * `drizzle-kit push` (scripts/release.sh with RUN_DRIZZLE_PUSH_ON_RELEASE=true,
 * off by default) would likely narrow the live CHECK back to 0738's three
 * operations and drop 0750's column, constraints and index (risk R12;
 * drizzle-kit's exact behavior is not shown in this repository).
 */
export const dropshipProductListingSettingRequests = dropshipSchema.table("dropship_product_listing_setting_requests", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  vendorId: integer("vendor_id").notNull().references(() => dropshipVendors.id),
  storeConnectionId: integer("store_connection_id").notNull(),
  operation: varchar("operation", { length: 60 }).notNull(),
  idempotencyKey: varchar("idempotency_key", { length: 200 }).notNull(),
  requestHash: varchar("request_hash", { length: 64 }).notNull(),
  /** The rows the request wrote (changed products, or acknowledged marks); zero is allowed. */
  productCount: integer("product_count").notNull(),
  actorType: varchar("actor_type", { length: 40 }).notNull(),
  actorId: varchar("actor_id", { length: 255 }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
}, (table) => [
  foreignKey({ name: "dropship_product_listing_setting_requests_owner_fk", columns: [table.storeConnectionId, table.vendorId],
    foreignColumns: [dropshipStoreConnections.id, dropshipStoreConnections.vendorId] }),
  unique("dropship_product_listing_setting_requests_identity_uk").on(table.id, table.vendorId, table.storeConnectionId),
  uniqueIndex("dropship_product_listing_setting_requests_key_idx").on(table.vendorId, table.idempotencyKey),
  index("dropship_product_listing_setting_requests_store_idx").on(table.storeConnectionId, table.createdAt),
  // 0738's three operations on purpose: the live CHECK is 0750's four (see the table's comment).
  check("dropship_product_listing_setting_requests_operation_chk",
    sql`${table.operation} IN ('product_settings_bulk', 'category_settings_clear', 'category_moves_acknowledge')`),
  check("dropship_product_listing_setting_requests_count_chk", sql`${table.productCount} BETWEEN 0 AND 10000`),
  check("dropship_product_listing_setting_requests_key_chk", sql`${table.idempotencyKey} ~ '^[A-Za-z0-9:_-]{8,200}$'`),
  check("dropship_product_listing_setting_requests_hash_chk", sql`${table.requestHash} ~ '^[a-f0-9]{64}$'`),
  check("dropship_product_listing_setting_requests_actor_chk", sql`${table.actorType} IN ('vendor', 'admin', 'system')`),
  check("dropship_product_listing_setting_requests_actor_id_chk", sql`btrim(${table.actorId}) <> ''`),
]);

/** Immutable revisions of a vendor's own listing settings for one product (migration 0738). */
export const dropshipProductListingSettingRevisions = dropshipSchema.table("dropship_product_listing_setting_revisions", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  vendorId: integer("vendor_id").notNull().references(() => dropshipVendors.id),
  storeConnectionId: integer("store_connection_id").notNull(),
  productId: integer("product_id").notNull(),
  previousRevisionId: integer("previous_revision_id"),
  /** Set only for a revision written by a many-products request. */
  requestId: bigint("request_id", { mode: "number" }),
  ...listingSettingValueColumns(),
  /** Own main text and the product-level catalog hash it was written against; both null = Card Shellz text. */
  bodyText: text("body_text"),
  bodyCatalogHash: varchar("body_catalog_hash", { length: 64 }),
  idempotencyKey: varchar("idempotency_key", { length: 200 }).notNull(),
  requestHash: varchar("request_hash", { length: 64 }).notNull(),
  actorType: varchar("actor_type", { length: 40 }).notNull(),
  actorId: varchar("actor_id", { length: 255 }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
}, (table) => [
  foreignKey({ name: "dropship_product_listing_setting_revision_owner_fk", columns: [table.storeConnectionId, table.vendorId],
    foreignColumns: [dropshipStoreConnections.id, dropshipStoreConnections.vendorId] }),
  foreignKey({ name: "dropship_product_listing_setting_revision_product_fk", columns: [table.productId],
    foreignColumns: [products.id] }),
  unique("dropship_product_listing_setting_revision_identity_uk")
    .on(table.id, table.vendorId, table.storeConnectionId, table.productId),
  foreignKey({ name: "dropship_product_listing_setting_revision_previous_fk",
    columns: [table.previousRevisionId, table.vendorId, table.storeConnectionId, table.productId],
    foreignColumns: [table.id, table.vendorId, table.storeConnectionId, table.productId] }),
  foreignKey({ name: "dropship_product_listing_setting_revision_request_fk",
    columns: [table.requestId, table.vendorId, table.storeConnectionId],
    foreignColumns: [dropshipProductListingSettingRequests.id, dropshipProductListingSettingRequests.vendorId,
      dropshipProductListingSettingRequests.storeConnectionId] }),
  unique("dropship_product_listing_setting_revision_key_uk").on(table.vendorId, table.idempotencyKey),
  ...listingSettingValueChecks("dropship_product_listing_setting_revision", table),
  check("dropship_product_listing_setting_revision_body_chk", sql`(${table.bodyText} IS NULL AND ${table.bodyCatalogHash} IS NULL)
    OR (${table.bodyText} IS NOT NULL AND ${table.bodyCatalogHash} IS NOT NULL
      AND length(btrim(${table.bodyText})) > 0 AND length(${table.bodyText}) <= 20000
      AND ${table.bodyCatalogHash} ~ '^[a-f0-9]{64}$')`),
  check("dropship_product_listing_setting_revision_key_chk", sql`${table.idempotencyKey} ~ '^[A-Za-z0-9:_-]{8,200}$'`),
  check("dropship_product_listing_setting_revision_hash_chk", sql`${table.requestHash} ~ '^[a-f0-9]{64}$'`),
  check("dropship_product_listing_setting_revision_actor_chk", sql`${table.actorType} IN ('vendor', 'admin', 'system')`),
  check("dropship_product_listing_setting_revision_actor_id_chk", sql`btrim(${table.actorId}) <> ''`),
  index("dropship_product_listing_setting_revision_target_idx").on(table.storeConnectionId, table.productId, table.id),
  index("dropship_product_listing_setting_revision_request_idx").on(table.requestId).where(sql`${table.requestId} IS NOT NULL`),
]);

/** The current product listing settings: a pointer to the revision in force (migration 0738). */
export const dropshipProductListingSettings = dropshipSchema.table("dropship_product_listing_settings", {
  vendorId: integer("vendor_id").notNull().references(() => dropshipVendors.id),
  storeConnectionId: integer("store_connection_id").notNull(),
  productId: integer("product_id").notNull(),
  revisionId: integer("revision_id").notNull(),
}, (table) => [
  primaryKey({ name: "dropship_product_listing_setting_pk", columns: [table.storeConnectionId, table.productId] }),
  foreignKey({ name: "dropship_product_listing_setting_owner_fk", columns: [table.storeConnectionId, table.vendorId],
    foreignColumns: [dropshipStoreConnections.id, dropshipStoreConnections.vendorId] }),
  foreignKey({ name: "dropship_product_listing_setting_product_fk", columns: [table.productId], foreignColumns: [products.id] }),
  foreignKey({ name: "dropship_product_listing_setting_revision_fk",
    columns: [table.revisionId, table.vendorId, table.storeConnectionId, table.productId],
    foreignColumns: [dropshipProductListingSettingRevisions.id, dropshipProductListingSettingRevisions.vendorId,
      dropshipProductListingSettingRevisions.storeConnectionId, dropshipProductListingSettingRevisions.productId] }),
  index("dropship_product_listing_setting_vendor_idx").on(table.vendorId, table.storeConnectionId),
]);

/** Immutable revisions of a vendor's listing settings for one Card Shellz category (migration 0739). */
export const dropshipCategoryListingSettingRevisions = dropshipSchema.table("dropship_category_listing_setting_revisions", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  vendorId: integer("vendor_id").notNull().references(() => dropshipVendors.id),
  storeConnectionId: integer("store_connection_id").notNull(),
  categoryId: integer("category_id").notNull(),
  /** The category's name when saved, for the audit trail; readers show the current name. */
  categoryName: varchar("category_name", { length: 100 }).notNull(),
  previousRevisionId: integer("previous_revision_id"),
  ...listingSettingValueColumns(),
  idempotencyKey: varchar("idempotency_key", { length: 200 }).notNull(),
  requestHash: varchar("request_hash", { length: 64 }).notNull(),
  actorType: varchar("actor_type", { length: 40 }).notNull(),
  actorId: varchar("actor_id", { length: 255 }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
}, (table) => [
  foreignKey({ name: "dropship_category_listing_setting_revision_owner_fk", columns: [table.storeConnectionId, table.vendorId],
    foreignColumns: [dropshipStoreConnections.id, dropshipStoreConnections.vendorId] }),
  foreignKey({ name: "dropship_category_listing_setting_revision_category_fk", columns: [table.categoryId],
    foreignColumns: [productCategories.id] }),
  unique("dropship_category_listing_setting_revision_identity_uk")
    .on(table.id, table.vendorId, table.storeConnectionId, table.categoryId),
  foreignKey({ name: "dropship_category_listing_setting_revision_previous_fk",
    columns: [table.previousRevisionId, table.vendorId, table.storeConnectionId, table.categoryId],
    foreignColumns: [table.id, table.vendorId, table.storeConnectionId, table.categoryId] }),
  unique("dropship_category_listing_setting_revision_key_uk").on(table.vendorId, table.idempotencyKey),
  check("dropship_category_listing_setting_revision_category_name_chk", sql`btrim(${table.categoryName}) <> ''`),
  ...listingSettingValueChecks("dropship_category_listing_setting_revision", table),
  check("dropship_category_listing_setting_revision_key_chk", sql`${table.idempotencyKey} ~ '^[A-Za-z0-9:_-]{8,200}$'`),
  check("dropship_category_listing_setting_revision_hash_chk", sql`${table.requestHash} ~ '^[a-f0-9]{64}$'`),
  check("dropship_category_listing_setting_revision_actor_chk", sql`${table.actorType} IN ('vendor', 'admin', 'system')`),
  check("dropship_category_listing_setting_revision_actor_id_chk", sql`btrim(${table.actorId}) <> ''`),
  index("dropship_category_listing_setting_revision_target_idx").on(table.storeConnectionId, table.categoryId, table.id),
]);

/** The current category listing settings: a pointer to the revision in force (migration 0739). */
export const dropshipCategoryListingSettings = dropshipSchema.table("dropship_category_listing_settings", {
  vendorId: integer("vendor_id").notNull().references(() => dropshipVendors.id),
  storeConnectionId: integer("store_connection_id").notNull(),
  categoryId: integer("category_id").notNull(),
  revisionId: integer("revision_id").notNull(),
}, (table) => [
  primaryKey({ name: "dropship_category_listing_setting_pk", columns: [table.storeConnectionId, table.categoryId] }),
  foreignKey({ name: "dropship_category_listing_setting_owner_fk", columns: [table.storeConnectionId, table.vendorId],
    foreignColumns: [dropshipStoreConnections.id, dropshipStoreConnections.vendorId] }),
  foreignKey({ name: "dropship_category_listing_setting_category_fk", columns: [table.categoryId],
    foreignColumns: [productCategories.id] }),
  foreignKey({ name: "dropship_category_listing_setting_revision_fk",
    columns: [table.revisionId, table.vendorId, table.storeConnectionId, table.categoryId],
    foreignColumns: [dropshipCategoryListingSettingRevisions.id, dropshipCategoryListingSettingRevisions.vendorId,
      dropshipCategoryListingSettingRevisions.storeConnectionId, dropshipCategoryListingSettingRevisions.categoryId] }),
  index("dropship_category_listing_setting_vendor_idx").on(table.vendorId, table.storeConnectionId),
]);

/**
 * Category marks (migration 0739): the Card Shellz category each chosen
 * product was in when the vendor last confirmed it (null = no category).
 * Derived history with no foreign key to any catalog table; a trigger refuses
 * DELETE, identity changes and seen_at moving back.
 */
export const dropshipProductCategorySeen = dropshipSchema.table("dropship_product_category_seen", {
  vendorId: integer("vendor_id").notNull().references(() => dropshipVendors.id),
  storeConnectionId: integer("store_connection_id").notNull(),
  productId: integer("product_id").notNull(),
  categoryId: integer("category_id"),
  seenAt: timestamp("seen_at", { withTimezone: true }).notNull(),
}, (table) => [
  primaryKey({ name: "dropship_product_category_seen_pk", columns: [table.storeConnectionId, table.productId] }),
  foreignKey({ name: "dropship_product_category_seen_owner_fk", columns: [table.storeConnectionId, table.vendorId],
    foreignColumns: [dropshipStoreConnections.id, dropshipStoreConnections.vendorId] }),
]);

/**
 * One applied move of a store's older group rules into category and product
 * settings (PR 11, the dropship_listing_rule_conversions migration): the key
 * it claimed, its hashes and integer counts, and the one-time notice of a
 * system conversion. A trigger refuses DELETE and every UPDATE but marking a
 * system conversion's notice seen, once. Declared so a forced schema push
 * keeps the table; the writers are raw SQL.
 */
export const dropshipListingRuleConversions = dropshipSchema.table("dropship_listing_rule_conversions", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  vendorId: integer("vendor_id").notNull(),
  storeConnectionId: integer("store_connection_id").notNull(),
  idempotencyKey: varchar("idempotency_key", { length: 200 }).notNull(),
  requestHash: varchar("request_hash", { length: 64 }).notNull(),
  planHash: varchar("plan_hash", { length: 64 }).notNull(),
  writesHash: varchar("writes_hash", { length: 64 }).notNull(),
  clean: boolean("clean").notNull(),
  changedSizeCount: integer("changed_size_count").notNull(),
  categoryCount: integer("category_count").notNull(),
  productCount: integer("product_count").notNull(),
  pricingGroupsRemoved: integer("pricing_groups_removed").notNull(),
  contentGroupsRemoved: integer("content_groups_removed").notNull(),
  ebayRulesRemoved: integer("ebay_rules_removed").notNull(),
  actorType: varchar("actor_type", { length: 20 }).notNull(),
  actorId: varchar("actor_id", { length: 255 }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  noticeSeenAt: timestamp("notice_seen_at", { withTimezone: true }),
  noticeSeenBy: varchar("notice_seen_by", { length: 255 }),
}, (table) => [
  foreignKey({ name: "dropship_listing_rule_conversion_owner_fk", columns: [table.storeConnectionId, table.vendorId],
    foreignColumns: [dropshipStoreConnections.id, dropshipStoreConnections.vendorId] }),
  unique("dropship_listing_rule_conversion_key_uk").on(table.vendorId, table.idempotencyKey),
  check("dropship_listing_rule_conversion_key_chk", sql`${table.idempotencyKey} ~ '^[A-Za-z0-9:_-]{8,200}$'`),
  check("dropship_listing_rule_conversion_hash_chk", sql`${table.requestHash} ~ '^[a-f0-9]{64}$'
    AND ${table.planHash} ~ '^[a-f0-9]{64}$' AND ${table.writesHash} ~ '^[a-f0-9]{64}$'`),
  check("dropship_listing_rule_conversion_count_chk", sql`${table.changedSizeCount} BETWEEN 0 AND 10000
    AND ${table.categoryCount} BETWEEN 0 AND 10000 AND ${table.productCount} BETWEEN 0 AND 10000`),
  check("dropship_listing_rule_conversion_removed_chk", sql`${table.pricingGroupsRemoved} BETWEEN 0 AND 100
    AND ${table.contentGroupsRemoved} BETWEEN 0 AND 100 AND ${table.ebayRulesRemoved} BETWEEN 0 AND 100`),
  check("dropship_listing_rule_conversion_actor_chk", sql`${table.actorType} IN ('vendor', 'system')`),
  check("dropship_listing_rule_conversion_actor_id_chk", sql`btrim(${table.actorId}) <> ''`),
  check("dropship_listing_rule_conversion_clean_chk", sql`NOT ${table.clean} OR ${table.changedSizeCount} = 0`),
  check("dropship_listing_rule_conversion_system_clean_chk",
    sql`${table.actorType} <> 'system' OR (${table.clean} AND ${table.changedSizeCount} = 0)`),
  check("dropship_listing_rule_conversion_notice_chk", sql`(${table.noticeSeenAt} IS NULL) = (${table.noticeSeenBy} IS NULL)
    AND (${table.noticeSeenBy} IS NULL OR btrim(${table.noticeSeenBy}) <> '')
    AND (${table.actorType} = 'system' OR ${table.noticeSeenAt} IS NULL)`),
  index("dropship_listing_rule_conversion_store_idx").on(table.storeConnectionId, table.id),
]);

export const dropshipStoreSetupChecks = dropshipSchema.table(
  "dropship_store_setup_checks",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    vendorId: integer("vendor_id")
      .notNull()
      .references(() => dropshipVendors.id, { onDelete: "cascade" }),
    storeConnectionId: integer("store_connection_id").references(
      () => dropshipStoreConnections.id,
      { onDelete: "cascade" },
    ),
    checkKey: varchar("check_key", { length: 100 }).notNull(),
    status: varchar("status", { length: 30 }).notNull().default("pending"),
    severity: varchar("severity", { length: 20 }).notNull().default("blocker"),
    message: text("message"),
    details: jsonb("details"),
    lastCheckedAt: timestamp("last_checked_at", { withTimezone: true }),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("dropship_setup_check_store_key_idx")
      .on(table.storeConnectionId, table.checkKey)
      .where(sql`${table.storeConnectionId} IS NOT NULL`),
    uniqueIndex("dropship_setup_check_vendor_key_idx")
      .on(table.vendorId, table.checkKey)
      .where(sql`${table.storeConnectionId} IS NULL`),
    index("dropship_setup_check_status_idx").on(table.status),
  ],
);

export const dropshipSetupBlockers = dropshipSchema.table(
  "dropship_setup_blockers",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    vendorId: integer("vendor_id")
      .notNull()
      .references(() => dropshipVendors.id, { onDelete: "cascade" }),
    storeConnectionId: integer("store_connection_id").references(
      () => dropshipStoreConnections.id,
      { onDelete: "cascade" },
    ),
    entityType: varchar("entity_type", { length: 80 }).notNull(),
    entityId: varchar("entity_id", { length: 255 }),
    blockerKey: varchar("blocker_key", { length: 120 }).notNull(),
    severity: varchar("severity", { length: 20 }).notNull().default("blocker"),
    status: varchar("status", { length: 30 }).notNull().default("open"),
    message: text("message").notNull(),
    details: jsonb("details"),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("dropship_setup_blocker_entity_key_idx")
      .on(table.vendorId, table.entityType, table.entityId, table.blockerKey)
      .where(sql`${table.status} <> 'resolved'`),
    index("dropship_setup_blocker_status_idx").on(table.status),
    check(
      "dropship_setup_blocker_status_chk",
      sql`${table.status} IN ('open','acknowledged','resolved')`,
    ),
  ],
);

export const dropshipCatalogRuleSetRevisions = dropshipSchema.table(
  "dropship_catalog_rule_set_revisions",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    idempotencyKey: varchar("idempotency_key", { length: 200 }).notNull(),
    requestHash: varchar("request_hash", { length: 128 }).notNull(),
    actorType: varchar("actor_type", { length: 40 }).notNull(),
    actorId: varchar("actor_id", { length: 255 }),
    ruleCount: integer("rule_count").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("dropship_catalog_rule_rev_idem_idx").on(table.idempotencyKey),
    index("dropship_catalog_rule_rev_created_idx").on(table.createdAt),
    check(
      "dropship_catalog_rule_rev_actor_chk",
      sql`${table.actorType} IN ('admin','system')`,
    ),
    check("dropship_catalog_rule_rev_count_chk", sql`${table.ruleCount} >= 0`),
  ],
);

export const dropshipCatalogRules = dropshipSchema.table(
  "dropship_catalog_rules",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    revisionId: integer("revision_id").references(
      () => dropshipCatalogRuleSetRevisions.id,
      { onDelete: "set null" },
    ),
    scopeType: varchar("scope_type", { length: 30 }).notNull(),
    action: varchar("action", { length: 20 }).notNull().default("include"),
    productLineId: integer("product_line_id").references(() => productLines.id),
    productId: integer("product_id").references(() => products.id),
    productVariantId: integer("product_variant_id").references(
      () => productVariants.id,
    ),
    category: varchar("category", { length: 200 }),
    priority: integer("priority").notNull().default(0),
    isActive: boolean("is_active").notNull().default(true),
    startsAt: timestamp("starts_at", { withTimezone: true }),
    endsAt: timestamp("ends_at", { withTimezone: true }),
    notes: text("notes"),
    metadata: jsonb("metadata"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("dropship_catalog_rules_revision_idx").on(table.revisionId),
    index("dropship_catalog_rules_scope_idx").on(
      table.scopeType,
      table.isActive,
    ),
    check(
      "dropship_catalog_rules_scope_chk",
      sql`${table.scopeType} IN ('catalog','product_line','category','product','variant')`,
    ),
    check(
      "dropship_catalog_rules_action_chk",
      sql`${table.action} IN ('include','exclude')`,
    ),
    check(
      "dropship_catalog_rules_target_chk",
      sql`
    (
      ${table.scopeType} = 'catalog'
      AND ${table.productLineId} IS NULL
      AND ${table.productId} IS NULL
      AND ${table.productVariantId} IS NULL
      AND ${table.category} IS NULL
    )
    OR (
      ${table.scopeType} = 'product_line'
      AND ${table.productLineId} IS NOT NULL
      AND ${table.productId} IS NULL
      AND ${table.productVariantId} IS NULL
      AND ${table.category} IS NULL
    )
    OR (
      ${table.scopeType} = 'category'
      AND ${table.category} IS NOT NULL
      AND ${table.productLineId} IS NULL
      AND ${table.productId} IS NULL
      AND ${table.productVariantId} IS NULL
    )
    OR (
      ${table.scopeType} = 'product'
      AND ${table.productId} IS NOT NULL
      AND ${table.productLineId} IS NULL
      AND ${table.productVariantId} IS NULL
      AND ${table.category} IS NULL
    )
    OR (
      ${table.scopeType} = 'variant'
      AND ${table.productVariantId} IS NOT NULL
      AND ${table.productLineId} IS NULL
      AND ${table.productId} IS NULL
      AND ${table.category} IS NULL
    )
  `,
    ),
  ],
);

export const dropshipVendorSelectionRuleSetRevisions = dropshipSchema.table(
  "dropship_vendor_selection_rule_set_revisions",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    vendorId: integer("vendor_id")
      .notNull()
      .references(() => dropshipVendors.id, { onDelete: "cascade" }),
    idempotencyKey: varchar("idempotency_key", { length: 200 }).notNull(),
    requestHash: varchar("request_hash", { length: 128 }).notNull(),
    actorType: varchar("actor_type", { length: 40 }).notNull(),
    actorId: varchar("actor_id", { length: 255 }),
    ruleCount: integer("rule_count").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    // One-time picks (migration *_dropship_vendor_selected_variants.sql): what the revision records,
    // how many sizes the vendor had picked after it, and the stored answer of a picks change.
    requestKind: varchar("request_kind", { length: 30 }).notNull().default("rules_replace"),
    pickCount: integer("pick_count"),
    result: jsonb("result"),
  },
  (table) => [
    uniqueIndex("dropship_selection_rule_rev_vendor_idem_idx").on(
      table.vendorId,
      table.idempotencyKey,
    ),
    index("dropship_selection_rule_rev_vendor_created_idx").on(
      table.vendorId,
      table.createdAt,
    ),
    check(
      "dropship_selection_rule_rev_actor_chk",
      sql`${table.actorType} IN ('vendor','admin','system')`,
    ),
    check(
      "dropship_selection_rule_rev_count_chk",
      sql`${table.ruleCount} >= 0`,
    ),
    check(
      "dropship_selection_rule_rev_kind_chk",
      sql`${table.requestKind} IN ('rules_replace', 'picks_change', 'picks_backfill', 'picks_conversion_followup')`,
    ),
    check(
      "dropship_selection_rule_rev_pick_count_chk",
      sql`${table.pickCount} IS NULL OR ${table.pickCount} >= 0`,
    ),
  ],
);

export const dropshipVendorSelectionRules = dropshipSchema.table(
  "dropship_vendor_selection_rules",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    revisionId: integer("revision_id").references(
      () => dropshipVendorSelectionRuleSetRevisions.id,
      { onDelete: "set null" },
    ),
    vendorId: integer("vendor_id")
      .notNull()
      .references(() => dropshipVendors.id, { onDelete: "cascade" }),
    scopeType: varchar("scope_type", { length: 30 }).notNull(),
    action: varchar("action", { length: 20 }).notNull().default("include"),
    productLineId: integer("product_line_id").references(() => productLines.id),
    productId: integer("product_id").references(() => products.id),
    productVariantId: integer("product_variant_id").references(
      () => productVariants.id,
    ),
    category: varchar("category", { length: 200 }),
    autoConnectNewSkus: boolean("auto_connect_new_skus")
      .notNull()
      .default(true),
    autoListNewSkus: boolean("auto_list_new_skus").notNull().default(false),
    priority: integer("priority").notNull().default(0),
    isActive: boolean("is_active").notNull().default(true),
    metadata: jsonb("metadata"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("dropship_selection_rules_revision_idx").on(table.revisionId),
    index("dropship_selection_rules_vendor_idx").on(
      table.vendorId,
      table.isActive,
    ),
    check(
      "dropship_selection_rules_scope_chk",
      sql`${table.scopeType} IN ('catalog','product_line','category','product','variant')`,
    ),
    check(
      "dropship_selection_rules_action_chk",
      sql`${table.action} IN ('include','exclude')`,
    ),
    check(
      "dropship_selection_rules_target_chk",
      sql`
    (
      ${table.scopeType} = 'catalog'
      AND ${table.productLineId} IS NULL
      AND ${table.productId} IS NULL
      AND ${table.productVariantId} IS NULL
      AND ${table.category} IS NULL
    )
    OR (
      ${table.scopeType} = 'product_line'
      AND ${table.productLineId} IS NOT NULL
      AND ${table.productId} IS NULL
      AND ${table.productVariantId} IS NULL
      AND ${table.category} IS NULL
    )
    OR (
      ${table.scopeType} = 'category'
      AND ${table.category} IS NOT NULL
      AND ${table.productLineId} IS NULL
      AND ${table.productId} IS NULL
      AND ${table.productVariantId} IS NULL
    )
    OR (
      ${table.scopeType} = 'product'
      AND ${table.productId} IS NOT NULL
      AND ${table.productLineId} IS NULL
      AND ${table.productVariantId} IS NULL
      AND ${table.category} IS NULL
    )
    OR (
      ${table.scopeType} = 'variant'
      AND ${table.productVariantId} IS NOT NULL
      AND ${table.productLineId} IS NULL
      AND ${table.productId} IS NULL
      AND ${table.category} IS NULL
    )
  `,
    ),
  ],
);

export const dropshipVendorVariantOverrides = dropshipSchema.table(
  "dropship_vendor_variant_overrides",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    vendorId: integer("vendor_id")
      .notNull()
      .references(() => dropshipVendors.id, { onDelete: "cascade" }),
    productVariantId: integer("product_variant_id")
      .notNull()
      .references(() => productVariants.id, { onDelete: "cascade" }),
    enabledOverride: boolean("enabled_override"),
    marketplaceQuantityCap: integer("marketplace_quantity_cap"),
    notes: text("notes"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("dropship_variant_override_vendor_variant_idx").on(
      table.vendorId,
      table.productVariantId,
    ),
    check(
      "dropship_variant_override_cap_chk",
      sql`${table.marketplaceQuantityCap} IS NULL OR ${table.marketplaceQuantityCap} >= 0`,
    ),
  ],
);

/**
 * A vendor's one-time picks (step 1 plan S2-5, PR B; migration *_dropship_vendor_selected_variants.sql): one
 * row per Card Shellz size the vendor chose. Readers keep the sellable and exposure filters; a pick of a size
 * that is not offered now selects nothing. A deleted size takes its picks with it.
 */
export const dropshipVendorSelectedVariants = dropshipSchema.table("dropship_vendor_selected_variants", {
  vendorId: integer("vendor_id").notNull(),
  productVariantId: integer("product_variant_id").notNull(),
  revisionId: integer("revision_id").notNull(),
  source: varchar("source", { length: 30 }).notNull(),
  selectedAt: timestamp("selected_at", { withTimezone: true }).notNull(),
}, (table) => [
  primaryKey({ columns: [table.vendorId, table.productVariantId] }),
  index("dropship_vendor_selected_variants_variant_idx").on(table.productVariantId),
  foreignKey({ name: "dropship_vendor_selected_variants_vendor_fk", columns: [table.vendorId],
    foreignColumns: [dropshipVendors.id] }).onDelete("cascade"),
  foreignKey({ name: "dropship_vendor_selected_variants_variant_fk", columns: [table.productVariantId],
    foreignColumns: [productVariants.id] }).onDelete("cascade"),
  foreignKey({ name: "dropship_vendor_selected_variants_revision_fk", columns: [table.revisionId],
    foreignColumns: [dropshipVendorSelectionRuleSetRevisions.id] }),
  check("dropship_vendor_selected_variants_source_chk",
    sql`${table.source} IN ('vendor', 'legacy_variant_rule', 'legacy_broad_rule', 'conversion_repair')`),
]);

/** One record per vendor whose saved rules were converted at the PR B release: its follow-up and its notice. */
export const dropshipSelectionConversions = dropshipSchema.table("dropship_selection_conversions", {
  vendorId: integer("vendor_id").primaryKey(),
  backfillRevisionId: integer("backfill_revision_id").notNull(),
  broadRuleIds: integer("broad_rule_ids").array().notNull(),
  convertedAt: timestamp("converted_at", { withTimezone: true }).notNull(),
  followupState: varchar("followup_state", { length: 20 }).notNull(),
  followupAt: timestamp("followup_at", { withTimezone: true }),
  followupFailures: integer("followup_failures").notNull().default(0),
  noticeState: varchar("notice_state", { length: 20 }).notNull(),
  noticeAt: timestamp("notice_at", { withTimezone: true }),
  lastErrorCode: varchar("last_error_code", { length: 80 }),
}, (table) => [
  foreignKey({ name: "dropship_selection_conversions_vendor_fk", columns: [table.vendorId],
    foreignColumns: [dropshipVendors.id] }).onDelete("cascade"),
  foreignKey({ name: "dropship_selection_conversions_revision_fk", columns: [table.backfillRevisionId],
    foreignColumns: [dropshipVendorSelectionRuleSetRevisions.id] }),
  index("dropship_selection_conversions_open_idx").on(table.vendorId)
    .where(sql`followup_state = 'pending' OR notice_state = 'pending'`),
  check("dropship_selection_conversions_followup_state_chk",
    sql`${table.followupState} IN ('pending', 'done', 'requires_review')`),
  check("dropship_selection_conversions_followup_failures_chk", sql`${table.followupFailures} >= 0`),
  check("dropship_selection_conversions_notice_state_chk",
    sql`${table.noticeState} IN ('not_needed', 'pending', 'sent', 'requires_review')`),
  check("dropship_selection_conversions_followup_done_chk",
    sql`(${table.followupState} = 'done') = (${table.followupAt} IS NOT NULL)`),
  check("dropship_selection_conversions_notice_sent_chk",
    sql`(${table.noticeState} = 'sent') = (${table.noticeAt} IS NOT NULL)`),
  check("dropship_selection_conversions_review_code_chk",
    sql`(${table.followupState} = 'requires_review' OR ${table.noticeState} = 'requires_review') = (${table.lastErrorCode} IS NOT NULL)`),
]);

/**
 * Every Card Shellz size's matcher inputs as the PR B release's conversion read them (its product, the products' text
 * category and the product's lines), written by the conversion's own statement. The conversion follow-up repairs a
 * size only while its inputs are still these (B3 review FUP-1). Release history: no foreign key, never written again.
 */
export const dropshipSelectionConversionSizes = dropshipSchema.table("dropship_selection_conversion_sizes", {
  productVariantId: integer("product_variant_id").primaryKey(),
  productId: integer("product_id").notNull(),
  category: text("category"),
  productLineIds: integer("product_line_ids").array().notNull(),
});

/**
 * When a Card Shellz size was first seen in a category (the new-items notice, PR B stage 5). Derived history:
 * no foreign key, and a trigger refuses every update and delete.
 */
export const dropshipCatalogArrivals = dropshipSchema.table("dropship_catalog_arrivals", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  productVariantId: integer("product_variant_id").notNull(),
  productId: integer("product_id").notNull(),
  categoryId: integer("category_id").notNull(),
  firstSeenAt: timestamp("first_seen_at", { withTimezone: true }).notNull(),
  baseline: boolean("baseline").notNull(),
}, (table) => [
  unique("dropship_catalog_arrivals_variant_category_key").on(table.productVariantId, table.categoryId),
  index("dropship_catalog_arrivals_category_idx").on(table.categoryId, table.id),
]);

/** How far a vendor has seen, and been emailed about, one category's arrivals. */
export const dropshipVendorCategoryNoticeMarks = dropshipSchema.table("dropship_vendor_category_notice_marks", {
  vendorId: integer("vendor_id").notNull(),
  categoryId: integer("category_id").notNull(),
  seenThroughArrivalId: bigint("seen_through_arrival_id", { mode: "number" }).notNull(),
  notifiedThroughArrivalId: bigint("notified_through_arrival_id", { mode: "number" }).notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
}, (table) => [
  primaryKey({ columns: [table.vendorId, table.categoryId] }),
  foreignKey({ name: "dropship_vendor_category_notice_marks_vendor_fk", columns: [table.vendorId],
    foreignColumns: [dropshipVendors.id] }),
  check("dropship_vendor_category_notice_marks_seen_chk", sql`${table.seenThroughArrivalId} >= 0`),
  check("dropship_vendor_category_notice_marks_notified_chk", sql`${table.notifiedThroughArrivalId} >= 0`),
]);

export const dropshipPricingPolicies = dropshipSchema.table(
  "dropship_pricing_policies",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    scopeType: varchar("scope_type", { length: 30 })
      .notNull()
      .default("catalog"),
    productLineId: integer("product_line_id").references(() => productLines.id),
    productId: integer("product_id").references(() => products.id),
    productVariantId: integer("product_variant_id").references(
      () => productVariants.id,
    ),
    category: varchar("category", { length: 200 }),
    mode: varchar("mode", { length: 40 }).notNull().default("warn_only"),
    floorPriceCents: bigint("floor_price_cents", { mode: "number" }),
    ceilingPriceCents: bigint("ceiling_price_cents", { mode: "number" }),
    warningMarginBps: integer("warning_margin_bps"),
    isActive: boolean("is_active").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("dropship_pricing_policies_scope_idx").on(
      table.scopeType,
      table.isActive,
    ),
    check(
      "dropship_pricing_policies_scope_chk",
      sql`${table.scopeType} IN ('catalog','product_line','category','product','variant')`,
    ),
    check(
      "dropship_pricing_policies_mode_chk",
      sql`${table.mode} IN ('off','warn_only','block_listing_push','block_order_acceptance')`,
    ),
    check(
      "dropship_pricing_policies_floor_chk",
      sql`${table.floorPriceCents} IS NULL OR ${table.floorPriceCents} >= 0`,
    ),
    check(
      "dropship_pricing_policies_ceiling_chk",
      sql`${table.ceilingPriceCents} IS NULL OR ${table.ceilingPriceCents} >= 0`,
    ),
    check(
      "dropship_pricing_policies_target_chk",
      sql`
    (
      ${table.scopeType} = 'catalog'
      AND ${table.productLineId} IS NULL
      AND ${table.productId} IS NULL
      AND ${table.productVariantId} IS NULL
      AND ${table.category} IS NULL
    )
    OR (
      ${table.scopeType} = 'product_line'
      AND ${table.productLineId} IS NOT NULL
      AND ${table.productId} IS NULL
      AND ${table.productVariantId} IS NULL
      AND ${table.category} IS NULL
    )
    OR (
      ${table.scopeType} = 'category'
      AND ${table.category} IS NOT NULL
      AND ${table.productLineId} IS NULL
      AND ${table.productId} IS NULL
      AND ${table.productVariantId} IS NULL
    )
    OR (
      ${table.scopeType} = 'product'
      AND ${table.productId} IS NOT NULL
      AND ${table.productLineId} IS NULL
      AND ${table.productVariantId} IS NULL
      AND ${table.category} IS NULL
    )
    OR (
      ${table.scopeType} = 'variant'
      AND ${table.productVariantId} IS NOT NULL
      AND ${table.productLineId} IS NULL
      AND ${table.productId} IS NULL
      AND ${table.category} IS NULL
    )
  `,
    ),
  ],
);

export const dropshipVendorListings = dropshipSchema.table(
  "dropship_vendor_listings",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    vendorId: integer("vendor_id")
      .notNull()
      .references(() => dropshipVendors.id, { onDelete: "cascade" }),
    storeConnectionId: integer("store_connection_id")
      .notNull()
      .references(() => dropshipStoreConnections.id, { onDelete: "cascade" }),
    productVariantId: integer("product_variant_id")
      .notNull()
      .references(() => productVariants.id),
    platform: varchar("platform", { length: 30 }).notNull(),
    externalListingId: varchar("external_listing_id", { length: 255 }),
    externalOfferId: varchar("external_offer_id", { length: 255 }),
    status: varchar("status", { length: 40 }).notNull().default("not_listed"),
    vendorRetailPriceCents: bigint("vendor_retail_price_cents", {
      mode: "number",
    }),
    observedMarketplacePriceCents: bigint("observed_marketplace_price_cents", {
      mode: "number",
    }),
    pushedQuantity: integer("pushed_quantity").notNull().default(0),
    quantityCap: integer("quantity_cap"),
    lastPreviewHash: varchar("last_preview_hash", { length: 128 }),
    driftDetectedAt: timestamp("drift_detected_at", { withTimezone: true }),
    lastPushedAt: timestamp("last_pushed_at", { withTimezone: true }),
    lastMarketplaceSyncAt: timestamp("last_marketplace_sync_at", {
      withTimezone: true,
    }),
    // eBay sync-back (migration *_dropship_ebay_sync_back.sql). NULL = due now.
    marketplaceSyncAttemptedAt: timestamp("marketplace_sync_attempted_at", { withTimezone: true }),
    marketplaceIssueCodes: text("marketplace_issue_codes").array().notNull().default(sql`'{}'::text[]`),
    marketplaceEndedAt: timestamp("marketplace_ended_at", { withTimezone: true }),
    observedFulfillmentPolicyId: varchar("observed_fulfillment_policy_id", { length: 100 }),
    /** The number the vendor set on eBay, kept as this listing's limit; publishes send min(ATP, this). Null: none. */
    vendorQuantityLimit: integer("vendor_quantity_limit"),
    marketplaceQuantityBaseline: integer("marketplace_quantity_baseline"),
    marketplaceQuantityBaselineAt: timestamp("marketplace_quantity_baseline_at", { withTimezone: true }),
    observedMarketplaceQuantity: integer("observed_marketplace_quantity"),
    observedMarketplaceQuantityAt: timestamp("observed_marketplace_quantity_at", { withTimezone: true }),
    pausedReason: text("paused_reason"),
    metadata: jsonb("metadata"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("dropship_listing_store_variant_idx").on(
      table.storeConnectionId,
      table.productVariantId,
    ),
    index("dropship_listing_vendor_status_idx").on(
      table.vendorId,
      table.status,
    ),
    index("dropship_listing_marketplace_sync_due_idx")
      .on(table.storeConnectionId, table.marketplaceSyncAttemptedAt.asc().nullsFirst(), table.id)
      .where(sql`platform = 'ebay' AND external_offer_id IS NOT NULL`),
    index("dropship_listing_marketplace_issues_idx")
      .using("gin", table.marketplaceIssueCodes)
      .where(sql`marketplace_issue_codes <> '{}'`),
    check(
      "dropship_listing_marketplace_issue_codes_chk",
      sql`${table.marketplaceIssueCodes} <@ ARRAY['sku_changed','offer_missing','variation_listing_unsupported','observation_unreadable','ended_out_of_stock','relisted_after_end','price_outside_card_shellz_limit','quantity_restore_blocked','sync_requires_review']::text[]`,
    ),
    check(
      "dropship_listing_observed_policy_chk",
      sql`${table.observedFulfillmentPolicyId} IS NULL OR btrim(${table.observedFulfillmentPolicyId}) <> ''`,
    ),
    check(
      "dropship_listing_vendor_quantity_limit_chk",
      sql`${table.vendorQuantityLimit} IS NULL OR ${table.vendorQuantityLimit} >= 0`,
    ),
    check(
      "dropship_listing_qty_baseline_chk",
      sql`${table.marketplaceQuantityBaseline} IS NULL OR ${table.marketplaceQuantityBaseline} >= 0`,
    ),
    check(
      "dropship_listing_qty_baseline_pair_chk",
      sql`(${table.marketplaceQuantityBaseline} IS NULL) = (${table.marketplaceQuantityBaselineAt} IS NULL)`,
    ),
    check(
      "dropship_listing_qty_observed_chk",
      sql`${table.observedMarketplaceQuantity} IS NULL OR ${table.observedMarketplaceQuantity} >= 0`,
    ),
    check(
      "dropship_listing_qty_observed_pair_chk",
      sql`(${table.observedMarketplaceQuantity} IS NULL) = (${table.observedMarketplaceQuantityAt} IS NULL)`,
    ),
    check(
      "dropship_listing_platform_chk",
      sql`${table.platform} IN ('ebay','shopify','tiktok','instagram','bigcommerce')`,
    ),
    check(
      "dropship_listing_status_chk",
      sql`${table.status} IN ('not_listed','preview_ready','queued','pushing','active','paused','ended','failed','blocked','drift_detected')`,
    ),
    check(
      "dropship_listing_price_chk",
      sql`${table.vendorRetailPriceCents} IS NULL OR ${table.vendorRetailPriceCents} >= 0`,
    ),
    check(
      "dropship_listing_qty_chk",
      sql`${table.pushedQuantity} >= 0 AND (${table.quantityCap} IS NULL OR ${table.quantityCap} >= 0)`,
    ),
  ],
);

export const dropshipListingPushJobs = dropshipSchema.table(
  "dropship_listing_push_jobs",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    vendorId: integer("vendor_id")
      .notNull()
      .references(() => dropshipVendors.id, { onDelete: "cascade" }),
    storeConnectionId: integer("store_connection_id")
      .notNull()
      .references(() => dropshipStoreConnections.id, { onDelete: "cascade" }),
    jobType: varchar("job_type", { length: 40 }).notNull().default("push"),
    status: varchar("status", { length: 30 }).notNull().default("queued"),
    requestedScope: jsonb("requested_scope"),
    requestedBy: varchar("requested_by", { length: 255 }),
    idempotencyKey: varchar("idempotency_key", { length: 200 }),
    requestHash: varchar("request_hash", { length: 128 }),
    errorMessage: text("error_message"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    /** The publish run whose chunk this job carries out (dropship_listing_push_runs migration); null for every other job. */
    runId: bigint("run_id", { mode: "number" }).references(() => dropshipListingPushRuns.id),
    runChunkIndex: integer("run_chunk_index"),
    /** The sweep does not claim a queued job before this time: a job paused while eBay was busy waits here. */
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }),
    consecutivePauseCount: integer("consecutive_pause_count").notNull().default(0),
  },
  (table) => [
    uniqueIndex("dropship_listing_job_run_chunk_idx")
      .on(table.runId, table.runChunkIndex)
      .where(sql`run_id IS NOT NULL`),
    check("dropship_listing_job_run_chunk_chk", sql`${table.runChunkIndex} IS NULL OR ${table.runChunkIndex} >= 0`),
    check("dropship_listing_job_pause_count_chk", sql`${table.consecutivePauseCount} >= 0`),
    check("dropship_listing_job_run_pair_chk", sql`(${table.runId} IS NULL) = (${table.runChunkIndex} IS NULL)`),
    uniqueIndex("dropship_listing_job_idem_idx")
      .on(table.vendorId, table.idempotencyKey)
      .where(sql`idempotency_key IS NOT NULL`),
    index("dropship_listing_job_status_idx").on(table.status),
    index("dropship_listing_job_vendor_status_idx").on(
      table.vendorId,
      table.status,
      table.updatedAt,
    ),
    check(
      "dropship_listing_job_status_chk",
      sql`${table.status} IN ('queued','processing','completed','failed','cancelled')`,
    ),
  ],
);

export const dropshipListingPushJobItems = dropshipSchema.table(
  "dropship_listing_push_job_items",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    jobId: integer("job_id")
      .notNull()
      .references(() => dropshipListingPushJobs.id, { onDelete: "cascade" }),
    listingId: integer("listing_id").references(
      () => dropshipVendorListings.id,
      { onDelete: "set null" },
    ),
    productVariantId: integer("product_variant_id")
      .notNull()
      .references(() => productVariants.id),
    action: varchar("action", { length: 40 }).notNull().default("push"),
    status: varchar("status", { length: 30 }).notNull().default("queued"),
    previewHash: varchar("preview_hash", { length: 128 }),
    externalListingId: varchar("external_listing_id", { length: 255 }),
    errorCode: varchar("error_code", { length: 100 }),
    errorMessage: text("error_message"),
    result: jsonb("result"),
    idempotencyKey: varchar("idempotency_key", { length: 200 }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("dropship_listing_job_item_job_variant_idx").on(
      table.jobId,
      table.productVariantId,
    ),
    uniqueIndex("dropship_listing_job_item_idem_idx")
      .on(table.idempotencyKey)
      .where(sql`idempotency_key IS NOT NULL`),
    index("dropship_listing_job_item_status_idx").on(table.status),
    check(
      "dropship_listing_job_item_status_chk",
      sql`${table.status} IN ('queued','processing','completed','failed','blocked','cancelled')`,
    ),
  ],
);

/**
 * One vendor press of "Publish" in Catalog step 3 (step 1 plan S2-5, PR A):
 * the server's snapshot of the selection on one store, sent 500 sizes at a
 * time by the push sweep. The writers are raw SQL
 * (dropship-listing-push-run.repository.ts); declared so a schema push keeps
 * the table.
 */
export const dropshipListingPushRuns = dropshipSchema.table("dropship_listing_push_runs", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  vendorId: integer("vendor_id").notNull().references(() => dropshipVendors.id),
  storeConnectionId: integer("store_connection_id").notNull(),
  scope: varchar("scope", { length: 20 }).notNull(),
  status: varchar("status", { length: 20 }).notNull(),
  stopReason: varchar("stop_reason", { length: 30 }),
  selectionRevisionId: integer("selection_revision_id").references(() => dropshipVendorSelectionRuleSetRevisions.id),
  idempotencyKey: varchar("idempotency_key", { length: 200 }).notNull(),
  requestHash: varchar("request_hash", { length: 64 }).notNull(),
  targetCount: integer("target_count").notNull(),
  chunkSize: integer("chunk_size").notNull(),
  chunkCount: integer("chunk_count").notNull(),
  nextChunkIndex: integer("next_chunk_index").notNull().default(0),
  chunkAttempts: integer("chunk_attempts").notNull().default(0),
  actorType: varchar("actor_type", { length: 20 }).notNull(),
  actorId: varchar("actor_id", { length: 255 }),
  cancelRequestedAt: timestamp("cancel_requested_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  completedAt: timestamp("completed_at", { withTimezone: true }),
  notifiedAt: timestamp("notified_at", { withTimezone: true }),
}, (table) => [
  unique("dropship_push_run_vendor_key").on(table.vendorId, table.idempotencyKey),
  foreignKey({ name: "dropship_push_run_store_owner_fk", columns: [table.storeConnectionId, table.vendorId],
    foreignColumns: [dropshipStoreConnections.id, dropshipStoreConnections.vendorId] }),
  uniqueIndex("dropship_push_run_one_active_idx").on(table.storeConnectionId).where(sql`status = 'processing'`),
  index("dropship_push_run_vendor_store_idx").on(table.vendorId, table.storeConnectionId, table.id.desc()),
  index("dropship_push_run_notice_pending_idx").on(table.completedAt)
    .where(sql`notified_at IS NULL AND status <> 'processing'`),
  check("dropship_push_run_scope_chk", sql`${table.scope} IN ('not_live', 'all')`),
  check("dropship_push_run_status_chk", sql`${table.status} IN ('processing', 'completed', 'partial', 'failed', 'cancelled')`),
  check("dropship_push_run_stop_reason_chk",
    sql`${table.stopReason} IS NULL OR ${table.stopReason} IN ('vendor_stop', 'provider_unavailable')`),
  check("dropship_push_run_key_chk", sql`btrim(${table.idempotencyKey}) <> ''`),
  check("dropship_push_run_hash_chk", sql`${table.requestHash} ~ '^[a-f0-9]{64}$'`),
  check("dropship_push_run_target_count_chk", sql`${table.targetCount} BETWEEN 1 AND 10000`),
  check("dropship_push_run_chunk_size_chk", sql`${table.chunkSize} BETWEEN 1 AND 500`),
  check("dropship_push_run_chunk_count_chk", sql`${table.chunkCount} >= 1`),
  check("dropship_push_run_next_chunk_chk", sql`${table.nextChunkIndex} >= 0`),
  check("dropship_push_run_chunk_attempts_chk", sql`${table.chunkAttempts} >= 0`),
  check("dropship_push_run_actor_type_chk", sql`${table.actorType} IN ('vendor', 'admin', 'system')`),
  check("dropship_push_run_chunk_math_chk", sql`${table.chunkCount} = (${table.targetCount} + ${table.chunkSize} - 1) / ${table.chunkSize}
    AND ${table.nextChunkIndex} <= ${table.chunkCount}`),
  check("dropship_push_run_finished_chk",
    sql`(${table.status} IN ('completed', 'partial', 'failed', 'cancelled')) = (${table.completedAt} IS NOT NULL)`),
  check("dropship_push_run_cancel_chk", sql`(${table.status} <> 'cancelled' OR ${table.cancelRequestedAt} IS NOT NULL)
    AND (${table.cancelRequestedAt} IS NULL OR ${table.stopReason} IS NOT NULL)`),
  check("dropship_push_run_notified_chk", sql`${table.notifiedAt} IS NULL OR ${table.completedAt} IS NOT NULL`),
]);

/** One size of a publish run: its chunk and what became of it (copied from its job item by the sweep). */
export const dropshipListingPushRunTargets = dropshipSchema.table("dropship_listing_push_run_targets", {
  runId: bigint("run_id", { mode: "number" }).notNull().references(() => dropshipListingPushRuns.id),
  productVariantId: integer("product_variant_id").notNull().references(() => productVariants.id, { onDelete: "cascade" }),
  chunkIndex: integer("chunk_index").notNull(),
  outcome: varchar("outcome", { length: 20 }).notNull(),
  code: varchar("code", { length: 100 }),
  retryable: boolean("retryable"),
  jobId: integer("job_id").references(() => dropshipListingPushJobs.id),
  jobItemId: integer("job_item_id").references(() => dropshipListingPushJobItems.id),
  decidedAt: timestamp("decided_at", { withTimezone: true }),
}, (table) => [
  primaryKey({ columns: [table.runId, table.productVariantId] }),
  index("dropship_push_run_target_chunk_idx").on(table.runId, table.chunkIndex, table.outcome),
  index("dropship_push_run_target_item_idx").on(table.jobItemId).where(sql`job_item_id IS NOT NULL`),
  check("dropship_push_run_target_chunk_chk", sql`${table.chunkIndex} >= 0`),
  check("dropship_push_run_target_outcome_chk", sql`${table.outcome} IN
    ('pending', 'queued', 'completed', 'failed', 'blocked', 'skipped', 'price_review', 'stale', 'cancelled')`),
  check("dropship_push_run_target_decided_chk", sql`(${table.outcome} = 'pending') = (${table.decidedAt} IS NULL)`),
  check("dropship_push_run_target_job_chk", sql`${table.jobItemId} IS NULL OR ${table.jobId} IS NOT NULL`),
]);

/** Which catalog code version each running process runs, on the database clock (step 1 plan S2-5, §4.9). */
export const dropshipProcessHeartbeats = dropshipSchema.table("dropship_process_heartbeats", {
  processKey: varchar("process_key", { length: 200 }).primaryKey(),
  catalogCodeVersion: integer("catalog_code_version").notNull(),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
  lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull(),
}, (table) => [
  index("dropship_process_heartbeats_version_idx").on(table.catalogCodeVersion, table.lastSeenAt),
  check("dropship_process_heartbeat_key_chk", sql`btrim(${table.processKey}) <> ''`),
  check("dropship_process_heartbeat_version_chk", sql`${table.catalogCodeVersion} >= 1`),
]);

/** When each catalog code version first ran: one row per version, never deleted. */
export const dropshipCatalogCodeVersions = dropshipSchema.table("dropship_catalog_code_versions", {
  catalogCodeVersion: integer("catalog_code_version").primaryKey(),
  firstSeenAt: timestamp("first_seen_at", { withTimezone: true }).notNull(),
}, (table) => [
  check("dropship_catalog_code_version_chk", sql`${table.catalogCodeVersion} >= 1`),
]);

export const dropshipListingSyncEvents = dropshipSchema.table(
  "dropship_listing_sync_events",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    listingId: integer("listing_id")
      .notNull()
      .references(() => dropshipVendorListings.id, { onDelete: "cascade" }),
    eventType: varchar("event_type", { length: 80 }).notNull(),
    source: varchar("source", { length: 40 }).notNull(),
    payload: jsonb("payload"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [index("dropship_listing_sync_listing_idx").on(table.listingId)],
);

// ---------------------------------------------------------------------------
// eBay sync-back (migration *_dropship_ebay_sync_back.sql)
// ---------------------------------------------------------------------------

/** Every order line eBay showed on a known listing, paid or not: sales are never read as a vendor lowering. */
export const dropshipListingMarketplaceSales = dropshipSchema.table("dropship_listing_marketplace_sales", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  storeConnectionId: integer("store_connection_id").notNull()
    .references(() => dropshipStoreConnections.id, { onDelete: "cascade" }),
  listingId: integer("listing_id").notNull().references(() => dropshipVendorListings.id, { onDelete: "cascade" }),
  externalOrderId: varchar("external_order_id", { length: 255 }).notNull(),
  externalLineItemId: varchar("external_line_item_id", { length: 255 }).notNull(),
  quantity: integer("quantity").notNull(),
  orderedAt: timestamp("ordered_at", { withTimezone: true }).notNull(),
  firstSeenAt: timestamp("first_seen_at", { withTimezone: true }).notNull(),
  cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
}, (table) => [
  unique("dropship_listing_sale_line_uk").on(table.storeConnectionId, table.externalOrderId, table.externalLineItemId),
  index("dropship_listing_sale_window_idx").on(table.listingId, table.orderedAt),
  check("dropship_listing_sale_order_chk", sql`btrim(${table.externalOrderId}) <> ''`),
  check("dropship_listing_sale_line_chk", sql`btrim(${table.externalLineItemId}) <> ''`),
  check("dropship_listing_sale_quantity_chk", sql`${table.quantity} > 0`),
]);

/** The eBay item numbers a listing had before a relist or republish. */
export const dropshipListingPreviousMarketplaceIds = dropshipSchema.table("dropship_listing_previous_marketplace_ids", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  listingId: integer("listing_id").notNull().references(() => dropshipVendorListings.id, { onDelete: "cascade" }),
  vendorId: integer("vendor_id").notNull(),
  storeConnectionId: integer("store_connection_id").notNull(),
  externalListingId: varchar("external_listing_id", { length: 255 }).notNull(),
  reason: varchar("reason", { length: 40 }).notNull(),
  replacedAt: timestamp("replaced_at", { withTimezone: true }).notNull(),
}, (table) => [
  foreignKey({
    name: "dropship_listing_prev_store_owner_fk",
    columns: [table.storeConnectionId, table.vendorId],
    foreignColumns: [dropshipStoreConnections.id, dropshipStoreConnections.vendorId],
  }).onDelete("cascade"),
  unique("dropship_listing_prev_id_uk").on(table.storeConnectionId, table.externalListingId),
  index("dropship_listing_prev_listing_idx").on(table.listingId),
  check("dropship_listing_prev_external_chk", sql`btrim(${table.externalListingId}) <> ''`),
  check("dropship_listing_prev_reason_chk", sql`${table.reason} IN ('relisted','republished')`),
]);

/** Order lines on an item number no listing has, whose custom label is one of the store's listing SKUs. */
export const dropshipUnmatchedMarketplaceOrders = dropshipSchema.table("dropship_unmatched_marketplace_orders", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  vendorId: integer("vendor_id").notNull(),
  storeConnectionId: integer("store_connection_id").notNull(),
  externalOrderId: varchar("external_order_id", { length: 255 }).notNull(),
  externalLineItemId: varchar("external_line_item_id", { length: 255 }).notNull(),
  externalListingId: varchar("external_listing_id", { length: 255 }).notNull(),
  sku: varchar("sku", { length: 255 }).notNull(),
  candidateListingId: integer("candidate_listing_id").references(() => dropshipVendorListings.id, { onDelete: "set null" }),
  status: varchar("status", { length: 30 }).notNull(),
  reason: varchar("reason", { length: 80 }).notNull(),
  orderedAt: timestamp("ordered_at", { withTimezone: true }),
  firstSeenAt: timestamp("first_seen_at", { withTimezone: true }).notNull(),
  lastCheckedAt: timestamp("last_checked_at", { withTimezone: true }).notNull(),
  resolvedAt: timestamp("resolved_at", { withTimezone: true }),
}, (table) => [
  foreignKey({
    name: "dropship_unmatched_store_owner_fk",
    columns: [table.storeConnectionId, table.vendorId],
    foreignColumns: [dropshipStoreConnections.id, dropshipStoreConnections.vendorId],
  }).onDelete("cascade"),
  unique("dropship_unmatched_order_line_uk").on(table.storeConnectionId, table.externalOrderId, table.externalLineItemId),
  index("dropship_unmatched_open_item_idx").on(table.storeConnectionId, table.externalListingId).where(sql`status = 'open'`),
  index("dropship_unmatched_open_age_idx").on(table.firstSeenAt).where(sql`status = 'open'`),
  index("dropship_unmatched_candidate_idx").on(table.candidateListingId),
  check("dropship_unmatched_identity_chk", sql`btrim(${table.externalOrderId}) <> '' AND btrim(${table.externalLineItemId}) <> '' AND btrim(${table.externalListingId}) <> '' AND btrim(${table.sku}) <> ''`),
  check("dropship_unmatched_status_chk", sql`${table.status} IN ('open','relinked','cancelled','fulfilled_elsewhere','expired')`),
  check("dropship_unmatched_reason_chk", sql`${table.reason} ~ '^[a-z][a-z0-9_]*$'`),
  check("dropship_unmatched_resolved_chk", sql`(${table.status} = 'open') = (${table.resolvedAt} IS NULL)`),
]);

/** The latest verdict on each shipping policy a store's live listings use, and the verdict last told. */
export const dropshipEbayFulfillmentPolicyChecks = dropshipSchema.table("dropship_ebay_fulfillment_policy_checks", {
  storeConnectionId: integer("store_connection_id").notNull()
    .references(() => dropshipStoreConnections.id, { onDelete: "cascade" }),
  fulfillmentPolicyId: varchar("fulfillment_policy_id", { length: 100 }).notNull(),
  compatible: boolean("compatible").notNull(),
  issueCodes: text("issue_codes").array().notNull().default(sql`'{}'::text[]`),
  verdictHash: varchar("verdict_hash", { length: 64 }).notNull(),
  notifiedVerdictHash: varchar("notified_verdict_hash", { length: 64 }),
  checkedAt: timestamp("checked_at", { withTimezone: true }).notNull(),
}, (table) => [
  primaryKey({ columns: [table.storeConnectionId, table.fulfillmentPolicyId] }),
  check("dropship_ebay_policy_check_policy_chk", sql`btrim(${table.fulfillmentPolicyId}) <> ''`),
  check("dropship_ebay_policy_check_verdict_chk", sql`${table.verdictHash} ~ '^[0-9a-f]{64}$'`),
  check("dropship_ebay_policy_check_notified_chk",
    sql`${table.notifiedVerdictHash} IS NULL OR ${table.notifiedVerdictHash} ~ '^[0-9a-f]{64}$'`),
]);

/** Vendor notices, written with the change that caused them; sent in batches keyed for the notification's replay. */
export const dropshipMarketplaceSyncNotices = dropshipSchema.table("dropship_marketplace_sync_notices", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  vendorId: integer("vendor_id").notNull(),
  storeConnectionId: integer("store_connection_id").notNull(),
  kind: varchar("kind", { length: 60 }).notNull(),
  subjectKey: varchar("subject_key", { length: 200 }).notNull(),
  critical: boolean("critical").notNull().default(false),
  payload: jsonb("payload").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  batchKey: varchar("batch_key", { length: 200 }),
  sentAt: timestamp("sent_at", { withTimezone: true }),
  // A batch the notification service refused for good: never sent again, reviewed by a person (CLAUDE.md §6).
  deadLetteredAt: timestamp("dead_lettered_at", { withTimezone: true }),
  failureCode: varchar("failure_code", { length: 120 }),
}, (table) => [
  foreignKey({
    name: "dropship_sync_notice_store_owner_fk",
    columns: [table.storeConnectionId, table.vendorId],
    foreignColumns: [dropshipStoreConnections.id, dropshipStoreConnections.vendorId],
  }).onDelete("cascade"),
  unique("dropship_sync_notice_subject_uk").on(table.storeConnectionId, table.kind, table.subjectKey),
  index("dropship_sync_notice_pending_idx").on(table.createdAt).where(sql`sent_at IS NULL AND dead_lettered_at IS NULL`),
  check("dropship_sync_notice_kind_chk", sql`${table.kind} ~ '^[a-z][a-z0-9_]*$'`),
  check("dropship_sync_notice_subject_chk", sql`${table.subjectKey} ~ '^[A-Za-z0-9:_-]+$'`),
  check("dropship_sync_notice_payload_chk", sql`jsonb_typeof(${table.payload}) = 'object'`),
  check("dropship_sync_notice_batch_chk", sql`${table.batchKey} IS NULL OR ${table.batchKey} ~ '^[A-Za-z0-9:_-]+$'`),
  check("dropship_sync_notice_sent_chk", sql`${table.sentAt} IS NULL OR ${table.batchKey} IS NOT NULL`),
  check("dropship_sync_notice_dead_letter_chk", sql`(${table.deadLetteredAt} IS NULL) = (${table.failureCode} IS NULL)
    AND (${table.deadLetteredAt} IS NULL OR (${table.batchKey} IS NOT NULL AND ${table.sentAt} IS NULL))
    AND (${table.failureCode} IS NULL OR ${table.failureCode} ~ '^[A-Z0-9_]{1,120}$')`),
]);

// ---------------------------------------------------------------------------
// Listing ends (PR C; migration *_dropship_listing_end_requests.sql)
// ---------------------------------------------------------------------------

/**
 * One end of one vendor eBay listing, requested when the vendor removed its size in Catalog step 1 (PLAN-C v4.1 §3).
 * The step 1 save inserts it; the end worker and the staff routes move it. The writers are raw SQL; declared so a
 * schema push keeps the table. No catalog key: a statement trigger proves the size and product against the listing,
 * another refuses any change of the identity columns, and a third re-plans the product on a state change.
 */
export const dropshipListingEndRequests = dropshipSchema.table("dropship_listing_end_requests", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  vendorId: integer("vendor_id").notNull(),
  storeConnectionId: integer("store_connection_id").notNull(),
  listingId: integer("listing_id").notNull(),
  productId: integer("product_id").notNull(),
  productVariantId: integer("product_variant_id").notNull(),
  selectionRevisionId: integer("selection_revision_id").notNull(),
  reason: varchar("reason", { length: 30 }).notNull(),
  state: varchar("state", { length: 20 }).notNull(),
  requestedIdentity: jsonb("requested_identity").notNull(),
  resolvedIdentity: jsonb("resolved_identity"),
  code: varchar("code", { length: 100 }),
  message: text("message"),
  context: jsonb("context").notNull().default(sql`'{}'::jsonb`),
  attemptCount: integer("attempt_count").notNull().default(0),
  deferralCount: integer("deferral_count").notNull().default(0),
  nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }),
  withdrawCallCount: integer("withdraw_call_count").notNull().default(0),
  withdrawRequestedAt: timestamp("withdraw_requested_at", { withTimezone: true }),
  withdrawReturnedAt: timestamp("withdraw_returned_at", { withTimezone: true }),
  withdrawOutcome: varchar("withdraw_outcome", { length: 60 }),
  decidedAt: timestamp("decided_at", { withTimezone: true }),
  endedAt: timestamp("ended_at", { withTimezone: true }),
  staffAction: varchar("staff_action", { length: 20 }),
  staffActionKey: varchar("staff_action_key", { length: 200 }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  version: integer("version").notNull().default(1),
}, (table) => [
  foreignKey({ name: "dropship_end_vendor_fk", columns: [table.vendorId], foreignColumns: [dropshipVendors.id] })
    .onDelete("cascade"),
  foreignKey({ name: "dropship_end_listing_fk", columns: [table.listingId], foreignColumns: [dropshipVendorListings.id] })
    .onDelete("cascade"),
  foreignKey({ name: "dropship_end_revision_fk", columns: [table.selectionRevisionId],
    foreignColumns: [dropshipVendorSelectionRuleSetRevisions.id] }),
  foreignKey({
    name: "dropship_end_store_owner_fk",
    columns: [table.storeConnectionId, table.vendorId],
    foreignColumns: [dropshipStoreConnections.id, dropshipStoreConnections.vendorId],
  }).onDelete("cascade"),
  uniqueIndex("dropship_end_one_open_idx").on(table.listingId).where(sql`state IN ('pending', 'ending', 'failed')`),
  index("dropship_end_due_idx").on(table.nextAttemptAt, table.id).where(sql`next_attempt_at IS NOT NULL`),
  index("dropship_end_vendor_product_open_idx").on(table.vendorId, table.productId)
    .where(sql`state IN ('pending', 'ending', 'failed')`),
  index("dropship_end_store_decided_idx").on(table.storeConnectionId, table.decidedAt.desc())
    .where(sql`state IN ('ended', 'failed')`),
  index("dropship_end_withdraw_started_idx").on(table.storeConnectionId, table.withdrawRequestedAt)
    .where(sql`withdraw_requested_at IS NOT NULL`),
  index("dropship_end_listing_ended_idx").on(table.listingId, table.endedAt.desc()).where(sql`state = 'ended'`),
  index("dropship_end_state_idx").on(table.state, table.id),
  check("dropship_end_reason_chk", sql`${table.reason} IN ('size_removed', 'product_removed')`),
  check("dropship_end_state_chk",
    sql`${table.state} IN ('pending', 'ending', 'ended', 'failed', 'superseded', 'resolved')`),
  check("dropship_end_requested_identity_chk", sql`jsonb_typeof(${table.requestedIdentity}) = 'object'`),
  check("dropship_end_resolved_identity_chk",
    sql`${table.resolvedIdentity} IS NULL OR jsonb_typeof(${table.resolvedIdentity}) = 'object'`),
  check("dropship_end_context_chk", sql`jsonb_typeof(${table.context}) = 'object'`),
  check("dropship_end_attempt_count_chk", sql`${table.attemptCount} >= 0`),
  check("dropship_end_deferral_count_chk", sql`${table.deferralCount} >= 0`),
  check("dropship_end_withdraw_call_count_chk", sql`${table.withdrawCallCount} BETWEEN 0 AND 3`),
  check("dropship_end_staff_action_chk",
    sql`${table.staffAction} IS NULL OR ${table.staffAction} IN ('retry', 'resolve_ended', 'resolve_left')`),
  check("dropship_end_version_chk", sql`${table.version} > 0`),
  check("dropship_end_ended_at_chk", sql`(${table.state} = 'ended') = (${table.endedAt} IS NOT NULL)`),
  check("dropship_end_due_chk", sql`(${table.state} IN ('pending', 'ending')) = (${table.nextAttemptAt} IS NOT NULL)`),
  check("dropship_end_decided_chk",
    sql`(${table.state} IN ('ended', 'failed', 'superseded', 'resolved')) = (${table.decidedAt} IS NOT NULL)`),
  check("dropship_end_withdraw_chk", sql`${table.withdrawReturnedAt} IS NULL
    OR (${table.withdrawRequestedAt} IS NOT NULL AND ${table.withdrawReturnedAt} >= ${table.withdrawRequestedAt})`),
  check("dropship_end_ending_identity_chk", sql`${table.state} <> 'ending' OR ${table.resolvedIdentity} IS NOT NULL`),
  check("dropship_end_staff_key_chk", sql`(${table.staffAction} IS NULL) = (${table.staffActionKey} IS NULL)`),
]);

// Keep these declarations aligned with dropship_store_withdrawal.sql. Its two
// push guards are SQL triggers and must be installed by the migration.
export const dropshipStoreWithdrawals = dropshipSchema.table("dropship_store_withdrawals", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  vendorId: integer("vendor_id").notNull(),
  storeConnectionId: integer("store_connection_id").notNull(),
  platform: text("platform", { enum: ["ebay", "shopify"] }).notNull(),
  accountId: text("account_id").notNull(),
  environment: text("environment").notNull(),
  shopDomain: text("shop_domain"),
  scope: text("scope", { enum: ["disconnect", "selection"] }).notNull(),
  requestKey: varchar("request_key", { length: 240 }).notNull(),
  actorType: text("actor_type", { enum: ["vendor", "admin", "system", "user", "service"] }).notNull(),
  actorId: text("actor_id").notNull(),
  reason: varchar("reason", { length: 500 }).notNull(),
  graceMs: bigint("grace_ms", { mode: "bigint" }).notNull(),
  state: text("state", { enum: ["pending", "review", "finished"] }).notNull(),
  checkAttempts: integer("check_attempts").notNull().default(0),
  version: integer("version").notNull().default(0),
  nextAt: timestamp("next_at", { withTimezone: true }).notNull(),
  lastCode: varchar("last_code", { length: 100 }),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
  notifiedAt: timestamp("notified_at", { withTimezone: true }),
  completionNotifiedAt: timestamp("completion_notified_at", { withTimezone: true }),
}, (table) => [
  foreignKey({ name: "dropship_store_withdrawals_vendor_id_fkey",
    columns: [table.vendorId], foreignColumns: [dropshipVendors.id] }),
  foreignKey({ name: "dropship_withdrawal_store_owner_fk",
    columns: [table.storeConnectionId, table.vendorId],
    foreignColumns: [dropshipStoreConnections.id, dropshipStoreConnections.vendorId] }),
  // PostgreSQL truncates the generated four-column constraint name.
  unique("dropship_store_withdrawals_vendor_id_store_connection_id_sc_key")
    .on(table.vendorId, table.storeConnectionId, table.scope, table.requestKey),
  uniqueIndex("dropship_withdrawal_one_disconnect").on(table.storeConnectionId)
    .where(sql`scope = 'disconnect' AND state <> 'finished'`),
  index("dropship_withdrawal_due").on(table.nextAt, table.id).where(sql`state = 'pending'`),
  index("dropship_withdrawal_review").on(table.nextAt, table.id)
    .where(sql`state = 'review' AND notified_at IS NULL`),
  index("dropship_withdrawal_completion").on(table.nextAt, table.id)
    .where(sql`state = 'finished' AND scope = 'disconnect' AND completion_notified_at IS NULL`),
  check("dropship_store_withdrawals_platform_check", sql`${table.platform} IN ('ebay','shopify')`),
  check("dropship_store_withdrawals_scope_check", sql`${table.scope} IN ('disconnect','selection')`),
  check("dropship_store_withdrawals_actor_type_check",
    sql`${table.actorType} IN ('vendor','admin','system','user','service')`),
  check("dropship_store_withdrawals_grace_ms_check", sql`${table.graceMs} >= 0`),
  check("dropship_store_withdrawals_state_check", sql`${table.state} IN ('pending','review','finished')`),
  check("dropship_store_withdrawals_check_attempts_check", sql`${table.checkAttempts} >= 0`),
  check("dropship_store_withdrawals_version_check", sql`${table.version} >= 0`),
  check("dropship_store_withdrawals_check", sql`(${table.state} = 'finished') = (${table.finishedAt} IS NOT NULL)`),
]);

export const dropshipStoreWithdrawalItems = dropshipSchema.table("dropship_store_withdrawal_items", {
  requestId: integer("request_id").notNull(),
  listingId: integer("listing_id").notNull(),
  productVariantId: integer("product_variant_id").notNull(),
  externalListingId: text("external_listing_id"),
  externalOfferId: text("external_offer_id"),
  pushJobItemId: integer("push_job_item_id"),
  state: text("state", { enum: ["pending", "review", "confirmed", "superseded"] }).notNull(),
  attempts: integer("attempts").notNull().default(0),
  sentAt: timestamp("sent_at", { withTimezone: true }),
  verificationOnly: boolean("verification_only").notNull().default(false),
  checkedAt: timestamp("checked_at", { withTimezone: true }),
  lastCode: varchar("last_code", { length: 100 }),
}, (table) => [
  primaryKey({ name: "dropship_store_withdrawal_items_pkey", columns: [table.requestId, table.listingId] }),
  foreignKey({ name: "dropship_store_withdrawal_items_request_id_fkey",
    columns: [table.requestId], foreignColumns: [dropshipStoreWithdrawals.id] }),
  foreignKey({ name: "dropship_store_withdrawal_items_listing_id_fkey",
    columns: [table.listingId], foreignColumns: [dropshipVendorListings.id] }),
  foreignKey({ name: "dropship_store_withdrawal_items_product_variant_id_fkey",
    columns: [table.productVariantId], foreignColumns: [productVariants.id] }),
  foreignKey({ name: "dropship_store_withdrawal_items_push_job_item_id_fkey",
    columns: [table.pushJobItemId], foreignColumns: [dropshipListingPushJobItems.id] }),
  uniqueIndex("dropship_withdrawal_one_active_item").on(table.listingId).where(sql`state IN ('pending','review')`),
  index("dropship_withdrawal_listing").on(table.listingId, table.requestId),
  check("dropship_store_withdrawal_items_state_check",
    sql`${table.state} IN ('pending','review','confirmed','superseded')`),
  check("dropship_store_withdrawal_items_attempts_check", sql`${table.attempts} >= 0`),
  check("dropship_store_withdrawal_items_check",
    sql`${table.state} <> 'confirmed' OR (${table.checkedAt} IS NOT NULL AND ${table.verificationOnly})`),
]);

export const dropshipWithdrawalRechecks = dropshipSchema.table("dropship_withdrawal_rechecks", {
  requestId: integer("request_id").notNull(),
  commandKey: varchar("command_key", { length: 240 }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
}, (table) => [
  primaryKey({ name: "dropship_withdrawal_rechecks_pkey", columns: [table.requestId, table.commandKey] }),
  foreignKey({ name: "dropship_withdrawal_rechecks_request_id_fkey",
    columns: [table.requestId], foreignColumns: [dropshipStoreWithdrawals.id] }),
]);

export const dropshipWalletAccounts = dropshipSchema.table(
  "dropship_wallet_accounts",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    vendorId: integer("vendor_id")
      .notNull()
      .references(() => dropshipVendors.id, { onDelete: "restrict" }),
    availableBalanceCents: bigint("available_balance_cents", { mode: "number" })
      .notNull()
      .default(0),
    pendingBalanceCents: bigint("pending_balance_cents", { mode: "number" })
      .notNull()
      .default(0),
    // The spend-only rewards balance (migration 0702): issued by Card Shellz
    // on settled bank and USDC transfers, never paid out, never negative.
    rewardsBalanceCents: bigint("rewards_balance_cents", { mode: "number" })
      .notNull()
      .default(0),
    currency: varchar("currency", { length: 3 }).notNull().default("USD"),
    status: varchar("status", { length: 30 }).notNull().default("active"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("dropship_wallet_vendor_idx").on(table.vendorId),
    // No lower bound on the available balance: migration 191 dropped the
    // phase-0 check so return-fee remainders (and, since phase 3 of the
    // funding design, the pending-ACH advance) can take it negative. The
    // negative is the receivable the daily wallet run collects.
    check(
      "dropship_wallet_pending_chk",
      sql`${table.pendingBalanceCents} >= 0`,
    ),
    check(
      "dropship_wallet_rewards_chk",
      sql`${table.rewardsBalanceCents} >= 0`,
    ),
  ],
);

export const dropshipFundingMethods = dropshipSchema.table(
  "dropship_funding_methods",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    vendorId: integer("vendor_id")
      .notNull()
      .references(() => dropshipVendors.id, { onDelete: "cascade" }),
    rail: varchar("rail", { length: 40 }).notNull(),
    status: varchar("status", { length: 30 }).notNull().default("active"),
    providerCustomerId: varchar("provider_customer_id", { length: 255 }),
    providerPaymentMethodId: varchar("provider_payment_method_id", {
      length: 255,
    }),
    usdcWalletAddress: varchar("usdc_wallet_address", { length: 128 }),
    displayLabel: varchar("display_label", { length: 200 }),
    isDefault: boolean("is_default").notNull().default(false),
    metadata: jsonb("metadata"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("dropship_funding_default_vendor_idx")
      .on(table.vendorId)
      .where(sql`is_default = true AND status = 'active'`),
    uniqueIndex("dropship_funding_provider_method_idx")
      .on(table.vendorId, table.rail, table.providerPaymentMethodId)
      .where(sql`${table.providerPaymentMethodId} IS NOT NULL`),
    uniqueIndex("dropship_funding_usdc_wallet_idx")
      .on(table.vendorId, table.rail, table.usdcWalletAddress)
      .where(sql`${table.usdcWalletAddress} IS NOT NULL`),
    index("dropship_funding_vendor_idx").on(table.vendorId),
    index("dropship_funding_provider_customer_idx")
      .on(table.vendorId, table.providerCustomerId)
      .where(sql`${table.providerCustomerId} IS NOT NULL`),
    check(
      "dropship_funding_rail_chk",
      sql`${table.rail} IN ('stripe_ach','stripe_card','usdc_base','manual')`,
    ),
  ],
);

export const dropshipAutoReloadSettings = dropshipSchema.table(
  "dropship_auto_reload_settings",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    vendorId: integer("vendor_id")
      .notNull()
      .references(() => dropshipVendors.id, { onDelete: "cascade" }),
    fundingMethodId: integer("funding_method_id").references(
      () => dropshipFundingMethods.id,
      { onDelete: "set null" },
    ),
    enabled: boolean("enabled").notNull().default(true),
    minimumBalanceCents: bigint("minimum_balance_cents", { mode: "number" })
      .notNull()
      .default(5000),
    maxSingleReloadCents: bigint("max_single_reload_cents", { mode: "number" }),
    // What each automatic refill pulls; null pulls the minimum (migration 0690).
    topUpAmountCents: bigint("top_up_amount_cents", { mode: "number" }),
    paymentHoldTimeoutMinutes: integer("payment_hold_timeout_minutes")
      .notNull()
      .default(DROPSHIP_DEFAULT_PAYMENT_HOLD_TIMEOUT_MINUTES),
    // True: each order debit takes rewards first and cash second; false: the
    // vendor saves their rewards (migration 0702).
    // The vendor's choice for their rewards points: true applies them to
    // orders, false saves them, NULL means not chosen yet and reads as on,
    // the default (migration 0704; owner decision 2026-09-26).
    spendRewardsFirst: boolean("spend_rewards_first"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("dropship_auto_reload_vendor_idx").on(table.vendorId),
    check(
      "dropship_auto_reload_min_chk",
      sql`${table.minimumBalanceCents} >= 0`,
    ),
    check(
      "dropship_auto_reload_max_chk",
      sql`${table.maxSingleReloadCents} IS NULL OR ${table.maxSingleReloadCents} >= 0`,
    ),
    check(
      "dropship_auto_reload_timeout_chk",
      sql`${table.paymentHoldTimeoutMinutes} > 0`,
    ),
    check(
      "dropship_auto_reload_top_up_chk",
      sql`${table.topUpAmountCents} IS NULL OR ${table.topUpAmountCents} > 0`,
    ),
  ],
);

export const dropshipWalletLedger = dropshipSchema.table(
  "dropship_wallet_ledger",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    walletAccountId: integer("wallet_account_id").references(
      () => dropshipWalletAccounts.id,
      { onDelete: "restrict" },
    ),
    vendorId: integer("vendor_id")
      .notNull()
      .references(() => dropshipVendors.id, { onDelete: "restrict" }),
    type: varchar("type", { length: 40 }).notNull(),
    status: varchar("status", { length: 30 }).notNull().default("pending"),
    amountCents: bigint("amount_cents", { mode: "number" }).notNull(),
    currency: varchar("currency", { length: 3 }).notNull().default("USD"),
    availableBalanceAfterCents: bigint("available_balance_after_cents", {
      mode: "number",
    }),
    pendingBalanceAfterCents: bigint("pending_balance_after_cents", {
      mode: "number",
    }),
    // NULL on lines written before migration 0702 or by writers that never
    // move rewards.
    rewardsBalanceAfterCents: bigint("rewards_balance_after_cents", {
      mode: "number",
    }),
    referenceType: varchar("reference_type", { length: 80 }),
    referenceId: varchar("reference_id", { length: 255 }),
    idempotencyKey: varchar("idempotency_key", { length: 200 }),
    fundingMethodId: integer("funding_method_id").references(
      () => dropshipFundingMethods.id,
      { onDelete: "set null" },
    ),
    externalTransactionId: varchar("external_transaction_id", { length: 255 }),
    metadata: jsonb("metadata"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    settledAt: timestamp("settled_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("dropship_wallet_ref_idx")
      .on(table.referenceType, table.referenceId)
      .where(
        sql`${table.referenceType} IS NOT NULL AND ${table.referenceId} IS NOT NULL`,
      ),
    uniqueIndex("dropship_wallet_idem_idx")
      .on(table.idempotencyKey)
      .where(sql`idempotency_key IS NOT NULL`),
    index("dropship_wallet_ledger_vendor_idx").on(table.vendorId),
    check(
      "dropship_wallet_ledger_type_chk",
      sql`${table.type} IN ('funding','order_debit','refund_credit','return_credit','return_fee','insurance_pool_credit','manual_adjustment','advance_fee','funding_reversal','funding_reinstated','rewards_earned','rewards_spent','rewards_reversed','rewards_reinstated','rewards_expired')`,
    ),
    check(
      "dropship_wallet_ledger_status_chk",
      sql`${table.status} IN ('pending','settled','failed','voided')`,
    ),
    check("dropship_wallet_ledger_amount_chk", sql`${table.amountCents} <> 0`),
    check(
      "dropship_wallet_ledger_reference_chk",
      sql`
    (${table.referenceType} IS NULL AND ${table.referenceId} IS NULL)
    OR (${table.referenceType} IS NOT NULL AND ${table.referenceId} IS NOT NULL)
  `,
    ),
    // The after-balance check was dropped by migration 191 together with the
    // account's lower bound: an entry may record a negative available balance.
    check(
      "dropship_wallet_ledger_pending_after_chk",
      sql`${table.pendingBalanceAfterCents} IS NULL OR ${table.pendingBalanceAfterCents} >= 0`,
    ),
    check(
      "dropship_wallet_ledger_rewards_after_chk",
      sql`${table.rewardsBalanceAfterCents} IS NULL OR ${table.rewardsBalanceAfterCents} >= 0`,
    ),
    check(
      "dropship_wallet_ledger_replay_anchor_chk",
      sql`(${table.idempotencyKey} IS NOT NULL AND btrim(${table.idempotencyKey}) <> '') OR (${table.referenceType} IS NOT NULL AND btrim(${table.referenceType}) <> '' AND ${table.referenceId} IS NOT NULL AND btrim(${table.referenceId}) <> '')`,
    ),
  ],
);

export const dropshipAutoReloadAttempts = dropshipSchema.table(
  "dropship_auto_reload_attempts",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    vendorId: integer("vendor_id")
      .notNull()
      .references(() => dropshipVendors.id, { onDelete: "restrict" }),
    fundingMethodId: integer("funding_method_id")
      .notNull()
      .references(() => dropshipFundingMethods.id, { onDelete: "restrict" }),
    rail: varchar("rail", { length: 30 }).notNull(),
    reason: varchar("reason", { length: 40 }).notNull(),
    creditAmountCents: bigint("credit_amount_cents", { mode: "number" }).notNull(),
    cardFeeCents: bigint("card_fee_cents", { mode: "number" }).notNull().default(0),
    chargedAmountCents: bigint("charged_amount_cents", { mode: "number" }).notNull(),
    currency: varchar("currency", { length: 3 }).notNull().default("USD"),
    status: varchar("status", { length: 24 }).notNull(),
    stripeIdempotencyKey: varchar("stripe_idempotency_key", { length: 160 }).notNull(),
    providerPaymentIntentId: varchar("provider_payment_intent_id", { length: 120 }),
    walletLedgerId: integer("wallet_ledger_id").references(
      () => dropshipWalletLedger.id,
      { onDelete: "restrict" },
    ),
    failureCode: varchar("failure_code", { length: 120 }),
    failureMessage: text("failure_message"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("dropship_auto_reload_attempt_key_uidx").on(table.stripeIdempotencyKey),
    uniqueIndex("dropship_auto_reload_one_inflight_uidx")
      .on(table.vendorId)
      .where(sql`${table.status} = 'in_flight'`),
    index("dropship_auto_reload_attempt_vendor_created_idx").on(
      table.vendorId,
      table.createdAt,
    ),
    check(
      "dropship_auto_reload_attempt_rail_chk",
      sql`${table.rail} IN ('stripe_card', 'stripe_ach')`,
    ),
    check(
      "dropship_auto_reload_attempt_status_chk",
      sql`${table.status} IN ('in_flight', 'processing', 'succeeded', 'failed')`,
    ),
    check(
      "dropship_auto_reload_attempt_amounts_chk",
      sql`${table.creditAmountCents} > 0 AND ${table.cardFeeCents} >= 0 AND ${table.chargedAmountCents} = ${table.creditAmountCents} + ${table.cardFeeCents}`,
    ),
    check(
      "dropship_auto_reload_attempt_key_chk",
      sql`btrim(${table.stripeIdempotencyKey}) <> ''`,
    ),
  ],
);

export const dropshipStripeWebhookInbox = dropshipSchema.table(
  "dropship_stripe_webhook_inbox",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    providerEventId: varchar("provider_event_id", { length: 120 }).notNull(),
    eventType: varchar("event_type", { length: 120 }).notNull(),
    actionKind: varchar("action_kind", { length: 80 }).notNull(),
    payload: jsonb("payload").notNull(),
    status: varchar("status", { length: 24 }).notNull().default("received"),
    attempts: integer("attempts").notNull().default(0),
    lastErrorCode: varchar("last_error_code", { length: 120 }),
    lastErrorMessage: text("last_error_message"),
    receivedAt: timestamp("received_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    processedAt: timestamp("processed_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("dropship_stripe_webhook_inbox_event_uidx").on(table.providerEventId),
    index("dropship_stripe_webhook_inbox_pending_idx")
      .on(table.status, table.receivedAt)
      .where(sql`${table.status} IN ('received', 'failed', 'requires_review')`),
    check(
      "dropship_stripe_webhook_inbox_event_id_chk",
      sql`btrim(${table.providerEventId}) <> ''`,
    ),
    check(
      "dropship_stripe_webhook_inbox_status_chk",
      sql`${table.status} IN ('received', 'processing', 'processed', 'failed', 'requires_review')`,
    ),
    check(
      "dropship_stripe_webhook_inbox_attempts_chk",
      sql`${table.attempts} >= 0`,
    ),
  ],
);

/**
 * Rewards points by where they came from and when they expire (migration
 * 0705). The sum of `remainingCents` per wallet account equals the account's
 * `rewardsBalanceCents`, which stays the money authority; the lots say which
 * of those points expire when. Only earned lots carry an expiry. Mutable
 * (`remainingCents`), every change explained by a movement row below.
 */
export const dropshipWalletRewardsLotSourceEnum = [
  // One per rewards_earned ledger row.
  "earned",
  // The points an account held when lots began, opened at its first touch.
  "opening_balance",
  // Points a won dispute returned whose clawback predates lots.
  "restored",
  // Points a writer moved without lots: an anomaly a person reviews.
  "reconciled",
] as const;
export type DropshipWalletRewardsLotSource =
  (typeof dropshipWalletRewardsLotSourceEnum)[number];

export const dropshipWalletRewardsLots = dropshipSchema.table(
  "dropship_wallet_rewards_lots",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    // Financial history is never deleted: every reference restricts.
    walletAccountId: integer("wallet_account_id")
      .notNull()
      .references(() => dropshipWalletAccounts.id, { onDelete: "restrict" }),
    vendorId: integer("vendor_id")
      .notNull()
      .references(() => dropshipVendors.id, { onDelete: "restrict" }),
    source: varchar("source", { length: 30 }).notNull(),
    // The ledger row that created the lot: rewards_earned or rewards_reinstated.
    originLedgerEntryId: integer("origin_ledger_entry_id").references(
      () => dropshipWalletLedger.id,
      { onDelete: "restrict" },
    ),
    earnedCents: bigint("earned_cents", { mode: "number" }).notNull(),
    remainingCents: bigint("remaining_cents", { mode: "number" }).notNull(),
    earnedAt: timestamp("earned_at", { withTimezone: true }).notNull(),
    // NULL: never expires. Set only on earned lots, from the policy in force.
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    expiryDays: integer("expiry_days"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    uniqueIndex("dropship_wallet_rewards_lots_origin_idx")
      .on(table.originLedgerEntryId)
      .where(sql`${table.originLedgerEntryId} IS NOT NULL`),
    uniqueIndex("dropship_wallet_rewards_lots_opening_idx")
      .on(table.walletAccountId)
      .where(sql`${table.source} = 'opening_balance'`),
    index("dropship_wallet_rewards_lots_account_idx").on(table.walletAccountId),
    index("dropship_wallet_rewards_lots_due_idx")
      .on(table.expiresAt)
      .where(sql`${table.remainingCents} > 0 AND ${table.expiresAt} IS NOT NULL`),
    check(
      "dropship_wallet_rewards_lots_source_chk",
      sql`${table.source} IN ('earned','opening_balance','restored','reconciled')`,
    ),
    check(
      "dropship_wallet_rewards_lots_origin_chk",
      sql`(${table.source} IN ('earned','restored')) = (${table.originLedgerEntryId} IS NOT NULL)`,
    ),
    check(
      "dropship_wallet_rewards_lots_amount_chk",
      sql`${table.earnedCents} > 0 AND ${table.remainingCents} >= 0 AND ${table.remainingCents} <= ${table.earnedCents}`,
    ),
    check(
      "dropship_wallet_rewards_lots_expiry_chk",
      sql`(${table.expiresAt} IS NULL) = (${table.expiryDays} IS NULL) AND (${table.expiryDays} IS NULL OR ${table.expiryDays} BETWEEN 1 AND 3650) AND (${table.expiresAt} IS NULL OR (${table.source} = 'earned' AND ${table.expiresAt} > ${table.earnedAt}))`,
    ),
  ],
);

/**
 * Every movement of points in or out of a lot (migration 0705): against the
 * ledger row that caused it (a spend, a clawback, a returned clawback, an
 * expiry), or, with no ledger row, a reconciliation of the lots to the
 * balance. Append-only: a DB trigger refuses UPDATE and DELETE.
 */
export const dropshipWalletRewardsLotMovementReasonEnum = ["ledger", "reconciliation"] as const;
export type DropshipWalletRewardsLotMovementReason =
  (typeof dropshipWalletRewardsLotMovementReasonEnum)[number];

export const dropshipWalletRewardsLotMovements = dropshipSchema.table(
  "dropship_wallet_rewards_lot_movements",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    lotId: integer("lot_id")
      .notNull()
      .references(() => dropshipWalletRewardsLots.id, { onDelete: "restrict" }),
    ledgerEntryId: integer("ledger_entry_id").references(
      () => dropshipWalletLedger.id,
      { onDelete: "restrict" },
    ),
    reason: varchar("reason", { length: 30 }).notNull(),
    // Negative: points left the lot. Positive: points returned to it.
    amountCents: bigint("amount_cents", { mode: "number" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    uniqueIndex("dropship_wallet_rewards_lot_movements_ledger_idx")
      .on(table.ledgerEntryId, table.lotId)
      .where(sql`${table.ledgerEntryId} IS NOT NULL`),
    index("dropship_wallet_rewards_lot_movements_lot_idx").on(table.lotId),
    check(
      "dropship_wallet_rewards_lot_movements_reason_chk",
      sql`${table.reason} IN ('ledger','reconciliation')`,
    ),
    check(
      "dropship_wallet_rewards_lot_movements_ledger_chk",
      sql`(${table.reason} = 'ledger') = (${table.ledgerEntryId} IS NOT NULL)`,
    ),
    check("dropship_wallet_rewards_lot_movements_amount_chk", sql`${table.amountCents} <> 0`),
  ],
);

/**
 * Append-only bank balance reads through the payment provider (migration
 * 0688). The latest succeeded row for a funding method is the "balance
 * verified" fact the pending-ACH advance requires
 * (server/modules/dropship/domain/acceptance-funding.ts).
 */
export const dropshipFundingMethodBalanceVerifications = dropshipSchema.table(
  "dropship_funding_method_balance_verifications",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    vendorId: integer("vendor_id")
      .notNull()
      .references(() => dropshipVendors.id, { onDelete: "cascade" }),
    fundingMethodId: integer("funding_method_id")
      .notNull()
      .references(() => dropshipFundingMethods.id, { onDelete: "cascade" }),
    provider: varchar("provider", { length: 40 }).notNull(),
    providerAccountId: varchar("provider_account_id", { length: 255 }).notNull(),
    status: varchar("status", { length: 20 }).notNull(),
    source: varchar("source", { length: 20 }).notNull(),
    /** Provider integer minor units; negative when the holder owes the bank. */
    availableCents: bigint("available_cents", { mode: "number" }),
    currency: varchar("currency", { length: 3 }),
    balanceAsOf: timestamp("balance_as_of", { withTimezone: true }),
    providerEventId: varchar("provider_event_id", { length: 255 }),
    detail: jsonb("detail"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("dropship_funding_method_balance_verifications_method_idx")
      .on(table.fundingMethodId, table.createdAt, table.id),
    uniqueIndex("dropship_funding_method_balance_verifications_event_idx")
      .on(table.provider, table.providerEventId)
      .where(sql`${table.providerEventId} IS NOT NULL`),
    check(
      "dropship_funding_method_balance_verifications_status_chk",
      sql`${table.status} IN ('succeeded','pending','failed')`,
    ),
    check(
      "dropship_funding_method_balance_verifications_source_chk",
      sql`${table.source} IN ('link','refresh','webhook')`,
    ),
    check(
      "dropship_funding_method_balance_verifications_succeeded_chk",
      sql`${table.status} <> 'succeeded' OR (${table.availableCents} IS NOT NULL AND ${table.currency} IS NOT NULL AND ${table.balanceAsOf} IS NOT NULL)`,
    ),
  ],
);

export const dropshipBoxCatalog = dropshipSchema.table(
  "dropship_box_catalog",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    code: varchar("code", { length: 80 }).notNull(),
    name: varchar("name", { length: 200 }).notNull(),
    lengthMm: integer("length_mm").notNull(),
    widthMm: integer("width_mm").notNull(),
    heightMm: integer("height_mm").notNull(),
    tareWeightGrams: integer("tare_weight_grams").notNull().default(0),
    maxWeightGrams: integer("max_weight_grams"),
    isActive: boolean("is_active").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("dropship_box_code_idx").on(table.code),
    check(
      "dropship_box_dims_chk",
      sql`${table.lengthMm} > 0 AND ${table.widthMm} > 0 AND ${table.heightMm} > 0 AND ${table.tareWeightGrams} >= 0`,
    ),
  ],
);

export const dropshipPackageProfiles = dropshipSchema.table(
  "dropship_package_profiles",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    productVariantId: integer("product_variant_id")
      .notNull()
      .references(() => productVariants.id, { onDelete: "cascade" }),
    // Channel-specific fulfillment defaults only. Intrinsic physical facts
    // (weight/dims/SIOC/max-units) live on catalog.product_variants — see
    // migration 185 (dropship package data consolidation).
    defaultCarrier: varchar("default_carrier", { length: 50 }),
    defaultService: varchar("default_service", { length: 80 }),
    defaultBoxId: integer("default_box_id").references(
      () => dropshipBoxCatalog.id,
      { onDelete: "set null" },
    ),
    isActive: boolean("is_active").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("dropship_package_profile_variant_idx").on(
      table.productVariantId,
    ),
  ],
);

export const dropshipRateTables = dropshipSchema.table(
  "dropship_rate_tables",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    carrier: varchar("carrier", { length: 50 }).notNull(),
    service: varchar("service", { length: 80 }).notNull(),
    currency: varchar("currency", { length: 3 }).notNull().default("USD"),
    status: varchar("status", { length: 30 }).notNull().default("active"),
    effectiveFrom: timestamp("effective_from", {
      withTimezone: true,
    }).notNull(),
    effectiveTo: timestamp("effective_to", { withTimezone: true }),
    metadata: jsonb("metadata"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("dropship_rate_table_carrier_service_idx").on(
      table.carrier,
      table.service,
      table.status,
    ),
  ],
);

export const dropshipRateTableRows = dropshipSchema.table(
  "dropship_rate_table_rows",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    rateTableId: integer("rate_table_id")
      .notNull()
      .references(() => dropshipRateTables.id, { onDelete: "cascade" }),
    warehouseId: integer("warehouse_id").references(() => warehouses.id, {
      onDelete: "set null",
    }),
    destinationZone: varchar("destination_zone", { length: 40 }).notNull(),
    minWeightGrams: integer("min_weight_grams").notNull().default(0),
    maxWeightGrams: integer("max_weight_grams").notNull(),
    rateCents: bigint("rate_cents", { mode: "number" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("dropship_rate_row_band_idx").on(
      table.rateTableId,
      table.warehouseId,
      table.destinationZone,
      table.minWeightGrams,
      table.maxWeightGrams,
    ),
    check(
      "dropship_rate_row_weight_chk",
      sql`${table.minWeightGrams} >= 0 AND ${table.maxWeightGrams} >= ${table.minWeightGrams}`,
    ),
    check("dropship_rate_row_rate_chk", sql`${table.rateCents} >= 0`),
  ],
);

export const dropshipZoneRules = dropshipSchema.table(
  "dropship_zone_rules",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    originWarehouseId: integer("origin_warehouse_id")
      .notNull()
      .references(() => warehouses.id, { onDelete: "cascade" }),
    destinationCountry: varchar("destination_country", { length: 2 })
      .notNull()
      .default("US"),
    destinationRegion: varchar("destination_region", { length: 100 }),
    postalPrefix: varchar("postal_prefix", { length: 20 }),
    zone: varchar("zone", { length: 40 }).notNull(),
    priority: integer("priority").notNull().default(0),
    isActive: boolean("is_active").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("dropship_zone_rules_lookup_idx").on(
      table.originWarehouseId,
      table.destinationCountry,
      table.postalPrefix,
      table.isActive,
    ),
  ],
);

export const dropshipInsurancePoolConfig = dropshipSchema.table(
  "dropship_insurance_pool_config",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    name: varchar("name", { length: 120 }).notNull(),
    feeBps: integer("fee_bps")
      .notNull()
      .default(DROPSHIP_DEFAULT_INSURANCE_POOL_FEE_BPS),
    minFeeCents: bigint("min_fee_cents", { mode: "number" }),
    maxFeeCents: bigint("max_fee_cents", { mode: "number" }),
    isActive: boolean("is_active").notNull().default(true),
    effectiveFrom: timestamp("effective_from", { withTimezone: true })
      .defaultNow()
      .notNull(),
    effectiveTo: timestamp("effective_to", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    check(
      "dropship_insurance_bps_chk",
      sql`${table.feeBps} >= 0 AND ${table.feeBps} <= 10000`,
    ),
    check(
      "dropship_insurance_fee_bounds_chk",
      sql`
    (${table.minFeeCents} IS NULL OR ${table.minFeeCents} >= 0)
    AND (${table.maxFeeCents} IS NULL OR ${table.maxFeeCents} >= 0)
    AND (${table.minFeeCents} IS NULL OR ${table.maxFeeCents} IS NULL OR ${table.maxFeeCents} >= ${table.minFeeCents})
  `,
    ),
  ],
);

export const dropshipShippingMarkupConfig = dropshipSchema.table(
  "dropship_shipping_markup_config",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    name: varchar("name", { length: 120 }).notNull(),
    markupBps: integer("markup_bps")
      .notNull()
      .default(DROPSHIP_DEFAULT_SHIPPING_MARKUP_BPS),
    fixedMarkupCents: bigint("fixed_markup_cents", { mode: "number" })
      .notNull()
      .default(0),
    minMarkupCents: bigint("min_markup_cents", { mode: "number" }),
    maxMarkupCents: bigint("max_markup_cents", { mode: "number" }),
    isActive: boolean("is_active").notNull().default(true),
    effectiveFrom: timestamp("effective_from", { withTimezone: true })
      .defaultNow()
      .notNull(),
    effectiveTo: timestamp("effective_to", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    check(
      "dropship_shipping_markup_bps_chk",
      sql`${table.markupBps} >= 0 AND ${table.markupBps} <= 10000`,
    ),
    check(
      "dropship_shipping_markup_bounds_chk",
      sql`
    ${table.fixedMarkupCents} >= 0
    AND (${table.minMarkupCents} IS NULL OR ${table.minMarkupCents} >= 0)
    AND (${table.maxMarkupCents} IS NULL OR ${table.maxMarkupCents} >= 0)
    AND (${table.minMarkupCents} IS NULL OR ${table.maxMarkupCents} IS NULL OR ${table.maxMarkupCents} >= ${table.minMarkupCents})
  `,
    ),
  ],
);

export const dropshipShippingQuoteSnapshots = dropshipSchema.table(
  "dropship_shipping_quote_snapshots",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    vendorId: integer("vendor_id")
      .notNull()
      .references(() => dropshipVendors.id, { onDelete: "cascade" }),
    storeConnectionId: integer("store_connection_id").references(
      () => dropshipStoreConnections.id,
      { onDelete: "set null" },
    ),
    warehouseId: integer("warehouse_id")
      .notNull()
      .references(() => warehouses.id),
    rateTableId: integer("rate_table_id").references(
      () => dropshipRateTables.id,
    ),
    destinationCountry: varchar("destination_country", { length: 2 })
      .notNull()
      .default("US"),
    destinationPostalCode: varchar("destination_postal_code", { length: 20 }),
    currency: varchar("currency", { length: 3 }).notNull().default("USD"),
    idempotencyKey: varchar("idempotency_key", { length: 200 }),
    requestHash: varchar("request_hash", { length: 128 }),
    packageCount: integer("package_count").notNull(),
    baseRateCents: bigint("base_rate_cents", { mode: "number" }).notNull(),
    markupCents: bigint("markup_cents", { mode: "number" })
      .notNull()
      .default(0),
    insurancePoolCents: bigint("insurance_pool_cents", { mode: "number" })
      .notNull()
      .default(0),
    dunnageCents: bigint("dunnage_cents", { mode: "number" })
      .notNull()
      .default(0),
    totalShippingCents: bigint("total_shipping_cents", {
      mode: "number",
    }).notNull(),
    quotePayload: jsonb("quote_payload").notNull(),
    // Structured packaging/rate degradation signals (e.g. PACKAGING_DATA_INCOMPLETE).
    // Null when the quote produced no warnings. Queryable so ops can list
    // "orders shipped with incomplete packaging data".
    warnings: jsonb("warnings"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("dropship_shipping_quote_vendor_idx").on(
      table.vendorId,
      table.createdAt,
    ),
    uniqueIndex("dropship_shipping_quote_vendor_idem_idx")
      .on(table.vendorId, table.idempotencyKey)
      .where(sql`idempotency_key IS NOT NULL`),
    check(
      "dropship_shipping_quote_total_chk",
      sql`
    ${table.packageCount} > 0
    AND ${table.baseRateCents} >= 0
    AND ${table.markupCents} >= 0
    AND ${table.insurancePoolCents} >= 0
    AND ${table.dunnageCents} >= 0
    AND ${table.totalShippingCents} >= 0
  `,
    ),
  ],
);

export const dropshipOrderIntake = dropshipSchema.table(
  "dropship_order_intake",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    channelId: integer("channel_id")
      .notNull()
      .references(() => channels.id),
    vendorId: integer("vendor_id")
      .notNull()
      .references(() => dropshipVendors.id, { onDelete: "cascade" }),
    storeConnectionId: integer("store_connection_id")
      .notNull()
      .references(() => dropshipStoreConnections.id, { onDelete: "cascade" }),
    platform: varchar("platform", { length: 30 }).notNull(),
    externalOrderId: varchar("external_order_id", { length: 255 }).notNull(),
    externalOrderNumber: varchar("external_order_number", { length: 100 }),
    sourceOrderId: varchar("source_order_id", { length: 255 }),
    status: varchar("status", { length: 40 }).notNull().default("received"),
    paymentHoldExpiresAt: timestamp("payment_hold_expires_at", {
      withTimezone: true,
    }),
    rejectionReason: text("rejection_reason"),
    cancellationStatus: varchar("cancellation_status", { length: 40 }),
    rawPayload: jsonb("raw_payload"),
    normalizedPayload: jsonb("normalized_payload"),
    payloadHash: varchar("payload_hash", { length: 128 }),
    omsOrderId: bigint("oms_order_id", { mode: "number" }).references(
      () => omsOrders.id,
      { onDelete: "set null" },
    ),
    receivedAt: timestamp("received_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }),
    // Bounded processing retries and eBay cancellations (migration *_dropship_ebay_sync_back.sql).
    processingAttemptCount: integer("processing_attempt_count").notNull().default(0),
    nextProcessingAttemptAt: timestamp("next_processing_attempt_at", { withTimezone: true }),
    cancellationAttemptCount: integer("cancellation_attempt_count").notNull().default(0),
    nextCancellationAttemptAt: timestamp("next_cancellation_attempt_at", { withTimezone: true }),
    marketplaceCancelledAt: timestamp("marketplace_cancelled_at", { withTimezone: true }),
    marketplaceStatusCheckedAt: timestamp("marketplace_status_checked_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("dropship_order_intake_store_external_idx").on(
      table.storeConnectionId,
      table.externalOrderId,
    ),
    index("dropship_order_intake_status_idx").on(table.status),
    index("dropship_order_intake_vendor_idx").on(
      table.vendorId,
      table.receivedAt,
    ),
    index("dropship_order_intake_retry_due_idx")
      .on(table.nextProcessingAttemptAt, table.id)
      .where(sql`status = 'retrying'`),
    index("dropship_order_intake_cancellation_retry_due_idx")
      .on(table.nextCancellationAttemptAt, table.id)
      .where(
        sql`status IN ('cancelled', 'rejected') AND cancellation_status IN ('payment_hold_expired', 'order_intake_rejected', 'marketplace_cancellation_retrying')`,
      ),
    index("dropship_order_intake_accepted_check_idx")
      .on(table.storeConnectionId, table.marketplaceStatusCheckedAt.asc().nullsFirst(), table.id)
      .where(sql`status = 'accepted'`),
    check(
      "dropship_order_intake_attempt_count_chk",
      sql`${table.processingAttemptCount} >= 0`,
    ),
    check(
      "dropship_order_intake_cancellation_attempt_count_chk",
      sql`${table.cancellationAttemptCount} >= 0`,
    ),
    check(
      "dropship_order_intake_platform_chk",
      sql`${table.platform} IN ('ebay','shopify','tiktok','instagram','bigcommerce')`,
    ),
    check(
      "dropship_order_intake_status_chk",
      sql`${table.status} IN ('received','processing','accepted','rejected','retrying','failed','payment_hold','cancelled','exception')`,
    ),
  ],
);

export const dropshipMarketplaceTrackingPushes = dropshipSchema.table(
  "dropship_marketplace_tracking_pushes",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    intakeId: integer("intake_id")
      .notNull()
      .references(() => dropshipOrderIntake.id, { onDelete: "cascade" }),
    omsOrderId: bigint("oms_order_id", { mode: "number" })
      .notNull()
      .references(() => omsOrders.id, { onDelete: "cascade" }),
    wmsShipmentId: integer("wms_shipment_id").references(
      () => outboundShipments.id,
      { onDelete: "set null" },
    ),
    vendorId: integer("vendor_id")
      .notNull()
      .references(() => dropshipVendors.id, { onDelete: "cascade" }),
    storeConnectionId: integer("store_connection_id")
      .notNull()
      .references(() => dropshipStoreConnections.id, { onDelete: "cascade" }),
    platform: varchar("platform", { length: 30 }).notNull(),
    externalOrderId: varchar("external_order_id", { length: 255 }).notNull(),
    externalOrderNumber: varchar("external_order_number", { length: 100 }),
    sourceOrderId: varchar("source_order_id", { length: 255 }),
    status: varchar("status", { length: 30 }).notNull().default("queued"),
    idempotencyKey: varchar("idempotency_key", { length: 200 }).notNull(),
    requestHash: varchar("request_hash", { length: 128 }).notNull(),
    carrier: varchar("carrier", { length: 80 }).notNull(),
    trackingNumber: varchar("tracking_number", { length: 120 }).notNull(),
    shippedAt: timestamp("shipped_at", { withTimezone: true }).notNull(),
    externalFulfillmentId: varchar("external_fulfillment_id", { length: 255 }),
    attemptCount: integer("attempt_count").notNull().default(0),
    lastErrorCode: varchar("last_error_code", { length: 120 }),
    lastErrorMessage: text("last_error_message"),
    rawResult: jsonb("raw_result"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("dropship_tracking_push_idem_idx").on(table.idempotencyKey),
    index("dropship_tracking_push_intake_idx").on(table.intakeId),
    index("dropship_tracking_push_wms_shipment_idx").on(table.wmsShipmentId),
    index("dropship_tracking_push_status_idx").on(
      table.status,
      table.updatedAt,
    ),
    index("dropship_tracking_push_vendor_status_idx").on(
      table.vendorId,
      table.status,
      table.updatedAt,
    ),
    check(
      "dropship_tracking_push_platform_chk",
      sql`${table.platform} IN ('ebay','shopify','tiktok','instagram','bigcommerce')`,
    ),
    check(
      "dropship_tracking_push_status_chk",
      sql`${table.status} IN ('queued','processing','succeeded','failed')`,
    ),
    check(
      "dropship_tracking_push_attempt_chk",
      sql`${table.attemptCount} >= 0`,
    ),
  ],
);

export const dropshipOrderEconomicsSnapshots = dropshipSchema.table(
  "dropship_order_economics_snapshots",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    intakeId: integer("intake_id")
      .notNull()
      .references(() => dropshipOrderIntake.id, { onDelete: "cascade" }),
    omsOrderId: bigint("oms_order_id", { mode: "number" }).references(
      () => omsOrders.id,
      { onDelete: "set null" },
    ),
    vendorId: integer("vendor_id")
      .notNull()
      .references(() => dropshipVendors.id, { onDelete: "cascade" }),
    storeConnectionId: integer("store_connection_id")
      .notNull()
      .references(() => dropshipStoreConnections.id, { onDelete: "cascade" }),
    memberId: varchar("member_id", { length: 255 }).notNull(),
    membershipPlanId: varchar("membership_plan_id", { length: 255 }),
    shippingQuoteSnapshotId: integer("shipping_quote_snapshot_id").references(
      () => dropshipShippingQuoteSnapshots.id,
      { onDelete: "set null" },
    ),
    warehouseId: integer("warehouse_id").references(() => warehouses.id),
    currency: varchar("currency", { length: 3 }).notNull().default("USD"),
    retailSubtotalCents: bigint("retail_subtotal_cents", {
      mode: "number",
    }).notNull(),
    wholesaleSubtotalCents: bigint("wholesale_subtotal_cents", {
      mode: "number",
    }).notNull(),
    shippingCents: bigint("shipping_cents", { mode: "number" }).notNull(),
    insurancePoolCents: bigint("insurance_pool_cents", { mode: "number" })
      .notNull()
      .default(0),
    feesCents: bigint("fees_cents", { mode: "number" }).notNull().default(0),
    totalDebitCents: bigint("total_debit_cents", { mode: "number" }).notNull(),
    pricingSnapshot: jsonb("pricing_snapshot"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("dropship_order_econ_intake_idx").on(table.intakeId),
    check(
      "dropship_order_econ_nonnegative_chk",
      sql`${table.retailSubtotalCents} >= 0 AND ${table.wholesaleSubtotalCents} >= 0 AND ${table.shippingCents} >= 0 AND ${table.totalDebitCents} >= 0`,
    ),
  ],
);

// DEPRECATED by migration 186: superseded by dropshipReturnPolicies.
// Kept for release-phase safety; do not write new rows.
export const dropshipReturnPolicyConfig = dropshipSchema.table(
  "dropship_return_policy_config",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    name: varchar("name", { length: 120 }).notNull(),
    returnWindowDays: integer("return_window_days")
      .notNull()
      .default(DROPSHIP_DEFAULT_RETURN_WINDOW_DAYS),
    isActive: boolean("is_active").notNull().default(true),
    effectiveFrom: timestamp("effective_from", { withTimezone: true })
      .defaultNow()
      .notNull(),
    effectiveTo: timestamp("effective_to", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("dropship_return_policy_active_idx").on(
      table.isActive,
      table.effectiveFrom,
    ),
    check(
      "dropship_return_policy_window_chk",
      sql`${table.returnWindowDays} > 0 AND ${table.returnWindowDays} <= 365`,
    ),
    check(
      "dropship_return_policy_effective_chk",
      sql`${table.effectiveTo} IS NULL OR ${table.effectiveTo} > ${table.effectiveFrom}`,
    ),
  ],
);

// Hierarchical, versioned return window policies (migration 186; design spec D1).
// Resolution: vendor+store > vendor > store > global; tie-break priority DESC, id DESC.
export const dropshipReturnPolicies = dropshipSchema.table(
  "dropship_return_policies",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    version: integer("version").notNull().default(1),
    returnWindowDays: integer("return_window_days")
      .notNull()
      .default(DROPSHIP_DEFAULT_RETURN_WINDOW_DAYS),
    noShipTimeoutDays: integer("no_ship_timeout_days").notNull().default(14),
    noInspectionTimeoutDays: integer("no_inspection_timeout_days")
      .notNull()
      .default(10),
    vendorId: integer("vendor_id").references(() => dropshipVendors.id, {
      onDelete: "cascade",
    }),
    storeConnectionId: integer("store_connection_id").references(
      () => dropshipStoreConnections.id,
      { onDelete: "cascade" },
    ),
    priority: integer("priority").notNull().default(0),
    isActive: boolean("is_active").notNull().default(true),
    effectiveFrom: timestamp("effective_from", { withTimezone: true })
      .defaultNow()
      .notNull(),
    effectiveTo: timestamp("effective_to", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("dropship_return_policies_one_active_global_idx")
      .on(sql`true`)
      .where(
        sql`${table.vendorId} IS NULL AND ${table.storeConnectionId} IS NULL AND ${table.isActive}`,
      ),
    index("dropship_return_policies_scope_idx").on(
      table.vendorId,
      table.storeConnectionId,
      table.isActive,
      table.effectiveFrom,
    ),
    check("dropship_return_policies_version_chk", sql`${table.version} > 0`),
    check(
      "dropship_return_policies_window_chk",
      sql`${table.returnWindowDays} > 0 AND ${table.returnWindowDays} <= 365`,
    ),
    check(
      "dropship_return_policies_no_ship_chk",
      sql`${table.noShipTimeoutDays} > 0 AND ${table.noShipTimeoutDays} <= 365`,
    ),
    check(
      "dropship_return_policies_no_inspection_chk",
      sql`${table.noInspectionTimeoutDays} > 0 AND ${table.noInspectionTimeoutDays} <= 90`,
    ),
    check(
      "dropship_return_policies_effective_chk",
      sql`${table.effectiveTo} IS NULL OR ${table.effectiveTo} > ${table.effectiveFrom}`,
    ),
    check(
      "dropship_return_policies_scope_chk",
      sql`${table.vendorId} IS NOT NULL OR ${table.storeConnectionId} IS NULL`,
    ),
  ],
);

// Return fee schedule (migration 186; design spec D2). return_shipping_fee rows
// encode WHO PAYS per fault category; amount is irrelevant for shipping (the
// actual label cost comes from channel evidence) so shipping rows use amount 0.
export const dropshipReturnFeeSchedule = dropshipSchema.table(
  "dropship_return_fee_schedule",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    version: integer("version").notNull().default(1),
    feeType: varchar("fee_type", { length: 40 }).notNull(),
    faultCategory: varchar("fault_category", { length: 40 }).notNull(),
    amountType: varchar("amount_type", { length: 20 })
      .notNull()
      .default("flat_cents"),
    amount: numeric("amount", { precision: 12, scale: 2 })
      .notNull()
      .default("0"),
    vendorId: integer("vendor_id").references(() => dropshipVendors.id, {
      onDelete: "cascade",
    }),
    storeConnectionId: integer("store_connection_id").references(
      () => dropshipStoreConnections.id,
      { onDelete: "cascade" },
    ),
    priority: integer("priority").notNull().default(0),
    isActive: boolean("is_active").notNull().default(true),
    isDefault: boolean("is_default").notNull().default(false),
    effectiveFrom: timestamp("effective_from", { withTimezone: true })
      .defaultNow()
      .notNull(),
    effectiveTo: timestamp("effective_to", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("dropship_return_fee_schedule_scope_idx").on(
      table.vendorId,
      table.storeConnectionId,
      table.feeType,
      table.faultCategory,
      table.isActive,
      table.effectiveFrom,
    ),
    check("dropship_return_fee_version_chk", sql`${table.version} > 0`),
    check(
      "dropship_return_fee_type_chk",
      sql`${table.feeType} IN ('restocking_fee','processing_fee','return_shipping_fee')`,
    ),
    check(
      "dropship_return_fee_fault_chk",
      sql`${table.faultCategory} IN ('card_shellz','vendor','customer','marketplace','carrier')`,
    ),
    check(
      "dropship_return_fee_amount_type_chk",
      sql`${table.amountType} IN ('flat_cents','percent')`,
    ),
    check("dropship_return_fee_amount_chk", sql`${table.amount} >= 0`),
    check(
      "dropship_return_fee_effective_chk",
      sql`${table.effectiveTo} IS NULL OR ${table.effectiveTo} > ${table.effectiveFrom}`,
    ),
    check(
      "dropship_return_fee_scope_chk",
      sql`${table.vendorId} IS NOT NULL OR ${table.storeConnectionId} IS NULL`,
    ),
  ],
);

export const dropshipRmas = dropshipSchema.table(
  "dropship_rmas",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    rmaNumber: varchar("rma_number", { length: 80 })
      .default(sql`dropship.next_rma_number()`)
      .notNull(),
    vendorId: integer("vendor_id")
      .notNull()
      .references(() => dropshipVendors.id, { onDelete: "restrict" }),
    storeConnectionId: integer("store_connection_id").references(
      () => dropshipStoreConnections.id,
      { onDelete: "set null" },
    ),
    intakeId: integer("intake_id").references(() => dropshipOrderIntake.id, {
      onDelete: "set null",
    }),
    omsOrderId: bigint("oms_order_id", { mode: "number" }).references(
      () => omsOrders.id,
      { onDelete: "set null" },
    ),
    status: varchar("status", { length: 40 }).notNull().default("requested"),
    reasonCode: varchar("reason_code", { length: 80 }),
    faultCategory: varchar("fault_category", { length: 40 }),
    returnWindowDays: integer("return_window_days")
      .notNull()
      .default(DROPSHIP_DEFAULT_RETURN_WINDOW_DAYS),
    labelSource: varchar("label_source", { length: 40 }),
    returnTrackingNumber: varchar("return_tracking_number", { length: 120 }),
    vendorNotes: text("vendor_notes"),
    requestedAt: timestamp("requested_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true }),
    inspectedAt: timestamp("inspected_at", { withTimezone: true }),
    creditedAt: timestamp("credited_at", { withTimezone: true }),
    idempotencyKey: varchar("idempotency_key", { length: 200 }),
    requestHash: varchar("request_hash", { length: 64 }),
    policyVersionId: integer("policy_version_id").references(
      () => dropshipReturnPolicies.id,
      { onDelete: "set null" },
    ),
    noInspectionEvidence: jsonb("no_inspection_evidence"),
    returnExpectedDeliveryAt: timestamp("return_expected_delivery_at", {
      withTimezone: true,
    }),
    channelReturnId: varchar("channel_return_id", { length: 120 }),
    channelEvidence: jsonb("channel_evidence"),
    returnCarrier: varchar("return_carrier", { length: 80 }),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("dropship_rma_number_idx").on(table.rmaNumber),
    uniqueIndex("dropship_rma_idem_idx")
      .on(table.idempotencyKey)
      .where(sql`idempotency_key IS NOT NULL`),
    index("dropship_rma_vendor_status_idx").on(table.vendorId, table.status),
    uniqueIndex("dropship_rma_channel_return_idx")
      .on(table.storeConnectionId, table.channelReturnId)
      .where(sql`channel_return_id IS NOT NULL`),
    check(
      "dropship_rma_status_chk",
      sql`${table.status} IN ('requested','in_transit','received','inspecting','approved','rejected','disputed','credited','closed','no_inspection_review')`,
    ),
    check("dropship_rma_window_chk", sql`${table.returnWindowDays} > 0`),
    check(
      "dropship_rma_fault_chk",
      sql`${table.faultCategory} IS NULL OR ${table.faultCategory} IN ('card_shellz','vendor','customer','marketplace','carrier')`,
    ),
  ],
);

export const dropshipRmaStatusUpdates = dropshipSchema.table(
  "dropship_rma_status_updates",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    rmaId: integer("rma_id")
      .notNull()
      .references(() => dropshipRmas.id, { onDelete: "cascade" }),
    vendorId: integer("vendor_id")
      .notNull()
      .references(() => dropshipVendors.id, { onDelete: "cascade" }),
    previousStatus: varchar("previous_status", { length: 40 }).notNull(),
    status: varchar("status", { length: 40 }).notNull(),
    notes: text("notes"),
    actorType: varchar("actor_type", { length: 40 })
      .notNull()
      .default("system"),
    actorId: varchar("actor_id", { length: 255 }),
    policyVersionId: integer("policy_version_id").references(
      () => dropshipReturnPolicies.id,
      { onDelete: "set null" },
    ),
    idempotencyKey: varchar("idempotency_key", { length: 200 }).notNull(),
    requestHash: varchar("request_hash", { length: 64 }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("dropship_rma_status_update_idem_idx").on(table.idempotencyKey),
    index("dropship_rma_status_update_rma_created_idx").on(
      table.rmaId,
      table.createdAt,
    ),
    index("dropship_rma_status_update_vendor_created_idx").on(
      table.vendorId,
      table.createdAt,
    ),
    check(
      "dropship_rma_status_update_previous_chk",
      sql`${table.previousStatus} IN ('requested','in_transit','received','inspecting','approved','rejected','disputed','credited','closed','no_inspection_review')`,
    ),
    check(
      "dropship_rma_status_update_status_chk",
      sql`${table.status} IN ('requested','in_transit','received','inspecting','approved','rejected','disputed','credited','closed','no_inspection_review')`,
    ),
    check(
      "dropship_rma_status_update_actor_chk",
      sql`${table.actorType} IN ('admin','system')`,
    ),
  ],
);

export const dropshipRmaItems = dropshipSchema.table(
  "dropship_rma_items",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    rmaId: integer("rma_id")
      .notNull()
      .references(() => dropshipRmas.id, { onDelete: "cascade" }),
    productVariantId: integer("product_variant_id").references(
      () => productVariants.id,
      { onDelete: "set null" },
    ),
    source: varchar("source", { length: 30 }).notNull().default("legacy"),
    orderLineIndex: integer("order_line_index"),
    externalLineItemId: varchar("external_line_item_id", { length: 255 }),
    manualDescription: varchar("manual_description", { length: 500 }),
    exceptionReason: text("exception_reason"),
    quantity: integer("quantity").notNull(),
    status: varchar("status", { length: 40 }).notNull().default("requested"),
    requestedCreditCents: bigint("requested_credit_cents", { mode: "number" }),
    finalCreditCents: bigint("final_credit_cents", { mode: "number" }),
    feeCents: bigint("fee_cents", { mode: "number" }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("dropship_rma_item_order_line_idx")
      .on(table.rmaId, table.orderLineIndex)
      .where(sql`${table.source} = 'order'`),
    check("dropship_rma_item_qty_chk", sql`${table.quantity} > 0`),
    check(
      "dropship_rma_item_source_chk",
      sql`${table.source} IN ('legacy', 'order', 'manual_exception')`,
    ),
    check(
      "dropship_rma_item_source_fields_chk",
      sql`
        (${table.source} = 'legacy' AND ${table.orderLineIndex} IS NULL)
        OR (${table.source} = 'order' AND ${table.orderLineIndex} IS NOT NULL
          AND ${table.orderLineIndex} >= 0 AND ${table.exceptionReason} IS NULL)
        OR (${table.source} = 'manual_exception' AND ${table.orderLineIndex} IS NULL
          AND (${table.productVariantId} IS NOT NULL OR (${table.manualDescription} IS NOT NULL
            AND length(btrim(${table.manualDescription})) > 0))
          AND ${table.exceptionReason} IS NOT NULL
          AND length(btrim(${table.exceptionReason})) > 0)
      `,
    ),
    check(
      "dropship_rma_item_money_chk",
      sql`
    (${table.requestedCreditCents} IS NULL OR ${table.requestedCreditCents} >= 0)
    AND (${table.finalCreditCents} IS NULL OR ${table.finalCreditCents} >= 0)
    AND (${table.feeCents} IS NULL OR ${table.feeCents} >= 0)
  `,
    ),
  ],
);

export const dropshipRmaInspections = dropshipSchema.table(
  "dropship_rma_inspections",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    rmaId: integer("rma_id")
      .notNull()
      .references(() => dropshipRmas.id, { onDelete: "restrict" }),
    outcome: varchar("outcome", { length: 40 }).notNull(),
    faultCategory: varchar("fault_category", { length: 40 }),
    notes: text("notes"),
    photos: jsonb("photos"),
    creditCents: bigint("credit_cents", { mode: "number" })
      .notNull()
      .default(0),
    feeCents: bigint("fee_cents", { mode: "number" }).notNull().default(0),
    feeBreakdown: jsonb("fee_breakdown")
      .notNull()
      .default(sql`'{}'::jsonb`),
    inspectedBy: varchar("inspected_by", { length: 255 }),
    idempotencyKey: varchar("idempotency_key", { length: 200 }),
    requestHash: varchar("request_hash", { length: 64 }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("dropship_rma_inspection_rma_idx").on(table.rmaId),
    uniqueIndex("dropship_rma_inspection_one_per_rma_idx").on(table.rmaId),
    uniqueIndex("dropship_rma_inspection_idem_idx")
      .on(table.idempotencyKey)
      .where(sql`idempotency_key IS NOT NULL`),
    check(
      "dropship_rma_inspection_fault_chk",
      sql`${table.faultCategory} IS NULL OR ${table.faultCategory} IN ('card_shellz','vendor','customer','marketplace','carrier')`,
    ),
    check(
      "dropship_rma_inspection_money_chk",
      sql`${table.creditCents} >= 0 AND ${table.feeCents} >= 0`,
    ),
  ],
);

// Return-intake exception queue (migration 189; design spec D2a + deep review
// 3.5). Channel returns that failed RMA draft creation quarantine here; one
// open row per (store connection, channel return id). Rows never block the
// poll watermark.
export const dropshipReturnIntakeExceptions = dropshipSchema.table(
  "dropship_return_intake_exceptions",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    vendorId: integer("vendor_id")
      .notNull()
      .references(() => dropshipVendors.id, { onDelete: "cascade" }),
    storeConnectionId: integer("store_connection_id")
      .notNull()
      .references(() => dropshipStoreConnections.id, { onDelete: "cascade" }),
    platform: varchar("platform", { length: 30 }).notNull(),
    channelReturnId: varchar("channel_return_id", { length: 120 }).notNull(),
    failureCode: varchar("failure_code", { length: 80 }).notNull(),
    message: text("message").notNull(),
    channelPayload: jsonb("channel_payload"),
    attemptCount: integer("attempt_count").notNull().default(1),
    firstSeenAt: timestamp("first_seen_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("dropship_return_intake_exc_open_idx")
      .on(table.storeConnectionId, table.channelReturnId)
      .where(sql`resolved_at IS NULL`),
    index("dropship_return_intake_exc_vendor_idx").on(
      table.vendorId,
      table.resolvedAt,
      table.lastSeenAt,
    ),
    check(
      "dropship_return_intake_exc_platform_chk",
      sql`${table.platform} IN ('ebay','shopify','tiktok','instagram','bigcommerce')`,
    ),
    check(
      "dropship_return_intake_exc_attempts_chk",
      sql`${table.attemptCount} > 0`,
    ),
  ],
);

// RETIRED (migration 0676): the collection sweep was replaced by the daily
// wallet maintenance job below. Nothing reads or writes these two tables any
// more; they stay for their history and are dropped post-soak.
// Collection sweep config (migration 188; design spec D5 + D-governing).
// Versioned, immutable money knobs; exactly one active global row.
export const dropshipCollectionConfig = dropshipSchema.table(
  "dropship_collection_config",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    version: integer("version").notNull(),
    graceDays: integer("grace_days").notNull().default(7),
    sweepCadenceDays: integer("sweep_cadence_days").notNull().default(7),
    maxConsecutiveFailures: integer("max_consecutive_failures")
      .notNull()
      .default(3),
    isActive: boolean("is_active").notNull().default(true),
    effectiveFrom: timestamp("effective_from", { withTimezone: true })
      .defaultNow()
      .notNull(),
    effectiveTo: timestamp("effective_to", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("dropship_collection_config_active_idx")
      .on(sql`true`)
      .where(sql`${table.isActive}`),
    check(
      "dropship_collection_config_grace_chk",
      sql`${table.graceDays} >= 0 AND ${table.graceDays} <= 90`,
    ),
    check(
      "dropship_collection_config_cadence_chk",
      sql`${table.sweepCadenceDays} > 0 AND ${table.sweepCadenceDays} <= 90`,
    ),
    check(
      "dropship_collection_config_failures_chk",
      sql`${table.maxConsecutiveFailures} > 0 AND ${table.maxConsecutiveFailures} <= 100`,
    ),
    check(
      "dropship_collection_config_window_chk",
      sql`${table.effectiveTo} IS NULL OR ${table.effectiveTo} > ${table.effectiveFrom}`,
    ),
  ],
);

// Collection attempts (migration 188; design spec D5). One row per (vendor,
// sweep period) — the unique (vendorId, periodStart) index is the sweep's
// idempotency backbone.
export const dropshipCollectionAttempts = dropshipSchema.table(
  "dropship_collection_attempts",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    vendorId: integer("vendor_id")
      .notNull()
      .references(() => dropshipVendors.id, { onDelete: "cascade" }),
    periodStart: timestamp("period_start", { withTimezone: true }).notNull(),
    periodEnd: timestamp("period_end", { withTimezone: true }).notNull(),
    amountCents: bigint("amount_cents", { mode: "number" }).notNull(),
    currency: varchar("currency", { length: 3 }).notNull().default("USD"),
    fundingMethodId: integer("funding_method_id").references(
      () => dropshipFundingMethods.id,
      { onDelete: "set null" },
    ),
    configVersionId: integer("config_version_id").references(
      () => dropshipCollectionConfig.id,
      { onDelete: "set null" },
    ),
    status: varchar("status", { length: 30 }).notNull().default("pending"),
    consecutiveFailures: integer("consecutive_failures").notNull().default(0),
    lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true }),
    lastFailureCode: varchar("last_failure_code", { length: 120 }),
    lastFailureMessage: text("last_failure_message"),
    providerPaymentIntentId: varchar("provider_payment_intent_id", {
      length: 255,
    }),
    walletLedgerEntryId: integer("wallet_ledger_entry_id").references(
      () => dropshipWalletLedger.id,
      { onDelete: "set null" },
    ),
    escalatedAt: timestamp("escalated_at", { withTimezone: true }),
    idempotencyKey: varchar("idempotency_key", { length: 200 }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("dropship_collection_attempts_vendor_period_idx").on(
      table.vendorId,
      table.periodStart,
    ),
    uniqueIndex("dropship_collection_attempts_idem_idx").on(
      table.idempotencyKey,
    ),
    index("dropship_collection_attempts_status_idx").on(
      table.status,
      table.periodStart,
    ),
    check(
      "dropship_collection_attempts_status_chk",
      sql`${table.status} IN ('pending','succeeded','failed','escalated','skipped')`,
    ),
    check(
      "dropship_collection_attempts_amount_chk",
      sql`${table.amountCents} > 0`,
    ),
    check(
      "dropship_collection_attempts_period_chk",
      sql`${table.periodEnd} > ${table.periodStart}`,
    ),
    check(
      "dropship_collection_attempts_failures_chk",
      sql`${table.consecutiveFailures} >= 0`,
    ),
  ],
);

// Wallet maintenance runs (migration 0676). One row per (vendor, UTC day) is
// the daily top-up's idempotency backbone: a repeated or crashed tick replays
// the row instead of charging again. See
// server/modules/dropship/application/dropship-wallet-maintenance-service.ts.
export const dropshipWalletMaintenanceRuns = dropshipSchema.table(
  "dropship_wallet_maintenance_runs",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    vendorId: integer("vendor_id")
      .notNull()
      .references(() => dropshipVendors.id, { onDelete: "cascade" }),
    runDate: date("run_date").notNull(),
    status: varchar("status", { length: 30 }).notNull().default("pending"),
    attemptCount: integer("attempt_count").notNull().default(0),
    // Wallet credit (net of any card fee), the fee, and the total charged.
    amountCents: bigint("amount_cents", { mode: "number" }),
    cardFeeCents: bigint("card_fee_cents", { mode: "number" }),
    chargedCents: bigint("charged_cents", { mode: "number" }),
    currency: varchar("currency", { length: 3 }).notNull().default("USD"),
    fundingMethodId: integer("funding_method_id").references(
      () => dropshipFundingMethods.id,
      { onDelete: "set null" },
    ),
    fundingStatus: varchar("funding_status", { length: 20 }),
    walletLedgerEntryId: integer("wallet_ledger_entry_id").references(
      () => dropshipWalletLedger.id,
      { onDelete: "set null" },
    ),
    providerPaymentIntentId: varchar("provider_payment_intent_id", {
      length: 255,
    }),
    outcomeCode: varchar("outcome_code", { length: 120 }),
    outcomeMessage: text("outcome_message"),
    lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true }),
    idempotencyKey: varchar("idempotency_key", { length: 200 }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("dropship_wallet_maintenance_runs_vendor_date_idx").on(
      table.vendorId,
      table.runDate,
    ),
    uniqueIndex("dropship_wallet_maintenance_runs_idem_idx").on(
      table.idempotencyKey,
    ),
    index("dropship_wallet_maintenance_runs_status_idx").on(
      table.status,
      table.runDate,
    ),
    check(
      "dropship_wallet_maintenance_runs_status_chk",
      sql`${table.status} IN ('pending','retry_pending','reloaded','not_needed','attention','declined','failed')`,
    ),
    check(
      "dropship_wallet_maintenance_runs_attempts_chk",
      sql`${table.attemptCount} >= 0`,
    ),
    check(
      "dropship_wallet_maintenance_runs_amount_chk",
      sql`${table.amountCents} IS NULL OR ${table.amountCents} >= 0`,
    ),
    check(
      "dropship_wallet_maintenance_runs_fee_chk",
      sql`${table.cardFeeCents} IS NULL OR ${table.cardFeeCents} >= 0`,
    ),
    check(
      "dropship_wallet_maintenance_runs_charged_chk",
      sql`${table.chargedCents} IS NULL OR ${table.chargedCents} >= 0`,
    ),
    check(
      "dropship_wallet_maintenance_runs_funding_status_chk",
      sql`${table.fundingStatus} IS NULL OR ${table.fundingStatus} IN ('pending','settled')`,
    ),
  ],
);

// Insurance pool ledger (migration 188; design spec D3). Pool accounting
// surface: no_inspection_payout rows (negative) record pool money credited to
// a vendor wallet; claim_replenishment rows (positive) record a carrier-claim
// payout returning to the pool. Replenishment never credits the vendor twice.
export const dropshipInsurancePoolLedger = dropshipSchema.table(
  "dropship_insurance_pool_ledger",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    entryType: varchar("entry_type", { length: 40 }).notNull(),
    amountCents: bigint("amount_cents", { mode: "number" }).notNull(),
    currency: varchar("currency", { length: 3 }).notNull().default("USD"),
    rmaId: integer("rma_id").references(() => dropshipRmas.id, {
      onDelete: "set null",
    }),
    carrierClaimId: integer("carrier_claim_id").references(
      () => dropshipCarrierClaims.id,
      { onDelete: "set null" },
    ),
    walletLedgerEntryId: integer("wallet_ledger_entry_id").references(
      () => dropshipWalletLedger.id,
      { onDelete: "set null" },
    ),
    referenceType: varchar("reference_type", { length: 80 }),
    referenceId: varchar("reference_id", { length: 255 }),
    idempotencyKey: varchar("idempotency_key", { length: 200 }).notNull(),
    metadata: jsonb("metadata"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("dropship_pool_ledger_idem_idx").on(table.idempotencyKey),
    index("dropship_pool_ledger_rma_idx").on(table.rmaId),
    index("dropship_pool_ledger_claim_idx").on(table.carrierClaimId),
    check(
      "dropship_pool_ledger_type_chk",
      sql`${table.entryType} IN ('no_inspection_payout','claim_replenishment','manual_adjustment')`,
    ),
    check("dropship_pool_ledger_amount_chk", sql`${table.amountCents} <> 0`),
    check(
      "dropship_pool_ledger_reference_chk",
      sql`
    (${table.referenceType} IS NULL AND ${table.referenceId} IS NULL)
    OR (${table.referenceType} IS NOT NULL AND ${table.referenceId} IS NOT NULL)
  `,
    ),
  ],
);

export const dropshipCarrierProtectionPolicies = dropshipSchema.table(
  "dropship_carrier_protection_policies",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    policyKey: varchar("policy_key", { length: 80 }).notNull(),
    version: integer("version").notNull(),
    supersedesPolicyId: integer("supersedes_policy_id"),
    name: varchar("name", { length: 160 }).notNull(),
    status: varchar("status", { length: 20 }).notNull().default("draft"),
    coveredLoss: boolean("covered_loss").notNull().default(true),
    coveredMisdelivery: boolean("covered_misdelivery").notNull().default(true),
    coveredDamage: boolean("covered_damage").notNull().default(true),
    merchandiseReimbursementBps: integer("merchandise_reimbursement_bps")
      .notNull()
      .default(10000),
    shippingReimbursementBps: integer("shipping_reimbursement_bps")
      .notNull()
      .default(10000),
    deductibleCents: bigint("deductible_cents", { mode: "number" })
      .notNull()
      .default(0),
    maxCreditCents: bigint("max_credit_cents", { mode: "number" }),
    lossWaitDays: integer("loss_wait_days").notNull().default(7),
    misdeliveryWaitDays: integer("misdelivery_wait_days").notNull().default(2),
    damageInspectionRequired: boolean("damage_inspection_required")
      .notNull()
      .default(true),
    payoutTrigger: varchar("payout_trigger", { length: 40 })
      .notNull()
      .default("internal_approval"),
    carrierClaimRequired: boolean("carrier_claim_required")
      .notNull()
      .default(true),
    approvalMode: varchar("approval_mode", { length: 20 })
      .notNull()
      .default("manual"),
    automaticApprovalLimitCents: bigint("automatic_approval_limit_cents", {
      mode: "number",
    }),
    effectiveFrom: timestamp("effective_from", { withTimezone: true })
      .defaultNow()
      .notNull(),
    effectiveTo: timestamp("effective_to", { withTimezone: true }),
    createdBy: varchar("created_by", { length: 255 }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    retiredAt: timestamp("retired_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("dropship_carrier_protection_policy_key_version_uq").on(
      table.policyKey,
      table.version,
    ),
    index("dropship_carrier_protection_policy_status_idx").on(
      table.status,
      table.effectiveFrom,
    ),
    check(
      "dropship_carrier_protection_policy_status_chk",
      sql`${table.status} IN ('draft','active','retired')`,
    ),
    check(
      "dropship_carrier_protection_policy_coverage_chk",
      sql`${table.coveredLoss} OR ${table.coveredMisdelivery} OR ${table.coveredDamage}`,
    ),
    check(
      "dropship_carrier_protection_policy_bps_chk",
      sql`${table.merchandiseReimbursementBps} BETWEEN 0 AND 10000 AND ${table.shippingReimbursementBps} BETWEEN 0 AND 10000`,
    ),
    check(
      "dropship_carrier_protection_policy_effective_chk",
      sql`${table.effectiveTo} IS NULL OR ${table.effectiveTo} > ${table.effectiveFrom}`,
    ),
  ],
);

export const dropshipCarrierProtectionAssignments = dropshipSchema.table(
  "dropship_carrier_protection_assignments",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    policyId: integer("policy_id")
      .notNull()
      .references(() => dropshipCarrierProtectionPolicies.id, {
        onDelete: "restrict",
      }),
    name: varchar("name", { length: 160 }).notNull(),
    priority: integer("priority").notNull().default(0),
    channelId: integer("channel_id").references(() => channels.id, {
      onDelete: "restrict",
    }),
    warehouseId: integer("warehouse_id").references(() => warehouses.id, {
      onDelete: "restrict",
    }),
    carrier: varchar("carrier", { length: 80 }),
    service: varchar("service", { length: 120 }),
    destinationCountry: varchar("destination_country", { length: 2 }),
    destinationRegion: varchar("destination_region", { length: 100 }),
    minShipmentValueCents: bigint("min_shipment_value_cents", {
      mode: "number",
    }),
    maxShipmentValueCents: bigint("max_shipment_value_cents", {
      mode: "number",
    }),
    isDefault: boolean("is_default").notNull().default(false),
    isActive: boolean("is_active").notNull().default(true),
    createdBy: varchar("created_by", { length: 255 }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    deactivatedAt: timestamp("deactivated_at", { withTimezone: true }),
  },
  (table) => [
    index("dropship_carrier_protection_default_idx").on(
      table.isDefault,
      table.isActive,
    ),
    index("dropship_carrier_protection_assignment_match_idx").on(
      table.isActive,
      table.priority,
    ),
  ],
);

export const dropshipShipmentShippingAllocations = dropshipSchema.table(
  "dropship_shipment_shipping_allocations",
  {
    id: bigint("id", { mode: "number" })
      .primaryKey()
      .generatedAlwaysAsIdentity(),
    intakeId: integer("intake_id")
      .notNull()
      .references(() => dropshipOrderIntake.id, { onDelete: "restrict" }),
    economicsSnapshotId: integer("economics_snapshot_id")
      .notNull()
      .references(() => dropshipOrderEconomicsSnapshots.id, {
        onDelete: "restrict",
      }),
    omsOrderId: bigint("oms_order_id", { mode: "number" })
      .notNull()
      .references(() => omsOrders.id, { onDelete: "restrict" }),
    wmsOrderId: integer("wms_order_id")
      .notNull()
      .references(() => wmsOrders.id, { onDelete: "restrict" }),
    wmsShipmentId: integer("wms_shipment_id")
      .notNull()
      .references(() => outboundShipments.id, { onDelete: "restrict" }),
    currency: varchar("currency", { length: 3 }).notNull(),
    allocationMethod: varchar("allocation_method", { length: 80 }).notNull(),
    orderShippingChargeCents: bigint("order_shipping_charge_cents", {
      mode: "number",
    }).notNull(),
    shipmentCarrierCostCents: bigint("shipment_carrier_cost_cents", {
      mode: "number",
    }),
    totalCarrierCostCents: bigint("total_carrier_cost_cents", {
      mode: "number",
    }),
    allocatedShippingChargeCents: bigint("allocated_shipping_charge_cents", {
      mode: "number",
    }).notNull(),
    allocationGroupHash: varchar("allocation_group_hash", {
      length: 64,
    }).notNull(),
    sourceSnapshot: jsonb("source_snapshot").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("dropship_shipment_shipping_allocation_intake_shipment_uq").on(
      table.intakeId,
      table.wmsShipmentId,
    ),
    index("dropship_shipment_shipping_allocation_economics_idx").on(
      table.economicsSnapshotId,
      table.wmsShipmentId,
    ),
    check(
      "dropship_shipment_shipping_allocation_currency_chk",
      sql`${table.currency} ~ '^[A-Z]{3}$'`,
    ),
    check(
      "dropship_shipment_shipping_allocation_money_chk",
      sql`
    ${table.orderShippingChargeCents} >= 0
    AND (${table.shipmentCarrierCostCents} IS NULL OR ${table.shipmentCarrierCostCents} > 0)
    AND (${table.totalCarrierCostCents} IS NULL OR ${table.totalCarrierCostCents} > 0)
    AND ${table.allocatedShippingChargeCents} >= 0
    AND ${table.allocatedShippingChargeCents} <= ${table.orderShippingChargeCents}
  `,
    ),
  ],
);

export const dropshipCarrierClaims = dropshipSchema.table(
  "dropship_carrier_claims",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    rmaId: integer("rma_id").references(() => dropshipRmas.id, {
      onDelete: "set null",
    }),
    intakeId: integer("intake_id").references(() => dropshipOrderIntake.id, {
      onDelete: "set null",
    }),
    wmsShipmentId: integer("wms_shipment_id").references(
      () => outboundShipments.id,
      { onDelete: "restrict" },
    ),
    carrier: varchar("carrier", { length: 80 }),
    trackingNumber: varchar("tracking_number", { length: 120 }),
    currency: varchar("currency", { length: 3 }),
    status: varchar("status", { length: 40 }).notNull().default("pending"),
    eventType: varchar("event_type", { length: 30 }),
    policyId: integer("policy_id").references(
      () => dropshipCarrierProtectionPolicies.id,
      { onDelete: "restrict" },
    ),
    carrierProtectionAssignmentId: integer(
      "carrier_protection_assignment_id",
    ).references(() => dropshipCarrierProtectionAssignments.id, {
      onDelete: "restrict",
    }),
    shippingAllocationId: bigint("shipping_allocation_id", {
      mode: "number",
    }).references(() => dropshipShipmentShippingAllocations.id, {
      onDelete: "restrict",
    }),
    policySnapshot: jsonb("policy_snapshot"),
    sourceSnapshot: jsonb("source_snapshot"),
    wholesaleCostSnapshotCents: bigint("wholesale_cost_snapshot_cents", {
      mode: "number",
    }),
    shippingChargeSnapshotCents: bigint("shipping_charge_snapshot_cents", {
      mode: "number",
    }),
    calculatedCreditCents: bigint("calculated_credit_cents", {
      mode: "number",
    }),
    approvedCreditCents: bigint("approved_credit_cents", { mode: "number" }),
    occurredAt: timestamp("occurred_at", { withTimezone: true }),
    eligibleAt: timestamp("eligible_at", { withTimezone: true }),
    externalClaimId: varchar("external_claim_id", { length: 255 }),
    claimAmountCents: bigint("claim_amount_cents", { mode: "number" }),
    insurancePoolCreditCents: bigint("insurance_pool_credit_cents", {
      mode: "number",
    }),
    filedAt: timestamp("filed_at", { withTimezone: true }),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    idempotencyKey: varchar("idempotency_key", { length: 200 }),
    requestHash: varchar("request_hash", { length: 64 }),
    actorType: varchar("actor_type", { length: 40 }),
    actorId: varchar("actor_id", { length: 255 }),
    metadata: jsonb("metadata"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("dropship_carrier_claim_status_idx").on(table.status),
    index("dropship_carrier_claim_intake_created_idx").on(
      table.intakeId,
      table.createdAt,
    ),
    uniqueIndex("dropship_carrier_claim_idempotency_idx")
      .on(table.idempotencyKey)
      .where(sql`idempotency_key IS NOT NULL`),
    uniqueIndex("dropship_carrier_claim_shipment_event_idx")
      .on(table.wmsShipmentId, table.eventType)
      .where(sql`wms_shipment_id IS NOT NULL AND event_type IS NOT NULL`),
    check(
      "dropship_carrier_claim_money_chk",
      sql`
    (${table.claimAmountCents} IS NULL OR ${table.claimAmountCents} >= 0)
    AND (${table.insurancePoolCreditCents} IS NULL OR ${table.insurancePoolCreditCents} >= 0)
    AND (${table.wholesaleCostSnapshotCents} IS NULL OR ${table.wholesaleCostSnapshotCents} >= 0)
    AND (${table.shippingChargeSnapshotCents} IS NULL OR ${table.shippingChargeSnapshotCents} >= 0)
    AND (${table.calculatedCreditCents} IS NULL OR ${table.calculatedCreditCents} >= 0)
    AND (${table.approvedCreditCents} IS NULL OR ${table.approvedCreditCents} >= 0)
  `,
    ),
    check(
      "dropship_carrier_claim_event_chk",
      sql`${table.eventType} IS NULL OR ${table.eventType} IN ('loss','misdelivery','damage')`,
    ),
    check(
      "dropship_carrier_claim_currency_chk",
      sql`${table.currency} IS NULL OR ${table.currency} ~ '^[A-Z]{3}$'`,
    ),
    check(
      "dropship_carrier_claim_intake_snapshot_chk",
      sql`
    ${table.wmsShipmentId} IS NULL OR (
      ${table.intakeId} IS NOT NULL
      AND ${table.currency} IS NOT NULL
      AND ${table.carrier} IS NOT NULL
      AND btrim(${table.carrier}) <> ''
      AND ${table.trackingNumber} IS NOT NULL
      AND btrim(${table.trackingNumber}) <> ''
      AND ${table.eventType} IS NOT NULL
      AND ${table.policyId} IS NOT NULL
      AND ${table.carrierProtectionAssignmentId} IS NOT NULL
      AND ${table.shippingAllocationId} IS NOT NULL
      AND ${table.policySnapshot} IS NOT NULL
      AND ${table.sourceSnapshot} IS NOT NULL
      AND ${table.wholesaleCostSnapshotCents} IS NOT NULL
      AND ${table.shippingChargeSnapshotCents} IS NOT NULL
      AND ${table.calculatedCreditCents} IS NOT NULL
      AND ${table.occurredAt} IS NOT NULL
      AND ${table.eligibleAt} IS NOT NULL
      AND ${table.idempotencyKey} IS NOT NULL
      AND btrim(${table.idempotencyKey}) <> ''
      AND ${table.requestHash} IS NOT NULL
      AND ${table.requestHash} ~ '^[0-9a-f]{64}$'
      AND ${table.actorType} IN ('admin','system')
      AND (${table.actorType} <> 'admin' OR (${table.actorId} IS NOT NULL AND btrim(${table.actorId}) <> ''))
    )
  `,
    ),
  ],
);

export const dropshipNotificationEvents = dropshipSchema.table(
  "dropship_notification_events",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    vendorId: integer("vendor_id")
      .notNull()
      .references(() => dropshipVendors.id, { onDelete: "cascade" }),
    eventType: varchar("event_type", { length: 100 }).notNull(),
    channel: varchar("channel", { length: 30 }).notNull(),
    critical: boolean("critical").notNull().default(false),
    title: varchar("title", { length: 300 }).notNull(),
    message: text("message"),
    payload: jsonb("payload"),
    status: varchar("status", { length: 30 }).notNull().default("pending"),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
    readAt: timestamp("read_at", { withTimezone: true }),
    idempotencyKey: varchar("idempotency_key", { length: 200 }),
    requestHash: varchar("request_hash", { length: 64 }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("dropship_notification_vendor_idx").on(
      table.vendorId,
      table.createdAt,
    ),
    index("dropship_notification_unread_idx")
      .on(table.vendorId, table.readAt, table.createdAt)
      .where(sql`read_at IS NULL`),
    uniqueIndex("dropship_notification_idem_channel_idx")
      .on(table.idempotencyKey, table.channel)
      .where(sql`idempotency_key IS NOT NULL`),
    check(
      "dropship_notification_channel_chk",
      sql`${table.channel} IN ('email','in_app','sms','webhook')`,
    ),
  ],
);

export const dropshipNotificationPreferences = dropshipSchema.table(
  "dropship_notification_preferences",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    vendorId: integer("vendor_id")
      .notNull()
      .references(() => dropshipVendors.id, { onDelete: "cascade" }),
    eventType: varchar("event_type", { length: 100 }).notNull(),
    critical: boolean("critical").notNull().default(false),
    emailEnabled: boolean("email_enabled").notNull().default(true),
    inAppEnabled: boolean("in_app_enabled").notNull().default(true),
    smsEnabled: boolean("sms_enabled").notNull().default(false),
    webhookEnabled: boolean("webhook_enabled").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("dropship_notification_pref_vendor_event_idx").on(
      table.vendorId,
      table.eventType,
    ),
    check(
      "dropship_notification_pref_critical_chk",
      sql`critical = false OR (email_enabled = true AND in_app_enabled = true)`,
    ),
  ],
);

export const dropshipAuditEvents = dropshipSchema.table(
  "dropship_audit_events",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    vendorId: integer("vendor_id").references(() => dropshipVendors.id, {
      onDelete: "restrict",
    }),
    storeConnectionId: integer("store_connection_id").references(
      () => dropshipStoreConnections.id,
      { onDelete: "set null" },
    ),
    entityType: varchar("entity_type", { length: 80 }).notNull(),
    entityId: varchar("entity_id", { length: 255 }),
    eventType: varchar("event_type", { length: 120 }).notNull(),
    actorType: varchar("actor_type", { length: 40 })
      .notNull()
      .default("system"),
    actorId: varchar("actor_id", { length: 255 }),
    severity: varchar("severity", { length: 20 }).notNull().default("info"),
    payload: jsonb("payload"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("dropship_audit_vendor_created_idx").on(
      table.vendorId,
      table.createdAt,
    ),
    index("dropship_audit_entity_idx").on(table.entityType, table.entityId),
    index("dropship_audit_severity_created_idx").on(
      table.severity,
      table.createdAt,
    ),
    index("dropship_audit_event_type_created_idx").on(
      table.eventType,
      table.createdAt,
    ),
    index("dropship_audit_store_created_idx")
      .on(table.storeConnectionId, table.createdAt)
      .where(sql`store_connection_id IS NOT NULL`),
  ],
);

export const dropshipAdminConfigCommands = dropshipSchema.table(
  "dropship_admin_config_commands",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    commandType: varchar("command_type", { length: 100 }).notNull(),
    idempotencyKey: varchar("idempotency_key", { length: 200 }).notNull(),
    requestHash: varchar("request_hash", { length: 128 }).notNull(),
    entityType: varchar("entity_type", { length: 100 }).notNull(),
    entityId: varchar("entity_id", { length: 255 }),
    actorType: varchar("actor_type", { length: 40 }).notNull(),
    actorId: varchar("actor_id", { length: 255 }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("dropship_admin_config_command_idem_idx").on(
      table.idempotencyKey,
    ),
    index("dropship_admin_config_command_type_created_idx").on(
      table.commandType,
      table.createdAt,
    ),
    check(
      "dropship_admin_config_command_actor_chk",
      sql`${table.actorType} IN ('admin','system')`,
    ),
  ],
);

export const dropshipChannelConnectionBrandingRevisions = dropshipSchema.table(
  "dropship_channel_connection_branding_revisions",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    platform: varchar("platform", { length: 30 }).notNull(),
    useCase: varchar("use_case", { length: 80 }).notNull(),
    environment: varchar("environment", { length: 20 }).notNull(),
    revision: integer("revision").notNull(),
    customerFacingAppName: varchar("customer_facing_app_name", {
      length: 200,
    }).notNull(),
    providerResourceFingerprint: varchar("provider_resource_fingerprint", {
      length: 64,
    }),
    providerStatus: varchar("provider_status", { length: 40 }).notNull(),
    action: varchar("action", { length: 40 }).notNull(),
    actorType: varchar("actor_type", { length: 40 }).notNull(),
    actorId: varchar("actor_id", { length: 255 }),
    commandId: integer("command_id")
      .notNull()
      .references(() => dropshipAdminConfigCommands.id, {
        onDelete: "restrict",
      }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("dropship_channel_branding_scope_revision_uq").on(
      table.platform,
      table.useCase,
      table.environment,
      table.revision,
    ),
    uniqueIndex("dropship_channel_branding_command_uq").on(table.commandId),
    index("dropship_channel_branding_latest_idx").on(
      table.platform,
      table.useCase,
      table.environment,
      table.revision.desc(),
    ),
    check(
      "dropship_channel_branding_platform_chk",
      sql`${table.platform} IN ('ebay','shopify')`,
    ),
    check(
      "dropship_channel_branding_use_case_chk",
      sql`btrim(${table.useCase}) <> ''`,
    ),
    check(
      "dropship_channel_branding_environment_chk",
      sql`${table.environment} IN ('sandbox','production')`,
    ),
    check(
      "dropship_channel_branding_revision_chk",
      sql`${table.revision} > 0`,
    ),
    check(
      "dropship_channel_branding_name_chk",
      sql`btrim(${table.customerFacingAppName}) <> '' AND char_length(${table.customerFacingAppName}) <= 200 AND ${table.customerFacingAppName} !~ '[[:cntrl:]]'`,
    ),
    check(
      "dropship_channel_branding_provider_status_chk",
      sql`${table.providerStatus} IN ('pending_external_update','manually_verified','provider_applied','provider_failed')`,
    ),
    check(
      "dropship_channel_branding_provider_resource_chk",
      sql`${table.providerResourceFingerprint} IS NULL OR ${table.providerResourceFingerprint} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      "dropship_channel_branding_action_chk",
      sql`${table.action} IN ('name_requested','external_update_verified','provider_update_applied','provider_update_failed')`,
    ),
    check(
      "dropship_channel_branding_action_status_chk",
      sql`(${table.action} = 'name_requested' AND ${table.providerStatus} = 'pending_external_update') OR (${table.action} = 'external_update_verified' AND ${table.providerStatus} = 'manually_verified') OR (${table.action} = 'provider_update_applied' AND ${table.providerStatus} = 'provider_applied') OR (${table.action} = 'provider_update_failed' AND ${table.providerStatus} = 'provider_failed')`,
    ),
    check(
      "dropship_channel_branding_verified_resource_chk",
      sql`${table.providerStatus} NOT IN ('manually_verified','provider_applied') OR ${table.providerResourceFingerprint} IS NOT NULL`,
    ),
    check(
      "dropship_channel_branding_actor_chk",
      sql`${table.actorType} IN ('admin','system')`,
    ),
  ],
);

/**
 * Per-vendor USDC deposit addresses (funding design phase 6, migration 0691).
 * Derived on the server from the watch-only account key: 0/derivation_index.
 */
export const dropshipUsdcDepositAddresses = dropshipSchema.table(
  "dropship_usdc_deposit_addresses",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    vendorId: integer("vendor_id")
      .notNull()
      .references(() => dropshipVendors.id, { onDelete: "cascade" }),
    chainId: integer("chain_id").notNull().default(8453),
    keyFingerprint: varchar("key_fingerprint", { length: 16 }).notNull(),
    derivationIndex: integer("derivation_index").notNull(),
    address: varchar("address", { length: 42 }).notNull(),
    checksumAddress: varchar("checksum_address", { length: 42 }).notNull(),
    assignedAt: timestamp("assigned_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("dropship_usdc_deposit_vendor_idx").on(table.vendorId, table.chainId),
    uniqueIndex("dropship_usdc_deposit_key_index_idx").on(
      table.chainId,
      table.keyFingerprint,
      table.derivationIndex,
    ),
    uniqueIndex("dropship_usdc_deposit_address_idx").on(table.chainId, table.address),
    check("dropship_usdc_deposit_index_chk", sql`${table.derivationIndex} >= 0`),
    check("dropship_usdc_deposit_address_chk", sql`${table.address} ~ '^0x[0-9a-f]{40}$'`),
  ],
);

/** Where the USDC watcher has scanned to, per chain and token contract (migration 0691). */
export const dropshipUsdcWatcherCursors = dropshipSchema.table(
  "dropship_usdc_watcher_cursors",
  {
    chainId: integer("chain_id").notNull(),
    tokenAddress: varchar("token_address", { length: 42 }).notNull(),
    lastScannedBlock: bigint("last_scanned_block", { mode: "number" }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.chainId, table.tokenAddress] }),
    check("dropship_usdc_cursor_block_chk", sql`${table.lastScannedBlock} >= 0`),
    check("dropship_usdc_cursor_token_chk", sql`${table.tokenAddress} ~ '^0x[0-9a-f]{40}$'`),
  ],
);

export const dropshipUsdcLedgerEntries = dropshipSchema.table(
  "dropship_usdc_ledger_entries",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    vendorId: integer("vendor_id")
      .notNull()
      .references(() => dropshipVendors.id, { onDelete: "restrict" }),
    walletLedgerId: integer("wallet_ledger_id").references(
      () => dropshipWalletLedger.id,
      { onDelete: "set null" },
    ),
    chainId: integer("chain_id").notNull().default(8453),
    transactionHash: varchar("transaction_hash", { length: 100 }).notNull(),
    fromAddress: varchar("from_address", { length: 128 }),
    toAddress: varchar("to_address", { length: 128 }),
    amountAtomicUnits: numeric("amount_atomic_units", {
      precision: 78,
      scale: 0,
    }).notNull(),
    confirmations: integer("confirmations").notNull().default(0),
    status: varchar("status", { length: 30 }).notNull().default("pending"),
    observedAt: timestamp("observed_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    settledAt: timestamp("settled_at", { withTimezone: true }),
    // Chain facts the watcher records (migration 0691): the log's place in
    // its block, the token, the vendor address it landed on, the sub-cent
    // remainder left uncredited, and when a reorg voided it.
    logIndex: integer("log_index"),
    blockNumber: bigint("block_number", { mode: "number" }),
    blockHash: varchar("block_hash", { length: 66 }),
    tokenAddress: varchar("token_address", { length: 42 }),
    depositAddressId: integer("deposit_address_id").references(
      () => dropshipUsdcDepositAddresses.id,
      { onDelete: "set null" },
    ),
    dustAtomicUnits: numeric("dust_atomic_units", { precision: 78, scale: 0 })
      .notNull()
      .default("0"),
    voidedAt: timestamp("voided_at", { withTimezone: true }),
  },
  (table) => [
    // The identity is the log, not the transaction: a batched withdrawal
    // carries several transfers in one transaction. Manual staff credits
    // have no log index and keep one identity per transaction via -1.
    uniqueIndex("dropship_usdc_tx_log_idx").on(
      table.chainId,
      table.transactionHash,
      sql`COALESCE(${table.logIndex}, -1)`,
    ),
    index("dropship_usdc_pending_idx")
      .on(table.status, table.blockNumber)
      .where(sql`${table.status} = 'pending'`),
    index("dropship_usdc_deposit_address_ref_idx")
      .on(table.depositAddressId)
      .where(sql`${table.depositAddressId} IS NOT NULL`),
    check("dropship_usdc_amount_chk", sql`${table.amountAtomicUnits} > 0`),
    check("dropship_usdc_confirmations_chk", sql`${table.confirmations} >= 0`),
    check("dropship_usdc_status_chk", sql`${table.status} IN ('pending', 'settled', 'voided', 'dust')`),
    check("dropship_usdc_log_index_chk", sql`${table.logIndex} IS NULL OR ${table.logIndex} >= 0`),
    check("dropship_usdc_dust_chk", sql`${table.dustAtomicUnits} >= 0 AND ${table.dustAtomicUnits} < 10000`),
  ],
);

const omitGenerated = {
  id: true,
  createdAt: true,
  updatedAt: true,
} as const;

const omitIdCreated = {
  id: true,
  createdAt: true,
} as const;

export const insertDropshipVendorSchema =
  createInsertSchema(dropshipVendors).omit(omitGenerated);
export type InsertDropshipVendor = z.infer<typeof insertDropshipVendorSchema>;
export type DropshipVendor = typeof dropshipVendors.$inferSelect;

export const insertDropshipAuthIdentitySchema = createInsertSchema(
  dropshipAuthIdentities,
).omit(omitGenerated);
export type InsertDropshipAuthIdentity = z.infer<
  typeof insertDropshipAuthIdentitySchema
>;
export type DropshipAuthIdentity = typeof dropshipAuthIdentities.$inferSelect;

export const insertDropshipPasskeyCredentialSchema = createInsertSchema(
  dropshipPasskeyCredentials,
).omit(omitIdCreated);
export type InsertDropshipPasskeyCredential = z.infer<
  typeof insertDropshipPasskeyCredentialSchema
>;
export type DropshipPasskeyCredential =
  typeof dropshipPasskeyCredentials.$inferSelect;

export const insertDropshipSensitiveActionChallengeSchema = createInsertSchema(
  dropshipSensitiveActionChallenges,
).omit(omitIdCreated);
export type InsertDropshipSensitiveActionChallenge = z.infer<
  typeof insertDropshipSensitiveActionChallengeSchema
>;
export type DropshipSensitiveActionChallenge =
  typeof dropshipSensitiveActionChallenges.$inferSelect;

export const insertDropshipStoreConnectionSchema = createInsertSchema(
  dropshipStoreConnections,
).omit(omitGenerated);
export type InsertDropshipStoreConnection = z.infer<
  typeof insertDropshipStoreConnectionSchema
>;
export type DropshipStoreConnection =
  typeof dropshipStoreConnections.$inferSelect;

export const insertDropshipStoreConnectionTokenSchema = createInsertSchema(
  dropshipStoreConnectionTokens,
).omit(omitGenerated);
export type InsertDropshipStoreConnectionToken = z.infer<
  typeof insertDropshipStoreConnectionTokenSchema
>;
export type DropshipStoreConnectionToken =
  typeof dropshipStoreConnectionTokens.$inferSelect;

export const insertDropshipStoreListingConfigSchema = createInsertSchema(
  dropshipStoreListingConfigs,
).omit(omitGenerated);
export type InsertDropshipStoreListingConfig = z.infer<
  typeof insertDropshipStoreListingConfigSchema
>;
export type DropshipStoreListingConfig =
  typeof dropshipStoreListingConfigs.$inferSelect;

export const insertDropshipStoreSetupCheckSchema = createInsertSchema(
  dropshipStoreSetupChecks,
).omit(omitGenerated);
export type InsertDropshipStoreSetupCheck = z.infer<
  typeof insertDropshipStoreSetupCheckSchema
>;
export type DropshipStoreSetupCheck =
  typeof dropshipStoreSetupChecks.$inferSelect;

export const insertDropshipSetupBlockerSchema = createInsertSchema(
  dropshipSetupBlockers,
).omit(omitGenerated);
export type InsertDropshipSetupBlocker = z.infer<
  typeof insertDropshipSetupBlockerSchema
>;
export type DropshipSetupBlocker = typeof dropshipSetupBlockers.$inferSelect;

export const insertDropshipCatalogRuleSetRevisionSchema = createInsertSchema(
  dropshipCatalogRuleSetRevisions,
).omit(omitIdCreated);
export type InsertDropshipCatalogRuleSetRevision = z.infer<
  typeof insertDropshipCatalogRuleSetRevisionSchema
>;
export type DropshipCatalogRuleSetRevision =
  typeof dropshipCatalogRuleSetRevisions.$inferSelect;

export const insertDropshipCatalogRuleSchema =
  createInsertSchema(dropshipCatalogRules).omit(omitGenerated);
export type InsertDropshipCatalogRule = z.infer<
  typeof insertDropshipCatalogRuleSchema
>;
export type DropshipCatalogRule = typeof dropshipCatalogRules.$inferSelect;

export const insertDropshipVendorSelectionRuleSetRevisionSchema =
  createInsertSchema(dropshipVendorSelectionRuleSetRevisions).omit(
    omitIdCreated,
  );
export type InsertDropshipVendorSelectionRuleSetRevision = z.infer<
  typeof insertDropshipVendorSelectionRuleSetRevisionSchema
>;
export type DropshipVendorSelectionRuleSetRevision =
  typeof dropshipVendorSelectionRuleSetRevisions.$inferSelect;

export const insertDropshipVendorSelectionRuleSchema = createInsertSchema(
  dropshipVendorSelectionRules,
).omit(omitGenerated);
export type InsertDropshipVendorSelectionRule = z.infer<
  typeof insertDropshipVendorSelectionRuleSchema
>;
export type DropshipVendorSelectionRule =
  typeof dropshipVendorSelectionRules.$inferSelect;

export const insertDropshipVendorVariantOverrideSchema = createInsertSchema(
  dropshipVendorVariantOverrides,
).omit(omitGenerated);
export type InsertDropshipVendorVariantOverride = z.infer<
  typeof insertDropshipVendorVariantOverrideSchema
>;
export type DropshipVendorVariantOverride =
  typeof dropshipVendorVariantOverrides.$inferSelect;

export const insertDropshipVendorSelectedVariantSchema = createInsertSchema(dropshipVendorSelectedVariants);
export type InsertDropshipVendorSelectedVariant = z.infer<typeof insertDropshipVendorSelectedVariantSchema>;
export type DropshipVendorSelectedVariant = typeof dropshipVendorSelectedVariants.$inferSelect;

export const insertDropshipSelectionConversionSchema = createInsertSchema(dropshipSelectionConversions);
export type InsertDropshipSelectionConversion = z.infer<typeof insertDropshipSelectionConversionSchema>;
export type DropshipSelectionConversion = typeof dropshipSelectionConversions.$inferSelect;

export const insertDropshipCatalogArrivalSchema = createInsertSchema(dropshipCatalogArrivals).omit({ id: true });
export type InsertDropshipCatalogArrival = z.infer<typeof insertDropshipCatalogArrivalSchema>;
export type DropshipCatalogArrival = typeof dropshipCatalogArrivals.$inferSelect;

export const insertDropshipVendorCategoryNoticeMarkSchema = createInsertSchema(dropshipVendorCategoryNoticeMarks);
export type InsertDropshipVendorCategoryNoticeMark = z.infer<typeof insertDropshipVendorCategoryNoticeMarkSchema>;
export type DropshipVendorCategoryNoticeMark = typeof dropshipVendorCategoryNoticeMarks.$inferSelect;

export const insertDropshipPricingPolicySchema = createInsertSchema(
  dropshipPricingPolicies,
).omit(omitGenerated);
export type InsertDropshipPricingPolicy = z.infer<
  typeof insertDropshipPricingPolicySchema
>;
export type DropshipPricingPolicy = typeof dropshipPricingPolicies.$inferSelect;

export const insertDropshipVendorListingSchema = createInsertSchema(
  dropshipVendorListings,
).omit(omitGenerated);
export type InsertDropshipVendorListing = z.infer<
  typeof insertDropshipVendorListingSchema
>;
export type DropshipVendorListing = typeof dropshipVendorListings.$inferSelect;

export const insertDropshipListingPushJobSchema = createInsertSchema(
  dropshipListingPushJobs,
).omit(omitGenerated);
export type InsertDropshipListingPushJob = z.infer<
  typeof insertDropshipListingPushJobSchema
>;
export type DropshipListingPushJob =
  typeof dropshipListingPushJobs.$inferSelect;

export const insertDropshipListingPushJobItemSchema = createInsertSchema(
  dropshipListingPushJobItems,
).omit(omitGenerated);
export type InsertDropshipListingPushJobItem = z.infer<
  typeof insertDropshipListingPushJobItemSchema
>;
export type DropshipListingPushJobItem =
  typeof dropshipListingPushJobItems.$inferSelect;

export const insertDropshipListingSyncEventSchema = createInsertSchema(
  dropshipListingSyncEvents,
).omit(omitIdCreated);
export type InsertDropshipListingSyncEvent = z.infer<
  typeof insertDropshipListingSyncEventSchema
>;
export type DropshipListingSyncEvent =
  typeof dropshipListingSyncEvents.$inferSelect;

export const insertDropshipWalletAccountSchema = createInsertSchema(
  dropshipWalletAccounts,
).omit(omitGenerated);
export type InsertDropshipWalletAccount = z.infer<
  typeof insertDropshipWalletAccountSchema
>;
export type DropshipWalletAccount = typeof dropshipWalletAccounts.$inferSelect;

export const insertDropshipFundingMethodSchema = createInsertSchema(
  dropshipFundingMethods,
).omit(omitGenerated);
export type InsertDropshipFundingMethod = z.infer<
  typeof insertDropshipFundingMethodSchema
>;
export type DropshipFundingMethod = typeof dropshipFundingMethods.$inferSelect;

export const insertDropshipAutoReloadSettingSchema = createInsertSchema(
  dropshipAutoReloadSettings,
).omit(omitGenerated);
export type InsertDropshipAutoReloadSetting = z.infer<
  typeof insertDropshipAutoReloadSettingSchema
>;
export type DropshipAutoReloadSetting =
  typeof dropshipAutoReloadSettings.$inferSelect;

export const insertDropshipWalletLedgerSchema =
  createInsertSchema(dropshipWalletLedger).omit(omitIdCreated);
export type InsertDropshipWalletLedger = z.infer<
  typeof insertDropshipWalletLedgerSchema
>;
export type DropshipWalletLedger = typeof dropshipWalletLedger.$inferSelect;

export const insertDropshipBoxCatalogSchema =
  createInsertSchema(dropshipBoxCatalog).omit(omitGenerated);
export type InsertDropshipBoxCatalog = z.infer<
  typeof insertDropshipBoxCatalogSchema
>;
export type DropshipBoxCatalog = typeof dropshipBoxCatalog.$inferSelect;

export const insertDropshipPackageProfileSchema = createInsertSchema(
  dropshipPackageProfiles,
).omit(omitGenerated);
export type InsertDropshipPackageProfile = z.infer<
  typeof insertDropshipPackageProfileSchema
>;
export type DropshipPackageProfile =
  typeof dropshipPackageProfiles.$inferSelect;

export const insertDropshipRateTableSchema =
  createInsertSchema(dropshipRateTables).omit(omitIdCreated);
export type InsertDropshipRateTable = z.infer<
  typeof insertDropshipRateTableSchema
>;
export type DropshipRateTable = typeof dropshipRateTables.$inferSelect;

export const insertDropshipRateTableRowSchema = createInsertSchema(
  dropshipRateTableRows,
).omit(omitIdCreated);
export type InsertDropshipRateTableRow = z.infer<
  typeof insertDropshipRateTableRowSchema
>;
export type DropshipRateTableRow = typeof dropshipRateTableRows.$inferSelect;

export const insertDropshipZoneRuleSchema =
  createInsertSchema(dropshipZoneRules).omit(omitGenerated);
export type InsertDropshipZoneRule = z.infer<
  typeof insertDropshipZoneRuleSchema
>;
export type DropshipZoneRule = typeof dropshipZoneRules.$inferSelect;

export const insertDropshipInsurancePoolConfigSchema = createInsertSchema(
  dropshipInsurancePoolConfig,
).omit(omitIdCreated);
export type InsertDropshipInsurancePoolConfig = z.infer<
  typeof insertDropshipInsurancePoolConfigSchema
>;
export type DropshipInsurancePoolConfig =
  typeof dropshipInsurancePoolConfig.$inferSelect;

export const insertDropshipShippingMarkupConfigSchema = createInsertSchema(
  dropshipShippingMarkupConfig,
).omit(omitIdCreated);
export type InsertDropshipShippingMarkupConfig = z.infer<
  typeof insertDropshipShippingMarkupConfigSchema
>;
export type DropshipShippingMarkupConfig =
  typeof dropshipShippingMarkupConfig.$inferSelect;

export const insertDropshipShippingQuoteSnapshotSchema = createInsertSchema(
  dropshipShippingQuoteSnapshots,
).omit(omitIdCreated);
export type InsertDropshipShippingQuoteSnapshot = z.infer<
  typeof insertDropshipShippingQuoteSnapshotSchema
>;
export type DropshipShippingQuoteSnapshot =
  typeof dropshipShippingQuoteSnapshots.$inferSelect;

export const insertDropshipOrderIntakeSchema = createInsertSchema(
  dropshipOrderIntake,
).omit({
  id: true,
  receivedAt: true,
  updatedAt: true,
} as const);
export type InsertDropshipOrderIntake = z.infer<
  typeof insertDropshipOrderIntakeSchema
>;
export type DropshipOrderIntake = typeof dropshipOrderIntake.$inferSelect;

export const insertDropshipOrderEconomicsSnapshotSchema = createInsertSchema(
  dropshipOrderEconomicsSnapshots,
).omit(omitIdCreated);
export type InsertDropshipOrderEconomicsSnapshot = z.infer<
  typeof insertDropshipOrderEconomicsSnapshotSchema
>;
export type DropshipOrderEconomicsSnapshot =
  typeof dropshipOrderEconomicsSnapshots.$inferSelect;

export const insertDropshipReturnPolicyConfigSchema = createInsertSchema(
  dropshipReturnPolicyConfig,
).omit(omitIdCreated);
export type InsertDropshipReturnPolicyConfig = z.infer<
  typeof insertDropshipReturnPolicyConfigSchema
>;
export type DropshipReturnPolicyConfig =
  typeof dropshipReturnPolicyConfig.$inferSelect;

export const insertDropshipRmaSchema = createInsertSchema(dropshipRmas).omit({
  id: true,
  requestedAt: true,
  updatedAt: true,
} as const);
export type InsertDropshipRma = z.infer<typeof insertDropshipRmaSchema>;
export type DropshipRma = typeof dropshipRmas.$inferSelect;

export const insertDropshipRmaStatusUpdateSchema = createInsertSchema(
  dropshipRmaStatusUpdates,
).omit(omitIdCreated);
export type InsertDropshipRmaStatusUpdate = z.infer<
  typeof insertDropshipRmaStatusUpdateSchema
>;
export type DropshipRmaStatusUpdate =
  typeof dropshipRmaStatusUpdates.$inferSelect;

export const insertDropshipRmaItemSchema =
  createInsertSchema(dropshipRmaItems).omit(omitIdCreated);
export type InsertDropshipRmaItem = z.infer<typeof insertDropshipRmaItemSchema>;
export type DropshipRmaItem = typeof dropshipRmaItems.$inferSelect;

export const insertDropshipRmaInspectionSchema = createInsertSchema(
  dropshipRmaInspections,
).omit(omitIdCreated);
export type InsertDropshipRmaInspection = z.infer<
  typeof insertDropshipRmaInspectionSchema
>;
export type DropshipRmaInspection = typeof dropshipRmaInspections.$inferSelect;

export const insertDropshipCarrierClaimSchema = createInsertSchema(
  dropshipCarrierClaims,
).omit(omitGenerated);
export type InsertDropshipCarrierClaim = z.infer<
  typeof insertDropshipCarrierClaimSchema
>;
export type DropshipCarrierClaim = typeof dropshipCarrierClaims.$inferSelect;

export const insertDropshipNotificationEventSchema = createInsertSchema(
  dropshipNotificationEvents,
).omit(omitIdCreated);
export type InsertDropshipNotificationEvent = z.infer<
  typeof insertDropshipNotificationEventSchema
>;
export type DropshipNotificationEvent =
  typeof dropshipNotificationEvents.$inferSelect;

export const insertDropshipNotificationPreferenceSchema = createInsertSchema(
  dropshipNotificationPreferences,
).omit(omitGenerated);
export type InsertDropshipNotificationPreference = z.infer<
  typeof insertDropshipNotificationPreferenceSchema
>;
export type DropshipNotificationPreference =
  typeof dropshipNotificationPreferences.$inferSelect;

export const insertDropshipAuditEventSchema =
  createInsertSchema(dropshipAuditEvents).omit(omitIdCreated);
export type InsertDropshipAuditEvent = z.infer<
  typeof insertDropshipAuditEventSchema
>;
export type DropshipAuditEvent = typeof dropshipAuditEvents.$inferSelect;

export const insertDropshipAdminConfigCommandSchema = createInsertSchema(
  dropshipAdminConfigCommands,
).omit(omitIdCreated);
export type InsertDropshipAdminConfigCommand = z.infer<
  typeof insertDropshipAdminConfigCommandSchema
>;
export type DropshipAdminConfigCommand =
  typeof dropshipAdminConfigCommands.$inferSelect;

export const insertDropshipChannelConnectionBrandingRevisionSchema =
  createInsertSchema(dropshipChannelConnectionBrandingRevisions).omit(
    omitIdCreated,
  );
export type InsertDropshipChannelConnectionBrandingRevision = z.infer<
  typeof insertDropshipChannelConnectionBrandingRevisionSchema
>;
export type DropshipChannelConnectionBrandingRevision =
  typeof dropshipChannelConnectionBrandingRevisions.$inferSelect;

export const insertDropshipUsdcLedgerEntrySchema = createInsertSchema(
  dropshipUsdcLedgerEntries,
).omit({
  id: true,
  observedAt: true,
} as const);
export type InsertDropshipUsdcLedgerEntry = z.infer<
  typeof insertDropshipUsdcLedgerEntrySchema
>;
export type DropshipUsdcLedgerEntry =
  typeof dropshipUsdcLedgerEntries.$inferSelect;

export const dropshipSsoHandoffNonces = dropshipSchema.table(
  "dropship_sso_handoff_nonces",
  {
    jti: varchar("jti", { length: 128 }).primaryKey(),
    memberId: varchar("member_id", { length: 255 }).notNull(),
    issuedAt: timestamp("issued_at", { withTimezone: true }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("dropship_sso_handoff_nonces_expires_at_idx").on(table.expiresAt),
    check(
      "dropship_sso_handoff_nonces_window_chk",
      sql`${table.expiresAt} > ${table.issuedAt}`,
    ),
  ],
);

export const insertDropshipSsoHandoffNonceSchema = createInsertSchema(
  dropshipSsoHandoffNonces,
).omit({
  consumedAt: true,
} as const);
export type InsertDropshipSsoHandoffNonce = z.infer<
  typeof insertDropshipSsoHandoffNonceSchema
>;
export type DropshipSsoHandoffNonce =
  typeof dropshipSsoHandoffNonces.$inferSelect;
