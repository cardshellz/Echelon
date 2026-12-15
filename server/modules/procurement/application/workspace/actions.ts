import {
  actionDestinations, type WorkspaceAction, type WorkspaceActionId, type WorkspaceSnapshot,
} from "@shared/procurement/workspace";
import type { WorkspaceAuthority } from "./authority";

/** Only offer routes the current operator can open. Destination owners still
 * review the actual document and authorize each effect at execution time. */
export function orderActions(
  snapshot: WorkspaceSnapshot, authority: WorkspaceAuthority, approvalAllowed: boolean,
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
  if (status === "draft" && !terminal && permissions.has("purchasing:edit")) add("edit", "Edit order");
  if (!terminal && status === "approved" && permissions.has("purchasing:create")) add("dispatch", "Review supplier delivery");
  if (balances.pendingPutawayPieces !== null && balances.pendingPutawayPieces > 0 && permissions.has("inventory:adjust")) {
    add("putaway", "Open putaway queue");
  }
  if (!terminal && ["sent", "acknowledged", "partially_received"].includes(status)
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
  add("history", "Order history");
  return { actions, primaryActionId: actions[0]?.id ?? null };
}
