import { z } from "zod";
import { valuationOrderIdSchema } from "@shared/procurement/valuation-approval";
import { purchaseLineInventoryEffect, type PurchaseLineCostStatus } from "@shared/procurement/purchase-cost-status";
import { costFingerprint, costInteger, type CostEvidenceTransaction } from "../../inventory/cost-evidence.repository.api";
import { readLatestCostApplicationStatuses } from "../../inventory/cost-application-public.api";
import { readValuationLotEvidence } from "../../inventory/valuation-completion.api";
import { buildPoLandedCostRevisionInputs } from "../domain/po-landed-cost-allocation";
import { verifiedStoredCostSource } from "../domain/cost-source-compatibility";
import { evaluateValuationCompletion, type CurrentValuation, type ValuationCompletion, type ValuationScope } from "../domain/valuation-completion";
import { readPoLandedCostRecordsForOrders, readPoProductLinesForLandedCostsBatch } from "../infrastructure/po-landed-cost.repository";
import { visitPurchaseCostStatusScopes } from "../infrastructure/purchase-cost-status-batch.repository";
import {
  readApprovedChargeDocuments, readCurrentValuationRevisions, readValuationLineFacts,
  readValuationOrders, readValuationShipmentLines,
} from "../infrastructure/valuation-completion.repository";
import { readApprovedValuationLines, readReceivingLineCostProvenance } from "./cost-source-evidence-public";
import { prepareShipmentCostRevisionBatch } from "./shipment-cost-revisions";

export type { ValuationCompletion } from "../domain/valuation-completion";

const ORDER_PAGE = 100; // Maximum supported by visitPurchaseCostStatusScopes.

function group<T>(rows: readonly T[], key: (row: T) => number) {
  const map = new Map<number, T[]>();
  for (const row of rows) {
    const id = key(row);
    const members = map.get(id) ?? [];
    members.push(row);
    map.set(id, members);
  }
  return map;
}

async function readCurrentCosts(tx: CostEvidenceTransaction, orderIds: number[]) {
  const products = await readPoProductLinesForLandedCostsBatch(tx, orderIds);
  const lineIds = products.map(line => line.id);
  const revisions = await readCurrentValuationRevisions(tx, lineIds);
  const postings = await readLatestCostApplicationStatuses(tx, revisions.map(row => row.id));
  const approvedLines = new Set(await readApprovedValuationLines(tx, lineIds));
  const supplier = new Map<number, PurchaseLineCostStatus>();
  const productsByOrder = group(products, row => row.purchaseOrderId);
  const scopes = new Map([...productsByOrder].map(([id, rows]) => [id, rows.map(row => row.id)]));
  await visitPurchaseCostStatusScopes(tx, scopes, (_id, status) => {
    for (const line of status.lines) supplier.set(line.purchaseOrderLineId, line);
  });
  const assignments = await readValuationShipmentLines(tx, lineIds);
  const shipments = await prepareShipmentCostRevisionBatch(tx, [...new Set(assignments.map(row => row.shipmentId))]);
  const shipping = new Map<number, string>();
  for (const batch of shipments.values()) {
    if (batch.issues.length) continue;
    for (const proposal of batch.proposals) {
      const scope = proposal.input.scope;
      if (scope.kind === "shipment_line" && !proposal.input.issue)
        shipping.set(scope.inboundShipmentLineId, costFingerprint(proposal));
    }
  }
  return { products: productsByOrder, revisions: group(revisions, row => row.lineId),
    assignments: group(assignments, row => row.lineId), approvedLines, supplier, postings, shipping };
}

async function readPage(tx: CostEvidenceTransaction, ids: number[]) {
  const orders = await readValuationOrders(tx, ids);
  const lines = await readValuationLineFacts(tx, ids);
  const byOrder = group(lines, row => row.orderId);
  const charges = await readPoLandedCostRecordsForOrders(tx, ids);
  const direct = group(charges, row => row.purchaseOrderId);
  const confirmedDocuments = await readApprovedChargeDocuments(tx, charges.flatMap(row => row.vendorInvoiceId == null ? [] : [row.vendorInvoiceId]));
  const candidates = orders.filter(order => order.head || !order.hasReceipts && !order.hasPriorRevisions);
  const lotIds = candidates.flatMap(order => (byOrder.get(order.id) ?? []).map(line => line.id));
  const lots = await readValuationLotEvidence(tx, lotIds);
  const receipts = await readReceivingLineCostProvenance(tx, [...lots.values()].flatMap(row =>
    row.origins.map(origin => costInteger(origin.receiving_line_id, "receiving line", 1))));
  const scopes = new Map<number, ValuationScope>();
  for (const order of orders) {
    const rows = byOrder.get(order.id) ?? [];
    const products = rows.filter(line => line.type === "product");
    scopes.set(order.id, {
      purchaseOrderId: order.id, head: order.head, currency: order.currency, lineCount: rows.length,
      allProductsClosedWithoutReceipt: products.length === 0 || order.physicalStatus === "short_closed"
        && products.every(row => row.status === "closed" && row.closeReason.length > 0 && !row.received && !row.returned),
      hasReceiptHistory: order.hasReceipts, pendingReceipt: order.pendingReceipt,
      hasCharges: direct.has(order.id) || order.hasShipmentCharges || order.shipping !== 0
        || rows.some(line => line.status !== "cancelled" && line.type !== "product"),
      hasValuedInventory: order.hasPriorRevisions || rows.some(row => lots.get(row.id)?.hasLots !== false),
    });
  }
  const selected = [...scopes.values()].filter(scope => scope.head && !scope.pendingReceipt);
  const live = selected.length ? await readCurrentCosts(tx, selected.map(row => row.purchaseOrderId)) : null;
  return { scopes, live, direct, lots, receipts, confirmedDocuments };
}

function completion(orderId: number, page: Awaited<ReturnType<typeof readPage>>): ValuationCompletion {
    const { scopes, live, direct, lots, receipts, confirmedDocuments } = page;
    const scope = scopes.get(orderId);
    if (!scope) return { purchaseOrderId: orderId, complete: false, notApplicable: false, approvalId: null,
      sourceVersion: null, reason: "VALUATION_SOURCE_MISSING", detail: "Purchase order not found." };
    if (!scope.head || scope.pendingReceipt || !live) return evaluateValuationCompletion(scope);
    const products = live.products.get(orderId) ?? [];
    const members = new Set(products.map(line => line.id));
    const bills = direct.get(orderId) ?? [];
    const proof: CurrentValuation = { current: !!products.length && bills.every(bill =>
      bill.vendorInvoiceId == null || confirmedDocuments.has(bill.vendorInvoiceId)), posted: true, revisionIds: [], sources: [], origins: [] };
    const priorDirect = products.some(line => live.revisions.get(line.id)?.some(row =>
      row.component === "landed" && row.shipmentLineId === null));
    const directInputs = new Map((bills.length || priorDirect ? buildPoLandedCostRevisionInputs(orderId, products, bills) : [])
      .map(({ lineId, input, sourceEvidence }) => [lineId, costFingerprint({ input, sourceEvidence })]));

    for (const product of products) {
      const status = live.supplier.get(product.id);
      const inventory = lots.get(product.id);
      const revisions = live.revisions.get(product.id) ?? [];
      if (!status || !inventory || !live.approvedLines.has(product.id)) { proof.current = false; continue; }
      const hasReceipt = inventory.origins.some(origin => Number(origin.purchase_order_line_id) === product.id);
      if (inventory.unproven || !hasReceipt && !purchaseLineInventoryEffect(status)
        || status.receiptCosting && (status.receiptCosting.provisionalPieces !== 0 || status.receiptCosting.unassignedInvoicePieces !== 0))
        proof.posted = false;
      for (const origin of inventory.origins) {
        if (!members.has(Number(origin.purchase_order_line_id))) continue;
        const receipt = receipts.get(Number(origin.receiving_line_id));
        if (!receipt) { proof.current = false; continue; }
        proof.origins.push({ ...origin, cost_source_kind: receipt.cost_source_kind,
          cost_source_evidence: receipt.cost_source_evidence, reversed: receipt.has_reversal });
      }
      const shipments = new Set((live.assignments.get(product.id) ?? []).map(line => line.id));
      const applied = revisions.filter(row => row.component === "landed" && row.shipmentLineId !== null);
      if (shipments.size !== applied.length || bills.length && !revisions.some(row =>
        row.component === "landed" && row.shipmentLineId === null)) proof.current = false;
      for (const revision of revisions) {
        proof.revisionIds.push(revision.id);
        if (live.postings.get(revision.id) !== "applied") proof.posted = false;
        const stored = verifiedStoredCostSource(revision);
        if (!stored || stored.input.scope.purchaseOrderId !== orderId || stored.input.scope.purchaseOrderLineId !== product.id
          || stored.input.component !== revision.component || stored.input.basePieces === null || stored.input.totalMills === null
          || typeof revision.fingerprint !== "string") { proof.current = false; continue; }
        proof.sources.push({ lineId: product.id, shipmentLineId: revision.shipmentLineId,
          component: stored.input.component, revision: revision.revision, fingerprint: revision.fingerprint,
          totalMills: stored.input.totalMills, basePieces: stored.input.basePieces });
        if (revision.component === "landed") {
          const shippingId = revision.shipmentLineId;
          if (shippingId === null ? directInputs.get(product.id) !== revision.fingerprint
            : !shipments.has(shippingId) || live.shipping.get(shippingId) !== revision.fingerprint) proof.current = false;
        } else {
          const component = status.components.find(row => row.component === revision.component);
          if (!component?.sourceCurrent || component.sourceRevisionId !== revision.id || component.sourceEvidence !== "confirmed")
            proof.current = false;
          if (component?.status !== "applied") proof.posted = false;
        }
      }
    }
    return evaluateValuationCompletion(scope, proof);
}

/** Caller supplies a repeatable-read snapshot or the owning command's transaction.
 * No locks, simulated commands, revision inserts, or changes to lot flags. */
export async function readValuationCompletion(tx: CostEvidenceTransaction, purchaseOrderIds: readonly number[]): Promise<Map<number, ValuationCompletion>> {
  const ids = [...new Set(z.array(valuationOrderIdSchema).parse(purchaseOrderIds))].sort((a, b) => a - b);
  const result = new Map<number, ValuationCompletion>();
  for (let offset = 0; offset < ids.length; offset += ORDER_PAGE) {
    const page = ids.slice(offset, offset + ORDER_PAGE);
    const evidence = await readPage(tx, page);
    for (const id of page) result.set(id, completion(id, evidence));
  }
  return result;
}
