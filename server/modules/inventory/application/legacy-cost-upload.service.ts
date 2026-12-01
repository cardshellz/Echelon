import { sql } from "drizzle-orm";
import { db } from "../../../db";
import { readIntegerMills } from "@shared/money-read";
import { dollarsToMills, millsToCents, millsToDollarString } from "@shared/utils/money";
import { updateVariantBackfillCostsInCatalog } from "../../catalog/cross-module-product-mutations.api";
import { getUnitEconomicsReport } from "./unit-economics.service";

export interface LegacyCostUploadRowResult {
  rowNumber: number;
  status: "preview" | "applied" | "error";
  sku: string;
  productId: number | null;
  productName: string | null;
  costPerUnitMills: number | null;
  packCostMills: number | null;
  packLabel: string | null;
  caseCostMills: number | null;
  caseLabel: string | null;
  variantsAffected: number;
  lotsAffected: number;
  message: string | null;
}

export interface LegacyCostUploadResult {
  apply: boolean;
  summary: {
    rowsProvided: number;
    rowsWithCost: number;
    blankRowsSkipped: number;
    productsUpdated: number;
    variantsUpdated: number;
    lotsUpdated: number;
    cogsRowsUpdated: number;
    errors: number;
  };
  results: LegacyCostUploadRowResult[];
}

function escapeCsvField(raw: string | number | null | undefined): string {
  if (raw === null || raw === undefined) return "";
  const str = String(raw);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function parseStrictUnitCostDollarsToMills(
  raw: unknown,
): { ok: true; mills: number } | { ok: false; error: string } {
  const cleaned = String(raw ?? "")
    .trim()
    .replace(/[$,\s]/g, "");
  if (!cleaned) {
    return { ok: false, error: "Cost per unit is blank." };
  }
  if (!/^(?:\d{1,12}(?:\.\d+)?|\.\d+)$/.test(cleaned)) {
    return {
      ok: false,
      error: "Enter a non-negative dollar amount (e.g. 0.0380).",
    };
  }
  let mills: number;
  try {
    mills = dollarsToMills(cleaned);
  } catch {
    return {
      ok: false,
      error: "Enter a non-negative dollar amount (e.g. 0.0380).",
    };
  }
  if (mills <= 0) {
    return { ok: false, error: "Cost per unit must be greater than $0.0000." };
  }
  return { ok: true, mills };
}

function readCaseInsensitiveColumn(
  row: Record<string, unknown>,
  candidates: readonly string[],
): string {
  const entries = Object.entries(row);
  for (const candidate of candidates) {
    const target = candidate.toLowerCase();
    for (const [key, value] of entries) {
      if (key.trim().toLowerCase() === target && value !== null && value !== undefined) {
        return String(value).trim();
      }
    }
  }
  return "";
}

export async function buildLegacyCostTemplateCsv(
  scope: "uncosted" | "all" = "uncosted",
  database: any = db,
): Promise<string> {
  const report = await getUnitEconomicsReport(database);
  const rows = report.products
    .filter((p) => {
      if (scope === "all") return true;
      const hasZeroCostLots =
        (p.zeroCostLotCount ?? 0) > 0 || p.lots.some((l) => l.totalPerPieceMills === 0);
      return p.basePieceTotalMills === null || p.basePieceTotalMills <= 0 || hasZeroCostLots;
    })
    .sort(
      (a, b) =>
        b.onHandBasePieces - a.onHandBasePieces || a.productName.localeCompare(b.productName),
    );

  const header = [
    "sku",
    "product_name",
    "selling_uoms",
    "on_hand_units",
    "cost_per_unit",
  ].join(",");

  const body = rows.map((p) => {
    const sku = p.baseSku || p.variants[0]?.sku || "";
    const uomSummary = p.variants
      .map((v) => `${v.name} (x${v.unitsPerVariant})`)
      .join(" | ");
    const prefilledUnitCost =
      scope === "all" && p.basePieceTotalMills !== null && p.basePieceTotalMills > 0
        ? millsToDollarString(p.basePieceTotalMills)
        : "";
    return [
      escapeCsvField(sku),
      escapeCsvField(p.productName),
      escapeCsvField(uomSummary),
      escapeCsvField(p.onHandBasePieces),
      escapeCsvField(prefilledUnitCost),
    ].join(",");
  });

  return [header, ...body].join("\n");
}

interface CatalogProductVariantTarget {
  productId: number;
  baseSku: string;
  productName: string;
  variantId: number;
  variantSku: string;
  variantName: string;
  uomType: string | null;
  unitsPerVariant: number;
}

interface EligibleLegacyLotTarget {
  lotId: number;
  variantId: number;
  unitsPerVariant: number;
}

async function applyResolvedProductUnitCost(params: {
  cogsService: any;
  database: any;
  productId: number;
  costPerUnitMills: number;
  apply: boolean;
  reason: string;
  actorId?: string;
}): Promise<{
  productName: string;
  baseSku: string;
  variantsAffected: number;
  lotsAffected: number;
  cogsRowsUpdated: number;
  packCostMills: number | null;
  packLabel: string | null;
  caseCostMills: number | null;
  caseLabel: string | null;
}> {
  const { cogsService, database, productId, costPerUnitMills, apply, reason, actorId } = params;

  const varRes = await database.execute(sql`
    SELECT
      p.id AS product_id,
      COALESCE(p.sku, pv.sku) AS base_sku,
      p.name AS product_name,
      pv.id AS variant_id,
      pv.sku AS variant_sku,
      pv.name AS variant_name,
      pv.uom_type,
      GREATEST(COALESCE(pv.units_per_variant, 1), 1) AS units_per_variant
    FROM catalog.product_variants pv
    INNER JOIN catalog.products p ON p.id = pv.product_id
    WHERE pv.product_id = ${productId}
      AND pv.is_active = true
    ORDER BY pv.units_per_variant ASC, pv.id ASC
  `);

  const variants: CatalogProductVariantTarget[] = (varRes.rows ?? []).map((r: any) => ({
    productId: Number(r.product_id),
    baseSku: String(r.base_sku ?? ""),
    productName: String(r.product_name ?? ""),
    variantId: Number(r.variant_id),
    variantSku: String(r.variant_sku ?? ""),
    variantName: String(r.variant_name ?? r.variant_sku ?? ""),
    uomType: r.uom_type ? String(r.uom_type) : null,
    unitsPerVariant: Math.max(1, Number(r.units_per_variant ?? 1)),
  }));

  // Find pre-PO / zero-cost lots on this product. Never clobber PO-linked lots.
  const lotsRes = await database.execute(sql`
    SELECT
      il.id AS lot_id,
      il.product_variant_id AS variant_id,
      GREATEST(COALESCE(pv.units_per_variant, 1), 1) AS units_per_variant
    FROM inventory.inventory_lots il
    INNER JOIN catalog.product_variants pv ON pv.id = il.product_variant_id
    WHERE pv.product_id = ${productId}
      AND il.status = 'active'
      AND il.purchase_order_id IS NULL
      AND (
        COALESCE(il.total_unit_cost_mills, 0) = 0
        OR COALESCE(il.cost_source, 'manual') IN ('manual', 'backfill')
      )
    ORDER BY il.id ASC
  `);

  const eligibleLots: EligibleLegacyLotTarget[] = (lotsRes.rows ?? []).map((r: any) => ({
    lotId: Number(r.lot_id),
    variantId: Number(r.variant_id),
    unitsPerVariant: Math.max(1, Number(r.units_per_variant ?? 1)),
  }));

  let cogsRowsUpdated = 0;
  let lotsAffected = 0;

  if (apply) {
    for (const lot of eligibleLots) {
      const lotCostMills = readIntegerMills(
        BigInt(costPerUnitMills) * BigInt(lot.unitsPerVariant),
        "legacy_lot_cost_mills",
        true,
      );
      const revalued = await cogsService.revalueLotCostMills({
        lotId: lot.lotId,
        productCostMills: lotCostMills,
        costSource: "manual",
        reason,
        clearProvisional: true,
        actorId,
        skipVariantRollup: true,
      });
      if (revalued) {
        lotsAffected += 1;
        cogsRowsUpdated += Number(revalued.cogsRowsUpdated ?? 0);
      }
    }

    for (const pv of variants) {
      const variantMills = readIntegerMills(
        BigInt(costPerUnitMills) * BigInt(pv.unitsPerVariant),
        "legacy_variant_cost_mills",
        true,
      );
      const variantCents = millsToCents(variantMills);
      await updateVariantBackfillCostsInCatalog(
        database,
        pv.variantId,
        variantCents,
        variantMills,
      );
    }
  } else {
    lotsAffected = eligibleLots.length;
  }

  const nonUnitVars = variants.filter((v) => v.unitsPerVariant > 1);
  const packVar = nonUnitVars[0] ?? variants[0] ?? null;
  const caseVar = nonUnitVars.length > 1 ? nonUnitVars[nonUnitVars.length - 1] : null;

  const packCostMills = packVar
    ? readIntegerMills(
        BigInt(costPerUnitMills) * BigInt(packVar.unitsPerVariant),
        "pack_preview_mills",
        true,
      )
    : null;
  const caseCostMills = caseVar
    ? readIntegerMills(
        BigInt(costPerUnitMills) * BigInt(caseVar.unitsPerVariant),
        "case_preview_mills",
        true,
      )
    : null;

  return {
    productName: variants[0]?.productName ?? "",
    baseSku: variants[0]?.baseSku ?? "",
    variantsAffected: variants.length,
    lotsAffected,
    cogsRowsUpdated,
    packCostMills,
    packLabel: packVar ? `${packVar.variantName} (×${packVar.unitsPerVariant})` : null,
    caseCostMills,
    caseLabel: caseVar ? `${caseVar.variantName} (×${caseVar.unitsPerVariant})` : null,
  };
}

export async function applyLegacyCostRows(
  cogsService: any,
  rawRows: readonly Record<string, unknown>[],
  options: { apply: boolean; actorId?: string },
  database: any = db,
): Promise<LegacyCostUploadResult> {
  const results: LegacyCostUploadRowResult[] = [];
  let rowsWithCost = 0;
  let blankRowsSkipped = 0;
  let productsUpdated = 0;
  let variantsUpdated = 0;
  let lotsUpdated = 0;
  let cogsRowsUpdated = 0;
  let errors = 0;

  // Build case-insensitive lookup map from both products.sku and product_variants.sku -> productId
  const skuLookupRes = await database.execute(sql`
    SELECT
      p.id AS product_id,
      p.sku AS base_sku,
      pv.sku AS variant_sku
    FROM catalog.products p
    INNER JOIN catalog.product_variants pv ON pv.product_id = p.id
    WHERE COALESCE(p.is_active, true) = true AND pv.is_active = true
  `);
  const productIdByUpperSku = new Map<string, number>();
  for (const r of skuLookupRes.rows ?? []) {
    const pid = Number((r as any).product_id);
    const bSku = String((r as any).base_sku ?? "").trim().toUpperCase();
    const vSku = String((r as any).variant_sku ?? "").trim().toUpperCase();
    if (bSku && !productIdByUpperSku.has(bSku)) {
      productIdByUpperSku.set(bSku, pid);
    }
    if (vSku) {
      productIdByUpperSku.set(vSku, pid);
    }
  }

  const seenProductIds = new Set<number>();

  for (let i = 0; i < rawRows.length; i += 1) {
    const raw = rawRows[i];
    const rowNumber = i + 2; // 1-based + header row
    const sku = readCaseInsensitiveColumn(raw, [
      "sku",
      "base_sku",
      "product_sku",
      "variant_sku",
    ]);
    const rawCost = readCaseInsensitiveColumn(raw, [
      "cost_per_unit",
      "cost_per_piece",
      "unit_cost",
      "cost",
    ]);

    if (!rawCost) {
      blankRowsSkipped += 1;
      continue;
    }

    rowsWithCost += 1;

    if (!sku) {
      errors += 1;
      results.push({
        rowNumber,
        status: "error",
        sku: "(missing)",
        productId: null,
        productName: null,
        costPerUnitMills: null,
        packCostMills: null,
        packLabel: null,
        caseCostMills: null,
        caseLabel: null,
        variantsAffected: 0,
        lotsAffected: 0,
        message: "Missing SKU in spreadsheet row.",
      });
      continue;
    }

    const parsedCost = parseStrictUnitCostDollarsToMills(rawCost);
    if (!parsedCost.ok) {
      errors += 1;
      results.push({
        rowNumber,
        status: "error",
        sku,
        productId: null,
        productName: null,
        costPerUnitMills: null,
        packCostMills: null,
        packLabel: null,
        caseCostMills: null,
        caseLabel: null,
        variantsAffected: 0,
        lotsAffected: 0,
        message: parsedCost.error,
      });
      continue;
    }

    const matchedProductId = productIdByUpperSku.get(sku.toUpperCase()) ?? null;
    if (matchedProductId === null) {
      errors += 1;
      results.push({
        rowNumber,
        status: "error",
        sku,
        productId: null,
        productName: null,
        costPerUnitMills: parsedCost.mills,
        packCostMills: null,
        packLabel: null,
        caseCostMills: null,
        caseLabel: null,
        variantsAffected: 0,
        lotsAffected: 0,
        message: `SKU "${sku}" did not match any active catalog product or variant.`,
      });
      continue;
    }

    if (seenProductIds.has(matchedProductId)) {
      errors += 1;
      results.push({
        rowNumber,
        status: "error",
        sku,
        productId: matchedProductId,
        productName: null,
        costPerUnitMills: parsedCost.mills,
        packCostMills: null,
        packLabel: null,
        caseCostMills: null,
        caseLabel: null,
        variantsAffected: 0,
        lotsAffected: 0,
        message: `Duplicate row for the same product in this upload; keep one cost_per_unit row per product.`,
      });
      continue;
    }
    seenProductIds.add(matchedProductId);

    const applied = await applyResolvedProductUnitCost({
      cogsService,
      database,
      productId: matchedProductId,
      costPerUnitMills: parsedCost.mills,
      apply: options.apply,
      reason: "legacy_spreadsheet_upload",
      actorId: options.actorId,
    });

    productsUpdated += 1;
    variantsUpdated += applied.variantsAffected;
    lotsUpdated += applied.lotsAffected;
    cogsRowsUpdated += applied.cogsRowsUpdated;

    results.push({
      rowNumber,
      status: options.apply ? "applied" : "preview",
      sku,
      productId: matchedProductId,
      productName: applied.productName,
      costPerUnitMills: parsedCost.mills,
      packCostMills: applied.packCostMills,
      packLabel: applied.packLabel,
      caseCostMills: applied.caseCostMills,
      caseLabel: applied.caseLabel,
      variantsAffected: applied.variantsAffected,
      lotsAffected: applied.lotsAffected,
      message: null,
    });
  }

  return {
    apply: options.apply,
    summary: {
      rowsProvided: rawRows.length,
      rowsWithCost,
      blankRowsSkipped,
      productsUpdated,
      variantsUpdated,
      lotsUpdated,
      cogsRowsUpdated,
      errors,
    },
    results,
  };
}

export async function setProductLegacyUnitCost(params: {
  cogsService: any;
  productId: number;
  rawCostPerUnit: unknown;
  reason?: string;
  actorId?: string;
  database?: any;
}) {
  const parsed = parseStrictUnitCostDollarsToMills(params.rawCostPerUnit);
  if (!parsed.ok) {
    throw new RangeError(parsed.error);
  }
  const database = params.database ?? db;
  const outcome = await applyResolvedProductUnitCost({
    cogsService: params.cogsService,
    database,
    productId: params.productId,
    costPerUnitMills: parsed.mills,
    apply: true,
    reason: params.reason?.trim() || "manual_legacy_unit_cost",
    actorId: params.actorId,
  });
  return {
    productId: params.productId,
    costPerUnitMills: parsed.mills,
    ...outcome,
  };
}
