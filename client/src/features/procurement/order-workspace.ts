import { procurementWorkspaceSchema, workspaceId, type ProcurementWorkspace } from "@shared/procurement/workspace";
import { procurementChildHref, procurementListChildHref } from "@/lib/procurement-navigation";

export class OrderWorkspaceError extends Error {
  constructor(message: string, readonly retryable: boolean) {
    super(message);
    this.name = "OrderWorkspaceError";
  }
}

export async function loadOrderWorkspace(id: string, signal: AbortSignal): Promise<ProcurementWorkspace> {
  if (!workspaceId.safeParse(id).success) {
    throw new OrderWorkspaceError("This order link is invalid.", false);
  }
  const response = await fetch(`/api/v1/procurement/orders/${id}`, {
    headers: { Accept: "application/json" }, cache: "no-store", redirect: "error", signal,
  });
  if (response.status === 401 || response.status === 403) {
    throw new OrderWorkspaceError("You no longer have access to this order. Check your sign-in and permissions.", false);
  }
  if (response.status === 404) throw new OrderWorkspaceError("This order could not be found.", false);
  if (response.status !== 200) throw new OrderWorkspaceError("The order could not be loaded. Try again.", true);
  const result = procurementWorkspaceSchema.safeParse(await response.json());
  if (!result.success || result.data.actions.some(action => action.method === "POST") || result.data.order.id !== id || response.headers.get("ETag") !== `"${result.data.version}"`) {
    throw new OrderWorkspaceError("The order or its version could not be verified. Reload before continuing.", true);
  }
  return result.data;
}

/** Accept only links from a validated owner response. Navigation carries the
 * starting control, never approval data or permission to run a command. */
export function workspaceLink(path: string, search: string, href: string, focus: string) {
  const params = new URLSearchParams(search);
  params.set("focus", focus);
  const context = params.toString();
  const isList = href.startsWith("/ap-payments?") || href === "/receiving?tab=putaway" || href.startsWith("/receiving?purchaseOrderId=") || href.endsWith("/edit");
  return {
    origin: `${path}?${context}`,
    destination: isList
      ? procurementListChildHref(path, context, href)
      : procurementChildHref(path, context, href),
  };
}
