import { sql } from "drizzle-orm";
import { readIntegerCents, readIntegerMills } from "@shared/money-read";
import { centsToMills } from "@shared/utils/money";
import { parseDecimalDollarsToCents, parsePercentToBps } from "../domain/unit-economics";

export interface RawCatalogVariantSnapshot {
  variantId: number;
  productId: number;
  baseSku: string;
  productName: string;
  category: string | null;
  shopifyProductId: string | null;
  sku: string;
  variantName: string;
  uomType: string | null;
  hierarchyLevel: number;
  unitsPerVariant: number;
  shopifyVariantId: string | null;
  catalogPriceCents: number | null;
  avgCostMills: number | null;
  lastCostMills: number | null;
  standardCostMills: number | null;
}

export interface RawActiveLotSnapshot {
  lotId: number;
  lotNumber: string;
  productId: number;
  variantId: number;
  variantSku: string;
  unitsPerVariant: number;
  qtyOnHand: number;
  qtyReceived: number | null;
  receivedAt: string | null;
  locationCode?: string | null;
  locationType?: string | null;
  poUnitCostMills: number;
  landedCostMills: number;
  totalUnitCostMills: number;
  costProvisional: boolean;
  costSource: string | null;
  purchaseOrderId: number | null;
  poNumber: string | null;
  inboundShipmentId: number | null;
  shipmentNumber: string | null;
}

export interface RawMembershipPlanSnapshot {
  planId: string;
  name: string;
  internalName?: string | null;
  defaultDiscountBps: number;
  primaryColor: string | null;
  includesDropship: boolean;
  priorityModifier: number;
}

export interface RawPlanOverrideSnapshot {
  planId: string;
  shopifyVariantId: string;
  overrideType: string | null;
  fixedPrice: string | null;
  discountPercent: string | null;
}

export interface RawSold30dVariantSnapshot {
  variantId: number;
  unitsSold: number;
  netRevenueCents: number;
  recordedCogsCents: number;
}

export interface UnitEconomicsSnapshot {
  variants: RawCatalogVariantSnapshot[];
  lots: RawActiveLotSnapshot[];
  shopifyPricesByNumericVariantId: Map<string, number>;
  plans: RawMembershipPlanSnapshot[];
  overrides: RawPlanOverrideSnapshot[];
  excludedCollectionsByPlan: Map<string, Set<string>>;
  collectionsByNumericProductId: Map<string, Set<string>>;
  sold30dByVariantId: Map<number, RawSold30dVariantSnapshot>;
}

async function safeOptionalQuery<T = Record<string, any>>(
  tx: any,
  savepointName: string,
  statement: ReturnType<typeof sql>,
): Promise<T[]> {
  await tx.execute(sql.raw(`SAVEPOINT ${savepointName}`));
  try {
    const res = await tx.execute(statement);
    await tx.execute(sql.raw(`RELEASE SAVEPOINT ${savepointName}`));
    return (res.rows ?? []) as T[];
  } catch {
    await tx.execute(sql.raw(`ROLLBACK TO SAVEPOINT ${savepointName}`));
    await tx.execute(sql.raw(`RELEASE SAVEPOINT ${savepointName}`));
    return [];
  }
}

function resolveOptionalMills(
  millsRaw: unknown,
  centsRaw: unknown,
  label: string,
): number | null {
  if (millsRaw != null) {
    const mills = readIntegerMills(millsRaw, `${label}_mills`, true);
    if (mills > 0) return mills;
  }
  if (centsRaw != null) {
    const cents = readIntegerCents(centsRaw, `${label}_cents`, true);
    if (cents > 0) return centsToMills(cents);
  }
  if (millsRaw != null) return readIntegerMills(millsRaw, `${label}_mills`, true);
  if (centsRaw != null) return centsToMills(readIntegerCents(centsRaw, `${label}_cents`, true));
  return null;
}

export async function readUnitEconomicsSnapshot(dbClient: any): Promise<UnitEconomicsSnapshot> {
  return dbClient.transaction(async (tx: any) => {
    const catalogRes = await tx.execute(sql`
      SELECT
        pv.id AS variant_id,
        pv.product_id,
        COALESCE(p.sku, pv.sku) AS base_sku,
        p.name AS product_name,
        p.category,
        p.shopify_product_id::text AS shopify_product_id,
        pv.sku,
        pv.name AS variant_name,
        pv.uom_type,
        COALESCE(pv.hierarchy_level, 1) AS hierarchy_level,
        GREATEST(COALESCE(pv.units_per_variant, 1), 1) AS units_per_variant,
        pv.shopify_variant_id::text AS shopify_variant_id,
        pv.price_cents,
        pv.avg_cost_mills,
        pv.avg_cost_cents,
        pv.last_cost_mills,
        pv.last_cost_cents,
        pv.standard_cost_mills,
        pv.standard_cost_cents
      FROM catalog.product_variants pv
      INNER JOIN catalog.products p ON p.id = pv.product_id
      WHERE pv.is_active = true
        AND COALESCE(p.is_active, true) = true
        AND COALESCE(pv.sales_eligibility, 'sellable') = 'sellable'
      ORDER BY p.name ASC, pv.units_per_variant ASC, pv.id ASC
    `);

    const variants: RawCatalogVariantSnapshot[] = (catalogRes.rows ?? []).map((r: any) => ({
      variantId: Number(r.variant_id),
      productId: Number(r.product_id),
      baseSku: String(r.base_sku ?? r.sku ?? ""),
      productName: String(r.product_name ?? ""),
      category: r.category ? String(r.category) : null,
      shopifyProductId: r.shopify_product_id ? String(r.shopify_product_id) : null,
      sku: String(r.sku ?? ""),
      variantName: String(r.variant_name ?? r.sku ?? ""),
      uomType: r.uom_type ? String(r.uom_type) : null,
      hierarchyLevel: Math.max(1, Number(r.hierarchy_level ?? 1)),
      unitsPerVariant: Math.max(1, Number(r.units_per_variant ?? 1)),
      shopifyVariantId: r.shopify_variant_id ? String(r.shopify_variant_id) : null,
      catalogPriceCents:
        r.price_cents != null
          ? readIntegerCents(r.price_cents, "catalog.product_variants.price_cents", true)
          : null,
      avgCostMills: resolveOptionalMills(r.avg_cost_mills, r.avg_cost_cents, "variant_avg_cost"),
      lastCostMills: resolveOptionalMills(r.last_cost_mills, r.last_cost_cents, "variant_last_cost"),
      standardCostMills: resolveOptionalMills(
        r.standard_cost_mills,
        r.standard_cost_cents,
        "variant_std_cost",
      ),
    }));

    const lotRes = await tx.execute(sql`
      SELECT
        il.id AS lot_id,
        il.lot_number,
        pv.product_id,
        il.product_variant_id AS variant_id,
        pv.sku AS variant_sku,
        GREATEST(COALESCE(pv.units_per_variant, 1), 1) AS units_per_variant,
        il.qty_on_hand,
        il.qty_received,
        il.received_at,
        wl.code AS location_code,
        wl.location_type AS location_type,
        il.po_unit_cost_mills,
        il.po_unit_cost_cents,
        il.landed_cost_mills,
        il.landed_cost_cents,
        il.total_unit_cost_mills,
        il.total_unit_cost_cents,
        il.unit_cost_mills,
        il.unit_cost_cents,
        il.cost_provisional,
        il.cost_source,
        il.purchase_order_id,
        po.po_number,
        il.inbound_shipment_id,
        ish.shipment_number
      FROM inventory.inventory_lots il
      INNER JOIN catalog.product_variants pv ON pv.id = il.product_variant_id
      LEFT JOIN warehouse.warehouse_locations wl ON wl.id = il.warehouse_location_id
      LEFT JOIN procurement.purchase_orders po ON po.id = il.purchase_order_id
      LEFT JOIN procurement.inbound_shipments ish ON ish.id = il.inbound_shipment_id
      WHERE il.status = 'active' AND il.qty_on_hand > 0
      ORDER BY il.received_at ASC, il.id ASC
    `);

    const derivedLotIds = (lotRes.rows ?? [])
      .filter((r: any) => r.purchase_order_id == null || r.inbound_shipment_id == null)
      .map((r: any) => Number(r.lot_id))
      .filter((id: number) => Number.isInteger(id) && id > 0);

    const inheritedSourceByLotId = new Map<
      number,
      {
        purchaseOrderId: number | null;
        poNumber: string | null;
        inboundShipmentId: number | null;
        shipmentNumber: string | null;
      }
    >();

    if (derivedLotIds.length > 0) {
      const lineageRows = await safeOptionalQuery<{
        target_lot_id: number;
        purchase_order_id: number | null;
        po_number: string | null;
        inbound_shipment_id: number | null;
        shipment_number: string | null;
      }>(
        tx,
        "ue_lot_lineage_sources",
        sql`
          WITH RECURSIVE ancestors(target_lot_id, current_lot_id, depth) AS (
            SELECT edge.output_lot_id, edge.source_lot_id, 1
            FROM inventory.lot_cost_contributions edge
            WHERE edge.output_lot_id = ANY(${sql.param(derivedLotIds)}::int[])
            UNION
            SELECT a.target_lot_id, edge.source_lot_id, a.depth + 1
            FROM ancestors a
            JOIN inventory.lot_cost_contributions edge ON edge.output_lot_id = a.current_lot_id
            WHERE a.depth < 12
          )
          SELECT DISTINCT ON (a.target_lot_id)
            a.target_lot_id,
            src.purchase_order_id,
            po.po_number,
            src.inbound_shipment_id,
            ish.shipment_number
          FROM ancestors a
          JOIN inventory.inventory_lots src ON src.id = a.current_lot_id
          LEFT JOIN procurement.purchase_orders po ON po.id = src.purchase_order_id
          LEFT JOIN procurement.inbound_shipments ish ON ish.id = src.inbound_shipment_id
          WHERE src.purchase_order_id IS NOT NULL OR src.inbound_shipment_id IS NOT NULL
          ORDER BY a.target_lot_id, a.depth ASC, src.id ASC
        `,
      );
      for (const lr of lineageRows) {
        inheritedSourceByLotId.set(Number(lr.target_lot_id), {
          purchaseOrderId: lr.purchase_order_id != null ? Number(lr.purchase_order_id) : null,
          poNumber: lr.po_number ? String(lr.po_number) : null,
          inboundShipmentId: lr.inbound_shipment_id != null ? Number(lr.inbound_shipment_id) : null,
          shipmentNumber: lr.shipment_number ? String(lr.shipment_number) : null,
        });
      }
    }

    const lots: RawActiveLotSnapshot[] = (lotRes.rows ?? []).map((r: any) => {
      const lotId = Number(r.lot_id);
      const inherited = inheritedSourceByLotId.get(lotId);
      const poUnitCostMills =
        resolveOptionalMills(r.po_unit_cost_mills, r.po_unit_cost_cents, "lot_po_cost") ?? 0;
      const landedCostMills =
        resolveOptionalMills(r.landed_cost_mills, r.landed_cost_cents, "lot_landed_cost") ?? 0;
      const explicitTotal = resolveOptionalMills(
        r.total_unit_cost_mills ?? r.unit_cost_mills,
        r.total_unit_cost_cents ?? r.unit_cost_cents,
        "lot_total_cost",
      );
      const totalUnitCostMills =
        explicitTotal !== null && explicitTotal > 0
          ? explicitTotal
          : poUnitCostMills + landedCostMills;

      const resolvedPoId =
        r.purchase_order_id != null
          ? Number(r.purchase_order_id)
          : (inherited?.purchaseOrderId ?? null);
      const resolvedPoNumber = r.po_number
        ? String(r.po_number)
        : (inherited?.poNumber ?? null);
      const resolvedShipmentId =
        r.inbound_shipment_id != null
          ? Number(r.inbound_shipment_id)
          : (inherited?.inboundShipmentId ?? null);
      const resolvedShipmentNumber = r.shipment_number
        ? String(r.shipment_number)
        : (inherited?.shipmentNumber ?? null);

      return {
        lotId,
        lotNumber: String(r.lot_number ?? ""),
        productId: Number(r.product_id),
        variantId: Number(r.variant_id),
        variantSku: String(r.variant_sku ?? ""),
        unitsPerVariant: Math.max(1, Number(r.units_per_variant ?? 1)),
        qtyOnHand: Math.max(0, Number(r.qty_on_hand ?? 0)),
        qtyReceived: r.qty_received != null ? Math.max(0, Number(r.qty_received)) : null,
        receivedAt:
          r.received_at instanceof Date
            ? r.received_at.toISOString()
            : r.received_at
              ? String(r.received_at)
              : null,
        locationCode: r.location_code ? String(r.location_code) : null,
        locationType: r.location_type ? String(r.location_type) : null,
        poUnitCostMills,
        landedCostMills,
        totalUnitCostMills,
        costProvisional: Number(r.cost_provisional ?? 0) === 1,
        costSource: r.cost_source ? String(r.cost_source) : null,
        purchaseOrderId: resolvedPoId,
        poNumber: resolvedPoNumber,
        inboundShipmentId: resolvedShipmentId,
        shipmentNumber: resolvedShipmentNumber,
      };
    });

    // Optional Shopify retail fallback prices when catalog.product_variants.price_cents is null
    const shopifyRows = await safeOptionalQuery<{ numeric_id: string; price: string | null }>(
      tx,
      "ue_shopify_variants",
      sql`
        SELECT
          regexp_replace(id::text, '^gid://shopify/ProductVariant/', '') AS numeric_id,
          price::text AS price
        FROM public.shopify_variants
        WHERE price IS NOT NULL
      `,
    );
    const shopifyPricesByNumericVariantId = new Map<string, number>();
    for (const row of shopifyRows) {
      const parsed = parseDecimalDollarsToCents(row.price);
      if (row.numeric_id && parsed !== null) {
        shopifyPricesByNumericVariantId.set(String(row.numeric_id), parsed);
      }
    }

    // Optional Shellz Club Membership Plans + Canonical Wholesale Assignments
    const rawPlanRows = await safeOptionalQuery<any>(
      tx,
      "ue_membership_plans",
      sql`
        SELECT
          p.id::text AS plan_id,
          COALESCE(NULLIF(to_jsonb(p)->>'storefront_name', ''), NULLIF(p.name, ''), p.id::text) AS display_name,
          NULLIF(p.name, '') AS internal_name,
          COALESCE(p.priority_modifier, 0) AS priority_modifier,
          COALESCE(p.includes_dropship, false) AS includes_dropship,
          to_jsonb(p)->>'primary_color' AS primary_color,
          to_jsonb(p)->>'flat_discount_bp' AS flat_discount_bp,
          to_jsonb(p)->>'flat_discount_percent' AS flat_discount_percent
        FROM membership.plans p
        WHERE COALESCE(p.is_active, true) = true
        ORDER BY COALESCE(p.priority_modifier, 0) ASC, p.id ASC
      `,
    );

    const benefitRows = await safeOptionalQuery<{
      plan_id: string;
      enabled: boolean;
      percentage_bp: number | string | null;
    }>(
      tx,
      "ue_plan_benefits",
      sql`
        SELECT
          a.plan_id::text AS plan_id,
          a.enabled,
          a.percentage_bp
        FROM membership.plan_benefit_assignments a
        INNER JOIN membership.plan_benefits b ON b.id = a.benefit_id
        WHERE b.kind = 'wholesale_percent' AND a.shipping_group_id IS NULL
      `,
    );
    const benefitByPlanId = new Map<string, { enabled: boolean; percentageBp: number | null }>();
    for (const b of benefitRows) {
      benefitByPlanId.set(String(b.plan_id), {
        enabled: Boolean(b.enabled),
        percentageBp: b.percentage_bp != null ? Number(b.percentage_bp) : null,
      });
    }

    const rawPlanCountsByStorefront = new Map<string, number>();
    for (const p of rawPlanRows) {
      const sf = String(p.display_name || p.plan_id).trim().toLowerCase();
      rawPlanCountsByStorefront.set(sf, (rawPlanCountsByStorefront.get(sf) ?? 0) + 1);
    }

    const stripBillingTerm = (label: string): string =>
      label
        .replace(/\s*\b(monthly|annual|yearly|membership)\b\s*/gi, " ")
        .replace(/\s+/g, " ")
        .trim();

    const seenUnifiedOps = new Set<string>();
    const plans: RawMembershipPlanSnapshot[] = [];

    for (const p of rawPlanRows) {
      const planId = String(p.plan_id);
      const assignment = benefitByPlanId.get(planId);
      let defaultDiscountBps = 0;
      if (assignment !== undefined) {
        defaultDiscountBps =
          assignment.enabled && assignment.percentageBp != null && assignment.percentageBp > 0
            ? Math.min(10_000, Math.max(0, Math.trunc(assignment.percentageBp)))
            : 0;
      } else if (p.flat_discount_bp != null && /^\d+$/.test(String(p.flat_discount_bp))) {
        defaultDiscountBps = Math.min(10_000, Number(p.flat_discount_bp));
      } else if (p.flat_discount_percent != null) {
        defaultDiscountBps = parsePercentToBps(p.flat_discount_percent) ?? 0;
      }

      const storefrontLabel = String(p.display_name || planId).trim();
      const rawInternal = p.internal_name ? String(p.internal_name).trim() : null;
      const cleanedInternal = rawInternal ? stripBillingTerm(rawInternal) : null;

      // Collapse Monthly vs Annual term variants for .ops into a single .ops tier
      const isOpsFamily =
        storefrontLabel.toLowerCase() === ".ops" ||
        storefrontLabel.toLowerCase() === "ops" ||
        (cleanedInternal ?? "").toLowerCase() === ".ops" ||
        (cleanedInternal ?? "").toLowerCase() === "ops";
      if (isOpsFamily) {
        if (seenUnifiedOps.has(".ops")) {
          continue;
        }
        seenUnifiedOps.add(".ops");
      }

      // When multiple distinct plans share a storefront badge (e.g. .hobby, Hobby Lite, Hobby Intl),
      // use each plan's cleaned internal name so they remain split out clearly.
      const sharedStorefrontCount =
        rawPlanCountsByStorefront.get(storefrontLabel.toLowerCase()) ?? 1;
      const resolvedDisplayName = isOpsFamily
        ? ".ops"
        : sharedStorefrontCount > 1 &&
            cleanedInternal &&
            cleanedInternal.toLowerCase() !== storefrontLabel.replace(/^\./, "").toLowerCase()
          ? cleanedInternal
          : storefrontLabel;

      plans.push({
        planId,
        name: resolvedDisplayName,
        internalName: rawInternal && rawInternal !== resolvedDisplayName ? rawInternal : null,
        defaultDiscountBps,
        primaryColor: p.primary_color ? String(p.primary_color) : null,
        includesDropship: Boolean(p.includes_dropship),
        priorityModifier: Number(p.priority_modifier ?? 0),
      });
    }

    const overrideRows = await safeOptionalQuery<any>(
      tx,
      "ue_plan_overrides",
      sql`
        SELECT
          plan_id::text AS plan_id,
          variant_id::text AS variant_id,
          override_type::text AS override_type,
          fixed_price::text AS fixed_price,
          discount_percent::text AS discount_percent
        FROM membership.plan_variant_overrides
        WHERE COALESCE(is_active, true) = true
      `,
    );
    const overrides: RawPlanOverrideSnapshot[] = overrideRows.map((o: any) => ({
      planId: String(o.plan_id ?? ""),
      shopifyVariantId: String(o.variant_id ?? ""),
      overrideType: o.override_type ? String(o.override_type) : null,
      fixedPrice: o.fixed_price != null ? String(o.fixed_price) : null,
      discountPercent: o.discount_percent != null ? String(o.discount_percent) : null,
    }));

    const exclusionRows = await safeOptionalQuery<{ plan_id: string; collection_id: string }>(
      tx,
      "ue_plan_exclusions",
      sql`
        SELECT plan_id::text AS plan_id, regexp_replace(collection_id::text, '^gid://shopify/Collection/', '') AS collection_id
        FROM membership.plan_collection_exclusions
      `,
    );
    const excludedCollectionsByPlan = new Map<string, Set<string>>();
    for (const row of exclusionRows) {
      const set = excludedCollectionsByPlan.get(row.plan_id) ?? new Set<string>();
      if (row.collection_id) set.add(String(row.collection_id));
      excludedCollectionsByPlan.set(row.plan_id, set);
    }

    const prodCollRows = await safeOptionalQuery<{ product_id: string; collection_id: string }>(
      tx,
      "ue_prod_collections",
      sql`
        SELECT
          regexp_replace(product_id::text, '^gid://shopify/Product/', '') AS product_id,
          regexp_replace(collection_id::text, '^gid://shopify/Collection/', '') AS collection_id
        FROM membership.product_collections
      `,
    );
    const collectionsByNumericProductId = new Map<string, Set<string>>();
    for (const row of prodCollRows) {
      const set = collectionsByNumericProductId.get(row.product_id) ?? new Set<string>();
      if (row.collection_id) set.add(String(row.collection_id));
      collectionsByNumericProductId.set(row.product_id, set);
    }

    // Optional 30-day realized sales & COGS per catalog variant (secondary detail)
    const sold30dRows = await safeOptionalQuery<any>(
      tx,
      "ue_sold_30d",
      sql`
        WITH line_sales AS (
          SELECT
            ol.product_variant_id AS variant_id,
            COALESCE(SUM(ol.quantity), 0)::bigint AS units_sold,
            COALESCE(SUM(ol.total_price_cents), 0)::bigint AS net_revenue_cents
          FROM oms.oms_order_lines ol
          INNER JOIN oms.oms_orders o ON o.id = ol.order_id
          WHERE ol.product_variant_id IS NOT NULL
            AND o.cancelled_at IS NULL
            AND COALESCE(o.ordered_at, o.created_at) >= NOW() - INTERVAL '30 days'
          GROUP BY ol.product_variant_id
        ),
        variant_cogs AS (
          SELECT
            oic.product_variant_id AS variant_id,
            COALESCE(SUM(oic.total_cost_cents), 0)::bigint AS recorded_cogs_cents
          FROM oms.order_item_costs oic
          WHERE oic.created_at >= NOW() - INTERVAL '30 days'
          GROUP BY oic.product_variant_id
        )
        SELECT
          ls.variant_id,
          ls.units_sold,
          ls.net_revenue_cents,
          COALESCE(vc.recorded_cogs_cents, 0)::bigint AS recorded_cogs_cents
        FROM line_sales ls
        LEFT JOIN variant_cogs vc ON vc.variant_id = ls.variant_id
      `,
    );
    const sold30dByVariantId = new Map<number, RawSold30dVariantSnapshot>();
    for (const row of sold30dRows) {
      const variantId = Number(row.variant_id);
      sold30dByVariantId.set(variantId, {
        variantId,
        unitsSold: Math.max(0, Number(row.units_sold ?? 0)),
        netRevenueCents: Math.max(
          0,
          readIntegerCents(row.net_revenue_cents ?? 0, "sold_30d.net_revenue_cents", true),
        ),
        recordedCogsCents: readIntegerCents(
          row.recorded_cogs_cents ?? 0,
          "sold_30d.recorded_cogs_cents",
          true,
        ),
      });
    }

    return {
      variants,
      lots,
      shopifyPricesByNumericVariantId,
      plans,
      overrides,
      excludedCollectionsByPlan,
      collectionsByNumericProductId,
      sold30dByVariantId,
    };
  });
}
