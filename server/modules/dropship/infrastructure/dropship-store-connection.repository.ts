import { withShopifyGrantTransaction } from "./dropship-shopify-grant-lock";
import { queueWithdrawal, withdrawalSummary, withdrawalSummarySql } from "./dropship-withdrawal-queue";
import type { Pool, PoolClient } from "pg";
import { pool as defaultPool } from "../../../db";
import type {
  DropshipAdminStoreConnectionListItem,
  DropshipAdminStoreConnectionListResult,
  DropshipObservedProviderAccountClaimResult,
  DropshipStoreConnectionProfile,
  DropshipStoreConnectionRepository,
  DropshipStoreConnectionSetupCheck,
  DropshipStoreConnectionTokenRecord,
} from "../application/dropship-store-connection-service";
import {
  assertVendorCanConnectStore,
  dropshipActiveStoreConnectionStatuses,
  isDropshipStoreConnectionLaunchReady,
  type DropshipStoreConnectionLifecycleStatus,
  type DropshipSupportedStorePlatform,
} from "../domain/store-connection";
import { DropshipError } from "../domain/errors";
import { requireDropshipSandbox } from "../domain/dropship-sandbox";
import { claimSingleUseNoncePgQuery } from "../../../infrastructure/idempotency-keys.repository";
import { ensureDefaultListingConfigWithClient } from "./dropship-listing-config.repository";
import { hasOpenStoreSetupBlockers } from "./dropship-store-setup-blockers";

interface StoreConnectionRow {
  withdrawal?: unknown;
  id: number;
  vendor_id: number;
  platform: DropshipSupportedStorePlatform;
  external_account_id: string | null;
  provider_environment: string | null;
  external_account_identity_scheme: string | null;
  external_account_verified_at: Date | null;
  external_display_name: string | null;
  shop_domain: string | null;
  access_token_ref: string | null;
  refresh_token_ref: string | null;
  token_expires_at: Date | null;
  status: DropshipStoreConnectionLifecycleStatus;
  setup_status: string;
  disconnect_reason: string | null;
  disconnected_at: Date | null;
  grace_ends_at: Date | null;
  last_sync_at: Date | null;
  last_order_sync_at: Date | null;
  last_inventory_sync_at: Date | null;
  config: Record<string, unknown> | null;
  created_at: Date;
  updated_at: Date;
}

interface AdminStoreConnectionRow extends StoreConnectionRow {
  vendor_member_id: string;
  vendor_business_name: string | null;
  vendor_email: string | null;
  vendor_status: string;
  vendor_entitlement_status: string;
  listing_config_id: number | null;
  listing_config_active: boolean | null;
  listing_config_listing_mode: DropshipAdminStoreConnectionListItem["listingConfig"]["listingMode"];
  listing_config_inventory_mode: DropshipAdminStoreConnectionListItem["listingConfig"]["inventoryMode"];
  listing_config_price_mode: DropshipAdminStoreConnectionListItem["listingConfig"]["priceMode"];
  listing_config_required_config_keys: unknown;
  listing_config_required_product_fields: unknown;
  listing_config_updated_at: Date | null;
  open_setup_check_count: string | number;
  error_setup_check_count: string | number;
  warning_setup_check_count: string | number;
  total_count: string | number;
}

interface SetupCheckRow {
  store_connection_id: number | null;
  check_key: string;
  status: string;
  severity: string;
  message: string | null;
  last_checked_at: Date | null;
  resolved_at: Date | null;
}

interface CountRow {
  count: string | number;
}

interface BooleanRow {
  value: boolean;
}

const ACTIVE_STORE_CONNECTION_STATUSES = [...dropshipActiveStoreConnectionStatuses];

export class PgDropshipStoreConnectionRepository implements DropshipStoreConnectionRepository {
  constructor(private readonly dbPool: Pool = defaultPool) {}

  async consumeOAuthStateNonce(input: {
    nonce: string;
    vendorId: number;
    platform: DropshipSupportedStorePlatform;
    requestHash: string;
    expiresAt: Date;
    now: Date;
  }): Promise<boolean> {
    const key = `dropship:oauth_state_nonce:${input.vendorId}:${input.platform}:${input.nonce}`;
    return claimSingleUseNoncePgQuery(this.dbPool, {
      key,
      requestHash: input.requestHash,
      createdAt: input.now,
      expiresAt: input.expiresAt,
    });
  }

  async listByVendorId(vendorId: number): Promise<DropshipStoreConnectionProfile[]> {
    const client = await this.dbPool.connect();
    try {
      const result = await client.query<StoreConnectionRow>(
        `SELECT id, vendor_id, platform, external_account_id, provider_environment,
                external_account_identity_scheme, external_account_verified_at,
                external_display_name, shop_domain,
                access_token_ref, refresh_token_ref, token_expires_at, status, setup_status,
                disconnect_reason, disconnected_at, grace_ends_at, last_sync_at, last_order_sync_at,
                last_inventory_sync_at, config, created_at, updated_at, ${withdrawalSummarySql}
         FROM dropship.dropship_store_connections sc
         WHERE vendor_id = $1
         ORDER BY created_at DESC, id DESC`,
        [vendorId],
      );
      return result.rows.map(mapStoreConnectionRow);
    } finally {
      client.release();
    }
  }

  async listForAdmin(input: Parameters<DropshipStoreConnectionRepository["listForAdmin"]>[0]): Promise<DropshipAdminStoreConnectionListResult> {
    const filters = buildAdminStoreConnectionFilters(input);
    const offset = (input.page - 1) * input.limit;
    const result = await this.dbPool.query<AdminStoreConnectionRow>(
      `SELECT sc.id, sc.vendor_id, sc.platform, sc.external_account_id, sc.provider_environment,
              sc.external_account_identity_scheme, sc.external_account_verified_at,
              sc.external_display_name, sc.shop_domain, sc.access_token_ref,
              sc.refresh_token_ref, sc.token_expires_at,
              sc.status, sc.setup_status, sc.disconnect_reason, sc.disconnected_at,
              sc.grace_ends_at, sc.last_sync_at, sc.last_order_sync_at, sc.last_inventory_sync_at,
              sc.config, sc.created_at, sc.updated_at, ${withdrawalSummarySql},
              v.member_id AS vendor_member_id,
              v.business_name AS vendor_business_name,
              v.email AS vendor_email,
              v.status AS vendor_status,
              v.entitlement_status AS vendor_entitlement_status,
              slc.id AS listing_config_id,
              slc.is_active AS listing_config_active,
              slc.listing_mode AS listing_config_listing_mode,
              slc.inventory_mode AS listing_config_inventory_mode,
              slc.price_mode AS listing_config_price_mode,
              slc.required_config_keys AS listing_config_required_config_keys,
              slc.required_product_fields AS listing_config_required_product_fields,
              slc.updated_at AS listing_config_updated_at,
              COALESCE(check_counts.open_setup_check_count, 0) AS open_setup_check_count,
              COALESCE(check_counts.error_setup_check_count, 0) AS error_setup_check_count,
              COALESCE(check_counts.warning_setup_check_count, 0) AS warning_setup_check_count,
              COUNT(*) OVER() AS total_count
       FROM dropship.dropship_store_connections sc
       INNER JOIN dropship.dropship_vendors v ON v.id = sc.vendor_id
       LEFT JOIN dropship.dropship_store_listing_configs slc ON slc.store_connection_id = sc.id
       LEFT JOIN LATERAL (
         SELECT COUNT(*) AS open_setup_check_count,
                COUNT(*) FILTER (WHERE severity IN ('error','blocker')) AS error_setup_check_count,
                COUNT(*) FILTER (WHERE severity = 'warning') AS warning_setup_check_count
         FROM dropship.dropship_store_setup_checks ssc
         WHERE ssc.store_connection_id = sc.id
           AND ssc.resolved_at IS NULL
       ) check_counts ON true
       ${filters.whereSql}
       ORDER BY sc.updated_at DESC, sc.id DESC
       LIMIT $${filters.params.length + 1} OFFSET $${filters.params.length + 2}`,
      [...filters.params, input.limit, offset],
    );

    return {
      items: result.rows.map(mapAdminStoreConnectionRow),
      total: toSafeInteger(result.rows[0]?.total_count ?? 0, "store connection total count"),
      page: input.page,
      limit: input.limit,
    };
  }

  async countActiveByVendorId(vendorId: number): Promise<number> {
    const client = await this.dbPool.connect();
    try {
      return countActiveByVendorIdWithClient(client, vendorId);
    } finally {
      client.release();
    }
  }

  async hasReconnectableConnection(input: {
    vendorId: number;
    platform: DropshipSupportedStorePlatform;
  }): Promise<boolean> {
    const client = await this.dbPool.connect();
    try {
      return await hasReconnectableConnectionWithClient(client, input.vendorId, input.platform);
    } finally {
      client.release();
    }
  }

  async isMarketplaceIdentityBound(storeConnectionId: number): Promise<boolean> {
    const client = await this.dbPool.connect();
    try {
      return await isMarketplaceIdentityBoundWithClient(client, storeConnectionId);
    } finally {
      client.release();
    }
  }

  async withShopifyGrantLock<T>(
    shopDomain: string,
    work: (locked: Pick<DropshipStoreConnectionRepository, "connectStore" | "isMarketplaceIdentityBound">) => Promise<T>,
    expected: { vendorId: number; targetStoreConnectionId: number | null; updatedAt: Date | null },
  ): Promise<T> {
    return withShopifyGrantTransaction(this.dbPool, shopDomain, async client => {
      const existing = await lockStoreDestination(client, { ...expected, platform: "shopify", shopDomain });
      if (expected.targetStoreConnectionId !== null
        && (!existing || existing.platform !== "shopify" || existing.updated_at.getTime() !== expected.updatedAt?.getTime())) {
        throw new DropshipError("DROPSHIP_STORE_OAUTH_TARGET_CHANGED", "The selected store changed. Start authorization again.");
      }
      // Avoid retiring another vendor's current grant before the unique account
      // constraint could reject the callback. A withdrawal owns its existing grant.
      const conflict = await client.query(
        `SELECT 1 FROM dropship.dropship_store_connections sc
         WHERE sc.platform = 'shopify' AND (
           (sc.shop_domain = $1 AND sc.id IS DISTINCT FROM $2::integer)
           OR (sc.id = $2 AND EXISTS (
             SELECT 1 FROM dropship.dropship_store_withdrawals w
             WHERE w.store_connection_id = sc.id AND w.vendor_id = sc.vendor_id AND w.state <> 'finished'
           ))) LIMIT 1`,
        [shopDomain, existing?.id ?? null],
      );
      if (conflict.rows.length) {
        throw new DropshipError("DROPSHIP_STORE_OAUTH_TARGET_MISMATCH", "This Shopify store cannot be authorized here.");
      }
      let open = true;
      let persisted = false;
      try {
        return await work({
          isMarketplaceIdentityBound: async id => {
            if (!open || id !== existing?.id) throw new DropshipError("DROPSHIP_STORE_OAUTH_TARGET_MISMATCH", "Unexpected store.");
            return isMarketplaceIdentityBoundWithClient(client, id);
          },
          connectStore: async input => {
            if (!open || persisted || input.platform !== "shopify" || input.shopDomain !== shopDomain
              || input.vendorId !== expected.vendorId || input.targetStoreConnectionId !== expected.targetStoreConnectionId) {
              throw new DropshipError("DROPSHIP_STORE_OAUTH_TARGET_MISMATCH", "Unexpected Shopify grant destination.");
            }
            persisted = true;
            return persistStoreConnection(client, input, existing);
          },
        });
      } finally {
        open = false;
      }
    });
  }

  async connectStore(input: StoreGrantInput): Promise<DropshipStoreConnectionProfile> {
    const client = await this.dbPool.connect();
    try {
      await client.query("BEGIN");
      const existing = await lockStoreDestination(client, input);
      const connection = await persistStoreConnection(client, input, existing);
      await client.query("COMMIT");
      return connection;
    } catch (error) {
      await rollbackQuietly(client);
      throw error;
    } finally {
      client.release();
    }
  }

  async claimObservedProviderAccount(
    input: Parameters<DropshipStoreConnectionRepository["claimObservedProviderAccount"]>[0],
  ): Promise<DropshipObservedProviderAccountClaimResult> {
    const client = await this.dbPool.connect();
    try {
      await client.query("BEGIN");
      const existing = await findConnectionByIdAnyVendorForUpdate(client, input.storeConnectionId);
      if (!existing) {
        throw new DropshipError(
          "DROPSHIP_STORE_CONNECTION_NOT_FOUND",
          "Dropship store connection was not found.",
          { storeConnectionId: input.storeConnectionId },
        );
      }

      const isBound = await isMarketplaceIdentityBoundWithClient(client, input.storeConnectionId);
      const exactIdentity = existing.platform === input.platform
        && existing.provider_environment === input.providerEnvironment
        && existing.external_account_id === input.externalAccountId
        && existing.external_account_identity_scheme === input.externalAccountIdentityScheme;
      if (isBound && !exactIdentity) {
        throw new DropshipError(
          "DROPSHIP_STORE_MARKETPLACE_IDENTITY_BOUND",
          "This store connection is already registered to marketplace listings and its seller identity cannot be changed.",
          providerIdentityConflictContext(existing, input, true),
        );
      }

      const legacyIdentity = existing.external_account_identity_scheme === null
        || existing.external_account_identity_scheme === "legacy_username";
      if (!exactIdentity && !legacyIdentity) {
        throw new DropshipError(
          "DROPSHIP_STORE_IDENTITY_CLAIM_CONFLICT",
          "The observed marketplace seller identity conflicts with the stable identity already stored for this connection.",
          providerIdentityConflictContext(existing, input, isBound),
        );
      }
      const verifiedThroughObservation = exactIdentity
        && existing.external_account_verified_at !== null
        && existing.external_account_verified_at.getTime()
          >= input.observedAt.getTime();
      if (verifiedThroughObservation) {
        await client.query("COMMIT");
        return { connection: mapStoreConnectionRow(existing), claimed: false };
      }

      const result = await client.query<StoreConnectionRow>(
        `UPDATE dropship.dropship_store_connections
         SET external_account_id = $2,
             provider_environment = $3,
             external_account_identity_scheme = $4,
             external_account_verified_at = $5,
             updated_at = GREATEST(updated_at, $5)
         WHERE id = $1
         RETURNING id, vendor_id, platform, external_account_id, provider_environment,
                   external_account_identity_scheme, external_account_verified_at,
                   external_display_name, shop_domain,
                   access_token_ref, refresh_token_ref, token_expires_at, status, setup_status,
                   disconnect_reason, disconnected_at, grace_ends_at, last_sync_at, last_order_sync_at,
                   last_inventory_sync_at, config, created_at, updated_at`,
        [
          input.storeConnectionId,
          input.externalAccountId,
          input.providerEnvironment,
          input.externalAccountIdentityScheme,
          input.observedAt,
        ],
      );
      const updated = requiredRow(result.rows[0], "Observed provider account claim did not return a store connection.");
      await recordAuditEvent(client, {
        vendorId: updated.vendor_id,
        storeConnectionId: updated.id,
        eventType: exactIdentity
          ? "store_connection_provider_account_verified"
          : "store_connection_provider_account_claimed",
        actor: input.actor,
        payload: {
          classification: exactIdentity
            ? "durable_owner_identity_verification_refresh"
            : "durable_owner_identity_claim",
          previousProviderEnvironment: existing.provider_environment,
          providerEnvironment: updated.provider_environment,
          previousExternalAccountId: existing.external_account_id,
          externalAccountId: updated.external_account_id,
          previousIdentityScheme: existing.external_account_identity_scheme,
          identityScheme: updated.external_account_identity_scheme,
          marketplaceIdentityBound: isBound,
          idempotencyKey: input.idempotencyKey,
          observationHash: input.observationHash,
          correlationId: input.correlationId,
        },
        occurredAt: input.observedAt,
      });
      await client.query("COMMIT");
      return { connection: mapStoreConnectionRow(updated), claimed: true };
    } catch (error) {
      await rollbackQuietly(client);
      throw error;
    } finally {
      client.release();
    }
  }

  async recordPostConnectSetupSucceeded(
    input: Parameters<DropshipStoreConnectionRepository["recordPostConnectSetupSucceeded"]>[0],
  ): Promise<DropshipStoreConnectionProfile> {
    const client = await this.dbPool.connect();
    try {
      await client.query("BEGIN");
      const existing = await lockPostConnectGrant(client, input);

      await upsertPostConnectSetupCheck(client, {
        vendorId: input.vendorId,
        storeConnectionId: input.storeConnectionId,
        status: "passed",
        severity: "info",
        message: "Store post-connect setup completed.",
        details: { platform: input.platform },
        checkedAt: input.completedAt,
        resolvedAt: input.completedAt,
      });
      const hasOpenBlockers = await hasOpenStoreSetupBlockers(client, input.storeConnectionId);
      const nextSetupStatus = existing.status !== "connected"
        ? existing.setup_status
        : hasOpenBlockers ? "attention_required" : "ready";
      const updated = await updateStoreSetupStatus(client, {
        vendorId: input.vendorId,
        storeConnectionId: input.storeConnectionId,
        setupStatus: nextSetupStatus,
        updatedAt: input.completedAt,
      });
      await recordAuditEvent(client, {
        vendorId: input.vendorId,
        storeConnectionId: input.storeConnectionId,
        eventType: "store_post_connect_setup_completed",
        actor: { actorType: "system", actorId: "dropship_store_connection" },
        payload: {
          platform: input.platform,
          setupStatus: nextSetupStatus,
        },
        occurredAt: input.completedAt,
      });

      await client.query("COMMIT");
      return mapStoreConnectionRow(updated);
    } catch (error) {
      await rollbackQuietly(client);
      throw error;
    } finally {
      client.release();
    }
  }

  async recordPostConnectSetupFailed(
    input: Parameters<DropshipStoreConnectionRepository["recordPostConnectSetupFailed"]>[0],
  ): Promise<DropshipStoreConnectionProfile> {
    const client = await this.dbPool.connect();
    try {
      await client.query("BEGIN");
      const existing = await lockPostConnectGrant(client, input);

      await upsertPostConnectSetupCheck(client, {
        vendorId: input.vendorId,
        storeConnectionId: input.storeConnectionId,
        status: "failed",
        severity: "blocker",
        message: input.message,
        details: {
          platform: input.platform,
          errorCode: input.errorCode,
          retryable: input.retryable,
        },
        checkedAt: input.failedAt,
        resolvedAt: null,
      });
      const nextSetupStatus = existing.status === "connected"
        ? "attention_required"
        : existing.setup_status;
      const updated = await updateStoreSetupStatus(client, {
        vendorId: input.vendorId,
        storeConnectionId: input.storeConnectionId,
        setupStatus: nextSetupStatus,
        updatedAt: input.failedAt,
      });
      await recordAuditEvent(client, {
        vendorId: input.vendorId,
        storeConnectionId: input.storeConnectionId,
        eventType: "store_post_connect_setup_failed",
        actor: { actorType: "system", actorId: "dropship_store_connection" },
        severity: "warning",
        payload: {
          platform: input.platform,
          setupStatus: nextSetupStatus,
          errorCode: input.errorCode,
          retryable: input.retryable,
        },
        occurredAt: input.failedAt,
      });

      await client.query("COMMIT");
      return mapStoreConnectionRow(updated);
    } catch (error) {
      await rollbackQuietly(client);
      throw error;
    } finally {
      client.release();
    }
  }

  async disconnectStore(input: {
    withdrawManagedListings?: boolean;
    recheckWithdrawalId?: number;
    vendorId: number;
    storeConnectionId: number;
    reason: string;
    disconnectedAt: Date;
    graceEndsAt: Date;
    idempotencyKey: string;
  }): Promise<DropshipStoreConnectionProfile> {
    const client = await this.dbPool.connect();
    try {
      await client.query("BEGIN");
      await lockVendorConnections(client, input.vendorId);

      const existing = await findConnectionByIdForUpdate(client, input.vendorId, input.storeConnectionId);
      if (!existing) {
        throw new DropshipError("DROPSHIP_STORE_CONNECTION_NOT_FOUND", "Dropship store connection was not found.", {
          vendorId: input.vendorId,
          storeConnectionId: input.storeConnectionId,
        });
      }

      if (existing.status === "disconnected" || existing.status === "grace_period") {
        await client.query("COMMIT");
        return mapStoreConnectionRow(existing);
      }

      const withdrawal = await queueWithdrawal(client, {
        store: existing, recheckWithdrawalId: input.recheckWithdrawalId, now: input.disconnectedAt, reason: input.reason, key: input.idempotencyKey,
        actor: { actorType: "vendor", actorId: String(input.vendorId) }, consent: input.withdrawManagedListings === true,
        graceMs: input.graceEndsAt.getTime() - input.disconnectedAt.getTime(),
      });
      if (withdrawal) {
        await client.query("COMMIT");
        return { ...mapStoreConnectionRow(existing), withdrawal };
      }

      const result = await client.query<StoreConnectionRow>(
        `UPDATE dropship.dropship_store_connections
         SET status = 'grace_period',
             setup_status = 'attention_required',
             disconnect_reason = $3,
             disconnected_at = $4,
             grace_ends_at = $5,
             updated_at = $4
         WHERE id = $1 AND vendor_id = $2
         RETURNING id, vendor_id, platform, external_account_id, provider_environment,
                   external_account_identity_scheme, external_account_verified_at,
                   external_display_name, shop_domain,
                   access_token_ref, refresh_token_ref, token_expires_at, status, setup_status,
                   disconnect_reason, disconnected_at, grace_ends_at, last_sync_at, last_order_sync_at,
                   last_inventory_sync_at, config, created_at, updated_at`,
        [
          input.storeConnectionId,
          input.vendorId,
          input.reason,
          input.disconnectedAt,
          input.graceEndsAt,
        ],
      );
      await recordAuditEvent(client, {
        vendorId: input.vendorId,
        storeConnectionId: input.storeConnectionId,
        eventType: "store_connection_disconnect_started",
        payload: {
          reason: input.reason,
          graceEndsAt: input.graceEndsAt.toISOString(),
          idempotencyKey: input.idempotencyKey,
        },
        occurredAt: input.disconnectedAt,
      });

      await client.query("COMMIT");
      return mapStoreConnectionRow(requiredRow(result.rows[0], "Dropship store disconnect did not return a row."));
    } catch (error) {
      await rollbackQuietly(client);
      throw error;
    } finally {
      client.release();
    }
  }

  async disconnectStoreForAdmin(input: {
    withdrawManagedListings?: boolean;
    recheckWithdrawalId?: number;
    storeConnectionId: number;
    reason: string;
    disconnectedAt: Date;
    graceEndsAt: Date;
    idempotencyKey: string;
    actor: {
      actorType: "admin" | "system";
      actorId?: string;
    };
  }): Promise<DropshipStoreConnectionProfile> {
    const client = await this.dbPool.connect();
    try {
      await client.query("BEGIN");

      const vendorId = await findConnectionVendorId(client, input.storeConnectionId);
      if (vendorId === null) {
        throw new DropshipError("DROPSHIP_STORE_CONNECTION_NOT_FOUND", "Dropship store connection was not found.", {
          storeConnectionId: input.storeConnectionId,
        });
      }
      await lockVendorConnections(client, vendorId);

      const existing = await findConnectionByIdForUpdate(client, vendorId, input.storeConnectionId);
      if (!existing) {
        throw new DropshipError("DROPSHIP_STORE_CONNECTION_NOT_FOUND", "Dropship store connection was not found.", {
          storeConnectionId: input.storeConnectionId,
        });
      }

      if (existing.status === "disconnected" || existing.status === "grace_period") {
        await client.query("COMMIT");
        return mapStoreConnectionRow(existing);
      }

      const withdrawal = await queueWithdrawal(client, {
        store: existing, recheckWithdrawalId: input.recheckWithdrawalId, now: input.disconnectedAt, reason: input.reason, key: input.idempotencyKey,
        actor: input.actor, consent: input.withdrawManagedListings === true,
        graceMs: input.graceEndsAt.getTime() - input.disconnectedAt.getTime(),
      });
      if (withdrawal) {
        await client.query("COMMIT");
        return { ...mapStoreConnectionRow(existing), withdrawal };
      }

      const result = await client.query<StoreConnectionRow>(
        `UPDATE dropship.dropship_store_connections
         SET status = 'grace_period',
             setup_status = 'attention_required',
             disconnect_reason = $2,
             disconnected_at = $3,
             grace_ends_at = $4,
             updated_at = $3
         WHERE id = $1
         RETURNING id, vendor_id, platform, external_account_id, provider_environment,
                   external_account_identity_scheme, external_account_verified_at,
                   external_display_name, shop_domain,
                   access_token_ref, refresh_token_ref, token_expires_at, status, setup_status,
                   disconnect_reason, disconnected_at, grace_ends_at, last_sync_at, last_order_sync_at,
                   last_inventory_sync_at, config, created_at, updated_at`,
        [
          input.storeConnectionId,
          input.reason,
          input.disconnectedAt,
          input.graceEndsAt,
        ],
      );

      const updated = requiredRow(result.rows[0], "Admin dropship store disconnect did not return a row.");
      await recordAuditEvent(client, {
        vendorId,
        storeConnectionId: updated.id,
        eventType: "store_connection_admin_disconnect_started",
        actor: input.actor,
        severity: "warning",
        payload: {
          reason: input.reason,
          graceEndsAt: input.graceEndsAt.toISOString(),
          idempotencyKey: input.idempotencyKey,
          previousStatus: existing.status,
        },
        occurredAt: input.disconnectedAt,
      });

      await client.query("COMMIT");
      return mapStoreConnectionRow(updated);
    } catch (error) {
      await rollbackQuietly(client);
      throw error;
    } finally {
      client.release();
    }
  }

  async expireGracePeriodConnections(input: {
    now: Date;
    limit: number;
  }): Promise<number> {
    const client = await this.dbPool.connect();
    try {
      await client.query("BEGIN");
      const due = await client.query<{ id: number; vendor_id: number; grace_ends_at: Date | null }>(
        `SELECT id, vendor_id, grace_ends_at
         FROM dropship.dropship_store_connections
         WHERE status = 'grace_period'
           AND grace_ends_at IS NOT NULL
           AND grace_ends_at <= $1
         ORDER BY grace_ends_at ASC, id ASC
         LIMIT $2
         FOR UPDATE SKIP LOCKED`,
        [input.now, input.limit],
      );
      if (due.rows.length === 0) {
        await client.query("COMMIT");
        return 0;
      }

      const ids = due.rows.map((row) => row.id);
      await client.query(
        `UPDATE dropship.dropship_store_connections
         SET status = 'disconnected',
             access_token_ref = NULL,
             refresh_token_ref = NULL,
             token_expires_at = NULL,
             updated_at = $2
         WHERE id = ANY($1::int[])`,
        [ids, input.now],
      );
      await client.query(
        `DELETE FROM dropship.dropship_store_connection_tokens
         WHERE store_connection_id = ANY($1::int[])`,
        [ids],
      );

      for (const row of due.rows) {
        await recordAuditEvent(client, {
          vendorId: row.vendor_id,
          storeConnectionId: row.id,
          eventType: "store_connection_disconnect_completed",
          actor: { actorType: "system" },
          payload: {
            graceEndsAt: row.grace_ends_at?.toISOString() ?? null,
            expiredAt: input.now.toISOString(),
          },
          occurredAt: input.now,
        });
      }

      await client.query("COMMIT");
      return due.rows.length;
    } catch (error) {
      await rollbackQuietly(client);
      throw error;
    } finally {
      client.release();
    }
  }

  async updateOrderProcessingConfig(input: {
    storeConnectionId: number;
    defaultWarehouseId: number | null;
    actor: {
      actorType: "admin" | "system";
      actorId?: string;
    };
    idempotencyKey: string;
    updatedAt: Date;
  }): Promise<DropshipStoreConnectionProfile> {
    const client = await this.dbPool.connect();
    try {
      await client.query("BEGIN");
      const existing = await findConnectionByIdAnyVendorForUpdate(client, input.storeConnectionId);
      if (!existing) {
        throw new DropshipError(
          "DROPSHIP_STORE_CONNECTION_NOT_FOUND",
          "Dropship store connection was not found.",
          { storeConnectionId: input.storeConnectionId },
        );
      }

      const nextConfig = mergeOrderProcessingConfig(existing.config ?? {}, {
        defaultWarehouseId: input.defaultWarehouseId,
      });
      const result = await client.query<StoreConnectionRow>(
        `UPDATE dropship.dropship_store_connections
         SET config = $2::jsonb,
             updated_at = $3
         WHERE id = $1
         RETURNING id, vendor_id, platform, external_account_id, provider_environment,
                   external_account_identity_scheme, external_account_verified_at,
                   external_display_name, shop_domain,
                   access_token_ref, refresh_token_ref, token_expires_at, status, setup_status,
                   disconnect_reason, disconnected_at, grace_ends_at, last_sync_at, last_order_sync_at,
                   last_inventory_sync_at, config, created_at, updated_at`,
        [
          input.storeConnectionId,
          JSON.stringify(nextConfig),
          input.updatedAt,
        ],
      );
      const updated = requiredRow(
        result.rows[0],
        "Dropship store order processing config update did not return a row.",
      );
      await recordAuditEvent(client, {
        vendorId: updated.vendor_id,
        storeConnectionId: updated.id,
        eventType: "store_order_processing_config_updated",
        actor: input.actor,
        payload: {
          idempotencyKey: input.idempotencyKey,
          previousDefaultWarehouseId: readOrderProcessingDefaultWarehouseId(existing.config ?? {}),
          defaultWarehouseId: input.defaultWarehouseId,
        },
        occurredAt: input.updatedAt,
      });

      await client.query("COMMIT");
      return mapStoreConnectionRow(updated);
    } catch (error) {
      await rollbackQuietly(client);
      throw error;
    } finally {
      client.release();
    }
  }

  async listSetupChecks(vendorId: number): Promise<Record<number, DropshipStoreConnectionSetupCheck[]>> {
    const client = await this.dbPool.connect();
    try {
      const result = await client.query<SetupCheckRow>(
        `SELECT store_connection_id, check_key, status, severity, message, last_checked_at, resolved_at
         FROM dropship.dropship_store_setup_checks
         WHERE vendor_id = $1 AND store_connection_id IS NOT NULL
         ORDER BY check_key ASC`,
        [vendorId],
      );
      const grouped: Record<number, DropshipStoreConnectionSetupCheck[]> = {};
      for (const row of result.rows) {
        if (row.store_connection_id === null) continue;
        grouped[row.store_connection_id] ??= [];
        grouped[row.store_connection_id].push({
          checkKey: row.check_key,
          status: row.status,
          severity: row.severity,
          message: row.message,
          lastCheckedAt: row.last_checked_at,
          resolvedAt: row.resolved_at,
        });
      }
      return grouped;
    } finally {
      client.release();
    }
  }
}

type StoreGrantInput = Parameters<DropshipStoreConnectionRepository["connectStore"]>[0];
type StoreDestination = Pick<StoreGrantInput, "vendorId" | "targetStoreConnectionId" | "platform" | "shopDomain">
  & Partial<Pick<StoreGrantInput, "externalAccountId" | "externalAccountIdentityScheme"
    | "providerEnvironment" | "externalAccountVerifiedAt">>;

async function lockStoreDestination(
  client: PoolClient,
  input: StoreDestination,
): Promise<StoreConnectionRow | null> {
  await lockVendorConnections(client, input.vendorId);

  const vendor = await lockVendorCapacity(client, input.vendorId);
  const existing = input.targetStoreConnectionId === null
    ? await findReusableConnection(client, input)
    : await findConnectionByIdForUpdate(client, input.vendorId, input.targetStoreConnectionId);

  const occupied = await client.query<{ id: number; platform: DropshipSupportedStorePlatform }>(
    `SELECT id, platform FROM dropship.dropship_store_connections
     WHERE vendor_id = $1 AND status = ANY($2::text[])`,
    [input.vendorId, ACTIVE_STORE_CONNECTION_STATUSES],
  );
  // A targeted refresh retains its slot. A fresh authorization must never
  // replace another live grant, even when a callback races a new connect.
  const otherStores = occupied.rows.filter((row) => row.id !== input.targetStoreConnectionId);
  assertVendorCanConnectStore({
    vendorStatus: vendor.status,
    activeConnectionCount: otherStores.length,
    includedConnectionLimit: vendor.included_store_connections,
  });
  if (otherStores.some((row) => row.platform === input.platform)) {
    throw new DropshipError(
      "DROPSHIP_STORE_CONNECTION_LIMIT_REACHED",
      "This platform already has an active store connection.",
      { vendorId: input.vendorId, platform: input.platform },
    );
  }
  return existing;
}

async function persistStoreConnection(
  client: PoolClient,
  input: StoreGrantInput,
  existing: StoreConnectionRow | null,
): Promise<DropshipStoreConnectionProfile> {
  assertOAuthMutationTarget(input, existing);
  // Shopify takes its grant lock by domain before the token exchange. A
  // recycled domain must never inherit the old shop's orders or configuration.
  if (existing && input.oauthIntent === "connect" && hasProviderIdentityChanged(existing, input)) {
    throw new DropshipError("DROPSHIP_STORE_OAUTH_ACCOUNT_MISMATCH",
      "This authorization does not match the previous store. Check the selected account.", { retryable: false });
  }
  if (
    existing
    && hasProviderIdentityChanged(existing, input)
    && await isMarketplaceIdentityBoundWithClient(client, existing.id)
  ) {
    throw marketplaceIdentityBoundMutationError(existing, input);
  }

  const connection = existing
    ? await updateConnection(client, existing.id, input)
    : await insertConnection(client, input);

  await replaceTokenRecords(client, connection.storeConnectionId, input.tokenRecords);
  await ensureDefaultListingConfigWithClient(client, {
    vendorId: input.vendorId,
    storeConnectionId: connection.storeConnectionId,
    platform: input.platform,
    actor: { actorType: "vendor", actorId: String(input.vendorId) },
    now: input.connectedAt,
  });
  await resolveStoreAuthHealthCheck(client, connection.storeConnectionId, input.connectedAt);
  await recordAuditEvent(client, {
    vendorId: input.vendorId,
    storeConnectionId: connection.storeConnectionId,
    eventType: existing ? "store_connection_reconnected" : "store_connection_connected",
    payload: {
      platform: input.platform,
      externalAccountId: input.externalAccountId,
      shopDomain: input.shopDomain,
      hasRefreshToken: input.refreshTokenRef !== null,
    },
    occurredAt: input.connectedAt,
  });
  return connection;
}

async function lockVendorConnections(client: PoolClient, vendorId: number): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock(hashtext('dropship_store_connection'), $1)", [vendorId]);
}

async function countActiveByVendorIdWithClient(client: PoolClient, vendorId: number): Promise<number> {
  const result = await client.query<CountRow>(
    `SELECT COUNT(*) AS count
     FROM dropship.dropship_store_connections
     WHERE vendor_id = $1
       AND status = ANY($2::text[])`,
    [vendorId, ACTIVE_STORE_CONNECTION_STATUSES],
  );
  return Number(result.rows[0]?.count ?? 0);
}

async function hasReconnectableConnectionWithClient(
  client: PoolClient,
  vendorId: number,
  platform: DropshipSupportedStorePlatform,
): Promise<boolean> {
  const result = await client.query<CountRow>(
    `SELECT COUNT(*) AS count
     FROM dropship.dropship_store_connections
     WHERE vendor_id = $1
       AND platform = $2
       AND status IN ('connected','needs_reauth','refresh_failed','grace_period','disconnected')`,
    [vendorId, platform],
  );
  return Number(result.rows[0]?.count ?? 0) > 0;
}

async function isMarketplaceIdentityBoundWithClient(
  client: PoolClient,
  storeConnectionId: number,
): Promise<boolean> {
  const result = await client.query<BooleanRow>(
    `SELECT EXISTS (
       SELECT 1 FROM marketplace.dropship_listing_scopes
       WHERE store_connection_id = $1
     ) AS value`,
    [storeConnectionId],
  );
  return result.rows[0]?.value === true;
}

function buildAdminStoreConnectionFilters(input: Parameters<DropshipStoreConnectionRepository["listForAdmin"]>[0]): {
  whereSql: string;
  params: unknown[];
} {
  const clauses: string[] = [];
  const params: unknown[] = [];

  if (input.statuses?.length) {
    params.push(input.statuses);
    clauses.push(`sc.status = ANY($${params.length}::text[])`);
  }
  if (input.platform) {
    params.push(input.platform);
    clauses.push(`sc.platform = $${params.length}`);
  }
  if (input.vendorId) {
    params.push(input.vendorId);
    clauses.push(`sc.vendor_id = $${params.length}`);
  }
  if (input.search) {
    params.push(`%${input.search}%`);
    clauses.push(`(
      sc.external_account_id ILIKE $${params.length}
      OR sc.external_display_name ILIKE $${params.length}
      OR sc.shop_domain ILIKE $${params.length}
      OR v.business_name ILIKE $${params.length}
      OR v.email ILIKE $${params.length}
      OR v.member_id ILIKE $${params.length}
    )`);
  }

  return {
    whereSql: clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "",
    params,
  };
}

async function findReusableConnection(
  client: PoolClient,
  destination: StoreDestination,
): Promise<StoreConnectionRow | null> {
  // All eBay sellers have a null shop_domain. Use the verified provider
  // identity, never a display name or the most recently disconnected row.
  const { vendorId, platform, shopDomain, externalAccountId, providerEnvironment } = destination;
  if (platform === "ebay" && (destination.externalAccountIdentityScheme !== "provider_user_id"
    || !externalAccountId?.trim() || !providerEnvironment
    || !Number.isFinite(destination.externalAccountVerifiedAt?.getTime()))) {
    throw new DropshipError("DROPSHIP_STORE_OAUTH_ACCOUNT_MISMATCH",
      "A verified seller is required to connect this account.", { retryable: false });
  }
  const result = await client.query<StoreConnectionRow>(
    `SELECT id, vendor_id, platform, external_account_id, provider_environment,
            external_account_identity_scheme, external_account_verified_at,
            external_display_name, shop_domain,
            access_token_ref, refresh_token_ref, token_expires_at, status, setup_status,
            disconnect_reason, disconnected_at, grace_ends_at, last_sync_at, last_order_sync_at,
            last_inventory_sync_at, config, created_at, updated_at
     FROM dropship.dropship_store_connections
     WHERE vendor_id = $1
       AND platform = $2
       AND status = 'disconnected'
       AND (
         (platform = 'shopify' AND shop_domain = $3)
         OR (platform = 'ebay' AND external_account_identity_scheme = 'provider_user_id'
             AND external_account_verified_at IS NOT NULL
             AND external_account_id = $4 AND provider_environment = $5)
       )
     LIMIT 2
     FOR UPDATE`,
    [vendorId, platform, shopDomain, externalAccountId ?? null, providerEnvironment ?? null],
  );
  if (result.rows.length > 1) {
    throw new DropshipError("DROPSHIP_STORE_OAUTH_TARGET_MISMATCH",
      "More than one prior connection matches. Select the exact store to reconnect.", { retryable: false });
  }
  return result.rows[0] ?? null;
}

interface LockedVendorCapacity {
  status: string;
  included_store_connections: number;
}

async function lockVendorCapacity(client: PoolClient, vendorId: number): Promise<LockedVendorCapacity> {
  const result = await client.query<LockedVendorCapacity>(
    `SELECT status, included_store_connections FROM dropship.dropship_vendors
     WHERE id = $1 FOR NO KEY UPDATE`,
    [vendorId],
  );
  const vendor = result.rows[0];
  if (!vendor) {
    throw new DropshipError("DROPSHIP_VENDOR_NOT_FOUND", "Store connection vendor not found.", { vendorId });
  }
  if (!Number.isSafeInteger(vendor.included_store_connections) || vendor.included_store_connections < 1) {
    throw new DropshipError("DROPSHIP_STORE_CONNECTION_LIMIT_INVALID", "Invalid store allowance.", { vendorId });
  }
  return vendor;
}

function assertOAuthMutationTarget(
  input: Parameters<DropshipStoreConnectionRepository["connectStore"]>[0],
  existing: StoreConnectionRow | null,
): void {
  if (input.oauthIntent === "connect") {
    if (input.targetStoreConnectionId !== null || input.expectedTargetConnectionUpdatedAt !== null) {
      throw new DropshipError(
        "DROPSHIP_STORE_OAUTH_TARGET_UNEXPECTED",
        "A new store authorization cannot target an existing store connection.",
      );
    }
    return;
  }

  if (
    input.targetStoreConnectionId === null
    || input.expectedTargetConnectionUpdatedAt === null
  ) {
    throw new DropshipError(
      "DROPSHIP_STORE_OAUTH_TARGET_REQUIRED",
      "An exact store connection target is required for reauthorization.",
      { oauthIntent: input.oauthIntent },
    );
  }
  if (
    existing === null
    || existing.id !== input.targetStoreConnectionId
    || existing.platform !== input.platform
    || !["connected", "needs_reauth", "refresh_failed", "grace_period", "disconnected"].includes(existing.status)
  ) {
    throw new DropshipError(
      "DROPSHIP_STORE_OAUTH_TARGET_MISMATCH",
      "The selected store connection is no longer available for this authorization.",
      {
        storeConnectionId: input.targetStoreConnectionId,
        platform: input.platform,
        oauthIntent: input.oauthIntent,
      },
    );
  }
  if (existing.updated_at.getTime() !== input.expectedTargetConnectionUpdatedAt.getTime()) {
    throw new DropshipError(
      "DROPSHIP_STORE_OAUTH_TARGET_CHANGED",
      "The selected store connection changed while authorization was in progress. Start again.",
      { storeConnectionId: input.targetStoreConnectionId },
    );
  }
}

// Provider work runs outside the transaction. A reconnect or uninstall can
// supersede either outcome before we acquire the row lock.
async function lockPostConnectGrant(
  client: PoolClient,
  input: {
    vendorId: number;
    storeConnectionId: number;
    platform: DropshipSupportedStorePlatform;
    expectedAccessTokenRef?: string;
  },
): Promise<StoreConnectionRow> {
  const existing = await findConnectionByIdForUpdate(client, input.vendorId, input.storeConnectionId);
  if (!existing) {
    throw new DropshipError("DROPSHIP_STORE_CONNECTION_NOT_FOUND", "Dropship store connection was not found.", {
      vendorId: input.vendorId,
      storeConnectionId: input.storeConnectionId,
    });
  }
  if (existing.platform !== input.platform) {
    throw new DropshipError("DROPSHIP_STORE_CONNECTION_PLATFORM_MISMATCH", "Dropship store connection platform did not match.", {
      vendorId: input.vendorId,
      storeConnectionId: input.storeConnectionId,
      expectedPlatform: input.platform,
      actualPlatform: existing.platform,
    });
  }
  if (input.platform === "shopify" && (input.expectedAccessTokenRef !== undefined || requireDropshipSandbox())
      && (existing.status !== "connected" || !input.expectedAccessTokenRef?.trim()
        || existing.access_token_ref !== input.expectedAccessTokenRef)) {
    throw new DropshipError("DROPSHIP_STORE_OAUTH_TARGET_CHANGED",
      "Shopify authorization changed before setup could be recorded.", { retryable: false });
  }
  return existing;
}

async function findConnectionByIdForUpdate(
  client: PoolClient,
  vendorId: number,
  storeConnectionId: number,
): Promise<StoreConnectionRow | null> {
  const result = await client.query<StoreConnectionRow>(
    `SELECT id, vendor_id, platform, external_account_id, provider_environment,
            external_account_identity_scheme, external_account_verified_at,
            external_display_name, shop_domain,
            access_token_ref, refresh_token_ref, token_expires_at, status, setup_status,
            disconnect_reason, disconnected_at, grace_ends_at, last_sync_at, last_order_sync_at,
            last_inventory_sync_at, config, created_at, updated_at
     FROM dropship.dropship_store_connections
     WHERE vendor_id = $1 AND id = $2
     FOR UPDATE`,
    [vendorId, storeConnectionId],
  );
  return result.rows[0] ?? null;
}

async function findConnectionVendorId(
  client: PoolClient,
  storeConnectionId: number,
): Promise<number | null> {
  const result = await client.query<{ vendor_id: number }>(
    `SELECT vendor_id
     FROM dropship.dropship_store_connections
     WHERE id = $1`,
    [storeConnectionId],
  );
  return result.rows[0]?.vendor_id ?? null;
}

async function findConnectionByIdAnyVendorForUpdate(
  client: PoolClient,
  storeConnectionId: number,
): Promise<StoreConnectionRow | null> {
  const result = await client.query<StoreConnectionRow>(
    `SELECT id, vendor_id, platform, external_account_id, provider_environment,
            external_account_identity_scheme, external_account_verified_at,
            external_display_name, shop_domain,
            access_token_ref, refresh_token_ref, token_expires_at, status, setup_status,
            disconnect_reason, disconnected_at, grace_ends_at, last_sync_at, last_order_sync_at,
            last_inventory_sync_at, config, created_at, updated_at
     FROM dropship.dropship_store_connections
     WHERE id = $1
     FOR UPDATE`,
    [storeConnectionId],
  );
  return result.rows[0] ?? null;
}

async function insertConnection(
  client: PoolClient,
  input: Parameters<DropshipStoreConnectionRepository["connectStore"]>[0],
): Promise<DropshipStoreConnectionProfile> {
  const result = await client.query<StoreConnectionRow>(
    `INSERT INTO dropship.dropship_store_connections
       (vendor_id, platform, external_account_id, provider_environment,
        external_account_identity_scheme, external_account_verified_at,
        external_display_name, shop_domain,
        access_token_ref, refresh_token_ref, token_expires_at, status, setup_status,
        disconnect_reason, disconnected_at, grace_ends_at, config, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'connected', 'pending',
             NULL, NULL, NULL, $12::jsonb, $13, $13)
     RETURNING id, vendor_id, platform, external_account_id, provider_environment,
               external_account_identity_scheme, external_account_verified_at,
               external_display_name, shop_domain,
               access_token_ref, refresh_token_ref, token_expires_at, status, setup_status,
               disconnect_reason, disconnected_at, grace_ends_at, last_sync_at, last_order_sync_at,
               last_inventory_sync_at, config, created_at, updated_at`,
    [
      input.vendorId,
      input.platform,
      input.externalAccountId,
      input.providerEnvironment,
      input.externalAccountIdentityScheme,
      input.externalAccountVerifiedAt,
      input.externalDisplayName,
      input.shopDomain,
      input.accessTokenRef,
      input.refreshTokenRef,
      input.tokenExpiresAt,
      JSON.stringify(input.config),
      input.connectedAt,
    ],
  );
  return mapStoreConnectionRow(requiredRow(result.rows[0], "Dropship store connection insert did not return a row."));
}

async function updateConnection(
  client: PoolClient,
  storeConnectionId: number,
  input: Parameters<DropshipStoreConnectionRepository["connectStore"]>[0],
): Promise<DropshipStoreConnectionProfile> {
  const result = await client.query<StoreConnectionRow>(
    `UPDATE dropship.dropship_store_connections
     SET external_account_id = $3,
         provider_environment = $4,
         external_account_identity_scheme = $5,
         external_account_verified_at = $6,
         external_display_name = $7,
         shop_domain = $8,
         access_token_ref = $9,
         refresh_token_ref = $10,
         token_expires_at = $11,
         status = 'connected',
         setup_status = 'pending',
         disconnect_reason = NULL,
         disconnected_at = NULL,
         grace_ends_at = NULL,
         config = COALESCE(config, '{}'::jsonb) || $12::jsonb,
         updated_at = $13
     WHERE id = $1 AND vendor_id = $2
     RETURNING id, vendor_id, platform, external_account_id, provider_environment,
               access_token_ref, refresh_token_ref, token_expires_at, status, setup_status,
               external_account_identity_scheme, external_account_verified_at,
               external_display_name, shop_domain,
               disconnect_reason, disconnected_at, grace_ends_at, last_sync_at, last_order_sync_at,
               last_inventory_sync_at, config, created_at, updated_at`,
    [
      storeConnectionId,
      input.vendorId,
      input.externalAccountId,
      input.providerEnvironment,
      input.externalAccountIdentityScheme,
      input.externalAccountVerifiedAt,
      input.externalDisplayName,
      input.shopDomain,
      input.accessTokenRef,
      input.refreshTokenRef,
      input.tokenExpiresAt,
      JSON.stringify(input.config),
      input.connectedAt,
    ],
  );
  return mapStoreConnectionRow(requiredRow(result.rows[0], "Dropship store connection update did not return a row."));
}

async function updateStoreSetupStatus(
  client: PoolClient,
  input: {
    vendorId: number;
    storeConnectionId: number;
    setupStatus: string;
    updatedAt: Date;
  },
): Promise<StoreConnectionRow> {
  const result = await client.query<StoreConnectionRow>(
    `UPDATE dropship.dropship_store_connections
     SET setup_status = $3,
         updated_at = $4
     WHERE id = $1 AND vendor_id = $2
     RETURNING id, vendor_id, platform, external_account_id, provider_environment,
               external_account_identity_scheme, external_account_verified_at,
               external_display_name, shop_domain,
               access_token_ref, refresh_token_ref, token_expires_at, status, setup_status,
               disconnect_reason, disconnected_at, grace_ends_at, last_sync_at, last_order_sync_at,
               last_inventory_sync_at, config, created_at, updated_at`,
    [
      input.storeConnectionId,
      input.vendorId,
      input.setupStatus,
      input.updatedAt,
    ],
  );
  return requiredRow(result.rows[0], "Dropship store setup status update did not return a row.");
}

async function upsertPostConnectSetupCheck(
  client: PoolClient,
  input: {
    vendorId: number;
    storeConnectionId: number;
    status: "passed" | "failed";
    severity: "info" | "blocker";
    message: string;
    details: Record<string, unknown>;
    checkedAt: Date;
    resolvedAt: Date | null;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO dropship.dropship_store_setup_checks
      (vendor_id, store_connection_id, check_key, status, severity, message, details,
       last_checked_at, resolved_at, created_at, updated_at)
     VALUES ($1, $2, 'post_connect_setup', $3, $4, $5, $6::jsonb, $7, $8, $7, $7)
     ON CONFLICT (store_connection_id, check_key) WHERE store_connection_id IS NOT NULL
     DO UPDATE SET status = EXCLUDED.status,
                   severity = EXCLUDED.severity,
                   message = EXCLUDED.message,
                   details = EXCLUDED.details,
                   last_checked_at = EXCLUDED.last_checked_at,
                   resolved_at = EXCLUDED.resolved_at,
                   updated_at = EXCLUDED.updated_at`,
    [
      input.vendorId,
      input.storeConnectionId,
      input.status,
      input.severity,
      input.message,
      JSON.stringify(input.details),
      input.checkedAt,
      input.resolvedAt,
    ],
  );
}

async function replaceTokenRecords(
  client: PoolClient,
  storeConnectionId: number,
  tokenRecords: DropshipStoreConnectionTokenRecord[],
): Promise<void> {
  await client.query(
    `DELETE FROM dropship.dropship_store_connection_tokens WHERE store_connection_id = $1`,
    [storeConnectionId],
  );

  for (const tokenRecord of tokenRecords) {
    await client.query(
      `INSERT INTO dropship.dropship_store_connection_tokens
        (store_connection_id, token_kind, token_ref, key_id, ciphertext, iv, auth_tag, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        storeConnectionId,
        tokenRecord.tokenKind,
        tokenRecord.tokenRef,
        tokenRecord.keyId,
        tokenRecord.ciphertext,
        tokenRecord.iv,
        tokenRecord.authTag,
        tokenRecord.expiresAt,
      ],
    );
  }
}

async function recordAuditEvent(
  client: PoolClient,
  input: {
    vendorId: number;
    storeConnectionId: number;
    eventType: string;
    actor?: {
      actorType: "vendor" | "admin" | "user" | "service" | "system";
      actorId?: string;
    };
    severity?: "info" | "warning" | "error";
    payload: Record<string, unknown>;
    occurredAt: Date;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO dropship.dropship_audit_events
      (vendor_id, store_connection_id, entity_type, entity_id, event_type, actor_type, actor_id, severity, payload, created_at)
     VALUES ($1, $2, 'dropship_store_connection', $3, $4, $5, $6, $7, $8::jsonb, $9)`,
    [
      input.vendorId,
      input.storeConnectionId,
      String(input.storeConnectionId),
      input.eventType,
      input.actor?.actorType ?? "vendor",
      input.actor?.actorId ?? String(input.vendorId),
      input.severity ?? "info",
      JSON.stringify(input.payload),
      input.occurredAt,
    ],
  );
}

async function resolveStoreAuthHealthCheck(
  client: PoolClient,
  storeConnectionId: number,
  now: Date,
): Promise<void> {
  await client.query(
    `UPDATE dropship.dropship_store_setup_checks
     SET status = 'passed',
         severity = 'info',
         message = 'Store authorization is healthy.',
         resolved_at = $2,
         last_checked_at = $2,
         updated_at = $2
     WHERE store_connection_id = $1
       AND check_key = 'store_auth_health'
       AND resolved_at IS NULL`,
    [storeConnectionId, now],
  );
}

function mapStoreConnectionRow(row: StoreConnectionRow): DropshipStoreConnectionProfile {
  return {
    ...(row.withdrawal ? { withdrawal: withdrawalSummary.parse(row.withdrawal) } : {}),
    storeConnectionId: row.id,
    vendorId: row.vendor_id,
    platform: row.platform,
    externalAccountId: row.external_account_id,
    providerEnvironment: row.provider_environment,
    externalAccountIdentityScheme: row.external_account_identity_scheme,
    externalAccountVerifiedAt: row.external_account_verified_at,
    externalDisplayName: row.external_display_name,
    shopDomain: row.shop_domain,
    status: row.status,
    setupStatus: row.setup_status,
    disconnectReason: row.disconnect_reason,
    disconnectedAt: row.disconnected_at,
    graceEndsAt: row.grace_ends_at,
    tokenExpiresAt: row.token_expires_at,
    hasAccessToken: row.access_token_ref !== null,
    hasRefreshToken: row.refresh_token_ref !== null,
    launchReady: isDropshipStoreConnectionLaunchReady({
      platform: row.platform,
      status: row.status,
      setupStatus: row.setup_status,
      hasAccessToken: row.access_token_ref !== null,
      hasRefreshToken: row.refresh_token_ref !== null,
    }),
    lastSyncAt: row.last_sync_at,
    lastOrderSyncAt: row.last_order_sync_at,
    lastInventorySyncAt: row.last_inventory_sync_at,
    orderProcessingConfig: {
      defaultWarehouseId: readOrderProcessingDefaultWarehouseId(row.config ?? {}),
    },
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapAdminStoreConnectionRow(row: AdminStoreConnectionRow): DropshipAdminStoreConnectionListItem {
  return {
    ...mapStoreConnectionRow(row),
    vendor: {
      vendorId: row.vendor_id,
      memberId: row.vendor_member_id,
      businessName: row.vendor_business_name,
      email: row.vendor_email,
      status: row.vendor_status,
      entitlementStatus: row.vendor_entitlement_status,
    },
    listingConfig: {
      isConfigured: row.listing_config_id !== null,
      isActive: row.listing_config_active === true,
      listingMode: row.listing_config_listing_mode,
      inventoryMode: row.listing_config_inventory_mode,
      priceMode: row.listing_config_price_mode,
      requiredConfigKeys: stringArrayFromJson(row.listing_config_required_config_keys),
      requiredProductFields: stringArrayFromJson(row.listing_config_required_product_fields),
      updatedAt: row.listing_config_updated_at,
    },
    setupCheckSummary: {
      openCount: toSafeInteger(row.open_setup_check_count, "open setup check count"),
      errorCount: toSafeInteger(row.error_setup_check_count, "error setup check count"),
      warningCount: toSafeInteger(row.warning_setup_check_count, "warning setup check count"),
    },
  };
}

function mergeOrderProcessingConfig(
  config: Record<string, unknown>,
  input: { defaultWarehouseId: number | null },
): Record<string, unknown> {
  const orderProcessing = isRecord(config.orderProcessing)
    ? { ...config.orderProcessing }
    : {};
  orderProcessing.defaultWarehouseId = input.defaultWarehouseId;
  return {
    ...config,
    orderProcessing,
  };
}

function readOrderProcessingDefaultWarehouseId(config: Record<string, unknown>): number | null {
  const value = isRecord(config.orderProcessing)
    ? config.orderProcessing.defaultWarehouseId
    : undefined;
  if (value === null || typeof value === "undefined" || value === "") {
    return null;
  }
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function hasProviderIdentityChanged(
  existing: StoreConnectionRow,
  input: Parameters<DropshipStoreConnectionRepository["connectStore"]>[0],
): boolean {
  return existing.platform !== input.platform
    || existing.provider_environment !== input.providerEnvironment
    || existing.external_account_id !== input.externalAccountId
    || existing.external_account_identity_scheme !== input.externalAccountIdentityScheme;
}

function marketplaceIdentityBoundMutationError(
  existing: StoreConnectionRow,
  input: Parameters<DropshipStoreConnectionRepository["connectStore"]>[0],
): DropshipError {
  return new DropshipError(
    "DROPSHIP_STORE_MARKETPLACE_IDENTITY_BOUND",
    "This store connection is registered to marketplace listings and cannot be changed to a different seller account.",
    {
      storeConnectionId: existing.id,
      oauthIntent: input.oauthIntent,
      ...providerIdentityConflictContext(existing, input, true),
    },
  );
}

function providerIdentityConflictContext(
  existing: StoreConnectionRow,
  requested: {
    platform: DropshipSupportedStorePlatform;
    providerEnvironment: string;
    externalAccountId: string | null;
    externalAccountIdentityScheme: string | null;
  },
  marketplaceIdentityBound: boolean,
): Record<string, unknown> {
  return {
    storeConnectionId: existing.id,
    currentPlatform: existing.platform,
    requestedPlatform: requested.platform,
    currentProviderEnvironment: existing.provider_environment,
    requestedProviderEnvironment: requested.providerEnvironment,
    currentExternalAccountId: existing.external_account_id,
    requestedExternalAccountId: requested.externalAccountId,
    currentIdentityScheme: existing.external_account_identity_scheme,
    requestedIdentityScheme: requested.externalAccountIdentityScheme,
    marketplaceIdentityBound,
    retryable: false,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function stringArrayFromJson(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    : [];
}

function requiredRow<T>(row: T | undefined, message: string): T {
  if (!row) {
    throw new Error(message);
  }
  return row;
}

function toSafeInteger(value: string | number, label: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`Dropship ${label} is outside the safe integer range.`);
  }
  return parsed;
}

async function rollbackQuietly(client: PoolClient): Promise<void> {
  try {
    await client.query("ROLLBACK");
  } catch {
    // Preserve the original error.
  }
}
