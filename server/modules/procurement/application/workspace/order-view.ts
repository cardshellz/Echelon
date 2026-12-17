import { createHash } from "node:crypto";
import { canonicalJson } from "@shared/utils/canonical-json";
import {
  procurementWorkspaceSchema, sourceDestinations, type ProcurementWorkspace, type WorkspaceLineCosts, type WorkspaceSnapshot,
} from "@shared/procurement/workspace";
import type { Transaction } from "../purchase-workspace-read";
import { approvalPreview } from "../../purchasing/approval-preview";
import { orderActions } from "./actions";
import { readOrderCompletion, type VerifiedOrderCompletion } from "../order-completion";
import { canApproveWorkspaceOrder, type WorkspaceAuthority } from "./authority";

function linkedSources(sources: WorkspaceSnapshot["sources"], kind: keyof WorkspaceSnapshot["sources"], staff: boolean) {
  return sources[kind].map(row => ({ ...row, href: !staff ? null : sourceDestinations[kind].replace(":id", row.id) }));
}

/** Keep raw actor details, policy grants and the order creator out of the public DTO.
 * Effective time is captured on approval. A timestamp alone must not invalidate a review. */
export async function composeOrderView(
  tx: Transaction, snapshot: WorkspaceSnapshot, authority: WorkspaceAuthority, lock: boolean,
  measured?: VerifiedOrderCompletion, lineCosts?: WorkspaceLineCosts,
): Promise<ProcurementWorkspace> {
  const { createdBy, recommendationOwned: _recommendationOwned, ...order } = snapshot.order;
  const allowed = snapshot.approvalReview && order.totalCents !== null && canApproveWorkspaceOrder(
    authority, { totalCents: order.totalCents, createdBy },
  );
  const policy = allowed ? await approvalPreview(tx, snapshot.order, authority, lock) : null;
  const staff = authority.actorType === "user";
  const sources = {
    shipments: linkedSources(snapshot.sources, "shipments", staff),
    receipts: linkedSources(snapshot.sources, "receipts", staff),
    invoices: linkedSources(snapshot.sources, "invoices", staff),
    payments: linkedSources(snapshot.sources, "payments", staff),
  };
  const decision = measured ?? await readOrderCompletion(tx, snapshot);
  if (decision.purchaseOrderId !== Number(snapshot.order.id) || decision.evidence.workspaceVersion !== snapshot.version) {
    throw new Error("Completion evidence has a different order or workspace version.");
  }
  const navigation = orderActions(snapshot, authority, Boolean(policy), decision.completion);
  const visible = new Set(navigation.actions.map(action => action.id));
  const { physical, financial, costing } = decision.completion;
  const section = (item: typeof physical) => ({
    ...item, actionId: item.actionId && visible.has(item.actionId) ? item.actionId : null,
  });
  const payload = {
    ...snapshot, order, sources, approvalReview: policy ? snapshot.approvalReview : null,
    ...(staff && lineCosts ? { lineCosts } : {}),
    completion: { ...decision.completion, physical: section(physical), financial: section(financial), costing: section(costing) },
    ...navigation,
  };
  const version = createHash("sha256").update(canonicalJson({
    contract: 1, payload, policy, completionVersion: decision.version, actorId: authority.actorId, principalId: authority.principalId,
    delegationId: authority.delegationId, organizationId: authority.organizationId,
    policyVersion: authority.policyVersion,
  })).digest("hex");
  return procurementWorkspaceSchema.parse({ ...payload, version });
}
