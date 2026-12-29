import { ChevronDown, Info } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { WorkspacePanel } from "@/components/ui/workspace";
import { formatWorkspaceMills } from "@/features/purchasing/purchase-workspace-format";
import type { ProcurementWorkspace } from "@shared/procurement/workspace";
import { actionsFor, OrderDetail, OwnerLink } from "./OrderWorkspaceLinks";
import { money, perPiece, priceDifference, quantity, receiptReview, type LineCost } from "./order-progress";

type ProductLine = ProcurementWorkspace["order"]["lines"][number];
type Invoice = ProcurementWorkspace["sources"]["invoices"][number];

export const lineName = (line: ProductLine) => line.productName || line.sku || `Line #${line.id}`;
export const summaryId = (id: string) => "order-line-" + id;

function UnitValue({ label, value, attention }: { label: string; value: string; attention?: boolean }) {
  return (
    <span className="ec-unit-value">
      <span className="ec-unit-label">{label}</span>
      <span className={attention ? "font-semibold text-[var(--ec-attention)]" : "font-medium"}>{value}</span>
    </span>
  );
}

export function LineEvidence({ line, cost, currency, invoices, showRates = true }: {
  line: ProductLine; cost?: LineCost; currency: string; invoices: Map<string, Invoice>; showRates?: boolean;
}) {
  const bill = cost?.billing;
  return (
    <div className="mb-3 rounded-xl bg-muted/50 px-4 py-3 text-sm">
      <dl className="ec-line-evidence grid grid-cols-2 gap-3 tabular-nums sm:grid-cols-3">
        <div><dt>Open</dt><dd>{quantity(line.openPieces)}</dd></div>
        <div><dt>On open shipments</dt><dd>{quantity(line.assignedPieces)}</dd></div>
        <div><dt>Cancelled</dt><dd>{quantity(line.cancelledPieces)}</dd></div>
        {cost && <>
          <div><dt>PO line total</dt><dd>{money(cost.orderCents, currency)}</dd></div>
          <div><dt>Invoiced total</dt><dd>{bill ? money(bill.billedCents, currency) : "—"}</dd></div>
          <div><dt>Pieces invoiced</dt><dd>{bill ? quantity(bill.billedPieces) : "—"}</dd></div>
          <div><dt>PO base rate</dt><dd>{formatWorkspaceMills(cost.unitMills, currency, 5)}</dd></div>
          <div><dt>Invoice base rate</dt><dd>{bill ? bill.unitMills === null ? "Multiple rates" : formatWorkspaceMills(bill.unitMills, currency, 5) : "—"}</dd></div>
          {showRates && <>
            <div><dt>PO / piece</dt><dd>{perPiece(cost.orderCents, line.orderedPieces, currency)}</dd></div>
            <div><dt>Billed / piece</dt><dd>{bill ? perPiece(bill.billedCents, bill.billedPieces, currency) : "—"}</dd></div>
          </>}
          {cost.components?.status === "estimate" && cost.components.landedCents !== null && <div><dt>Estimated landed total</dt>
            <dd>{money(cost.components.landedCents, currency)} for {quantity(cost.components.pieces)} pieces</dd></div>}
        </>}
      </dl>
      {cost && <p className="mt-3 text-sm text-muted-foreground">
        Base rates are the recorded unit prices. Line totals can also include packaging, discounts or other charges.
      </p>}
      {bill && <div className="mt-1 flex flex-wrap gap-x-4">
        {bill.invoiceIds.map(id => {
          const invoice = invoices.get(id);
          if (!invoice?.href) return <span key={id}>{invoice?.number}</span>;
          return <OwnerLink key={id} href={invoice.href} focus={`line-${line.id}-invoice-${id}`}>Review {invoice.number}</OwnerLink>;
        })}
      </div>}
    </div>
  );
}

function CostLine({ line, cost, currency, invoices, orderOnly }: {
  line: ProductLine; cost?: LineCost; currency: string; invoices: Map<string, Invoice>; orderOnly: boolean;
}) {
  const bill = cost?.billing;
  const difference = cost && priceDifference(cost, currency);
  const quantityDiffers = bill && line.orderedPieces !== null && bill.billedPieces !== line.orderedPieces;
  return (
    <li data-variance={difference || receiptReview(bill) ? "true" : undefined}>
      <OrderDetail id={line.id}>
        <summary id={summaryId(line.id)} className="ec-unit-row cursor-pointer rounded-sm focus-visible:outline-offset-2">
          <span className="ec-product">
            <span className="block font-medium">{lineName(line)}</span>
            {line.productName && line.sku && <span className="ec-product-sku">{line.sku}</span>}
            {difference && <span className="block text-sm font-medium text-[var(--ec-attention)]">{difference}</span>}
            {bill && receiptReview(bill) && <span className="block text-sm font-medium text-[var(--ec-attention)]">
              {quantity(bill.unmatchedPieces)} pieces billed without a matching receipt
            </span>}
            {!orderOnly && quantityDiffers && <span className="block text-sm text-muted-foreground">{quantity(bill.billedPieces)} pieces invoiced</span>}
          </span>
          {orderOnly ? <>
            <UnitValue label="Ordered" value={quantity(line.orderedPieces)} />
            <UnitValue label="Invoiced" value={bill ? quantity(bill.billedPieces) : "—"} />
            <UnitValue label="Received" value={quantity(line.receivedPieces)} />
          </> : <span className="ec-product-count">
            <span className="ec-unit-label">Received / ordered</span>
            <span>{quantity(line.receivedPieces)} / {quantity(line.orderedPieces)}</span>
          </span>}
          {!orderOnly && cost && <>
            <UnitValue label="PO / piece" value={perPiece(cost.orderCents, line.orderedPieces, currency)} />
            <UnitValue label="Billed / piece" value={bill ? perPiece(bill.billedCents, bill.billedPieces, currency) : "—"} attention={!!difference} />
            <UnitValue label="Est. landed / piece" value={cost.components?.status === "estimate" ? perPiece(cost.components.landedCents, cost.components.pieces, currency) : "—"} />
          </>}
          <ChevronDown aria-hidden="true" className="size-4 text-muted-foreground group-open:rotate-180" />
        </summary>
        <LineEvidence line={line} cost={cost} currency={currency} invoices={invoices} showRates={orderOnly} />
      </OrderDetail>
    </li>
  );
}

export function CostGuide() {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button type="button" variant="ghost" size="icon" className="size-11 text-muted-foreground" aria-label="How unit costs are calculated">
          <Info aria-hidden="true" className="size-4" />
        </Button>
      </PopoverTrigger>
      <PopoverContent aria-label="How unit costs are calculated" align="end" collisionPadding={12} className="space-y-2 text-sm">
        <p>PO and billed prices use the line total divided by pieces. Expand a product to compare the recorded rates.</p>
        <p>Product and packaging can include approved adjustments. Inbound shipping includes allocated freight, duties and fees after applicable credits and recoveries.</p>
        <p>Rates are rounded to five decimals for display. Totals use whole line amounts.</p>
        <p>A dash means the cost is unavailable. Pending shipping is never counted as zero.</p>
      </PopoverContent>
    </Popover>
  );
}

export function OrderCostLines({ view, costs, orderOnly = false }: { view: ProcurementWorkspace; costs: Map<string, LineCost>; orderOnly?: boolean }) {
  const { lines, currency } = view.order;
  const invoices = new Map(view.sources.invoices.map(invoice => [invoice.id, invoice]));
  const adjustment = view.lineCosts?.adjustmentCents;
  const content = (
    <>
      {!lines.length && <p className="text-sm text-muted-foreground">No lines on this order.</p>}
      {!!lines.length && <div className="ec-unit-comparison" data-costs={!orderOnly && !!view.lineCosts}>
        {adjustment != null && adjustment !== 0 && <p className="mb-2 text-sm">
          Order adjustments outside these estimates · {money(adjustment, currency)}
        </p>}
        <div aria-hidden="true" className="ec-unit-row ec-unit-head">
          <span>Product</span>
          {orderOnly ? <><span>Ordered</span><span>Invoiced</span><span>Received</span></> : <span>Received / ordered</span>}
          {!orderOnly && view.lineCosts && <><span>PO / piece</span><span>Billed / piece</span><span>Est. landed / piece</span></>}
        </div>
        <ul className="divide-y">
          {lines.map(line => <CostLine orderOnly={orderOnly} key={line.id} line={line} cost={costs.get(line.id)} currency={currency} invoices={invoices} />)}
        </ul>
      </div>}
    </>
  );
  if (orderOnly) return <section className="ec-order-quantities" aria-label="Order lines">{content}</section>;
  return (
    <WorkspacePanel title={view.lineCosts ? "Unit costs" : "Order lines"} className="ec-order-lines" action={<>
      {view.lineCosts && lines.length > 0 && <CostGuide />}
      {actionsFor(view, "review", "edit", "approve", "dispatch")}
    </>}>{content}</WorkspacePanel>
  );
}
