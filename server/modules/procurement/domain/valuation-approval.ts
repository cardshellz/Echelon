import type { ValuationPreview } from "@shared/procurement/valuation-approval";
import { costInteger, CostEvidenceError } from "../../inventory/cost-evidence-values.api";
import type { RecordedCostRevision } from "../../inventory/cost-evidence.repository.api";

export function confirmedValuationSource({ contract }: RecordedCostRevision): ValuationPreview["sources"][number] {
  const { component, scope, totalMills, basePieces, fingerprint, revision, issue } = contract;
  if (issue) throw new CostEvidenceError(issue.code, issue.message);
  if (contract.currency !== "USD" || contract.evidence !== "confirmed" || totalMills === null || basePieces === null) {
    throw new CostEvidenceError("VALUATION_SOURCE_UNCONFIRMED", component === "landed"
      ? "Confirm all freight and other charges and update shipment costs before finalizing."
      : "Approve the supplier invoice and confirm product and packaging costs for each received line.");
  }
  return { lineId: scope.purchaseOrderLineId, shipmentLineId: scope.kind === "shipment_line" ? scope.inboundShipmentLineId : null,
    component, revision, fingerprint, totalMills, basePieces };
}

export function valuationDeltas(input: Pick<ValuationPreview, "inventory" | "impact" | "returnedCosts">): ValuationPreview["deltaMills"] {
  let stock = BigInt(0);
  let costOfGoodsSold = BigInt(0);
  let variance = BigInt(0);
  let returns = BigInt(0);
  for (const row of input.inventory) stock += BigInt(row.afterMills) - BigInt(row.beforeMills);
  for (const { totalMills } of input.impact.orderCosts) {
    if (totalMills.after === null || totalMills.before === null)
      throw new CostEvidenceError("VALUATION_SALE_UNKNOWN", "Verify historical sales amounts before approving a cost change.");
    costOfGoodsSold += BigInt(totalMills.after) - BigInt(totalMills.before);
  }
  for (const row of input.impact.historicalCosts) {
    const delta = BigInt(row.totalMills.after) - BigInt(row.totalMills.before);
    if (row.destination === "historical_cogs") costOfGoodsSold += delta;
    else variance += delta;
  }
  for (const row of input.returnedCosts) returns += BigInt(row.deltaMills);
  const checked = (amount: bigint) => costInteger(amount.toString(), "valuation impact", -Number.MAX_SAFE_INTEGER);
  return { stock: checked(stock), costOfGoodsSold: checked(costOfGoodsSold), variance: checked(variance), returns: checked(returns) };
}
