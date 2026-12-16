import { receiptSegmentCost } from "@shared/procurement/receipt-cost-segments";
import { normalizeLotCosts, lotCostNeedsReview, lotCostTotals, hasExactLotCostTotals } from "../domain/lot-cost";
import { costForQuantityIntervals, validateCostQuantityIntervals, type CostQuantityInterval } from "../domain/cost-quantity-intervals";
import { ensureLotCostQuantityBasis } from "../infrastructure/cost-quantity.repository";
import { readCostQuantityReview } from "./cost-quantity-review";
import { reviewRepairedOrderCosts } from "./repaired-cost-order-review";
import { postCostReconciliation, readReconciliationLedger, reconciliationScopeOrNull } from "../infrastructure/cost-reconciliation.repository";
import { planCostReconciliation } from "./plan-cost-reconciliation";
import { sql } from "drizzle-orm";
import { canonicalJson } from "@shared/utils/canonical-json";
import { insertAuditEventSql } from "../../../infrastructure/transactional-audit";
import { type CostComponent, type CostIssue, type CostInventoryEffectProof } from "@shared/procurement/cost-source-contracts";
import { applyNoInventoryEffect } from "./apply-no-inventory-effect";
import { projectCostForFrozenLot, projectShipmentAndDirectFreight, replaceCostComponent } from "../domain/cost-application.domain";
import { CostEvidenceError, costFingerprint, costInteger, lockInventoryCostGraph, type CostEvidenceTransaction, type RecordedCostRevision } from "../infrastructure/cost-evidence.repository";
import type { SupplierReturnCostAdjustment } from "@shared/procurement/supplier-return";
import { readReceivingLineCostProvenance, readRevisionValuationStatus } from "../../procurement/cost-source-evidence.api";
import { refreshReceiptProvisional } from "./refresh-receipt-provisional";

const MAX_APPLICATION_LOTS = 10_000;
const MAX_APPLICATION_EDGES = 100_000;
const componentColumn = { product: "po_unit_cost_mills", packaging: "packaging_cost_mills", landed: "landed_cost_mills" } as const;
type Lot = { id: number; productMills: number; packagingMills: number; landedMills: number; qtyReceived: number; source: Record<string, any> };
type Projection = { lot: Lot; unitMills: number; remainderMills: number; allocatedMills: number; quantity: number };
export interface CostRevisionApplicationResult {
  applicationId: number;
  status: "applied" | "review_required";
  lotsUpdated: number;
  cogsRowsUpdated: number;
  totalCogsDeltaCents: number;
  issues: CostIssue[];
  replayed: boolean;
  inventoryEffectProof?: CostInventoryEffectProof;
  supplierReturnAdjustments?: SupplierReturnCostAdjustment[];
}
export interface CostComponentWriter {
  revalueComponent(lotId: number, component: CostComponent, unitMills: number, reason: string, tx: CostEvidenceTransaction): Promise<{ cogsRowsUpdated: number; totalCogsDeltaCents: number; supplierReturnAdjustments?: SupplierReturnCostAdjustment[] } | null>;
  revalueExactComponent?(lotId: number, component: CostComponent, totalMills: number, basisQuantity: number,
    reason: string, actorId: string, tx: CostEvidenceTransaction, recordedAt?: Date, sourceRevisionId?: number,
    options?: { excludedOrderCostIds: readonly number[] }): Promise<{ cogsRowsUpdated: number; totalCogsDeltaCents: number; supplierReturnAdjustments?: SupplierReturnCostAdjustment[] } | null>;
}

export interface CostApplicationOptions {
  /** Quantity edits may update proven stock/order costs, but are not a new
   * approval to create, reverse, or reclassify a historical expense. */
  historicalReconciliation?: "apply" | "preserve";
}

/** One inventory owner applies a source revision through the recorded graph.
 * It owns no physical balances. Missing roots, source intervals or descendants
 * are a durable review result; partial applications are never called complete. */
export async function applyCostRevision(
  tx: CostEvidenceTransaction, revision: RecordedCostRevision, writer: CostComponentWriter, actorId: string, now: Date,
  options: CostApplicationOptions = {},
): Promise<CostRevisionApplicationResult> {
  const historicalReconciliation = options.historicalReconciliation ?? "apply";
  if (!["apply", "preserve"].includes(historicalReconciliation))
    throw new CostEvidenceError("COST_APPLICATION_POLICY_INVALID", "Unsupported historical cost policy.");
  if (!actorId?.trim() || !(now instanceof Date) || !Number.isFinite(now.getTime())) throw new CostEvidenceError("COST_AUDIT_IDENTITY_REQUIRED", "Cost application requires an actor and valid clock.");
  await lockInventoryCostGraph(tx);
  const source = revision.contract;
  const valuation = await readRevisionValuationStatus(tx, source.scope.purchaseOrderId, revision.id);
  if (source.inventoryEffect) return applyNoInventoryEffect(tx, revision, actorId, now);
  const shipmentLineId = source.scope.kind === "shipment_line" ? source.scope.inboundShipmentLineId : null;
  const originsResult = await tx.execute(sql`
    SELECT origin.*
    FROM inventory.effective_lot_cost_origins origin
    WHERE origin.purchase_order_line_id = ${source.scope.purchaseOrderLineId}
      AND (${shipmentLineId}::integer IS NULL OR origin.inbound_shipment_line_id = ${shipmentLineId})
      AND (${source.component === "landed" && shipmentLineId === null}::boolean IS FALSE OR origin.inbound_shipment_line_id IS NULL)
    ORDER BY origin.inventory_lot_id LIMIT ${MAX_APPLICATION_LOTS + 1}
  `);
  const provenanceByReceivingLineId = await readReceivingLineCostProvenance(
    tx,
    originsResult.rows.map((origin) => costInteger(origin.receiving_line_id, "origin.receivingLineId", 1)),
  );
  const roots = originsResult.rows.flatMap((origin) => {
    const provenance = provenanceByReceivingLineId.get(costInteger(origin.receiving_line_id, "origin.receivingLineId", 1));
    if (!provenance) return [];
    return [{
      ...origin,
      cost_source_kind: provenance.cost_source_kind,
      cost_source_evidence: provenance.cost_source_evidence,
      has_reversal: provenance.has_reversal,
    }];
  });
  const verifiedSalesOnly = roots.some(root => root.cost_source_evidence?.historicalCostLinks?.verifiedSalesOnly === true);
  if (verifiedSalesOnly && !writer.revalueExactComponent) {
    throw new CostEvidenceError("COST_EXACT_WRITER_REQUIRED", "Repaired history requires the exact costing owner with verified-sale protection.");
  }
  const rootIds = roots.map((root) => costInteger(root.inventory_lot_id, "root.inventoryLotId", 1));
  const issues: CostIssue[] = [];
  if (valuation === "pending") {
    issues.push({ code: "COST_VALUATION_APPROVAL_REQUIRED",
      message: "Review this change on the purchase order before replacing the approved inventory and past sales costs." });
    const changes = await refreshReceiptProvisional(tx, source.scope.purchaseOrderLineId, [], false);
    if (changes.length) await insertAuditEventSql(tx, {
      timestamp: now, actor: actorId, action: "inventory.valuation.pending_review",
      target: `purchase_order_line:${source.scope.purchaseOrderLineId}`,
      changesJson: canonicalJson({ lots: changes }), contextJson: canonicalJson({ sourceRevisionId: revision.id }),
    });
  }
  if (historicalReconciliation === "preserve") {
    const scope = reconciliationScopeOrNull(source);
    const ledger = scope !== null ? await readReconciliationLedger(tx, scope) : null;
    if (ledger && (ledger.balances.historical_cogs > 0 || ledger.balances.inventory_variance > 0)) {
      // Do not duplicate an existing expense by adding the same amount to
      // inventory/order costs. The quantity correction can still be saved;
      // replacing that posting belongs to the explicit reconciliation owner.
      issues.push({ code: "COST_EXISTING_POSTING_PRESERVED", message:
        "An earlier approved cost adjustment is preserved. Review its stock links before applying this cost again." });
    }
  }
  if (source.evidence === "unknown" || source.evidence === "review_required") issues.push(source.issue!);
  if (source.currency !== "USD") issues.push({ code: "COST_CURRENCY_REVIEW", message: "The current inventory posting owner requires explicit USD source evidence." });
  if (source.totalMills === null || source.basePieces === null || source.totalMills < 0) issues.push({ code: "COST_SOURCE_NOT_APPLICABLE", message: "The source needs an explicit amount, quantity basis and supported signed-credit disposition." });
  if (roots.length > MAX_APPLICATION_LOTS) issues.push({ code: "COST_APPLICATION_LIMIT", message: "The complete cost graph exceeds the application limit; plan a bounded reviewed application." });
  if (roots.some((root) => root.cost_source_kind !== "purchase_order_line" || root.has_reversal)) issues.push({ code: "COST_ROOT_REVIEW_REQUIRED", message: "A receipt has unproven price provenance or a recorded reversal; review its contribution before revaluing inventory." });
  const unknownRoots = await tx.execute(sql`
    SELECT lot.id FROM inventory.inventory_lots lot
    WHERE lot.po_line_id = ${source.scope.purchaseOrderLineId}
      AND (${shipmentLineId}::integer IS NULL OR lot.inbound_shipment_id = ${source.scope.kind === "shipment_line" ? source.scope.inboundShipmentId : null})
      AND (${source.component === "landed" && shipmentLineId === null}::boolean IS FALSE OR lot.inbound_shipment_id IS NULL)
      AND NOT EXISTS(SELECT 1 FROM inventory.effective_lot_cost_origins origin WHERE origin.inventory_lot_id = lot.id)
      AND NOT EXISTS(SELECT 1 FROM inventory.lot_cost_contributions edge WHERE edge.output_lot_id = lot.id)
    ORDER BY lot.id LIMIT 1
  `);
  if (unknownRoots.rows.length > 0) issues.push({ code: "COST_HISTORICAL_LINEAGE_MISSING", message: `Inventory lot ${unknownRoots.rows[0].id} lacks an immutable receipt or transformation source.` });
  const graph = rootIds.length === 0 ? { rows: [] } : await tx.execute(sql`
    WITH RECURSIVE descendants(id) AS (
      SELECT value::integer FROM jsonb_array_elements_text(${JSON.stringify(rootIds)}::jsonb)
      UNION SELECT edge.output_lot_id FROM inventory.lot_cost_contributions edge JOIN descendants d ON edge.source_lot_id = d.id
    ) SELECT id FROM descendants ORDER BY id LIMIT ${MAX_APPLICATION_LOTS + 1}
  `);
  const lotIds = graph.rows.map((row) => costInteger(row.id, "graph.lotId", 1));
  const applicationLotIds = new Set(lotIds);
  if (lotIds.length > MAX_APPLICATION_LOTS) issues.push({ code: "COST_APPLICATION_LIMIT", message: "The complete cost graph exceeds the application limit." });
  const edgeResult = lotIds.length === 0 ? { rows: [] } : await tx.execute(sql`
    SELECT edge.* FROM inventory.lot_cost_contributions edge
    WHERE edge.output_lot_id IN (SELECT value::integer FROM jsonb_array_elements_text(${JSON.stringify(lotIds)}::jsonb)) ORDER BY edge.id LIMIT ${MAX_APPLICATION_EDGES + 1}
  `);
  if (edgeResult.rows.length > MAX_APPLICATION_EDGES) issues.push({ code: "COST_APPLICATION_LIMIT", message: "The complete cost contribution set exceeds the application limit." });
  const edgesByOutput = new Map<number, any[]>();
  for (const edge of edgeResult.rows) {
    const outputId = costInteger(edge.output_lot_id, "outputLotId", 1);
    const inputs = edgesByOutput.get(outputId) ?? []; inputs.push(edge); edgesByOutput.set(outputId, inputs);
  }
  const allLotIds = [...new Set([...lotIds, ...edgeResult.rows.map((edge) => costInteger(edge.source_lot_id, "sourceLotId", 1))])].sort((a,b) => a-b);
  const lotResult = allLotIds.length === 0 ? { rows: [] } : await tx.execute(sql`
    SELECT inventory_lots.*,
      EXISTS(SELECT 1 FROM inventory.cost_component_protections protection WHERE protection.inventory_lot_id=inventory_lots.id AND protection.component=${source.component}) AS component_protected
    FROM inventory.inventory_lots
    WHERE id IN (SELECT value::integer FROM jsonb_array_elements_text(${JSON.stringify(allLotIds)}::jsonb))
    ORDER BY id FOR UPDATE
  `);
  const lots = new Map<number, Lot>(lotResult.rows.map((row) => {
    const costs = normalizeLotCosts(row);
    return [costInteger(row.id, "lot.id", 1), {
      id: costInteger(row.id, "lot.id", 1), productMills: costInteger(costs.poMills.toString(), "productMills"),
      packagingMills: costInteger(costs.packagingMills.toString(), "packagingMills"),
      landedMills: costInteger(costs.landedMills.toString(), "landedMills"),
      qtyReceived: row.qty_received == null ? 0 : costInteger(row.qty_received, "qtyReceived"), source: row,
    }];
  }));
  for (const lot of lots.values()) if (lot.qtyReceived === 0) issues.push({
    code: "COST_HISTORICAL_BASIS_MISSING", message: `Lot ${lot.id} has no proven original quantity basis. No physical work was replayed.`,
  });
  if (lots.size !== allLotIds.length) issues.push({ code: "COST_GRAPH_LOT_MISSING", message: "A recorded contribution refers to a missing inventory lot." });
  if (lotIds.some((id) => { const lot = lots.get(id); return lot?.source.component_protected || (source.component === "product" && lot?.source.cost_source === "manual"); })) {
    issues.push({ code: "COST_MANUAL_OVERRIDE_REVIEW", message: "A manual correction protects this component. Review its disposition before a source revision may replace it; unrelated components remain independent." });
  }
  const projections = new Map<number, Projection>();
  const contributionIntervals = new Map<number, CostQuantityInterval[]>();
  let quantityPreparation = false;
  if (issues.length === 0 && writer.revalueExactComponent) {
    await tx.execute(sql`SAVEPOINT cost_quantity_preparation`);
    quantityPreparation = true;
    for (const lot of lots.values()) {
      await tx.execute(sql`SAVEPOINT cost_quantity_import`);
      try {
        await ensureLotCostQuantityBasis(tx, { ...lot.source, id:lot.id }, actorId, now,
          { retainUnresolvedQuantity: applicationLotIds.has(lot.id), verifyOnHand: true });
        await tx.execute(sql`RELEASE SAVEPOINT cost_quantity_import`);
      }
      catch (error) {
        if (!(error instanceof CostEvidenceError)) throw error;
        await tx.execute(sql`ROLLBACK TO SAVEPOINT cost_quantity_import`);
        await tx.execute(sql`RELEASE SAVEPOINT cost_quantity_import`);
        issues.push({ code: error.code, message: error.message });
      }
    }
    const mappings = await tx.execute(sql`SELECT mapping.contribution_id,allocation.intervals,allocation.quantity
      FROM inventory.lot_cost_contribution_allocations mapping
      JOIN inventory.lot_cost_quantity_allocations allocation ON allocation.id=mapping.allocation_id
      JOIN inventory.lot_cost_contributions edge ON edge.id=mapping.contribution_id AND edge.source_lot_id=allocation.inventory_lot_id
      WHERE mapping.contribution_id IN
        (SELECT value::bigint FROM jsonb_array_elements_text(${JSON.stringify(edgeResult.rows.map(edge=>String(edge.id)))}::jsonb))`);
    for (const row of mappings.rows) contributionIntervals.set(costInteger(row.contribution_id,"contribution.id",1),row.intervals);
  }
  if (issues.length === 0 && source.totalMills !== null && source.basePieces !== null) {
    for (const root of roots) {
      const lot = lots.get(Number(root.inventory_lot_id))!;
      try {
        const quantity = costInteger(root.received_variant_qty, "receivedVariantQty", 1);
        const units = costInteger(root.units_per_variant_snapshot, "unitsPerVariantSnapshot", 1);
        const pieces = costInteger((BigInt(quantity)*BigInt(units)).toString(), "root pieces", 1);
        const start = costInteger(shipmentLineId === null ? root.purchase_start_base_piece : root.shipment_start_base_piece, "startBasePiece");
        const receiptCost = source.receiptCostSegments ? receiptSegmentCost(source.receiptCostSegments, start, pieces, Number(root.receiving_line_id)) : null;
        const projection = projectShipmentAndDirectFreight({ totalMills: receiptCost?.totalMills ?? source.totalMills,
          basePieces: receiptCost ? pieces : source.basePieces, startBasePiece: receiptCost ? 0 : start,
          lotQuantity: quantity, unitsPerVariantSnapshot: units }, source.directLanded ? {
            totalMills: source.directLanded.totalMills, basePieces: source.directLanded.basePieces,
            startBasePiece: costInteger(root.purchase_start_base_piece, "purchaseStartBasePiece"),
          } : undefined);
        projections.set(lot.id, { lot, unitMills: projection.unitMills, remainderMills: projection.remainderMills, allocatedMills: projection.allocatedMills, quantity: projection.lotQuantity });
      } catch (error) {
        issues.push({ code: "COST_SOURCE_INTERVAL_REVIEW", message: `Lot ${lot.id} is outside the captured source quantity: ${error instanceof Error ? error.message : "invalid interval"}` });
      }
    }
    const pending = new Set(lotIds.filter((id) => !projections.has(id)));
    while (pending.size > 0 && issues.length === 0) {
      let advanced = false;
      for (const id of pending) {
        const inputs = edgesByOutput.get(id) ?? [];
        if (inputs.length === 0 || inputs.some((edge) => pending.has(Number(edge.source_lot_id)))) continue;
        const denominators = new Set(inputs.map((edge) => costInteger(edge.output_qty, "outputQty", 1)));
        const offsets = new Set(inputs.map((edge) => costInteger(edge.output_start_qty, "outputStartQty")));
        const operations = new Set(inputs.map((edge) => String(edge.operation_key)));
        if (denominators.size !== 1 || offsets.size !== 1 || operations.size !== 1) {
          issues.push({ code: "COST_CONTRIBUTION_DENOMINATOR_CONFLICT", message: `Output lot ${id} has inconsistent conversion intervals.` }); break;
        }
        let inputTotal = BigInt(0);
        for (const edge of inputs) {
          const parentId = costInteger(edge.source_lot_id, "sourceLotId", 1);
          const parent = lots.get(parentId)!;
          const parentProjection = projections.get(parentId);
          const sourceQty = costInteger(edge.source_qty, "sourceQty", 1);
          if (sourceQty > parent.qtyReceived || (!writer.revalueExactComponent && parentProjection?.remainderMills)) {
            issues.push({ code: "COST_TRANSFORM_RESIDUAL_REVIEW", message: `Lot ${parentId} has an unproven source interval or uniform-cost residual.` }); break;
          }
          if (writer.revalueExactComponent) {
            const intervals = contributionIntervals.get(costInteger(edge.id,"contribution.id",1));
            if (!intervals || intervals.reduce((sum,interval)=>sum+interval.quantity,0)!==sourceQty) {
              issues.push({code:"COST_CONTRIBUTION_INTERVAL_MISSING",message:`Contribution ${edge.id} has no complete quantity-cost allocation.`}); break;
            }
            validateCostQuantityIntervals(intervals,parent.qtyReceived);
            const totals = lotCostTotals(parent.source).totals;
            const existingTotal = source.component==="product" ? totals.poMills : source.component==="packaging" ? totals.packagingMills : totals.landedMills;
            inputTotal += costForQuantityIntervals(parentProjection ? BigInt(parentProjection.allocatedMills) : existingTotal,parent.qtyReceived,intervals);
          } else {
            const parentCost = parentProjection?.unitMills ?? costInteger(parent.source[componentColumn[source.component]], "parentCost");
            inputTotal += BigInt(parentCost) * BigInt(sourceQty);
          }
        }
        if (issues.length > 0) break;
        const lot = lots.get(id)!;
        try {
          // Every output layer owns its immutable interval of the COMPLETE
          // operation. Cumulative allocation conserves a 7-mill input split
          // into three one-unit lots as 2 + 2 + 3, never 2 + 2 + 2.
          const projected = projectCostForFrozenLot({ totalMills: costInteger(inputTotal.toString(), "conversionTotalMills"),
            basePieces: [...denominators][0], startBasePiece: [...offsets][0], lotQuantity: lot.qtyReceived, unitsPerVariantSnapshot: 1 });
          projections.set(id, { lot, unitMills: projected.unitMills, allocatedMills: projected.allocatedMills,
            quantity: lot.qtyReceived, remainderMills: projected.remainderMills });
        } catch (error) {
          issues.push({ code: "COST_TRANSFORM_INTERVAL_REVIEW", message: `Output lot ${id} cannot represent the captured cost interval: ${error instanceof Error ? error.message : "invalid interval"}` }); break;
        }
        pending.delete(id); advanced = true;
      }
      if (!advanced && issues.length === 0) issues.push({ code: "COST_GRAPH_INCOMPLETE", message: "The cost contribution graph is cyclic or missing a parent." });
    }
  }
  const targets = [...projections.values()].sort((a,b) => a.lot.id-b.lot.id);
  if (!writer.revalueExactComponent && targets.some((target) => target.remainderMills !== 0)) {
    issues.push({ code: "COST_UNIFORM_LOT_RESIDUAL_REVIEW", message: "This source cannot be represented exactly by the existing uniform lot cost. Its exact remainder is preserved for review; no partial revaluation was posted." });
  }
  if (quantityPreparation) {
    // A graph that cannot be valued must not leave behind imports for only
    // some of its lots. Successful custody and costing commit together below.
    if (issues.length > 0) await tx.execute(sql`ROLLBACK TO SAVEPOINT cost_quantity_preparation`);
    await tx.execute(sql`RELEASE SAVEPOINT cost_quantity_preparation`);
  }
  const quantityReviews: CostIssue[] = [];
  if (issues.length === 0 && writer.revalueExactComponent) {
    for (const target of targets) quantityReviews.push(...await readCostQuantityReview(tx, {
      lotId: target.lot.id, lotNumber: String(target.lot.source.lot_number ?? target.lot.id),
      basisQuantity: target.quantity, component: source.component, totalMills: target.allocatedMills, currency: source.currency!,
    }));
  }
  const orderReview = verifiedSalesOnly
    ? await reviewRepairedOrderCosts(tx, lotIds) : null;
  // A remaining stock discrepancy must not send an already reviewed receipt
  // through the same transfer/repacking approval again. Mixed receipt scopes
  // retain the repair action until all of their source histories are reviewed.
  const costLinksAlreadyReviewed = roots.length > 0
    && roots.every(root => root.cost_source_evidence?.historicalCostLinks?.verifiedSalesOnly === true);
  const allIssues = [...issues, ...quantityReviews.map(issue => costLinksAlreadyReviewed
    ? { ...issue, costLinksAlreadyReviewed: true as const } : issue), ...(orderReview?.issues ?? [])];
  const receivedBasePieces = roots.reduce((sum,root) => sum + BigInt(String(root.received_variant_qty))*BigInt(String(root.units_per_variant_snapshot)),BigInt(0));
  const reconciliation = historicalReconciliation === "preserve" || valuation === "pending" ? null : await planCostReconciliation(tx,revision,allIssues,
    issues.length===0 && source.basePieces!==null && receivedBasePieces===BigInt(source.basePieces));
  const identity = { costAllocationVersion: writer.revalueExactComponent ? 3 : 1, sourceRevisionId: revision.id, lotIds, graph: edgeResult.rows, issues: allIssues,
    ...(reconciliation ? { reconciliation:reconciliation.identity } : {}),
    ...(historicalReconciliation === "preserve" ? { historicalReconciliation } : {}),
    ...(orderReview ? { verifiedOrderEvidence:{fingerprint:orderReview.evidenceVersion,records:orderReview.evidence} } : {}),
    targets: targets.map((target) => ({ id: target.lot.id, unitMills: target.unitMills, remainderMills: target.remainderMills,
      allocatedMills: target.allocatedMills, quantity: target.quantity })) };
  const planFingerprint = costFingerprint(identity);
  const replay = await tx.execute(sql`SELECT id,status,evidence FROM inventory.cost_applications WHERE source_revision_id = ${revision.id} ORDER BY id DESC LIMIT 1`);
  const currentComponentsMatch = targets.every((target) => {
    if (!writer.revalueExactComponent) return Number(target.lot.source[componentColumn[source.component]]) === target.unitMills;
    if (!hasExactLotCostTotals(target.lot.source)) return false;
    const totals = lotCostTotals(target.lot.source).totals;
    return (source.component==="product" ? totals.poMills : source.component==="packaging" ? totals.packagingMills : totals.landedMills) === BigInt(target.allocatedMills);
  });
  if (replay.rows[0]?.evidence.planFingerprint === planFingerprint && (issues.length > 0 || currentComponentsMatch)
    && (!reconciliation || reconciliation.matches)) {
    return { ...replay.rows[0].evidence.result, applicationId: costInteger(replay.rows[0].id, "applicationId", 1), replayed: true };
  }
  const applicationKey = costFingerprint({ planFingerprint, priorApplicationId: replay.rows[0]?.id ?? null });
  const result: CostRevisionApplicationResult = { applicationId: 0, status: allIssues.length > 0 ? "review_required" : "applied", lotsUpdated: 0, cogsRowsUpdated: 0, totalCogsDeltaCents: 0, issues: allIssues, replayed: false };
  const changes: Array<{ lotId: number; before: unknown; after: unknown }> = [];
  if (issues.length === 0) {
    for (const target of targets) {
      const { lot } = target;
      const previousTotals = writer.revalueExactComponent ? lotCostTotals(lot.source) : null;
      const before = { productMills: lot.productMills, packagingMills: lot.packagingMills, landedMills: lot.landedMills,
        ...(previousTotals ? { basisQuantity:previousTotals.basisQuantity,
          extendedTotals:Object.fromEntries(Object.entries(previousTotals.totals).map(([key,value])=>[key,value.toString()])) } : {}),
      };
      const after = replaceCostComponent({ current: {
        productMills:lot.productMills, packagingMills:lot.packagingMills, landedMills:lot.landedMills,
      }, component: source.component, unitMills: target.unitMills });
      if (after.totalMills < 0) throw new CostEvidenceError("COST_NEGATIVE_LOT", "The current lot owner cannot represent a negative total.", { lotId: lot.id });
      const revalue = writer.revalueExactComponent
        ? await writer.revalueExactComponent(lot.id,source.component,target.allocatedMills,target.quantity,`source_revision:${revision.id}`,actorId,tx,now,revision.id,
          orderReview ? {excludedOrderCostIds:orderReview.excludedIds} : undefined)
        : await writer.revalueComponent(lot.id, source.component, target.unitMills, `source_revision:${revision.id}`, tx);
      if (!revalue) throw new CostEvidenceError("COST_LOT_DISAPPEARED", "A locked cost application lot was not updated.", { lotId: lot.id });
      result.lotsUpdated++;
      result.cogsRowsUpdated = costInteger((BigInt(result.cogsRowsUpdated) + BigInt(costInteger(revalue.cogsRowsUpdated, "cogsRowsUpdated"))).toString(), "cogsRowsUpdated");
      result.totalCogsDeltaCents = costInteger((BigInt(result.totalCogsDeltaCents) + BigInt(costInteger(revalue.totalCogsDeltaCents, "totalCogsDeltaCents", -Number.MAX_SAFE_INTEGER))).toString(), "totalCogsDeltaCents", -Number.MAX_SAFE_INTEGER);
      if (revalue.supplierReturnAdjustments?.length) {
        (result.supplierReturnAdjustments ??= []).push(...revalue.supplierReturnAdjustments);
      }
      changes.push({ lotId: lot.id, before, after: { ...after, component: source.component, allocatedMills: target.allocatedMills, quantity: target.quantity, remainderMills: target.remainderMills } });
    }
  }
  const application = await tx.execute(sql`
    INSERT INTO inventory.cost_applications(application_key,source_revision_id,status,evidence,recorded_by,recorded_at)
    VALUES (${applicationKey},${revision.id},${result.status},${canonicalJson({ ...identity, planFingerprint, result })}::jsonb,${actorId},${now}) RETURNING id
  `);
  result.applicationId = costInteger(application.rows[0]?.id, "applicationId", 1);
  const historicalCostAdjustments = reconciliation
    ? await postCostReconciliation(tx,reconciliation,revision,result.applicationId,actorId,now) : [];
  for (const change of changes) await tx.execute(sql`
    INSERT INTO inventory.cost_application_lots(application_id,inventory_lot_id,before_state,after_state)
    VALUES (${result.applicationId},${change.lotId},${canonicalJson(change.before)}::jsonb,${canonicalJson(change.after)}::jsonb)
  `);
  if (issues.length === 0 || historicalCostAdjustments.length > 0) await tx.execute(sql`
    INSERT INTO inventory.cost_reporting_events(application_id,contract_version,payload,recorded_at)
    VALUES (${result.applicationId},1,${canonicalJson({ contractVersion: 1, currency: source.currency, sourceRevisionId: revision.id, sourceFingerprint: source.fingerprint, component: source.component, changes, cogsDeltaCents: result.totalCogsDeltaCents, actorId, recordedAt: now.toISOString(),
      ...(quantityReviews.length === 0 ? {} : { unresolvedQuantities: quantityReviews.map(issue => issue.unresolvedQuantity!) }),
      ...(historicalCostAdjustments.length === 0 ? {} : { historicalCostAdjustments }),
      ...(result.supplierReturnAdjustments?.length ? { supplierReturnAdjustments: result.supplierReturnAdjustments } : {}),
    })}::jsonb,${now})
  `);
  if (allLotIds.length > 0) {
    const refreshed = await tx.execute(sql`SELECT * FROM inventory.inventory_lots
      WHERE id IN (SELECT value::integer FROM jsonb_array_elements_text(${JSON.stringify(allLotIds)}::jsonb))`);
    const reviewedByLot = new Map(refreshed.rows.map((lot) => [Number(lot.id), lotCostNeedsReview(lot)]));
    const followUps = await tx.execute(sql`SELECT id,inventory_lot_id FROM inventory.lot_cost_follow_ups
      WHERE inventory_lot_id IN (SELECT value::integer FROM jsonb_array_elements_text(${JSON.stringify(allLotIds)}::jsonb))
      ORDER BY id`);
    for (const followUp of followUps.rows) await tx.execute(sql`
      INSERT INTO inventory.lot_cost_follow_up_attempts(follow_up_id,application_id,state,evidence,recorded_by,recorded_at)
      VALUES (${followUp.id},${result.applicationId},${result.status === "applied" && reviewedByLot.get(Number(followUp.inventory_lot_id)) === false ? "resolved" : "review_required"},
        ${canonicalJson({ sourceRevisionId: revision.id, result })}::jsonb,${actorId},${now}) ON CONFLICT DO NOTHING
    `);
  }
  return result;
}
