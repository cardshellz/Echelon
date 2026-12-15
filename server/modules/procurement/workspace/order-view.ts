import { createHash } from "node:crypto";
import { canonicalJson } from "@shared/utils/canonical-json";
import {
  procurementWorkspaceSchema, sourceDestinations, type ProcurementWorkspace, type WorkspaceSnapshot,
} from "@shared/procurement/workspace";
import type { Transaction } from "../application/purchase-workspace-read";
import { approvalPreview } from "../purchasing/approval-preview";
import { orderActions } from "./actions";
import { canApproveWorkspaceOrder, type WorkspaceAuthority } from "./authority";

function linkedSources(sources: WorkspaceSnapshot["sources"], kind: keyof WorkspaceSnapshot["sources"], staff: boolean) {
  return sources[kind].map(row => ({ ...row, href: !staff ? null : sourceDestinations[kind].replace(":id", row.id) }));
}

/** Keep raw actor details, policy grants and the order creator out of the public DTO.
 * Effective time is captured on approval. A timestamp alone must not invalidate a review. */
export async function composeOrderView(
  tx: Transaction, snapshot: WorkspaceSnapshot, authority: WorkspaceAuthority, lock: boolean,
): Promise<ProcurementWorkspace> {
  const { createdBy, ...order } = snapshot.order;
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
  const payload = {
    ...snapshot, order, sources, approvalReview: policy ? snapshot.approvalReview : null,
    ...orderActions(snapshot, authority, Boolean(policy)),
  };
  const version = createHash("sha256").update(canonicalJson({
    contract: 1, payload, policy, actorId: authority.actorId, principalId: authority.principalId,
    delegationId: authority.delegationId, organizationId: authority.organizationId,
    policyVersion: authority.policyVersion,
  })).digest("hex");
  return procurementWorkspaceSchema.parse({ ...payload, version });
}
