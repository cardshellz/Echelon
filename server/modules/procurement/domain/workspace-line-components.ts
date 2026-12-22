import { sumCents } from "@shared/money-read";
import type { PoLandedCostLine } from "@shared/procurement/po-line-landed-cost";
import type { PoShipmentCosts } from "@shared/procurement/po-shipment-costs";
import type { WorkspaceCostComponents } from "@shared/procurement/workspace";
import type { PoShipmentCostSummaryInput } from "./po-shipment-cost-summary";
import { categorizePoLandedCostType } from "./po-landed-cost-allocation";
import type { SelectedSupplierAmounts } from "./purchase-tax-costs";

export interface WorkspaceCostLine {
  id: number;
  orderQty: number;
  lineTotalCents: number | null;
  lineType: string;
  status: string;
  totalProductCostCents?: number | null;
  packagingCostCents?: number | null;
  discountCents?: number | null;
  taxCents?: number | null;
}

export interface ShipmentCoverage {
  pieces: bigint;
  allocated: boolean;
  conflicts: boolean;
  freight: boolean;
}

/** Use the very same validated owner inputs as the shipment summary. It can
 * reconcile a whole shipment even if a particular PO line has no saved share.
 * A missing share is different from an explicitly allocated zero. */
export function shipmentCoverage(input: PoShipmentCostSummaryInput, lines: PoShipmentCosts["lines"]) {
  const charges = new Map(input.charges.map(row => [row.id, row]));
  const chargeCount = new Map<number, number>();
  for (const row of input.charges) chargeCount.set(row.shipmentId, (chargeCount.get(row.shipmentId) ?? 0) + 1);
  const shares = new Map<number, { count: number; freight: boolean; conflicts: boolean }>();
  const shipmentIds = new Map(lines.map(row => [row.lineId, row.shipmentId]));
  for (const allocation of input.allocations) {
    const shipmentId = shipmentIds.get(allocation.lineId);
    if (shipmentId === undefined) continue; // A consolidated shipment can cover multiple POs.
    const charge = charges.get(allocation.costId);
    const prior = shares.get(allocation.lineId);
    shares.set(allocation.lineId, {
      count: (prior?.count ?? 0) + 1,
      freight: prior?.freight === true || (!!charge && categorizePoLandedCostType(charge.costType) === "freight"),
      conflicts: prior?.conflicts === true || charge?.shipmentId !== shipmentId || allocation.poId !== input.poId,
    });
  }
  const quantities = new Map(input.lines.map(row => [row.id, row.quantity]));
  const coverage = new Map<number, ShipmentCoverage>();
  for (const row of lines) {
    if (row.purchaseOrderLineId == null) continue; // The landed cost owner rejects unlinked lines.
    const prior = coverage.get(row.purchaseOrderLineId);
    const share = shares.get(row.lineId);
    const expected = chargeCount.get(row.shipmentId) ?? 0;
    coverage.set(row.purchaseOrderLineId, {
      pieces: (prior?.pieces ?? BigInt(0)) + BigInt(quantities.get(row.lineId)!),
      allocated: prior?.allocated !== false && (share?.count ?? 0) === expected,
      conflicts: prior?.conflicts === true || share?.conflicts === true,
      freight: prior?.freight !== false && share?.freight === true,
    });
  }
  return coverage;
}

interface ComponentEvidence {
  lines: readonly PoLandedCostLine[];
  coverage?: ReadonlyMap<number, ShipmentCoverage>;
  selectedSupplier?: ReadonlyMap<number, SelectedSupplierAmounts>;
  directFreight: boolean;
  unallocated: boolean;
}

const noAmounts = {
  productCents: null, packagingCents: null, adjustmentCents: null, inboundCents: null, landedCents: null,
};

/** The PO's recorded split must explain the extended line amount. In
 * particular, legacy zero defaults cannot explain a positive product line. */
function orderAmounts(line: WorkspaceCostLine): SelectedSupplierAmounts & { adjustmentCents: number | null } {
  const { totalProductCostCents: product, packagingCostCents: packaging, lineTotalCents: total } = line;
  const discount = line.discountCents ?? 0;
  const tax = line.taxCents ?? 0;
  if (product == null || packaging == null || total == null ||
      ![product, packaging, total, discount, tax].every(value => Number.isSafeInteger(value) && value >= 0) ||
      BigInt(product) + BigInt(packaging) + BigInt(tax) - BigInt(discount) !== BigInt(total)) {
    return { source: "order", productCents: null, packagingCents: null, adjustmentCents: null };
  }
  return { source: "order", productCents: product, packagingCents: packaging, adjustmentCents: tax - discount };
}

function projectLine(
  line: WorkspaceCostLine, landed: PoLandedCostLine | undefined, evidence?: ComponentEvidence,
): WorkspaceCostComponents {
  if (line.status === "cancelled") return { ...noAmounts, source: "order", status: "cancelled", pieces: null };
  const basis = landed?.pieces ?? line.orderQty;
  const pieces = Number.isSafeInteger(basis) && basis > 0 ? basis : null;
  const selected = evidence?.selectedSupplier?.get(line.id);
  // Tax, header, receipt and credit amounts assigned by Costing are already
  // included in its product/packaging buckets. Do not add PO adjustments again.
  const order = orderAmounts(line);
  // An approved invoice for another line can activate Costing for the entire
  // order. Never elevate legacy zero defaults on an unbilled line to real costs.
  const supplier = selected && !(selected.source === "order" && order.productCents === null)
    ? { ...selected, adjustmentCents: selected.productCents !== null && selected.packagingCents !== null ? 0 : null }
    : order;
  const pending: WorkspaceCostComponents = {
    ...noAmounts, ...supplier, pieces, status: "review_required",
  };
  const { productCents, packagingCents, adjustmentCents } = supplier;
  if (!pieces || !landed || !evidence || productCents === null || packagingCents === null || adjustmentCents === null
    || (evidence.selectedSupplier && !selected)
    || BigInt(productCents) + BigInt(packagingCents) + BigInt(adjustmentCents) !== BigInt(landed.supplierCents)) {
    return pending;
  }
  const coverage = evidence.coverage?.get(line.id);
  if (coverage && (coverage.conflicts || coverage.pieces > BigInt(pieces))) return pending;
  const missing = coverage && (!coverage.allocated || coverage.pieces !== BigInt(pieces));
  if (missing || (!coverage?.freight && !evidence.directFreight)) {
    return { ...pending, status: evidence.unallocated ? "review_required" : "shipping_pending" };
  }
  const inboundCents = sumCents([landed.shipmentCents, landed.directCents ?? 0], "allocated inbound cost", true);
  if (BigInt(landed.supplierCents) + BigInt(inboundCents) !== BigInt(landed.totalCents)) return pending;
  if (evidence.unallocated) return { ...pending, inboundCents };
  return { ...pending, status: "estimate", inboundCents, landedCents: landed.totalCents };
}

export function projectWorkspaceComponents(
  persisted: readonly WorkspaceCostLine[], evidence?: ComponentEvidence,
): ReadonlyMap<number, WorkspaceCostComponents> {
  const projected = new Map(evidence?.lines.map(row => [row.purchaseOrderLineId, row]));
  const result = new Map<number, WorkspaceCostComponents>();
  for (const row of persisted) {
    if (row.lineType === "product") result.set(row.id, projectLine(row, projected.get(row.id), evidence));
  }
  return result;
}
