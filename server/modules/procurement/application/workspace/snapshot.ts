import { createHash } from "node:crypto";
import { workspaceSnapshotSchema, type WorkspaceCostRead, type WorkspaceLineCosts, type WorkspaceSnapshot } from "@shared/procurement/workspace";
import { canonicalJson } from "@shared/utils/canonical-json";
import { centsToMills } from "@shared/utils/money";
import type { Transaction } from "../purchase-workspace-read";
import { projectWorkspaceBilling, readWorkspaceProgress, readWorkspaceApEvidence } from "../ap-completion";
import { readWorkspaceLandedCosts } from "../workspace-landed-costs";
import { readAp } from "../../infrastructure/workspace/ap";
import { readCosting } from "../../infrastructure/workspace/costing";
import { readInventory } from "../../infrastructure/workspace/inventory";
import { projectObligations, readPurchasing } from "../../infrastructure/workspace/purchasing";
import { readReceiving } from "../../infrastructure/workspace/receiving";
import { readShipping } from "../../infrastructure/workspace/shipping";

/** The authorized caller owns one read-only REPEATABLE READ transaction.
 * Each owner receives that reader; no pool, locks, caches or lazy repairs. */
export async function readWorkspaceSnapshot(reader: Transaction, orderId: number): Promise<WorkspaceSnapshot | null> {
  return (await readWorkspaceSettlement(reader, orderId))?.snapshot ?? null;
}

export async function readWorkspaceSettlement(reader: Transaction, orderId: number, includeLineCosts: WorkspaceCostRead = false) {
  const purchase = await readPurchasing(reader, orderId, includeLineCosts === "progress");
  if (!purchase) return null;
  const { scope, products, approvalReview } = purchase;
  const shipping = await readShipping(reader, scope);
  const receiving = await readReceiving(reader, scope, products, shipping.assignments);
  const obligations = projectObligations(products, receiving.credits, shipping.exceptions.length ? null : receiving.assignments);
  const inventory = await readInventory(reader, receiving.dock);
  const costs = await readCosting(reader, scope, receiving.costs);
  const active = !["draft", "pending_approval", "cancelled"].includes(purchase.order.status);
  const settlement = active ? await readWorkspaceApEvidence(reader, orderId) : undefined;
  const ap = await readAp(reader, scope, settlement);

  const view = {
    order: { ...purchase.order, financialStatus: ap.financialStatus, lines: obligations.lines },
    balances: { ...obligations.balances, ...ap.balances, pendingPutawayPieces: inventory.pendingPutawayPieces },
    sources: { shipments: shipping.sources, receipts: receiving.sources, invoices: ap.invoices, payments: ap.payments },
    costing: costs.costing,
    approvalReview,
    exceptions: [
      ...purchase.exceptions, ...obligations.exceptions, ...shipping.exceptions, ...receiving.exceptions,
      ...inventory.exceptions, ...costs.exceptions, ...ap.exceptions,
    ],
  };
  // Hash sorted source evidence too. A move between unchanged totals, a
  // replacement posting or revised purchase terms still invalidate review.
  const version = createHash("sha256").update(canonicalJson({
    contract: "procurement.order.v1", view, purchasing: purchase.evidence, shipping: shipping.evidence,
    receiving: receiving.evidence, inventory: inventory.evidence, costing: costs.evidence, ap: ap.evidence,
  })).digest("hex");
  const snapshot = workspaceSnapshotSchema.parse({ ...view, version });
  // The optional staff comparison must never change approval or completion
  // evidence. Only post-approval orders have an active AP and cost assessment.
  let lineCosts: WorkspaceLineCosts | undefined;
  if (includeLineCosts && settlement) {
    const lines = purchase.costLines.filter(line => line.lineType === "product").map(line => ({
      ...line, unitCostMills: line.unitCostMills ?? centsToMills(line.unitCostCents),
    }));
    const progress = includeLineCosts === "progress"
      ? await readWorkspaceProgress(reader, snapshot, settlement, lines, purchase.matchExceptions) : undefined;
    const billing = progress?.lines ?? projectWorkspaceBilling(orderId, settlement, lines);
    const landed = await readWorkspaceLandedCosts(reader, orderId, purchase.costHeader, purchase.costLines,
      includeLineCosts === "components" || includeLineCosts === "progress");
    lineCosts = {
      ...(progress && { awaitingReceipts: progress.awaitingReceipts, billingReview: progress.billingReview }),
      ...(progress?.awaitingExceptions.length ? { awaitingExceptions: progress.awaitingExceptions } : {}),
      lines: lines.map(line => ({
        lineId: String(line.id), orderCents: line.lineTotalCents, unitMills: line.unitCostMills,
        billing: billing.get(line.id) ?? null, landed: landed.lines.get(line.id) ?? null,
        ...(landed.components ? { components: landed.components.get(line.id) } : {}),
      })),
      landedIssue: landed.issue, adjustmentCents: landed.adjustmentCents,
    };
  }
  return { snapshot, ap: settlement?.completion, lineCosts };
}
