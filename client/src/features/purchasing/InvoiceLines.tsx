import React from "react";
import { Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { InvoiceLineCostReview } from "./InvoiceLineCostReview";
import { InvoicePoQuantity } from "./InvoicePoQuantity";
import { InvoiceQuantityCorrection } from "./InvoiceQuantityCorrection";
import { invoiceLineDisplay, invoiceLineSummary, type InvoiceTableLine } from "./invoice-line-display";

interface InvoiceLinesProps {
  invoiceId: number;
  invoiceStatus: string;
  currency: string;
  lines: readonly InvoiceTableLine[];
  onSaved: () => void;
  removal: {
    pending: boolean;
    unavailableReason: (line: InvoiceTableLine) => string | null;
    freightSourceLineIds: readonly number[];
    onRemove: (lineId: number) => void;
  } | null;
}

type LineProps = Omit<InvoiceLinesProps, "lines"> & { line: InvoiceTableLine };

function RemoveLine({ line, removal }: { line: InvoiceTableLine; removal: NonNullable<InvoiceLinesProps["removal"]> }) {
  const reason = removal.unavailableReason(line);
  const freightSource = line.freightCostId != null || removal.freightSourceLineIds.includes(line.id);
  return <>
    <Button type="button" size="sm" variant="ghost" className="min-h-11 max-w-full whitespace-normal text-destructive"
      aria-label={`Remove invoice line ${line.lineNumber}`} title={reason ?? "Remove invoice line"}
      onClick={() => removal.onRemove(line.id)} disabled={removal.pending || reason !== null}>
      <Trash2 aria-hidden="true" className="size-4" />
      {line.purchaseOrderLineId != null && "Remove line"}
    </Button>
    {freightSource && <p className="text-xs text-muted-foreground">
      Shipment source retained. Review voiding and replacing the invoice to correct its source.
    </p>}
  </>;
}

function InvoiceRow({ line, currency, invoiceId, invoiceStatus, removal, onSaved }: LineProps) {
  const view = invoiceLineDisplay(line, currency);
  const targetId = `invoice-line-editor-${line.id}`;
  const active = invoiceStatus !== "voided";
  // A linked discount is valid on a bill. The product correction context
  // requires both a nonnegative amount and a nonnegative recorded price.
  const signedCharge = line.lineTotalCents < 0 || (line.unitCostMills ?? line.unitCostCents) < 0;
  const showCorrection = view.linked && !signedCharge;
  const removeAction = active && removal ? <RemoveLine line={line} removal={removal} /> : undefined;
  return <>
    <TableRow className="ec-bill-line" data-variance={view.issue || view.variance ? true : undefined}>
      <TableCell className="ec-bill-product">
        <span className="font-medium">{line.productName?.trim() || line.description?.trim() || "Invoice line"}</span>
        <div className="ec-product-sku">
          {line.lineNumber}{view.sku && <> · {view.sku}</>}
        </div>
        {view.issue && <div className="ec-bill-issue">{view.issue}</div>}
      </TableCell>
      <TableCell className="ec-bill-count text-right">
        <span className="ec-bill-caption">Invoiced</span>
        <span>{view.quantity}</span>
      </TableCell>
      <TableCell className="ec-bill-order text-right text-muted-foreground">
        <span className="ec-bill-caption">Ordered</span>
        <InvoicePoQuantity comparison={view.quantities} recordedQuantity={line.qtyOrdered} quantity="ordered" />
      </TableCell>
      <TableCell className="ec-bill-received text-right text-muted-foreground">
        <span className="ec-bill-caption">Received</span>
        <InvoicePoQuantity comparison={view.quantities} recordedQuantity={line.qtyReceived} quantity="received" />
      </TableCell>
      <TableCell className="ec-bill-unit text-right">
        <span className="ec-bill-caption">Billed / unit</span>
        <span>{view.unit}</span>
      </TableCell>
      <TableCell className="ec-bill-amount text-right">
        <span className="ec-bill-caption">Line total</span>
        <span className="font-medium">{view.amount}</span>
        {view.variance && <div className="ec-bill-issue">{view.variance}</div>}
      </TableCell>
      <TableCell className="ec-bill-action text-right">
        {showCorrection ? <InvoiceQuantityCorrection
          lineId={line.id} lineNumber={line.lineNumber} needsCorrection={active && view.needsCorrection}
          allowMatched={active} onSaved={onSaved} invoiceLine={line} invoiceCurrency={currency}
          invoiceStatus={invoiceStatus} invoiceId={invoiceId} inlineTargetId={targetId} removeAction={removeAction} />
          : <div className="flex flex-wrap items-center justify-end gap-1">
            {!view.linked && <InvoiceLineCostReview line={line} invoiceId={invoiceId} currency={currency}
              invoiceStatus={invoiceStatus} onSaved={onSaved} />}
            {removeAction}
          </div>}
      </TableCell>
    </TableRow>
    {showCorrection && <TableRow className="ec-bill-expansion">
      <TableCell colSpan={7}><div id={targetId} /></TableCell>
    </TableRow>}
  </>;
}

export function InvoiceLines({ lines, ...props }: InvoiceLinesProps) {
  const summary = invoiceLineSummary(lines, props.currency);
  return <div className="ec-bill-comparison">
    <Table className="ec-bill-table" aria-label="Invoice lines">
      <TableHeader>
        <TableRow>
          <TableHead scope="col">Product</TableHead>
          <TableHead scope="col" className="text-right">Invoiced</TableHead>
          <TableHead scope="col" className="text-right">Ordered</TableHead>
          <TableHead scope="col" className="text-right">Received</TableHead>
          <TableHead scope="col" className="text-right">Billed / unit</TableHead>
          <TableHead scope="col" className="text-right">Line total</TableHead>
          <TableHead scope="col" className="text-right"><span className="sr-only">Actions</span></TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {lines.map(line => <InvoiceRow key={line.id} line={line} {...props} />)}
      </TableBody>
      <TableFooter>
        <TableRow>
          <TableCell>Line totals</TableCell>
          <TableCell className="text-right">{summary.quantity}</TableCell>
          <TableCell colSpan={3} />
          <TableCell className="text-right">{summary.amount}</TableCell>
          <TableCell />
        </TableRow>
      </TableFooter>
    </Table>
  </div>;
}
