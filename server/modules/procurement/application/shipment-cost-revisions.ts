import { recordCostRevision } from "../infrastructure/cost-source-revision.repository";
import type { CostIssue } from "@shared/procurement/cost-source-contracts";
import { costInteger, lockInventoryCostGraph, type CostEvidenceTransaction, type RecordedCostRevision } from "../../inventory/cost-evidence.repository.api";
import type { ShipmentCostProposal } from "./shipment-cost-source-identity";
import { buildShipmentCostRevisionProposals, type ShipmentRevisionOptions } from "./shipment-cost-revision-proposals";
import { readShipmentCostRevisionEvidence, shipmentCostReadBatches } from "../infrastructure/shipment-cost-revision-read.repository";

type ShipmentRevisionProposal = ShipmentCostProposal;

export async function prepareShipmentCostRevisions(tx: CostEvidenceTransaction, shipmentId: number, options: ShipmentRevisionOptions = {}): Promise<{ proposals: ShipmentRevisionProposal[]; issues: CostIssue[] }> {
  costInteger(shipmentId, "shipmentId", 1);
  const evidence = await readShipmentCostRevisionEvidence(tx, [shipmentId]);
  return buildShipmentCostRevisionProposals(shipmentId, evidence.get(shipmentId)!, options);
}

/** Callers retain their existing read snapshot; no cross-request cache or writes. */
export async function prepareShipmentCostRevisionBatch(tx: CostEvidenceTransaction, shipmentIds: readonly number[]): Promise<Map<number, { proposals: ShipmentRevisionProposal[]; issues: CostIssue[] }>> {
  const result = new Map<number, { proposals: ShipmentRevisionProposal[]; issues: CostIssue[] }>();
  for (const ids of shipmentCostReadBatches(shipmentIds)) {
    const evidence = await readShipmentCostRevisionEvidence(tx, ids);
    for (const id of ids) result.set(id, buildShipmentCostRevisionProposals(id, evidence.get(id)!));
  }
  return result;
}

export async function recordShipmentCostRevisions(tx: CostEvidenceTransaction, shipmentId: number, actorId: string, now: Date,
  options: ShipmentRevisionOptions & { purchaseOrderId?: number } = {}): Promise<{ revisions: RecordedCostRevision[]; issues: CostIssue[] }> {
  await lockInventoryCostGraph(tx);
  const { proposals, issues } = await prepareShipmentCostRevisions(tx, shipmentId, options);
  const revisions: RecordedCostRevision[] = [];
  for (const proposal of proposals) {
    if (options.purchaseOrderId !== undefined && proposal.input.scope.purchaseOrderId !== options.purchaseOrderId) continue;
    revisions.push(await recordCostRevision(tx, proposal.input, actorId, now, proposal.sourceEvidence));
  }
  return { revisions, issues };
}
