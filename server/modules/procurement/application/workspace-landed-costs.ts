import { ZodError } from "zod";
import { MoneyInputError, sumCents } from "@shared/money-read";
import { projectPoLineLandedCosts } from "@shared/procurement/po-line-landed-cost";
import type { WorkspaceCostComponents } from "@shared/procurement/workspace";
import { logger } from "../../../platform/observability/logger";
import { costInteger, CostEvidenceError } from "../../inventory/cost-evidence-values.api";
import { projectDirectPoLandedCosts } from "../domain/po-landed-cost-projection";
import { categorizePoLandedCostType } from "../domain/po-landed-cost-allocation";
import { projectWorkspaceComponents, type WorkspaceCostLine } from "../domain/workspace-line-components";
import { PurchaseTaxError } from "../domain/purchase-tax";
import { readPoLandedCostHistory, readPoProductLinesForLandedCosts } from "../infrastructure/po-landed-cost.repository";
import { readPoShipmentCostsInTransaction } from "../infrastructure/po-shipment-cost-summary.repository";
import type { Transaction } from "./purchase-workspace-read";

interface CostHeader {
  currency: string;
  totalCents: number | null;
  discountCents: number | null;
  taxCents: number | null;
  shippingCostCents: number | null;
}

export interface WorkspaceLandedCosts {
  lines: Map<number, { totalCents: number; pieces: number }>;
  components?: ReadonlyMap<number, WorkspaceCostComponents>;
  issue: string | null;
  adjustmentCents: number | null;
}

function unavailable(issue: string): WorkspaceLandedCosts {
  return { lines: new Map(), issue, adjustmentCents: null };
}

function evidenceFailure(error: unknown, orderId: number): WorkspaceLandedCosts {
  // A transaction or programming failure must still fail the request. Only
  // classified cost evidence failures can leave the rest of the order usable.
  if (!(error instanceof CostEvidenceError || error instanceof PurchaseTaxError ||
    error instanceof MoneyInputError || error instanceof ZodError)) throw error;
  const code = error instanceof ZodError ? "COST_EVIDENCE_SCHEMA" : error.code;
  logger.warn("procurement.workspace.landed_cost_unavailable", { orderId, code });
  if (code.endsWith("_LIMIT")) {
    return unavailable("This order exceeds the cost review limit. Review the individual cost records.");
  }
  if (error instanceof PurchaseTaxError) return unavailable("Review the supplier tax treatment and allocations.");
  return unavailable("Review the saved amounts and allocation details before using landed costs.");
}

/** Read the same selected supplier, tax, shipment and direct-charge evidence
 * as the cost detail view. This estimates cost per piece, never inventory value. */
export async function readWorkspaceLandedCosts(
  reader: Transaction,
  orderId: number,
  header: CostHeader,
  persisted: readonly WorkspaceCostLine[],
  includeComponents = false,
): Promise<WorkspaceLandedCosts> {
  const result = await readEstimates(reader, orderId, header, persisted, includeComponents);
  if (!includeComponents || result.components) return result;
  // Keep the recorded PO split visible when a charge, AP or tax review prevents
  // an estimate. A fallback is labelled order + review_required, never billed.
  return { ...result, components: projectWorkspaceComponents(persisted) };
}

async function readEstimates(
  reader: Transaction,
  orderId: number,
  header: CostHeader,
  persisted: readonly WorkspaceCostLine[],
  includeComponents: boolean,
): Promise<WorkspaceLandedCosts> {
  costInteger(orderId, "purchaseOrderId", 1);
  const poLines = persisted.filter(line => line.status !== "cancelled");
  const products = new Set(poLines.filter(line => line.lineType === "product").map(line => line.id));
  if (!products.size) return { lines: new Map(), issue: null, adjustmentCents: null };
  if (header.currency !== "USD") return unavailable("Landed estimates are available only for USD orders.");
  if (header.totalCents === null || poLines.some(line => line.lineTotalCents === null)) {
    return unavailable("Complete the order and line amounts before using landed costs.");
  }
  try {
    const costs = await readPoShipmentCostsInTransaction(reader, orderId, includeComponents ? "components" : "estimate");
    if (!costs || costs.summary.currency !== header.currency || costs.summary.poAmountCents !== header.totalCents) {
      return unavailable("Shipment costs could not be matched to this order total and currency.");
    }
    // A charge can be fully allocated and still have conflicting bill evidence.
    // Pending estimates remain useful. A required review cannot be bypassed.
    if (costs.summary.inventoryCosting === "review_required") {
      return unavailable("Review the shipment charges and linked invoices before using landed costs.");
    }
    const charges = await readPoLandedCostHistory(reader, [orderId]);
    if (!charges) return unavailable("Direct charge history is unavailable. Reload costs before using the landed amount.");
    if (charges.some(charge => charge.vendorInvoiceId !== null && costs.shipmentInvoiceIds?.has(charge.vendorInvoiceId))) {
      return unavailable("A carrier invoice is linked to both direct and shipment charges. Review the charge sources.");
    }
    const basis = await readPoProductLinesForLandedCosts(reader, orderId);
    // Even a zero direct share carries the actual piece count on a closed short line.
    if (basis.length !== products.size || basis.some(line =>
      line.purchaseOrderId !== orderId || line.currency !== header.currency || !products.has(line.id))) {
      return unavailable("Direct cost allocations do not cover the active products on this order.");
    }
    const direct = projectDirectPoLandedCosts(orderId, basis, charges, costs.summary.shipmentCount > 0);
    const projected = projectPoLineLandedCosts({ poHeader: { ...header, id: orderId }, poLines, costs, direct });
    if (projected.status === "unavailable") return unavailable(projected.reason);

    const lines: WorkspaceLandedCosts["lines"] = new Map();
    const adjustments = [projected.poLevelAdjustmentCents];
    for (const line of projected.lines) {
      const { purchaseOrderLineId, totalCents, pieces } = line;
      if (products.has(purchaseOrderLineId)) {
        lines.set(purchaseOrderLineId, { totalCents, pieces });
      } else {
        // Explicit fee and discount lines survive only if the cost owner has
        // not already allocated them. Never spread them across product rows.
        adjustments.push(totalCents);
      }
    }
    if (lines.size !== products.size) return unavailable("Some products are missing their landed cost details.");
    const adjustmentCents = sumCents(adjustments, "order adjustments", true);
    if (!includeComponents) return { lines, issue: null, adjustmentCents };
    // Offsetting adjustments are still unallocated amounts. A zero net
    // adjustment cannot prove an exact line allocation.
    const unallocated = adjustments.some(value => value !== 0)
      || (!costs.taxCosts && [header.discountCents, header.shippingCostCents, header.taxCents].some(value => !!value));
    const components = projectWorkspaceComponents(persisted, {
      lines: projected.lines, coverage: costs.coverage, selectedSupplier: costs.selectedSupplier,
      directFreight: charges.some(row => categorizePoLandedCostType(row.costType) === "freight"),
      unallocated,
    });
    // The older representation can return a subtotal before freight is known.
    // In the component representation both fields must agree about availability.
    const estimates = new Map([...lines].filter(([id]) => components.get(id)?.status === "estimate"));
    return { lines: estimates, issue: null, adjustmentCents, components };
  } catch (error) {
    return evidenceFailure(error, orderId);
  }
}
