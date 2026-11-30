import { readIntegerCents } from "@shared/money-read";
import type { Pool, PoolClient } from "pg";
import {
  dropshipVendorStandingReasonEnum,
  type DropshipVendorStandingReason,
} from "../../../../shared/schema/dropship.schema";
import { pool as defaultPool } from "../../../db";
import type {
  DropshipActivateVendorRepositoryInput,
  DropshipCatalogSetupSummary,
  DropshipProvisionVendorRepositoryInput,
  DropshipProvisionVendorRepositoryResult,
  DropshipProvisionedVendorProfile,
  DropshipStoreConnectionSummary,
  DropshipVendorProvisioningRepository,
  DropshipWalletSetupSummary,
} from "../application/dropship-vendor-provisioning-service";
import { ensureDropshipWalletScaffoldingForVendor } from "./dropship-wallet.repository";
import { DropshipError } from "../domain/errors";
import { resolveDropshipMembershipStandingSync } from "../domain/vendor-provisioning";

interface VendorProfileRow {
  id: number;
  member_id: string;
  current_subscription_id: string | null;
  current_plan_id: string | null;
  business_name: string | null;
  contact_name: string | null;
  email: string | null;
  phone: string | null;
  status: string;
  entitlement_status: string;
  entitlement_checked_at: Date | null;
  membership_grace_ends_at: Date | null;
  included_store_connections: number;
  standing_reason: string | null;
  paused_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

interface StoreConnectionSummaryRow {
  active_count: string | number;
  connected_count: string | number;
  launch_ready_connected_count: string | number;
  credential_attention_count: string | number;
  needs_attention_count: string | number;
  total_count: string | number;
}

interface CatalogSetupSummaryRow {
  admin_exposure_rule_count: string | number;
  vendor_selected_item_count: string | number;
}

interface WalletSetupSummaryRow {
  available_balance_cents: string | number;
  pending_balance_cents: string | number;
  active_funding_method_count: string | number;
  active_stripe_funding_method_count: string | number;
  active_stripe_card_funding_method_count: string | number;
  active_usdc_base_funding_method_count: string | number;
  auto_reload_enabled: boolean;
  auto_reload_funding_method_id: number | null;
  auto_reload_funding_method_active: boolean;
  auto_reload_funding_method_ready: boolean;
  auto_reload_funding_method_is_card: boolean;
}

export class PgDropshipVendorProvisioningRepository implements DropshipVendorProvisioningRepository {
  constructor(private readonly dbPool: Pool = defaultPool) {}

  async provisionVendor(
    input: DropshipProvisionVendorRepositoryInput,
  ): Promise<DropshipProvisionVendorRepositoryResult> {
    const client = await this.dbPool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext('dropship_vendor_profile'), hashtext($1))", [
        input.entitlement.memberId,
      ]);

      const existing = await findVendorByMemberIdWithClient(client, input.entitlement.memberId, true);
      const standing = resolveDropshipMembershipStandingSync({
        currentStatus: existing?.status ?? null,
        currentStandingReason: existing?.standingReason ?? null,
        currentPausedAt: existing?.pausedAt ?? null,
        currentMembershipGraceEndsAt: existing?.membershipGraceEndsAt ?? null,
        entitlementStatus: input.entitlement.status,
        checkedAt: input.checkedAt,
      });
      if (!existing) {
        const vendor = await insertVendorProfile(client, input, standing);
        await ensureDropshipWalletScaffoldingForVendor(client, {
          vendorId: vendor.vendorId,
          now: input.checkedAt,
        });
        await recordVendorProvisioningAuditEvent(client, {
          vendor,
          eventType: "vendor_profile_provisioned",
          changedFields: [
            "memberId",
            "currentSubscriptionId",
            "currentPlanId",
            "email",
            "status",
            "entitlementStatus",
          ],
          before: null,
          after: serializeVendorProfileForAudit(vendor),
          occurredAt: input.checkedAt,
        });
        await client.query("COMMIT");
        return {
          vendor,
          created: true,
          changedFields: [
            "memberId",
            "currentSubscriptionId",
            "currentPlanId",
            "email",
            "status",
            "entitlementStatus",
          ],
        };
      }

      const changedFields = changedVendorProfileFields(existing, input, standing.status);
      const vendor = await updateVendorProfile(client, existing.vendorId, input, standing);
      await ensureDropshipWalletScaffoldingForVendor(client, {
        vendorId: vendor.vendorId,
        now: input.checkedAt,
      });
      if (changedFields.length > 0) {
        await recordVendorProvisioningAuditEvent(client, {
          vendor,
          eventType: "vendor_profile_synced",
          changedFields,
          before: serializeVendorProfileForAudit(existing),
          after: serializeVendorProfileForAudit(vendor),
          occurredAt: input.checkedAt,
        });
      }

      await client.query("COMMIT");
      return {
        vendor,
        created: false,
        changedFields,
      };
    } catch (error) {
      await rollbackQuietly(client);
      throw error;
    } finally {
      client.release();
    }
  }

  async getStoreConnectionSummary(vendorId: number): Promise<DropshipStoreConnectionSummary> {
    const client = await this.dbPool.connect();
    try {
      const result = await client.query<StoreConnectionSummaryRow>(
        `SELECT
           COUNT(*) FILTER (
             WHERE status IN ('connected','needs_reauth','refresh_failed','grace_period','paused')
           ) AS active_count,
           COUNT(*) FILTER (WHERE status = 'connected') AS connected_count,
            COUNT(*) FILTER (
              WHERE status = 'connected'
                AND setup_status = 'ready'
                AND access_token_ref IS NOT NULL
                AND (
                  platform = 'shopify'
                 OR (
                   platform = 'ebay'
                   AND refresh_token_ref IS NOT NULL
                 )
               )
           ) AS launch_ready_connected_count,
           COUNT(*) FILTER (
             WHERE status = 'connected'
               AND (
                 access_token_ref IS NULL
                 OR platform IS NULL
                 OR platform NOT IN ('ebay', 'shopify')
                 OR (
                   platform = 'ebay'
                   AND refresh_token_ref IS NULL
                 )
               )
           ) AS credential_attention_count,
           COUNT(*) FILTER (
             WHERE status IN ('needs_reauth','refresh_failed','grace_period','paused')
           ) AS needs_attention_count,
           COUNT(*) AS total_count
         FROM dropship.dropship_store_connections
         WHERE vendor_id = $1`,
        [vendorId],
      );
      const row = result.rows[0];
      return {
        activeCount: Number(row?.active_count ?? 0),
        connectedCount: Number(row?.connected_count ?? 0),
        launchReadyConnectedCount: Number(row?.launch_ready_connected_count ?? 0),
        credentialAttentionCount: Number(row?.credential_attention_count ?? 0),
        needsAttentionCount: Number(row?.needs_attention_count ?? 0),
        totalCount: Number(row?.total_count ?? 0),
      };
    } finally {
      client.release();
    }
  }

  async getCatalogSetupSummary(vendorId: number): Promise<DropshipCatalogSetupSummary> {
    const client = await this.dbPool.connect();
    try {
      const result = await client.query<CatalogSetupSummaryRow>(
        `SELECT
           (
             SELECT COUNT(*)
             FROM dropship.dropship_catalog_rules
             WHERE action = 'include'
               AND is_active = true
               AND (starts_at IS NULL OR starts_at <= now())
               AND (ends_at IS NULL OR ends_at > now())
           ) AS admin_exposure_rule_count,
           (
             -- The vendor's one-time picks (PLAN-B v4.1 §9 row 7): its rules are frozen and no longer its selection.
             SELECT COUNT(*)
             FROM dropship.dropship_vendor_selected_variants
             WHERE vendor_id = $1
           ) AS vendor_selected_item_count`,
        [vendorId],
      );
      const row = result.rows[0];
      const vendorSelectedItemCount = Number(row?.vendor_selected_item_count ?? 0);
      return {
        adminExposureRuleCount: Number(row?.admin_exposure_rule_count ?? 0),
        vendorSelectedItemCount,
        // Kept one release with the pick count, so a page that still reads it agrees with the gate (V17).
        vendorSelectionRuleCount: vendorSelectedItemCount,
      };
    } finally {
      client.release();
    }
  }

  async getWalletSetupSummary(vendorId: number): Promise<DropshipWalletSetupSummary> {
    const client = await this.dbPool.connect();
    try {
      const result = await client.query<WalletSetupSummaryRow>(
        `SELECT
           COALESCE(wa.available_balance_cents, 0) AS available_balance_cents,
           COALESCE(wa.pending_balance_cents, 0) AS pending_balance_cents,
           COUNT(fm.id) FILTER (WHERE fm.status = 'active') AS active_funding_method_count,
           COUNT(fm.id) FILTER (
             WHERE fm.status = 'active'
               AND fm.rail IN ('stripe_card', 'stripe_ach')
               AND fm.provider_customer_id IS NOT NULL
               AND fm.provider_payment_method_id IS NOT NULL
           ) AS active_stripe_funding_method_count,
           COUNT(fm.id) FILTER (
             WHERE fm.status = 'active'
               AND fm.rail = 'stripe_card'
               AND fm.provider_customer_id IS NOT NULL
               AND fm.provider_payment_method_id IS NOT NULL
           ) AS active_stripe_card_funding_method_count,
           COUNT(fm.id) FILTER (
             WHERE fm.status = 'active'
               AND fm.rail = 'usdc_base'
               AND fm.usdc_wallet_address IS NOT NULL
           ) AS active_usdc_base_funding_method_count,
           COALESCE(ar.enabled, false) AS auto_reload_enabled,
           ar.funding_method_id AS auto_reload_funding_method_id,
           COALESCE(ar_fm.status = 'active', false) AS auto_reload_funding_method_active,
           COALESCE(
             ar_fm.status = 'active'
               AND ar_fm.rail IN ('stripe_card', 'stripe_ach')
               AND ar_fm.provider_customer_id IS NOT NULL
               AND ar_fm.provider_payment_method_id IS NOT NULL,
             false
           ) AS auto_reload_funding_method_ready,
           COALESCE(ar_fm.rail = 'stripe_card', false) AS auto_reload_funding_method_is_card
         FROM (SELECT $1::integer AS vendor_id) AS v
         LEFT JOIN dropship.dropship_wallet_accounts wa
           ON wa.vendor_id = v.vendor_id
         LEFT JOIN dropship.dropship_auto_reload_settings ar
           ON ar.vendor_id = v.vendor_id
         LEFT JOIN dropship.dropship_funding_methods fm
           ON fm.vendor_id = v.vendor_id
         LEFT JOIN dropship.dropship_funding_methods ar_fm
           ON ar_fm.id = ar.funding_method_id
          AND ar_fm.vendor_id = v.vendor_id
         GROUP BY
           wa.available_balance_cents,
           wa.pending_balance_cents,
           ar.enabled,
           ar.funding_method_id,
           ar_fm.status,
           ar_fm.rail,
           ar_fm.provider_customer_id,
           ar_fm.provider_payment_method_id`,
        [vendorId],
      );
      const row = result.rows[0];
      return {
        availableBalanceCents: readIntegerCents(row?.available_balance_cents ?? 0, "available balance", true),
        pendingBalanceCents: readIntegerCents(row?.pending_balance_cents ?? 0, "pending balance", true),
        activeFundingMethodCount: Number(row?.active_funding_method_count ?? 0),
        activeStripeFundingMethodCount: Number(row?.active_stripe_funding_method_count ?? 0),
        activeStripeCardFundingMethodCount: Number(row?.active_stripe_card_funding_method_count ?? 0),
        activeUsdcBaseFundingMethodCount: Number(row?.active_usdc_base_funding_method_count ?? 0),
        autoReloadEnabled: row?.auto_reload_enabled === true,
        autoReloadFundingMethodId: row?.auto_reload_funding_method_id ?? null,
        autoReloadFundingMethodActive: row?.auto_reload_funding_method_active === true,
        autoReloadFundingMethodReady: row?.auto_reload_funding_method_ready === true,
        autoReloadFundingMethodIsCard: row?.auto_reload_funding_method_is_card === true,
      };
    } finally {
      client.release();
    }
  }

  async activateVendor(input: DropshipActivateVendorRepositoryInput): Promise<DropshipProvisionedVendorProfile> {
    const client = await this.dbPool.connect();
    try {
      await client.query("BEGIN");
      const existing = await findVendorByIdWithClient(client, input.vendorId, true);
      if (!existing) {
        throw new DropshipError(
          "DROPSHIP_VENDOR_NOT_FOUND",
          "Dropship vendor was not found for onboarding activation.",
          { vendorId: input.vendorId },
        );
      }
      if (existing.status === "active") {
        await client.query("COMMIT");
        return existing;
      }
      if (existing.status !== "onboarding") {
        throw new DropshipError(
          "DROPSHIP_ONBOARDING_ACTIVATION_BLOCKED",
          "Dropship vendor status does not allow onboarding activation.",
          { vendorId: input.vendorId, status: existing.status },
        );
      }

      const result = await client.query<VendorProfileRow>(
        `UPDATE dropship.dropship_vendors
         SET status = 'active',
             updated_at = $2
         WHERE id = $1
           AND status = 'onboarding'
         RETURNING id, member_id, current_subscription_id, current_plan_id, business_name,
                   contact_name, email, phone, status, entitlement_status, entitlement_checked_at,
                   membership_grace_ends_at, included_store_connections, standing_reason, paused_at,
                   created_at, updated_at`,
        [input.vendorId, input.activatedAt],
      );
      const vendor = mapVendorProfileRow(result.rows[0]);
      if (!vendor) {
        throw new Error("Dropship vendor activation did not return a vendor row.");
      }
      await recordVendorProvisioningAuditEvent(client, {
        vendor,
        eventType: "vendor_onboarding_activated",
        changedFields: ["status"],
        before: serializeVendorProfileForAudit(existing),
        after: serializeVendorProfileForAudit(vendor),
        occurredAt: input.activatedAt,
      });
      await client.query("COMMIT");
      return vendor;
    } catch (error) {
      await rollbackQuietly(client);
      throw error;
    } finally {
      client.release();
    }
  }

  async listMemberIdsForEntitlementReconciliation(input: { limit: number }): Promise<string[]> {
    const result = await this.dbPool.query<{ member_id: string }>(
      `SELECT member_id::text AS member_id
       FROM dropship.dropship_vendors
       WHERE status IN ('active', 'onboarding', 'lapsed', 'suspended')
          OR (status = 'paused' AND standing_reason = 'membership_grace')
       ORDER BY entitlement_checked_at ASC NULLS FIRST, id ASC
       LIMIT $1`,
      [input.limit],
    );
    return result.rows.map((row) => row.member_id);
  }
}

async function findVendorByMemberIdWithClient(
  client: PoolClient,
  memberId: string,
  forUpdate: boolean,
): Promise<DropshipProvisionedVendorProfile | null> {
  const result = await client.query<VendorProfileRow>(
    `SELECT id, member_id, current_subscription_id, current_plan_id, business_name,
            contact_name, email, phone, status, entitlement_status, entitlement_checked_at,
            membership_grace_ends_at, included_store_connections, standing_reason, paused_at,
                   created_at, updated_at
     FROM dropship.dropship_vendors
     WHERE member_id::text = $1
     LIMIT 1
     ${forUpdate ? "FOR UPDATE" : ""}`,
    [memberId],
  );
  return mapVendorProfileRow(result.rows[0]);
}

async function findVendorByIdWithClient(
  client: PoolClient,
  vendorId: number,
  forUpdate: boolean,
): Promise<DropshipProvisionedVendorProfile | null> {
  const result = await client.query<VendorProfileRow>(
    `SELECT id, member_id, current_subscription_id, current_plan_id, business_name,
            contact_name, email, phone, status, entitlement_status, entitlement_checked_at,
            membership_grace_ends_at, included_store_connections, standing_reason, paused_at,
                   created_at, updated_at
     FROM dropship.dropship_vendors
     WHERE id = $1
     LIMIT 1
     ${forUpdate ? "FOR UPDATE" : ""}`,
    [vendorId],
  );
  return mapVendorProfileRow(result.rows[0]);
}

async function insertVendorProfile(
  client: PoolClient,
  input: DropshipProvisionVendorRepositoryInput,
  standing: ReturnType<typeof resolveDropshipMembershipStandingSync>,
): Promise<DropshipProvisionedVendorProfile> {
  const result = await client.query<VendorProfileRow>(
    `INSERT INTO dropship.dropship_vendors
      (member_id, current_subscription_id, current_plan_id, email, status,
       entitlement_status, entitlement_checked_at, membership_grace_ends_at,
       standing_reason, paused_at,
       included_store_connections, metadata, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 1, '{}'::jsonb, $7, $7)
     RETURNING id, member_id, current_subscription_id, current_plan_id, business_name,
               contact_name, email, phone, status, entitlement_status, entitlement_checked_at,
               membership_grace_ends_at, included_store_connections, standing_reason, paused_at,
                   created_at, updated_at`,
    [
      input.entitlement.memberId,
      input.entitlement.subscriptionId,
      input.entitlement.planId,
      input.entitlement.cardShellzEmail,
      standing.status,
      input.entitlement.status,
      input.checkedAt,
      standing.membershipGraceEndsAt,
      standing.standingReason,
      standing.pausedAt,
    ],
  );
  const vendor = mapVendorProfileRow(result.rows[0]);
  if (!vendor) {
    throw new Error("Dropship vendor provisioning insert did not return a vendor row.");
  }
  return vendor;
}

async function updateVendorProfile(
  client: PoolClient,
  vendorId: number,
  input: DropshipProvisionVendorRepositoryInput,
  standing: ReturnType<typeof resolveDropshipMembershipStandingSync>,
): Promise<DropshipProvisionedVendorProfile> {
  const result = await client.query<VendorProfileRow>(
    `UPDATE dropship.dropship_vendors
     SET current_subscription_id = $2,
         current_plan_id = $3,
         email = $4,
         status = $5,
         entitlement_status = $6,
         entitlement_checked_at = $7,
         membership_grace_ends_at = $8,
         standing_reason = $9,
         paused_at = $10,
         standing_revision = CASE WHEN $11::boolean THEN standing_revision + 1 ELSE standing_revision END,
         updated_at = $7
     WHERE id = $1
     RETURNING id, member_id, current_subscription_id, current_plan_id, business_name,
               contact_name, email, phone, status, entitlement_status, entitlement_checked_at,
               membership_grace_ends_at, included_store_connections, standing_reason, paused_at,
                   created_at, updated_at`,
    [
      vendorId,
      input.entitlement.subscriptionId,
      input.entitlement.planId,
      input.entitlement.cardShellzEmail,
      standing.status,
      input.entitlement.status,
      input.checkedAt,
      standing.membershipGraceEndsAt,
      standing.standingReason,
      standing.pausedAt,
      standing.bumpStandingRevision,
    ],
  );
  const vendor = mapVendorProfileRow(result.rows[0]);
  if (!vendor) {
    throw new Error("Dropship vendor provisioning update did not return a vendor row.");
  }
  return vendor;
}

function changedVendorProfileFields(
  existing: DropshipProvisionedVendorProfile,
  input: DropshipProvisionVendorRepositoryInput,
  status: string,
): string[] {
  const comparisons: Array<[string, unknown, unknown]> = [
    ["currentSubscriptionId", existing.currentSubscriptionId, input.entitlement.subscriptionId],
    ["currentPlanId", existing.currentPlanId, input.entitlement.planId],
    ["email", existing.email, input.entitlement.cardShellzEmail],
    ["status", existing.status, status],
    ["entitlementStatus", existing.entitlementStatus, input.entitlement.status],
  ];

  return comparisons
    .filter(([, before, after]) => normalizeNullableValue(before) !== normalizeNullableValue(after))
    .map(([field]) => field);
}

async function recordVendorProvisioningAuditEvent(
  client: PoolClient,
  input: {
    vendor: DropshipProvisionedVendorProfile;
    eventType: "vendor_profile_provisioned" | "vendor_profile_synced" | "vendor_onboarding_activated";
    changedFields: string[];
    before: Record<string, unknown> | null;
    after: Record<string, unknown>;
    occurredAt: Date;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO dropship.dropship_audit_events
      (vendor_id, entity_type, entity_id, event_type, actor_type, actor_id, severity, payload, created_at)
     VALUES ($1, 'dropship_vendor', $2, $3, 'system', NULL, 'info', $4::jsonb, $5)`,
    [
      input.vendor.vendorId,
      String(input.vendor.vendorId),
      input.eventType,
      JSON.stringify({
        changedFields: input.changedFields,
        before: input.before,
        after: input.after,
      }),
      input.occurredAt,
    ],
  );
}

function mapVendorProfileRow(row: VendorProfileRow | undefined): DropshipProvisionedVendorProfile | null {
  if (!row) {
    return null;
  }

  return {
    vendorId: row.id,
    memberId: row.member_id,
    currentSubscriptionId: row.current_subscription_id,
    currentPlanId: row.current_plan_id,
    businessName: row.business_name,
    contactName: row.contact_name,
    email: row.email,
    phone: row.phone,
    status: row.status,
    entitlementStatus: row.entitlement_status,
    entitlementCheckedAt: row.entitlement_checked_at,
    membershipGraceEndsAt: row.membership_grace_ends_at,
    includedStoreConnections: row.included_store_connections,
    standingReason: parseStandingReason(row.standing_reason, row.id),
    pausedAt: row.paused_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const STANDING_REASONS: ReadonlySet<string> = new Set(dropshipVendorStandingReasonEnum);

function parseStandingReason(value: string | null, vendorId: number): DropshipVendorStandingReason | null {
  if (value === null) {
    return null;
  }
  if (!STANDING_REASONS.has(value)) {
    throw new DropshipError(
      "DROPSHIP_VENDOR_STANDING_REASON_INVALID",
      "Dropship vendor row carries a standing reason outside its allowed set.",
      { vendorId, value },
    );
  }
  return value as DropshipVendorStandingReason;
}

function serializeVendorProfileForAudit(
  vendor: DropshipProvisionedVendorProfile,
): Record<string, unknown> {
  return {
    vendorId: vendor.vendorId,
    memberId: vendor.memberId,
    currentSubscriptionId: vendor.currentSubscriptionId,
    currentPlanId: vendor.currentPlanId,
    email: vendor.email,
    status: vendor.status,
    entitlementStatus: vendor.entitlementStatus,
    includedStoreConnections: vendor.includedStoreConnections,
  };
}

function normalizeNullableValue(value: unknown): string {
  return value === null || value === undefined ? "" : String(value);
}

async function rollbackQuietly(client: PoolClient): Promise<void> {
  try {
    await client.query("ROLLBACK");
  } catch {
    // Preserve the original failure.
  }
}
