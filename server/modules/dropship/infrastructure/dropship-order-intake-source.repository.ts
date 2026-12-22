import type { Pool, PoolClient } from "pg";
import { parseShopifyIntakePlan } from "../application/dropship-order-intake-service";
import { pool as defaultPool } from "../../../db";
import type { DropshipSourcePlatform } from "../../../../shared/schema/dropship.schema";
import { configuredShopifyTestStore } from "../domain/shopify-test-store";
import { DropshipError } from "../domain/errors";
import { assertSandboxShopifyGrant, sandboxShopifyId } from "./dropship-shopify-admin";

interface ShopifyUninstallInput {
  shopDomain: string;
  sandboxShopId?: string;
  signedShopId: string;
  signedShopDomain: string | null;
  occurredAt: Date;
  webhookId: string | null;
}

export interface DropshipOrderIntakeSourceStoreConnection {
  vendorId: number;
  storeConnectionId: number;
  platform: DropshipSourcePlatform;
  shopDomain: string | null;
  status: string;
  setupStatus?: string;
  /** Older Shopify grants predate the plan check. */
  partnerDevelopment?: boolean;
  accessTokenRef: string | null;
  externalAccountId: string | null;
}

export interface DropshipShopifyStoreUninstallResult {
  matched: boolean;
  changed: boolean;
  vendorId: number | null;
  storeConnectionId: number | null;
  previousStatus: string | null;
}

export interface DropshipOrderIntakeSourceRepository {
  findShopifyStoreConnectionByShopDomain(
    shopDomain: string,
  ): Promise<DropshipOrderIntakeSourceStoreConnection | null>;

  markShopifyStoreUninstalled(input: ShopifyUninstallInput): Promise<DropshipShopifyStoreUninstallResult>;
}

interface StoreConnectionRow {
  id: number;
  vendor_id: number;
  platform: DropshipSourcePlatform;
  shop_domain: string | null;
  status: string;
}

interface LockedShopifyStoreRow extends StoreConnectionRow {
  config: Record<string, unknown> | null;
  external_account_id: string | null;
  provider_environment: string | null;
  external_account_identity_scheme: string | null;
  external_account_verified_at: Date | null;
}

const ACTIVE_OR_RECOVERABLE_STORE_STATUSES = [
  "connected",
  "needs_reauth",
  "refresh_failed",
  "grace_period",
  "paused",
] as const;
const SHOPIFY_UNINSTALL_REASON = "Shopify app uninstalled.";

export class PgDropshipOrderIntakeSourceRepository implements DropshipOrderIntakeSourceRepository {
  constructor(
    private readonly dbPool: Pool = defaultPool,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  async findShopifyStoreConnectionByShopDomain(
    shopDomain: string,
  ): Promise<DropshipOrderIntakeSourceStoreConnection | null> {
    const result = await this.dbPool.query<StoreConnectionRow & {
      token_metadata: unknown; access_token_ref: string | null; external_account_id: string | null; setup_status: string;
    }>(
      `SELECT id, vendor_id, platform, shop_domain, status, setup_status, access_token_ref, external_account_id,
              config -> 'tokenMetadata' AS token_metadata
       FROM dropship.dropship_store_connections
       WHERE platform = 'shopify'
         AND LOWER(shop_domain) = LOWER($1)
         AND status = ANY($2::text[])
       ORDER BY
         CASE WHEN status = 'connected' THEN 0 ELSE 1 END,
         updated_at DESC,
         id DESC
       LIMIT 2`,
      [shopDomain, ACTIVE_OR_RECOVERABLE_STORE_STATUSES],
    );
    if (result.rows.length > 1) {
      throw new DropshipError(
        "DROPSHIP_SHOPIFY_STORE_CONNECTION_AMBIGUOUS",
        "More than one active or recoverable dropship Shopify store connection matches this shop domain.",
        {
          shopDomain,
          storeConnectionIds: result.rows.map((row) => row.id),
          retryable: false,
        },
      );
    }
    const row = result.rows[0];
    if (!row) return null;
    return {
      vendorId: row.vendor_id,
      storeConnectionId: row.id,
      platform: row.platform,
      shopDomain: row.shop_domain,
      status: row.status,
      setupStatus: row.setup_status,
      partnerDevelopment: parseShopifyIntakePlan(row.token_metadata, row.id),
      accessTokenRef: row.access_token_ref,
      externalAccountId: row.external_account_id,
    };
  }

  async markShopifyStoreUninstalled(input: ShopifyUninstallInput): Promise<DropshipShopifyStoreUninstallResult> {
    const sandboxId = sandboxShopifyId(input.shopDomain, this.env);
    if (sandboxId !== (input.sandboxShopId ?? null)) {
      throw new DropshipError("DROPSHIP_SANDBOX_SHOP_INVALID",
        "The signed Shopify uninstall must match the approved development shop.", { retryable: false });
    }
    const client = await this.dbPool.connect();
    try {
      await client.query("BEGIN");
      const result = await client.query<LockedShopifyStoreRow>(
        `SELECT id, vendor_id, platform, shop_domain, status, config, external_account_id,
                provider_environment, external_account_identity_scheme, external_account_verified_at
         FROM dropship.dropship_store_connections
         WHERE platform = 'shopify'
           AND LOWER(shop_domain) = LOWER($1)
           AND status = ANY($2::text[])
         ORDER BY
           CASE WHEN status = 'connected' THEN 0 ELSE 1 END,
           updated_at DESC,
           id DESC
         LIMIT 2
         FOR UPDATE`,
        [input.shopDomain, ACTIVE_OR_RECOVERABLE_STORE_STATUSES],
      );
      if (result.rows.length > 1) {
        throw new DropshipError(
          "DROPSHIP_SHOPIFY_STORE_CONNECTION_AMBIGUOUS",
          "More than one active or recoverable dropship Shopify store connection matches this shop domain.",
          {
            shopDomain: input.shopDomain,
            storeConnectionIds: result.rows.map((row) => row.id),
            retryable: false,
          },
        );
      }

      const existing = result.rows[0];
      if (!existing) {
        await client.query("COMMIT");
        return {
          matched: false,
          changed: false,
          vendorId: null,
          storeConnectionId: null,
          previousStatus: null,
        };
      }

      // Check the grant under the same row lock that protects token removal.
      // An earlier domain lookup cannot exclude a stale or reassigned shop.
      if (sandboxId !== null) {
        if (existing.shop_domain !== input.shopDomain || existing.external_account_id !== sandboxId
          || existing.provider_environment !== "production" || existing.external_account_identity_scheme !== "provider_user_id"
          || !(existing.external_account_verified_at instanceof Date)
          || !(existing.external_account_verified_at.getTime() <= input.occurredAt.getTime())) {
          throw new DropshipError("DROPSHIP_SANDBOX_GRANT_INVALID",
            "The locked Shopify grant does not match the signed uninstall.", { retryable: false });
        }
        assertSandboxShopifyGrant(existing.shop_domain, existing.external_account_id, existing.config ?? {}, this.env);
      }

      const target = configuredShopifyTestStore(this.env);
      const pinned = target && (existing.shop_domain === target.shopDomain || existing.external_account_id === target.shopId);
      if (!/^[1-9][0-9]{0,19}$/.test(input.signedShopId)
        || (input.signedShopDomain !== null && input.signedShopDomain !== existing.shop_domain)
        || (existing.external_account_id === null
          ? input.signedShopDomain !== input.shopDomain
          : existing.external_account_id !== input.signedShopId)
        || (pinned && (existing.vendor_id !== target.vendorId || input.signedShopDomain !== target.shopDomain
          || existing.external_account_id !== target.shopId
          || parseShopifyIntakePlan(existing.config?.tokenMetadata ?? null, existing.id) !== true))) {
        throw new DropshipError("DROPSHIP_SHOPIFY_WEBHOOK_UNAUTHORIZED",
          "Shopify uninstall identity does not match the current connection.", { retryable: false });
      }

      await client.query(
        `UPDATE dropship.dropship_store_connections
         SET status = 'disconnected',
             setup_status = 'attention_required',
             access_token_ref = NULL,
             refresh_token_ref = NULL,
             token_expires_at = NULL,
             disconnect_reason = $2,
             disconnected_at = $3,
             grace_ends_at = NULL,
             config = COALESCE(config, '{}'::jsonb) || $4::jsonb,
             updated_at = $3
         WHERE id = $1`,
        [
          existing.id,
          SHOPIFY_UNINSTALL_REASON,
          input.occurredAt,
          JSON.stringify({
            shopifyUninstalledAt: input.occurredAt.toISOString(),
            shopifyUninstallWebhookId: input.webhookId,
          }),
        ],
      );
      await client.query(
        `DELETE FROM dropship.dropship_store_connection_tokens
         WHERE store_connection_id = $1`,
        [existing.id],
      );
      await recordShopifyStoreUninstallAuditEvent(client, {
        vendorId: existing.vendor_id,
        storeConnectionId: existing.id,
        shopDomain: input.shopDomain,
        previousStatus: existing.status,
        webhookId: input.webhookId,
        occurredAt: input.occurredAt,
      });
      await client.query("COMMIT");
      return {
        matched: true,
        changed: true,
        vendorId: existing.vendor_id,
        storeConnectionId: existing.id,
        previousStatus: existing.status,
      };
    } catch (error) {
      await rollbackQuietly(client);
      throw error;
    } finally {
      client.release();
    }
  }
}

async function recordShopifyStoreUninstallAuditEvent(
  client: PoolClient,
  input: {
    vendorId: number;
    storeConnectionId: number;
    shopDomain: string;
    previousStatus: string;
    webhookId: string | null;
    occurredAt: Date;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO dropship.dropship_audit_events
      (vendor_id, store_connection_id, entity_type, entity_id, event_type,
       actor_type, actor_id, severity, payload, created_at)
     VALUES ($1, $2, 'dropship_store_connection', $3, 'shopify_app_uninstalled',
             'system', 'shopify_webhook', 'warning', $4::jsonb, $5)`,
    [
      input.vendorId,
      input.storeConnectionId,
      String(input.storeConnectionId),
      JSON.stringify({
        shopDomain: input.shopDomain,
        previousStatus: input.previousStatus,
        status: "disconnected",
        webhookId: input.webhookId,
      }),
      input.occurredAt,
    ],
  );
}

async function rollbackQuietly(client: PoolClient): Promise<void> {
  try {
    await client.query("ROLLBACK");
  } catch {
    // Preserve the original error.
  }
}
