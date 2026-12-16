import { costFingerprint, costInteger, CostEvidenceError, lockInventoryCostGraph, type RecordedCostRevision } from "../../inventory/cost-evidence.repository.api";
import { readPurchaseApprovalActor } from "../../identity/purchase-approval-authority.api";
import { assertQuantityAmendmentAuthority } from "../domain/po-quantity-amendment.policy";
import { confirmedValuationSource } from "../domain/valuation-approval";
import { buildPoLandedCostRevisionInputs } from "../domain/po-landed-cost-allocation";
import { recordCostRevision } from "../infrastructure/cost-source-revision.repository";
import { lockPurchaseOrderForLandedCosts, readPoLandedCostRecords, readPoProductLinesForLandedCosts } from "../infrastructure/po-landed-cost.repository";
import { readPriorDirectLineIds, readValuationDependencies, readValuationHead, requireApprovedChargeInvoices } from "../infrastructure/valuation-approval.repository";
import type { AmendmentTransaction } from "../infrastructure/po-quantity-amendment.repository";
import { recordPurchaseCostRevisions } from "./purchase-cost-application.service";
import { recordShipmentCostRevisions } from "./shipment-cost-application.service";

export async function prepareValuationSources(tx: AmendmentTransaction, orderId: number, actorId: string, at: Date) {
  await lockInventoryCostGraph(tx);
  const order = await lockPurchaseOrderForLandedCosts(tx, orderId);
  if (!order || order.currency !== "USD" || ["draft", "cancelled"].includes(order.status))
    throw new CostEvidenceError("VALUATION_ORDER_UNAVAILABLE", "Select an active USD purchase order.");
  const lines = await readPoProductLinesForLandedCosts(tx, orderId);
  const lineIds = lines.map(row => row.id);
  if (!lineIds.length) throw new CostEvidenceError("VALUATION_NO_GOODS", "This order has no eligible product lines.");
  const before = await readValuationDependencies(tx, lineIds);
  const directCharges = await readPoLandedCostRecords(tx, orderId);
  await requireApprovedChargeInvoices(tx, [
    ...directCharges.map(charge => charge.vendorInvoiceId),
    ...before.costs.map(charge => charge.vendor_invoice_id),
  ].flatMap(id => id == null ? [] : [costInteger(id, "invoice ID", 1)]),
  before.costs.map(charge => costInteger(charge.id, "charge ID", 1)));
  assertQuantityAmendmentAuthority(await readPurchaseApprovalActor(tx, actorId));
  const head = await readValuationHead(tx, orderId);
  const revisions: RecordedCostRevision[] = [];
  for (const line of lines) {
    const supplier = await recordPurchaseCostRevisions(tx, line.id, actorId, at);
    if (supplier.length !== 2) throw new CostEvidenceError("VALUATION_SOURCE_MISSING", "Verify the product and packaging sources for this order.");
    revisions.push(...supplier);
  }
  // Record the direct share before shipment costing reads it. A removed final
  // charge needs a real zero revision against the prior direct allocation.
  const previousDirect = await readPriorDirectLineIds(tx, lineIds);
  if (directCharges.length || previousDirect.size) {
    const proposals = buildPoLandedCostRevisionInputs(orderId, lines, directCharges);
    for (const row of proposals) {
      if (directCharges.length || previousDirect.has(row.lineId)) {
        revisions.push(await recordCostRevision(tx, row.input, actorId, at, row.sourceEvidence));
      }
    }
  }
  const members = new Set(lineIds);
  for (const shipment of before.shipments) {
    // Preserve other orders' authority on a shared load. A zero confirmation
    // must be recorded only for the lines explicitly in this approval.
    const shipmentId = costInteger(shipment.id, "shipment ID", 1);
    const eligible = before.shipmentLines.filter(line => Number(line.inbound_shipment_id) === shipmentId
      && members.has(Number(line.purchase_order_line_id)));
    const result = await recordShipmentCostRevisions(tx, shipmentId, actorId, at,
      { confirmNoShipmentCharges: true, purchaseOrderId: orderId });
    const shipmentLines = new Set(result.revisions.flatMap(row => row.contract.scope.kind === "shipment_line"
      ? [row.contract.scope.inboundShipmentLineId] : []));
    if (shipmentLines.size !== eligible.length || result.issues.length || eligible.some(line => !shipmentLines.has(Number(line.id)))) {
      throw new CostEvidenceError("VALUATION_SHIPMENT_SOURCE", result.issues[0]?.message ?? "Verify shipment line ownership before approving costs.");
    }
    revisions.push(...result.revisions);
  }
  const sources = revisions.map(confirmedValuationSource);
  const origins = before.evidence.flatMap(row => row.graph.origins)
    .filter(row => members.has(Number(row.purchase_order_line_id)));
  const receivedLines = new Set(origins.map(origin => costInteger(origin.purchase_order_line_id, "origin purchase line", 1)));
  if (revisions.some(row => row.contract.component === "product" && !row.contract.inventoryEffect &&
    !receivedLines.has(row.contract.scope.purchaseOrderLineId)))
    throw new CostEvidenceError("VALUATION_STOCK_MISSING", "Receive the goods before finalizing their inventory costs.");
  const charges = [
    ...directCharges.map(row => ({ chargeId: row.id, shipmentId: null, kind: row.costType, amountCents: row.amountCents })),
    ...before.costs.map(row => ({ chargeId: costInteger(row.id, "charge ID", 1),
      shipmentId: costInteger(row.inbound_shipment_id, "shipment ID", 1),
      kind: String(row.cost_type), amountCents: costInteger(row.actual_cents ?? row.estimated_cents, "charge cents") })),
  ];
  const sourceVersion = costFingerprint({ contract: 1, orderId, sources, charges, origins });
  return { before, head, revisions, sources, charges, sourceVersion, lineIds };
}
