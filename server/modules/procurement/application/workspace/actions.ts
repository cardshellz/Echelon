import { RECEIVABLE_PO_STATUSES } from "@shared/procurement/purchase-order-status";
import {
  actionDestinations, type OrderCompletion, type WorkspaceAction, type WorkspaceActionId, type WorkspaceSnapshot,
} from "@shared/procurement/workspace";
import type { WorkspaceAuthority } from "./authority";

/** Only offer routes the current operator can open. Destination owners still
 * review the actual document and authorize each effect at execution time. */
export function orderActions(
  snapshot: WorkspaceSnapshot, authority: WorkspaceAuthority, approvalAllowed: boolean,
  completion?: OrderCompletion,
): { actions: WorkspaceAction[]; primaryActionId: WorkspaceActionId | null } {
  const { order, balances, exceptions } = snapshot;
  const { status, physicalStatus } = order;
  const permissions = new Set<string>(authority.permissions);
  const actions: WorkspaceAction[] = [];
  const add = (id: WorkspaceActionId, label: string): void => {
    const [owner, destination] = actionDestinations[id];
    actions.push({ id, owner, label, href: destination.replace(":id", order.id) });
  };
  const terminal = ["closed", "cancelled"].includes(status) || ["cancelled", "short_closed"].includes(physicalStatus);
  if (authority.actorType === "agent") {
    if (approvalAllowed) actions.push({
      id: "approve", owner: "purchasing", label: "Approve reviewed order",
      method: "POST", href: "/api/v1/procurement/orders/" + order.id + "/approve",
    });
    return { actions, primaryActionId: actions[0]?.id ?? null };
  }
  if (exceptions.some(item => item.owner === "purchasing" && /^PO_(OPEN|ACKNOWLEDGED)_/.test(item.code))) {
    add("exceptions", "Review purchasing exceptions");
  }
  if (approvalAllowed) add("approve", "Review approval");
  if (status === "draft" && !terminal && !order.recommendationOwned && permissions.has("purchasing:edit")) add("edit", "Edit order");
  if (!terminal && status === "approved" && permissions.has("purchasing:create")) add("dispatch", "Review supplier delivery");
  if (balances.pendingPutawayPieces !== null && balances.pendingPutawayPieces > 0 && permissions.has("inventory:adjust")) {
    add("putaway", "Open putaway queue");
  }
  if (!terminal && RECEIVABLE_PO_STATUSES.includes(status)
      && balances.openPieces !== null && balances.openPieces > 0 && permissions.has("inventory:receive") && permissions.has("inventory:adjust")) {
    add("receive", "Receive delivery");
  }
  if (["awaiting_approval", "payment_due", "review_required"].includes(order.financialStatus)) {
    add("invoices", "Review bills");
  }
  if (!actions.some(item => item.id === "approve" || item.id === "dispatch")) add("review", "Open purchase order");
  if (snapshot.sources.shipments.length || !terminal) add("shipments", "Shipments and costs");
  if (!actions.some(item => item.id === "invoices")) add("invoices", "Bills");
  add("payments", "Payments");
  if (completion?.costing.actionId && permissions.has("purchasing:approve")) add("costing", "Review final costs");
  add("history", "Order history");
  const next = completion && [completion.physical, completion.financial, completion.costing]
    .find(stage => stage.actionId && actions.some(action => action.id === stage.actionId))?.actionId;
  const priority = actions.find(item => ["approve", "edit", "dispatch", "putaway", "exceptions"].includes(item.id));
  return { actions, primaryActionId: priority?.id ?? next ?? actions[0]?.id ?? null };
}
