import { ChevronDown } from "lucide-react";
import { StatusPill, WorkspacePanel } from "@/components/ui/workspace";
import type { ProcurementWorkspace, WorkspaceCostComponents } from "@shared/procurement/workspace";
import { OrderDetail } from "./OrderWorkspaceLinks";
import { CostGuide, LineEvidence, lineName, summaryId } from "./OrderCostLines";
import { money, perPiece, quantity, type LineCost } from "./order-progress";
import { componentLabels, summarizeComponents, type ComponentKey } from "./unit-cost-components";

const sourceLabels = { order: "Purchase order", invoice: "Invoice", receipt: "Receipt" } as const;

function componentPrice(data: WorkspaceCostComponents | undefined, key: ComponentKey, currency: string) {
  if (!data || data.status === "cancelled") return "—";
  if (key === "packagingCents" && data.packagingIncluded) return "Included";
  if (key === "landedCents" && data.status !== "estimate") return data.status === "shipping_pending" ? "Pending" : "Review";
  return perPiece(data[key], data.pieces, currency);
}

export function OrderUnitCosts({ view, costs }: { view: ProcurementWorkspace; costs: Map<string, LineCost> }) {
  const { lines, currency } = view.order;
  const invoices = new Map(view.sources.invoices.map(doc => [doc.id, doc]));
  const summary = summarizeComponents(lines.map(line => costs.get(line.id)?.components));
  const { columns, review, pending } = summary;
  const status = review ? "Review costs" : pending ? "Shipping pending" : "Estimated";
  const adjustment = view.lineCosts?.adjustmentCents;
  return (
    <WorkspacePanel title="Unit costs" className="ec-order-lines" action={<>
      <CostGuide />
      {summary.hasLiveLines && <StatusPill tone={review || pending ? "attention" : "info"}>{status}</StatusPill>}
    </>}>
      {adjustment != null && adjustment !== 0 && (
        <p className="mb-2 text-sm">Order adjustments awaiting allocation · {money(adjustment, currency)}</p>
      )}
      {!lines.length ? <p className="text-sm text-muted-foreground">No products on this order.</p> : (
        <div className="ec-unit-comparison ec-component-costs" data-adjustments={summary.showAdjustments}>
          <div aria-hidden="true" className="ec-unit-row ec-unit-head">
            <span>Item</span>{columns.map(key => <span key={key}>{componentLabels[key]} / pc</span>)}
          </div>
          <ul className="divide-y">
            {lines.map(line => {
              const cost = costs.get(line.id);
              const data = cost?.components;
              const needsReview = !data || data.status === "review_required";
              return (
                <li key={line.id} data-variance={needsReview ? "true" : undefined}>
                  <OrderDetail id={line.id}>
                    <summary id={summaryId(line.id)} className="ec-unit-row cursor-pointer rounded-sm focus-visible:outline-offset-2">
                      <span className="ec-product">
                        <span className="block font-medium">{lineName(line)}</span>
                        <span className="ec-product-sku">
                          {[line.productName && line.sku, data?.pieces && quantity(data.pieces) + " pcs",
                            data?.status === "cancelled" ? "Cancelled" : data && sourceLabels[data.source]].filter(Boolean).join(" · ")}
                        </span>
                      </span>
                      {columns.map(key => <span key={key} className="ec-unit-value">
                        <span className="ec-unit-label">{componentLabels[key]} / pc</span>
                        <span className={key === "landedCents" ? "font-semibold" : "font-medium"}>{componentPrice(data, key, currency)}</span>
                      </span>)}
                      <ChevronDown aria-hidden="true" className="size-4 text-muted-foreground group-open:rotate-180" />
                    </summary>
                    {data && data.status !== "cancelled" && <div className="ec-unit-row bg-muted/50 text-sm">
                      <span className="ec-product font-medium">Line totals · {currency}</span>
                      {columns.map(key => <span key={key} className="ec-unit-value">
                        <span className="ec-unit-label">{componentLabels[key]}</span>
                        <span>{key === "packagingCents" && data.packagingIncluded ? "Included" :
                          data[key] === null ? "—" : money(data[key], currency)}</span>
                      </span>)}
                    </div>}
                    <LineEvidence line={line} cost={cost} currency={currency} invoices={invoices} />
                  </OrderDetail>
                </li>
              );
            })}
          </ul>
          {summary.hasLiveLines && <div className="ec-unit-row border-t font-semibold">
            <span className="ec-product">Order totals · {currency}</span>
            {columns.map((key, index) => <span key={key} className="ec-unit-value">
              <span className="ec-unit-label">{componentLabels[key]}</span>
              <span>{key === "packagingCents" && summary.included ? "Included" :
                summary.totals[index] === null ? "—" : money(summary.totals[index], currency)}</span>
            </span>)}
          </div>}
          {(pending || review) && <p className="py-2 text-sm text-muted-foreground">
            {review && "Some line amounts could not be verified. "}
            {pending && "Landed cost is pending until inbound charges are allocated. "}
            A dash means the amount is unavailable.
          </p>}
        </div>
      )}
    </WorkspacePanel>
  );
}
