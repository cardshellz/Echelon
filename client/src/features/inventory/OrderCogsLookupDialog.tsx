import React, { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Search, RefreshCw, ChevronDown, ChevronRight } from "lucide-react";
import {
  OrderCOGSResponseError,
  parseOrderCOGSReport,
  unsupportedOrderCOGSCurrencySchema,
  type OrderCOGSResult,
} from "@shared/inventory/order-cogs-report";
import { formatDashboardCents, formatDashboardMills } from "@/lib/cost-dashboard-money";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, CardContent } from "@/components/ui/card";

class OrderCOGSRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code:
      | "ORDER_COGS_REQUEST_FAILED"
      | "ORDER_COGS_CURRENCY_UNSUPPORTED" = "ORDER_COGS_REQUEST_FAILED",
  ) {
    super(
      code === "ORDER_COGS_CURRENCY_UNSUPPORTED"
        ? "Order margins require a recorded exchange rate to compare this order's currency with USD inventory costs."
        : "Could not load order costs. Retry to load the recorded totals.",
    );
    this.name = "OrderCOGSRequestError";
  }
}

async function readOrderCOGS(
  orderNumber: string,
  signal: AbortSignal,
): Promise<OrderCOGSResult | null> {
  const response = await fetch(
    `/api/cogs/order?orderNumber=${encodeURIComponent(orderNumber)}`,
    { credentials: "include", signal },
  );
  if (response.status === 404) return null;
  if (!response.ok && response.status !== 422) {
    throw new OrderCOGSRequestError(response.status);
  }
  let value: unknown;
  try {
    value = await response.json();
  } catch {
    if (!response.ok) throw new OrderCOGSRequestError(response.status);
    throw new OrderCOGSResponseError(["response"]);
  }
  if (!response.ok) {
    const code = unsupportedOrderCOGSCurrencySchema.safeParse(value).success
      ? "ORDER_COGS_CURRENCY_UNSUPPORTED"
      : "ORDER_COGS_REQUEST_FAILED";
    throw new OrderCOGSRequestError(response.status, code);
  }
  return parseOrderCOGSReport(value);
}

export function OrderCogsLookupDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [orderInput, setOrderInput] = useState("");
  const [searchTerm, setSearchTerm] = useState("");
  const [expandedItems, setExpandedItems] = useState<Set<number>>(new Set());

  const { data: cogsData, isLoading, isFetching, error, refetch } =
    useQuery<OrderCOGSResult | null>({
      queryKey: ["/api/cogs/order", { orderNumber: searchTerm }],
      meta: { handlesLoadError: true },
      queryFn: async ({ signal }) => {
        if (!searchTerm) return null;
        return readOrderCOGS(searchTerm, signal);
      },
      enabled: open && Boolean(searchTerm),
      retry: false,
    });

  const handleSearch = () => {
    const cleaned = orderInput.trim().replace(/^#/, "");
    if (!cleaned) return;
    if (cleaned === searchTerm) void refetch();
    else setSearchTerm(cleaned);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Order COGS Lookup</DialogTitle>
          <DialogDescription>
            Inspect FIFO lot consumption, realized COGS, and gross margin for a specific order.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="flex gap-2">
            <Input
              placeholder="Enter order number (e.g., 1234 or #CS-1234)"
              value={orderInput}
              onChange={(e) => setOrderInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") handleSearch();
              }}
            />
            <Button type="button" onClick={handleSearch} disabled={isFetching || !orderInput.trim()}>
              <Search className="mr-1.5 h-4 w-4" />
              Search
            </Button>
          </div>

          {error && (
            <Card role="alert" className="border-destructive/40">
              <CardContent className="pt-4 pb-4 flex items-center justify-between gap-3">
                <p className="text-xs text-destructive">
                  {error instanceof OrderCOGSRequestError || error instanceof OrderCOGSResponseError
                    ? error.message
                    : "Could not load order costs. Check your connection and retry."}
                </p>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={isFetching}
                  onClick={() => void refetch()}
                  aria-label="Retry order costs"
                >
                  <RefreshCw className={`mr-1.5 h-3.5 w-3.5 ${isFetching ? "animate-spin" : ""}`} />
                  Retry
                </Button>
              </CardContent>
            </Card>
          )}

          {!isLoading && !error && searchTerm && cogsData === null && (
            <p className="py-6 text-center text-sm text-muted-foreground">
              No order found for &quot;{searchTerm}&quot;. Try a different order number.
            </p>
          )}

          {cogsData && !error && (
            <div className="space-y-3">
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                <div className="rounded-lg border p-3">
                  <p className="text-[11px] text-muted-foreground">Order Revenue</p>
                  <p className="font-mono text-base font-bold">
                    {formatDashboardCents(cogsData.totalRevenueCents)}
                  </p>
                </div>
                <div className="rounded-lg border p-3">
                  <p className="text-[11px] text-muted-foreground">FIFO COGS</p>
                  <p className="font-mono text-base font-bold text-rose-600">
                    {formatDashboardCents(cogsData.totalCogsCents)}
                  </p>
                </div>
                <div className="rounded-lg border p-3">
                  <p className="text-[11px] text-muted-foreground">Gross Margin</p>
                  <p className="font-mono text-base font-bold text-emerald-600">
                    {formatDashboardCents(cogsData.grossMarginCents)}
                  </p>
                </div>
                <div className="rounded-lg border p-3">
                  <p className="text-[11px] text-muted-foreground">Margin %</p>
                  <p className="font-mono text-base font-bold">
                    {cogsData.marginPercent.toFixed(1)}%
                  </p>
                </div>
              </div>

              <div className="space-y-2">
                {cogsData.lineItems.map((item) => {
                  const isOpen = expandedItems.has(item.orderItemId);
                  return (
                    <div key={item.orderItemId} className="rounded-lg border">
                      <button
                        type="button"
                        onClick={() =>
                          setExpandedItems((prev) => {
                            const next = new Set(prev);
                            if (next.has(item.orderItemId)) next.delete(item.orderItemId);
                            else next.add(item.orderItemId);
                            return next;
                          })
                        }
                        className="w-full flex items-center justify-between p-3 text-left hover:bg-muted/40"
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          {isOpen ? (
                            <ChevronDown className="h-4 w-4 text-muted-foreground shrink-0" />
                          ) : (
                            <ChevronRight className="h-4 w-4 text-muted-foreground shrink-0" />
                          )}
                          <div className="min-w-0">
                            <p className="text-xs font-semibold truncate">
                              {item.productName || item.sku}
                            </p>
                            <p className="font-mono text-[11px] text-muted-foreground">
                              {item.sku} × {item.qty}
                            </p>
                          </div>
                        </div>
                        <div className="text-right font-mono text-xs shrink-0">
                          <span>COGS: {formatDashboardCents(item.cogsCents)}</span>
                          <span className="ml-3 font-semibold">
                            {item.marginPercent.toFixed(1)}%
                          </span>
                        </div>
                      </button>

                      {isOpen && item.lotBreakdown.length > 0 && (
                        <div className="border-t bg-muted/20 px-3 py-2 space-y-1">
                          {item.lotBreakdown.map((lb, idx) => (
                            <div
                              key={idx}
                              className="flex items-center justify-between text-xs font-mono"
                            >
                              <span>
                                {lb.lotNumber} (×{lb.qty})
                              </span>
                              <span>
                                {lb.unitCostMills !== undefined
                                  ? formatDashboardMills(lb.unitCostMills)
                                  : formatDashboardCents(lb.unitCostCents)}{" "}
                                / unit →{" "}
                                <strong>
                                  {lb.totalCostMills !== undefined
                                    ? formatDashboardMills(lb.totalCostMills)
                                    : formatDashboardCents(lb.totalCostCents)}
                                </strong>
                              </span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
