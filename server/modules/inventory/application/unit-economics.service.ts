import { db } from "../../../db";
import { readIntegerCents, readIntegerMills } from "@shared/money-read";
import {
  unitEconomicsReportSchema,
  type ProductCostSourceKind,
  type UnitEconomicsLotRow,
  type UnitEconomicsProductRow,
  type UnitEconomicsReport,
  type UnitEconomicsVariantRow,
  type VariantPriceMargin,
} from "@shared/inventory/unit-economics-report";
import {
  classifyVariantUomBucket,
  computeRatioBps,
  computeVariantPriceMargin,
  normalizeShopifyNumericId,
  resolveMemberTierPrice,
  roundHalfUpBigIntDivision,
  type TierOverrideCandidate,
} from "../domain/unit-economics";
import {
  readUnitEconomicsSnapshot,
  type RawActiveLotSnapshot,
  type RawCatalogVariantSnapshot,
  type UnitEconomicsSnapshot,
} from "../infrastructure/unit-economics.repository";

export function buildUnitEconomicsReportFromSnapshot(
  snapshot: UnitEconomicsSnapshot,
): UnitEconomicsReport {
  const variantsByProduct = new Map<number, RawCatalogVariantSnapshot[]>();
  for (const v of snapshot.variants) {
    const list = variantsByProduct.get(v.productId) ?? [];
    list.push(v);
    variantsByProduct.set(v.productId, list);
  }

  const lotsByProduct = new Map<number, RawActiveLotSnapshot[]>();
  for (const l of snapshot.lots) {
    const list = lotsByProduct.get(l.productId) ?? [];
    list.push(l);
    lotsByProduct.set(l.productId, list);
  }

  // Index overrides by `${planId}:${numericShopifyVariantId}`
  const overrideIndex = new Map<string, TierOverrideCandidate>();
  for (const ov of snapshot.overrides) {
    const normVarId = normalizeShopifyNumericId(ov.shopifyVariantId, "ProductVariant");
    if (normVarId && ov.planId) {
      overrideIndex.set(`${ov.planId}:${normVarId}`, {
        overrideType: ov.overrideType,
        fixedPrice: ov.fixedPrice,
        discountPercent: ov.discountPercent,
      });
    }
  }

  // Order plans cleanly: lowest discount first (e.g. .core -> .hobby -> .club -> .ops)
  const orderedPlans = [...snapshot.plans].sort(
    (a, b) =>
      a.defaultDiscountBps - b.defaultDiscountBps ||
      a.priorityModifier - b.priorityModifier ||
      a.name.localeCompare(b.name),
  );

  let totalOnHandValueMillsBig = BigInt(0);
  let totalOnHandBasePiecesBig = BigInt(0);
  let landedPendingLots = 0;
  let landedPendingValueMillsBig = BigInt(0);
  let costedProducts = 0;
  let uncostedProducts = 0;

  const productRows: UnitEconomicsProductRow[] = [];

  for (const [productId, prodVariants] of variantsByProduct.entries()) {
    const firstVar = prodVariants[0];
    const prodLots = lotsByProduct.get(productId) ?? [];

    let prodPiecesBig = BigInt(0);
    let prodQuoteMillsBig = BigInt(0);
    let prodLandedAddMillsBig = BigInt(0);
    let prodTotalValueMillsBig = BigInt(0);
    let hasLandedPending = false;
    let zeroCostLotCount = 0;
    let unvaluedBasePieces = 0;
    const onHandUnitsByVariant = new Map<number, number>();

    const formattedLots: UnitEconomicsLotRow[] = prodLots.map((lot) => {
      const upvBig = BigInt(lot.unitsPerVariant);
      const qtyBig = BigInt(lot.qtyOnHand);
      const lotPiecesBig = qtyBig * upvBig;

      const lotQuoteMillsBig = BigInt(lot.poUnitCostMills) * qtyBig;
      const lotLandedAddMillsBig = BigInt(lot.landedCostMills) * qtyBig;
      const lotTotalValueMillsBig = BigInt(lot.totalUnitCostMills) * qtyBig;

      prodPiecesBig += lotPiecesBig;
      prodQuoteMillsBig += lotQuoteMillsBig;
      prodLandedAddMillsBig += lotLandedAddMillsBig;
      prodTotalValueMillsBig += lotTotalValueMillsBig;

      if (lot.totalUnitCostMills <= 0) {
        zeroCostLotCount += 1;
        unvaluedBasePieces += lot.qtyOnHand * lot.unitsPerVariant;
      }

      const pending = Boolean(lot.costProvisional && lot.inboundShipmentId !== null);
      if (pending) {
        hasLandedPending = true;
        landedPendingLots += 1;
        landedPendingValueMillsBig += lotTotalValueMillsBig;
      }

      onHandUnitsByVariant.set(
        lot.variantId,
        (onHandUnitsByVariant.get(lot.variantId) ?? 0) + lot.qtyOnHand,
      );

      return {
        lotId: lot.lotId,
        lotNumber: lot.lotNumber,
        variantId: lot.variantId,
        variantSku: lot.variantSku,
        unitsPerVariant: lot.unitsPerVariant,
        qtyOnHand: lot.qtyOnHand,
        qtyReceived: lot.qtyReceived,
        receivedAt: lot.receivedAt,
        locationCode: lot.locationCode ?? null,
        locationType: lot.locationType ?? null,
        quotePerPieceMills: readIntegerMills(
          roundHalfUpBigIntDivision(BigInt(lot.poUnitCostMills), upvBig),
          "lot_quote_per_piece_mills",
          true,
        ),
        landedAddPerPieceMills: readIntegerMills(
          roundHalfUpBigIntDivision(BigInt(lot.landedCostMills), upvBig),
          "lot_landed_per_piece_mills",
          true,
        ),
        totalPerPieceMills: readIntegerMills(
          roundHalfUpBigIntDivision(BigInt(lot.totalUnitCostMills), upvBig),
          "lot_total_per_piece_mills",
          true,
        ),
        totalPerLotUnitMills: lot.totalUnitCostMills,
        costProvisional: lot.costProvisional,
        costSource: lot.costSource,
        purchaseOrderId: lot.purchaseOrderId,
        poNumber: lot.poNumber,
        inboundShipmentId: lot.inboundShipmentId,
        shipmentNumber: lot.shipmentNumber,
      };
    });

    totalOnHandValueMillsBig += prodTotalValueMillsBig;
    totalOnHandBasePiecesBig += prodPiecesBig;

    let costBasisSource: UnitEconomicsProductRow["costBasisSource"] = "unrecorded";
    let basePieceQuoteMills: number | null = null;
    let basePieceLandedAddMills: number | null = null;
    let basePieceTotalMills: number | null = null;

    if (prodPiecesBig > BigInt(0) && prodTotalValueMillsBig > BigInt(0)) {
      costBasisSource = "active_fifo_lots";
      basePieceQuoteMills = readIntegerMills(
        roundHalfUpBigIntDivision(prodQuoteMillsBig, prodPiecesBig),
        "prod_quote_piece_mills",
        true,
      );
      basePieceLandedAddMills = readIntegerMills(
        roundHalfUpBigIntDivision(prodLandedAddMillsBig, prodPiecesBig),
        "prod_landed_piece_mills",
        true,
      );
      basePieceTotalMills = readIntegerMills(
        roundHalfUpBigIntDivision(prodTotalValueMillsBig, prodPiecesBig),
        "prod_total_piece_mills",
        true,
      );
    } else {
      // Fallback to historical/standard variant cost if out-of-stock so operator still sees unit margins
      for (const pv of prodVariants) {
        const candidateMills = pv.avgCostMills ?? pv.lastCostMills ?? pv.standardCostMills;
        if (candidateMills !== null && candidateMills > 0) {
          const perPiece = readIntegerMills(
            roundHalfUpBigIntDivision(BigInt(candidateMills), BigInt(pv.unitsPerVariant)),
            "fallback_piece_mills",
            true,
          );
          basePieceQuoteMills = perPiece;
          basePieceLandedAddMills = 0;
          basePieceTotalMills = perPiece;
          costBasisSource = "historical_variant_cost";
          break;
        }
      }
    }

    if (basePieceTotalMills !== null && basePieceTotalMills > 0) {
      costedProducts += 1;
    } else {
      uncostedProducts += 1;
    }

    const sortedUpvs = [...new Set(prodVariants.map((v) => v.unitsPerVariant))].sort(
      (a, b) => a - b,
    );
    const numericProductId = normalizeShopifyNumericId(firstVar.shopifyProductId, "Product");
    const productCollections = numericProductId
      ? snapshot.collectionsByNumericProductId.get(numericProductId) ?? new Set<string>()
      : new Set<string>();

    let sold30dBasePieces = 0;
    let sold30dNetRevenueCents = 0;
    let sold30dCogsCents = 0;

    const variantRows: UnitEconomicsVariantRow[] = prodVariants.map((pv) => {
      const upvBig = BigInt(pv.unitsPerVariant);
      const quoteCostMills =
        basePieceQuoteMills !== null
          ? readIntegerMills(BigInt(basePieceQuoteMills) * upvBig, "var_quote_mills", true)
          : null;
      const landedAddCostMills =
        basePieceLandedAddMills !== null
          ? readIntegerMills(BigInt(basePieceLandedAddMills) * upvBig, "var_landed_mills", true)
          : null;
      const totalLandedCostMills =
        basePieceTotalMills !== null
          ? readIntegerMills(BigInt(basePieceTotalMills) * upvBig, "var_total_mills", true)
          : null;

      const numericVarId = normalizeShopifyNumericId(pv.shopifyVariantId, "ProductVariant");
      const shopifyFallbackCents = numericVarId
        ? snapshot.shopifyPricesByNumericVariantId.get(numericVarId) ?? null
        : null;
      const retailPriceCents = pv.catalogPriceCents ?? shopifyFallbackCents;
      const retailSource: VariantPriceMargin["source"] =
        pv.catalogPriceCents !== null
          ? "catalog"
          : shopifyFallbackCents !== null
            ? "shopify"
            : "missing";

      const retail = computeVariantPriceMargin({
        priceCents: retailPriceCents,
        totalLandedCostMills,
        unitsPerVariant: pv.unitsPerVariant,
        discountBps: retailPriceCents !== null ? 0 : null,
        source: retailSource,
      });

      const tierPrices: Record<string, VariantPriceMargin> = {};
      for (const plan of orderedPlans) {
        const excludedSet = snapshot.excludedCollectionsByPlan.get(plan.planId);
        let isExcludedCollection = false;
        if (excludedSet && productCollections.size > 0) {
          for (const cid of productCollections) {
            if (excludedSet.has(cid)) {
              isExcludedCollection = true;
              break;
            }
          }
        }
        const override = numericVarId
          ? overrideIndex.get(`${plan.planId}:${numericVarId}`) ?? null
          : null;
        const resolvedTier = resolveMemberTierPrice({
          retailPriceCents,
          defaultPlanDiscountBps: plan.defaultDiscountBps,
          isExcludedCollection,
          override,
        });
        tierPrices[plan.planId] = computeVariantPriceMargin({
          priceCents: resolvedTier.priceCents,
          totalLandedCostMills,
          unitsPerVariant: pv.unitsPerVariant,
          discountBps: resolvedTier.discountBps,
          source: resolvedTier.source,
        });
      }

      const sold = snapshot.sold30dByVariantId.get(pv.variantId) ?? null;
      let blended30d: UnitEconomicsVariantRow["blended30d"] = null;
      if (sold && sold.unitsSold > 0) {
        sold30dBasePieces += sold.unitsSold * pv.unitsPerVariant;
        sold30dNetRevenueCents += sold.netRevenueCents;

        // If order_item_costs hasn't recorded yet for unshipped orders, fallback to FIFO landed cost for the margin estimate
        const effectiveCogsCents =
          sold.recordedCogsCents > 0
            ? sold.recordedCogsCents
            : totalLandedCostMills !== null
              ? readIntegerCents(
                  roundHalfUpBigIntDivision(
                    BigInt(totalLandedCostMills) * BigInt(sold.unitsSold),
                    BigInt(100),
                  ),
                  "estimated_sold_cogs_cents",
                  true,
                )
              : 0;
        sold30dCogsCents += effectiveCogsCents;

        const avgRealizedUnitPriceCents = readIntegerCents(
          roundHalfUpBigIntDivision(BigInt(sold.netRevenueCents), BigInt(sold.unitsSold)),
          "avg_realized_unit_price_cents",
          true,
        );
        const realizedProfitCents = readIntegerCents(
          BigInt(sold.netRevenueCents) - BigInt(effectiveCogsCents),
          "realized_profit_cents",
          true,
        );
        const realizedMarginBps =
          sold.netRevenueCents > 0
            ? computeRatioBps(BigInt(realizedProfitCents), BigInt(sold.netRevenueCents))
            : null;

        blended30d = {
          unitsSold: sold.unitsSold,
          netRevenueCents: sold.netRevenueCents,
          avgRealizedUnitPriceCents,
          recordedCogsCents: effectiveCogsCents,
          realizedProfitCents,
          realizedMarginBps,
        };
      }

      return {
        variantId: pv.variantId,
        sku: pv.sku,
        name: pv.variantName,
        uomType: pv.uomType,
        uomBucket: classifyVariantUomBucket({
          unitsPerVariant: pv.unitsPerVariant,
          uomType: pv.uomType,
          hierarchyLevel: pv.hierarchyLevel,
          sortedProductUpvs: sortedUpvs,
        }),
        hierarchyLevel: pv.hierarchyLevel,
        unitsPerVariant: pv.unitsPerVariant,
        onHandVariantUnits: onHandUnitsByVariant.get(pv.variantId) ?? 0,
        quoteCostMills,
        landedAddCostMills,
        totalLandedCostMills,
        retail,
        tierPrices,
        blended30d,
      };
    });

    const onHandValueCents = readIntegerCents(
      roundHalfUpBigIntDivision(prodTotalValueMillsBig, BigInt(100)),
      "product_on_hand_value_cents",
      true,
    );

    let latestPoId: number | null = null;
    let latestPoNumber: string | null = null;
    let latestShipmentId: number | null = null;
    let latestShipmentNumber: string | null = null;
    for (let idx = formattedLots.length - 1; idx >= 0; idx -= 1) {
      const lot = formattedLots[idx];
      if (latestPoId === null && lot.purchaseOrderId !== null) {
        latestPoId = lot.purchaseOrderId;
        latestPoNumber = lot.poNumber;
      }
      if (latestShipmentId === null && lot.inboundShipmentId !== null) {
        latestShipmentId = lot.inboundShipmentId;
        latestShipmentNumber = lot.shipmentNumber;
      }
    }

    let costSourceKind: ProductCostSourceKind = "unrecorded";
    if (basePieceTotalMills !== null && basePieceTotalMills > 0) {
      if (costBasisSource === "active_fifo_lots" && latestPoId !== null) {
        const hasLanded =
          (basePieceLandedAddMills ?? 0) > 0 ||
          formattedLots.some(
            (l) =>
              l.purchaseOrderId !== null &&
              (l.landedAddPerPieceMills > 0 || l.costSource === "po_landed" || !l.costProvisional),
          );
        costSourceKind = hasLanded ? "po_landed" : "po_quote";
      } else {
        costSourceKind = "legacy_manual";
      }
    }

    productRows.push({
      productId,
      baseSku: firstVar.baseSku,
      productName: firstVar.productName,
      category: firstVar.category,
      costBasisSource,
      costSourceKind,
      latestPoId,
      latestPoNumber,
      latestShipmentId,
      latestShipmentNumber,
      hasLandedPending,
      onHandBasePieces: Number(prodPiecesBig),
      onHandValueCents,
      activeLotCount: formattedLots.length,
      zeroCostLotCount,
      zeroCostBasePieces: unvaluedBasePieces,
      basePieceQuoteMills,
      basePieceLandedAddMills,
      basePieceTotalMills,
      sold30dBasePieces,
      sold30dNetRevenueCents,
      sold30dCogsCents,
      variants: variantRows,
      lots: formattedLots,
    });
  }

  // Sort products: active inventory value descending first, then costed products, then alphabetical
  productRows.sort(
    (a, b) =>
      b.onHandValueCents - a.onHandValueCents ||
      (b.basePieceTotalMills ?? -1) - (a.basePieceTotalMills ?? -1) ||
      a.productName.localeCompare(b.productName),
  );

  return unitEconomicsReportSchema.parse({
    plans: orderedPlans.map((p) => ({
      planId: p.planId,
      name: p.name,
      internalName: p.internalName ?? null,
      defaultDiscountBps: p.defaultDiscountBps,
      primaryColor: p.primaryColor,
      includesDropship: p.includesDropship,
    })),
    summary: {
      totalProducts: productRows.length,
      costedProducts,
      uncostedProducts,
      totalOnHandValueCents: readIntegerCents(
        roundHalfUpBigIntDivision(totalOnHandValueMillsBig, BigInt(100)),
        "summary_total_on_hand_value_cents",
        true,
      ),
      totalOnHandBasePieces: Number(totalOnHandBasePiecesBig),
      landedPendingLots,
      landedPendingValueCents: readIntegerCents(
        roundHalfUpBigIntDivision(landedPendingValueMillsBig, BigInt(100)),
        "summary_pending_value_cents",
        true,
      ),
    },
    products: productRows,
  });
}

export async function getUnitEconomicsReport(database: any = db): Promise<UnitEconomicsReport> {
  const snapshot = await readUnitEconomicsSnapshot(database);
  return buildUnitEconomicsReportFromSnapshot(snapshot);
}
