import { RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { formatDateTime } from "@/lib/dropship-ops-surface";
import { shopifyTestReceiptPanelSchema, type ShopifyTestReceiptPanel } from "@shared/dropship/shopify-test-orders";

interface ShopifyTestReceiptsProps {
  panel: ShopifyTestReceiptPanel;
  refreshing: boolean;
  onRefresh: () => void;
}

export function ShopifyTestReceipts({ panel, refreshing, onRefresh }: ShopifyTestReceiptsProps) {
  const parsed = shopifyTestReceiptPanelSchema.safeParse(panel);
  const receipts = parsed.success && parsed.data.status === "available" ? parsed.data.orders : null;
  return (
    <section aria-labelledby="shopify-test-title" className="mt-5 rounded-md border border-primary/30 bg-primary/5 text-sm text-foreground">
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 pt-4">
        <h2 id="shopify-test-title" className="text-base font-semibold">Shopify test receipts</h2>
        <Button type="button" size="sm" variant="outline" disabled={refreshing} onClick={onRefresh}>
          <RefreshCw aria-hidden className={refreshing ? "size-4 animate-spin" : "size-4"} />
          {refreshing ? "Refreshing…" : "Refresh receipts"}
        </Button>
      </div>
      <p className="px-4 pb-4 pt-1 text-foreground">
        These tests never charge your wallet or ship products. Filters and totals apply only to live orders.
      </p>
      {receipts === null ? (
        <p role="alert" className="border-t border-border p-4">Test receipts are unavailable. Refresh to try again.</p>
      ) : receipts.length === 0 ? (
        <p role="status" className="border-t border-border p-4">No Shopify test orders received yet.</p>
      ) : (
        <ul aria-label="Recent test receipts" tabIndex={0} className="max-h-80 divide-y divide-border overflow-y-auto rounded-b-md border-t border-border bg-card text-card-foreground">
          {receipts.map(receipt => (
            <li key={`${receipt.storeConnectionId}:${receipt.externalOrderId}`} className="grid gap-2 p-4 [overflow-wrap:anywhere] sm:grid-cols-2">
              <div>
                <p className="font-medium">Shopify order ID {receipt.externalOrderId.split("/").at(-1)}</p>
                <p>{receipt.shopDomain}</p>
                <p className="text-muted-foreground">Received <time dateTime={receipt.receivedAt}>{formatDateTime(receipt.receivedAt)}</time></p>
              </div>
              <ul className="space-y-1">
                {receipt.lines.map((line, index) => (
                  <li key={index} className="flex justify-between gap-4">
                    <span className="font-mono">{line.sku ?? "No SKU"}</span>
                    <span className="shrink-0 tabular-nums">Qty {line.quantity}</span>
                  </li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
