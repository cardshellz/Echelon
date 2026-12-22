import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, RotateCw } from "lucide-react";
import { Link } from "wouter";
import { Button } from "@/components/ui/button";
import { PageHeader } from "@/components/ui/workspace";
import { OrderWorkspace } from "@/features/procurement/OrderWorkspace";
import { loadOrderWorkspace, OrderWorkspaceError } from "@/features/procurement/order-workspace";
import { useProcurementNavigation, useProcurementSearch } from "@/hooks/use-procurement-navigation";
import { useAuth } from "@/lib/auth";
import { orderListReturnHref } from "@/lib/procurement-order-list";
import { actionDestinations } from "@shared/procurement/workspace";
import PurchaseOrderDetail from "./PurchaseOrderDetail";

export default function ProcurementOrder() {
  const { user, permissions, hasPermission } = useAuth();
  const client = useQueryClient();
  const navigation = useProcurementNavigation();
  const search = useProcurementSearch();
  const id = navigation.record?.kind === "order" ? navigation.record.id : null;
  const order = useQuery({
    // The purchase owner's invalidation refreshes the entire read model, including
    // invoices, advances and cost sources. Scope cached authority to the operator.
    queryKey: [`/api/purchase-orders/${id}`, "workspace", user?.id, permissions],
    enabled: id !== null && !!user?.id,
    queryFn: ({ signal }) => loadOrderWorkspace(String(id), signal),
    gcTime: 0,
    staleTime: 0,
    retry: false,
    networkMode: "always",
    meta: { handlesLoadError: true },
  });
  const failure = order.error instanceof OrderWorkspaceError ? order.error
    : order.isError ? new OrderWorkspaceError("The order could not be verified. Try again.", true)
    : !id ? new OrderWorkspaceError("This order link is invalid.", false)
    : !user?.id ? new OrderWorkspaceError("Sign in to open this order.", false) : null;
  const back = navigation.backLabel
    ? navigation.backHref("/purchase-orders")
    : id ? orderListReturnHref(id, search) : "/purchase-orders";

  // A failed refresh must not leave previously authorized data or links visible.
  return (
    <div className="mx-auto w-full max-w-6xl space-y-2 px-4 pb-10 sm:px-6 lg:px-10">
      <nav aria-label="Order navigation" className="flex flex-wrap items-center justify-between gap-x-3 border-b">
        <Link href={back} className="inline-flex min-h-11 items-center gap-1 rounded-sm text-sm font-medium text-primary hover:underline">
          <ChevronLeft aria-hidden="true" className="size-4" />
          {navigation.backLabel ?? (back.startsWith("/purchasing?") ? "Buying Desk" : "Purchase orders")}
        </Link>
        {!failure || failure.retryable ? (
          <Button type="button" variant="ghost" className="min-h-11" aria-disabled={order.isFetching}
            onClick={() => {
              if (!order.isFetching) void client.invalidateQueries({ queryKey: [`/api/purchase-orders/${id}`] });
            }}>
            <RotateCw aria-hidden="true" />
            {failure ? "Retry order" : "Refresh"}
          </Button>
        ) : null}
      </nav>
      {order.isFetching && (!order.data || !!failure) ? (
        <p role="status" className="text-muted-foreground">Loading order…</p>
      ) : failure ? (
        <div role="alert">
          <PageHeader title="Order overview unavailable" description={failure.message} />
          {failure.ownerReadAvailable && id && hasPermission("purchasing", "view") && (
            <Button asChild variant="outline" className="mt-4">
              <Link href={navigation.childHref(actionDestinations.review[1].replace(":id", String(id)))}>
                Open purchase record
              </Link>
            </Button>
          )}
        </div>
      ) : order.data?.lineCosts && order.data.lineCosts.lines.every(line => line.components) ? (
        <PurchaseOrderDetail key={id} workspace={order.data} />
      ) : order.data ? <OrderWorkspace view={order.data} /> : null}
    </div>
  );
}
