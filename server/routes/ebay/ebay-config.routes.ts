import { ebayPolicyScopeSchema } from "@shared/ebay-business-policies";
import { z } from "zod";
import { ebayBusinessPolicies } from "../../modules/channels/application/ebay-business-policies";
import { ebayCategoryMappingPatchSchema } from "../../modules/channels/application/ebay-business-policies.service";
import { ebayPolicyActor, sendEbayPolicyError } from "./ebay-business-policy-http";
import { readEbayConnectionHealth } from "../../modules/channels/application/ebay-connection-health";
import { publicationSelectionBusyIssue } from "../../modules/inventory-planning/publication-selection-work.api";
import { syncActiveListings } from "../../modules/channels/ebay-listing-sync.api";
import express, { type Request, type Response } from "express";
import { eq, and, sql, asc, isNotNull, inArray, isNull, desc } from "drizzle-orm";
import { db, pool } from "../../db";
import { requireAuth, requireInternalApiKey, requirePermission } from "../middleware";
import {
  channels,
  channelConnections,
  ebayOauthTokens,
  ebayCategoryMappings,
  products,
  productVariants,
  productTypes,
  inventoryLevels,
} from "@shared/schema";
import { getAuthService, getChannelConnection, getCached, setCache, ebayApiRequest, ebayApiRequestWithRateNotify, EBAY_CHANNEL_ID, atpService } from "./ebay-utils";
import {
  markEbayVariantListingPendingForRelist,
  setEbayVariantListingIntent,
  zeroEbayVariantListing,
} from "./ebay-listing-state";
import { updateCatalogProductEbayBrowseCategory } from "../../modules/catalog/ebay-product-metadata.api";
import {
  EbayStoreCategoriesApiError,
  syncEbayChannelStoreCategories,
  upsertEbayCategoryTypeListingEnabled,
} from "../../modules/channels/ebay-route-admin.api";
import { logger } from "../../platform/observability/logger";

export const router = express.Router();

  // -----------------------------------------------------------------------
  // GET /api/ebay/channel-config — Full eBay channel configuration
  // -----------------------------------------------------------------------
  router.get("/api/ebay/channel-config", requireAuth, requirePermission("channels", "view"), async (_req: Request, res: Response) => {
    try {
      const authService = getAuthService();

      // Report credentials for the same environment used by the live health check.
      // Without an OAuth configuration, neither stored environment is authoritative.
      const [tokenRow] = authService ? await (db as any)
        .select()
        .from(ebayOauthTokens)
        .where(and(eq(ebayOauthTokens.channelId, EBAY_CHANNEL_ID),
          eq(ebayOauthTokens.environment, authService.getEnvironment())))
        .limit(1) : [];

      // Channel
      const [channel] = await (db as any)
        .select()
        .from(channels)
        .where(eq(channels.id, EBAY_CHANNEL_ID))
        .limit(1);

      // Connection metadata (location, policies)
      const conn = await getChannelConnection();
      const metadata = (conn?.metadata as Record<string, any>) || {};

      const connectionHealth = tokenRow?.accessToken && authService
        ? await readEbayConnectionHealth(authService, EBAY_CHANNEL_ID)
        : { connectionHealth: "not_connected" as const, connectionIssue: null, ebayUsername: null };

      // Category mappings
      const mappings = await (db as any)
        .select()
        .from(ebayCategoryMappings)
        .where(eq(ebayCategoryMappings.channelId, EBAY_CHANNEL_ID));

      // Product types with product counts (stateless pool queries — no pinned PoolClient)
      const typesResult = await pool.query(`
        SELECT pt.id, pt.slug, pt.name, pt.sort_order,
               COUNT(p.id)::int AS product_count
        FROM product_types pt
        LEFT JOIN catalog.products p ON p.product_type = pt.slug AND p.is_active = true
        GROUP BY pt.id, pt.slug, pt.name, pt.sort_order
        ORDER BY pt.sort_order ASC
      `);

      // Build per-type aspect readiness: for each type that has a browse category,
      // check if all required aspects have corresponding type defaults
      const aspectReadiness: Record<string, { aspectsReady: boolean; missingRequiredCount: number }> = {};
      for (const m of mappings) {
        const slug = m.productTypeSlug || m.product_type_slug;
        const catId = m.ebayBrowseCategoryId || m.ebay_browse_category_id;
        if (!catId) continue;

        // Get required aspects for this category
        const reqResult = await pool.query(
          `SELECT aspect_name FROM ebay_category_aspects
           WHERE category_id = $1 AND aspect_required = true`,
          [catId],
        );
        if (reqResult.rows.length === 0) {
          // No cached aspects — check if ANY aspects exist for this category
          const anyAspects = await pool.query(
            `SELECT COUNT(*) as cnt FROM ebay_category_aspects WHERE category_id = $1`,
            [catId],
          );
          if (parseInt(anyAspects.rows[0].cnt) === 0) {
            // Aspects never fetched for this category — unknown state, not ready
            aspectReadiness[slug] = { aspectsReady: false, missingRequiredCount: -1 };
            continue;
          }
          // Aspects cached but none are required — genuinely ready
          aspectReadiness[slug] = { aspectsReady: true, missingRequiredCount: 0 };
          continue;
        }

        // Get filled type defaults for this slug
        const tdResult = await pool.query(
          `SELECT aspect_name FROM ebay_type_aspect_defaults
           WHERE product_type_slug = $1`,
          [slug],
        );
        const filledSet = new Set(tdResult.rows.map((r: any) => r.aspect_name));

        let missing = 0;
        for (const r of reqResult.rows) {
          if (!filledSet.has(r.aspect_name)) missing++;
        }
        aspectReadiness[slug] = { aspectsReady: missing === 0, missingRequiredCount: missing };
      }

      res.json({
        connected: !!tokenRow?.accessToken,
        channel: channel || null,
        ...connectionHealth,
        tokenInfo: tokenRow ? {
          accessTokenExpiresAt: tokenRow.accessTokenExpiresAt || tokenRow.access_token_expires_at,
          refreshTokenExpiresAt: tokenRow.refreshTokenExpiresAt || tokenRow.refresh_token_expires_at,
          lastRefreshedAt: tokenRow.lastRefreshedAt || tokenRow.last_refreshed_at,
          environment: tokenRow.environment,
        } : null,
        config: {
          marketplaceId: typeof metadata.marketplaceId === "string" && metadata.marketplaceId.trim()
            ? metadata.marketplaceId.trim()
            : "EBAY_US",
          merchantLocationKey: metadata.merchantLocationKey || null,
          fulfillmentPolicyId: metadata.fulfillmentPolicyId ?? null,
          returnPolicyId: metadata.returnPolicyId ?? null,
          paymentPolicyId: metadata.paymentPolicyId ?? null,
          merchantLocation: metadata.merchantLocation || null,
        },
        categoryMappings: mappings.map((m: any) => {
          const slug = m.productTypeSlug || m.product_type_slug;
          const readiness = aspectReadiness[slug];
          return {
            id: m.id,
            productTypeSlug: slug,
            ebayBrowseCategoryId: m.ebayBrowseCategoryId || m.ebay_browse_category_id,
            ebayBrowseCategoryName: m.ebayBrowseCategoryName || m.ebay_browse_category_name,
            ebayStoreCategoryId: m.ebayStoreCategoryId || m.ebay_store_category_id,
            ebayStoreCategoryName: m.ebayStoreCategoryName || m.ebay_store_category_name,
            fulfillmentPolicyOverride: m.fulfillmentPolicyOverride ?? m.fulfillment_policy_override ?? null,
            returnPolicyOverride: m.returnPolicyOverride ?? m.return_policy_override ?? null,
            paymentPolicyOverride: m.paymentPolicyOverride ?? m.payment_policy_override ?? null,
            listingEnabled: m.listingEnabled ?? m.listing_enabled ?? true,
            aspectsReady: readiness?.aspectsReady ?? null,
            missingRequiredCount: readiness?.missingRequiredCount ?? null,
          };
        }),
        productTypes: typesResult.rows,
        lastSyncAt: conn?.lastSyncAt || conn?.last_sync_at || null,
        syncStatus: conn?.syncStatus || conn?.sync_status || "never",
      });
    } catch (err: any) {
      logger.error("routes.ebay_config_routes", { message: "[eBay Channel Config] Error:", error: err.message });
      res.status(500).json({ error: err.message });
    }
  });

  // -----------------------------------------------------------------------

  // PUT /api/ebay/category-mapping — Save category mappings (batch upsert)
  // -----------------------------------------------------------------------
  router.put("/api/ebay/category-mapping", requireAuth, requirePermission("channels", "edit"), async (req: Request, res: Response) => {
    try {
      const { mappings, expectedScope } = z.object({ mappings: z.array(ebayCategoryMappingPatchSchema).max(500), expectedScope: ebayPolicyScopeSchema.optional() }).strict().parse(req.body);
      await ebayBusinessPolicies.saveCategoryMappings({ mappings, expectedScope, actor: ebayPolicyActor(req) });
      res.json({ success: true, message: `Saved ${mappings.length} category mapping(s)` });
    } catch (error) { sendEbayPolicyError(res, error); }
  });

  // -----------------------------------------------------------------------
  // POST /api/ebay/sync-store-categories — Create eBay store categories
  // -----------------------------------------------------------------------
  router.post("/api/ebay/sync-store-categories", requireAuth, requirePermission("channels", "edit"), async (req: Request, res: Response) => {
    try {
      const authService = getAuthService();
      if (!authService) {
        res.status(500).json({ error: "eBay OAuth not configured" });
        return;
      }

      const { productTypeNames } = req.body as { productTypeNames: string[] };
      if (!productTypeNames || !productTypeNames.length) {
        res.status(400).json({ error: "productTypeNames array is required" });
        return;
      }

      const accessToken = await authService.getAccessToken(EBAY_CHANNEL_ID);

      // Validate store category names — keep 30-char UI budget (within eBay's 35-char Stores API limit)
      const tooLong = productTypeNames.filter((name) => name.length > 30);
      if (tooLong.length > 0) {
        res.status(400).json({
          error: "Store category names must be 30 characters or less",
          invalidNames: tooLong.map((name) => ({ name, length: name.length })),
        });
        return;
      }

      const outcome = await syncEbayChannelStoreCategories({
        accessToken,
        environment: authService.getEnvironment(),
        productTypeNames,
      });

      res.json(outcome);
    } catch (err: any) {
      logger.error("routes.ebay_config_routes", {
        message: "[eBay Sync Store Categories] Error:",
        error: err?.message ?? String(err),
      });
      const status = err instanceof EbayStoreCategoriesApiError ? err.httpStatus : 500;
      res.status(status).json({
        success: false,
        error: err?.message || "Failed to sync eBay store categories",
      });
    }
  });


  // -----------------------------------------------------------------------
  // PUT /api/ebay/product-category/:productId — Set per-product category override
  // -----------------------------------------------------------------------
  router.put("/api/ebay/product-category/:productId", requireAuth, requirePermission("channels", "edit"), async (req: Request, res: Response) => {
    try {
      const productId = parseInt(req.params.productId);
      if (isNaN(productId)) {
        res.status(400).json({ error: "Invalid product ID" });
        return;
      }
      const { ebayBrowseCategoryId, ebayBrowseCategoryName } = req.body as {
        ebayBrowseCategoryId: string | null;
        ebayBrowseCategoryName: string | null;
      };
      await updateCatalogProductEbayBrowseCategory(
        productId,
        ebayBrowseCategoryId || null,
        ebayBrowseCategoryName || null,
        pool,
      );
      res.json({ success: true, productId, ebayBrowseCategoryId: ebayBrowseCategoryId || null, ebayBrowseCategoryName: ebayBrowseCategoryName || null });
    } catch (err: any) {
      logger.error("routes.ebay_config_routes", { message: "[eBay Product Category Override] Error:", error: err.message });
      res.status(500).json({ error: err.message });
    }
  });


  // -----------------------------------------------------------------------
  // PUT /api/ebay/variant-exclusion/:variantId — Toggle per-variant eBay exclusion
  // -----------------------------------------------------------------------
  router.put("/api/ebay/variant-exclusion/:variantId", requireAuth, requirePermission("channels", "edit"), async (req: Request, res: Response) => {
    try {
      const variantId = parseInt(req.params.variantId);
      if (isNaN(variantId)) {
        res.status(400).json({ error: "Invalid variant ID" });
        return;
      }
      const { excluded } = req.body as { excluded: boolean };
      if (typeof excluded !== "boolean") {
        res.status(400).json({ error: "excluded (boolean) is required" });
        return;
      }
      await setEbayVariantListingIntent(variantId, !excluded);

      if (!excluded) {
        await markEbayVariantListingPendingForRelist(variantId);
        res.json({
          success: true,
          variantId,
          excluded,
          remoteAction: "pending_relist",
        });
        return;
      }

      try {
        const remote = await zeroEbayVariantListing(variantId);
        res.json({ success: true, variantId, excluded, remote });
      } catch (remoteErr: any) {
        res.status(502).json({
          success: false,
          variantId,
          excluded,
          error: remoteErr.message,
          message: "Local eBay variant listing intent was saved, but remote eBay quantity update failed.",
        });
      }
    } catch (err: any) {
      logger.error("routes.ebay_config_routes", { message: "[eBay Variant Exclusion] Error:", error: err.message });
      const busy = publicationSelectionBusyIssue(err);
      if (busy) return res.status(409).json({ ...busy, error: busy.message });
      res.status(500).json({ error: err.message });
    }
  });


  // PUT /api/ebay/toggle-type-listing/:productTypeSlug — Toggle listingEnabled for a product type
  // -----------------------------------------------------------------------
  router.put("/api/ebay/toggle-type-listing/:productTypeSlug", requireAuth, requirePermission("channels", "edit"), async (req: Request, res: Response) => {
    try {
      const { productTypeSlug } = req.params;
      if (!productTypeSlug) {
        res.status(400).json({ error: "productTypeSlug is required" });
        return;
      }
      const { listingEnabled } = req.body as { listingEnabled: boolean };
      if (typeof listingEnabled !== "boolean") {
        res.status(400).json({ error: "listingEnabled (boolean) is required" });
        return;
      }

      await upsertEbayCategoryTypeListingEnabled(EBAY_CHANNEL_ID, productTypeSlug, listingEnabled, pool);
      res.json({ success: true, productTypeSlug, listingEnabled });
    } catch (err: any) {
      logger.error("routes.ebay_config_routes", { message: "[eBay Toggle Type Listing] Error:", error: err.message });
      const busy = publicationSelectionBusyIssue(err);
      if (busy) return res.status(409).json({ ...busy, error: busy.message });
      res.status(500).json({ error: err.message });
    }
  });
