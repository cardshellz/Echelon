import type { InvoiceRevisionContext } from "@shared/procurement/invoice-revision";
import type { ShipmentRevisionOption } from "@shared/procurement/shipment-charge-revision";
import { fixedChargeMethods } from "@shared/procurement/charge-allocation-policy";
import { SHIPMENT_COST_TYPES, SHIPMENT_COST_ALLOCATION_METHODS } from "@shared/procurement/shipment-cost-command";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/select";
import { StatusPill } from "@/components/ui/workspace";
import { formatPaymentAmount as money, parsePaymentAmount } from "@/lib/ap-payment-command";
import { friendlyName, newCost, savedCost, type CostDraft } from "./draft";

type ChargeEditorProps = {
  context: InvoiceRevisionContext;
  costs: CostDraft[];
  onChange: (rows: CostDraft[]) => void;
};

function displayAmount(row: CostDraft) {
  try {
    const value = parsePaymentAmount(row.amount);
    return value ? money(row.reduction ? -value : value) : "Check amount";
  } catch {
    return "Check amount";
  }
}

function ChargeFields({ row, original, patch }: {
  row: CostDraft;
  original?: ShipmentRevisionOption;
  patch: (change: Partial<CostDraft>) => void;
}) {
  const fixed = fixedChargeMethods[row.costType];
  return <div className="grid gap-3 sm:grid-cols-2">
    <Label className="grid grid-cols-1 gap-2 sm:col-span-2">Description
      <Input value={row.description} maxLength={500} onChange={event => patch({ description: event.target.value })} />
    </Label>
    <Label className="grid grid-cols-1 gap-2">Type
      <NativeSelect value={row.costType} options={SHIPMENT_COST_TYPES.filter(type => type !== "tax" || original?.costType === "tax")
        .map(value => ({ value, label: friendlyName(value) }))} placeholder="Choose type"
        onValueChange={value => {
          const type = SHIPMENT_COST_TYPES.find(item => item === value);
          if (type) patch({ costType: type, allocationMethod: fixedChargeMethods[type] ?? row.allocationMethod });
        }} />
    </Label>
    <Label className="grid grid-cols-1 gap-2">Charge date
      <Input type="date" value={row.invoiceDate ?? ""} onChange={event => patch({ invoiceDate: event.target.value || null })} />
    </Label>
    <Label className="grid grid-cols-1 gap-2">Effect on bill
      <NativeSelect value={row.reduction ? "reduce" : ""} placeholder="Add to bill" options={[{ value: "reduce", label: "Reduce bill" }]}
        onValueChange={value => patch({ reduction: value === "reduce" })} />
    </Label>
    <Label className="grid grid-cols-1 gap-2">Amount (USD)
      <Input inputMode="decimal" value={row.amount} onChange={event => patch({ amount: event.target.value })} placeholder="0.00" />
    </Label>
    <Label className="grid grid-cols-1 gap-2">Performed by
      <Input value={row.performedByName ?? ""} maxLength={200} placeholder="Optional"
        onChange={event => patch({ performedByName: event.target.value || null })} />
    </Label>
    <Label className="grid grid-cols-1 gap-2">Split cost
      <NativeSelect value={row.allocationMethod ?? fixed ?? ""} disabled={!!fixed}
        options={SHIPMENT_COST_ALLOCATION_METHODS.map(value => ({ value, label: friendlyName(value) }))}
        placeholder="Shipment default"
        onValueChange={value => patch({ allocationMethod: SHIPMENT_COST_ALLOCATION_METHODS.find(method => method === value) ?? null })} />
    </Label>
    {row.reduction && <p className="text-sm text-muted-foreground sm:col-span-2">
      A reduction lowers the cost. It does not record a cash refund.
    </p>}
  </div>;
}

function Attribution({ option, context, performer = option.performedByName }: {
  option: ShipmentRevisionOption; context: InvoiceRevisionContext; performer?: string | null;
}) {
  return <p className="text-xs text-muted-foreground">
    Billed by {option.vendorName ?? "Unassigned"}
    {option.vendorId !== context.vendorId && <strong className="text-foreground"> → {context.vendorName}</strong>}
    {performer && <> · Performed by {performer}</>}
  </p>;
}

export function ChargeEditor({ context, costs, onChange }: ChargeEditorProps) {
  const included = new Set(costs.map(row => row.chargeId));
  const assigned = new Set(costs.map(row => row.invoiceLineId));
  const available = context.charges.filter(option => !included.has(option.chargeId));
  const unmatched = context.lines.filter(line => line.chargeId === null);
  return <div className="space-y-4 text-sm">
    <div>
      <h3 className="font-semibold">Billed by {context.vendorName}</h3>
      <p className="text-muted-foreground">Check each cost against the supplier bill. Add an existing shipment cost before creating a new one.</p>
    </div>
    {unmatched.length > 0 && <p className="rounded-lg bg-muted p-3">
      Match each older charge to its original invoice line. Equal amounts are unverified suggestions.
    </p>}
    <div className="divide-y rounded-lg border px-3">
      {costs.map((row, index) => {
        const option = context.charges.find(item => item.chargeId === row.chargeId);
        const patch = (change: Partial<CostDraft>) => onChange(costs.map((item, position) => position === index ? { ...item, ...change } : item));
        const label = option ? "Charge #" + option.chargeId : "New adjustment " + (index + 1);
        return <section key={row.chargeId ?? label} aria-label={label} className="min-w-0 space-y-2 py-3">
          {option && <>
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <span className="min-w-0 font-medium">{row.description || "Description required"}</span>
              <span className="tabular-nums">{displayAmount(row)}</span>
            </div>
            <p className="text-xs text-muted-foreground">{label} · {friendlyName(row.costType)} {row.invoiceDate && " · " + row.invoiceDate}</p>
            {(displayAmount(row) !== money(option.amountCents) || row.costType !== option.costType) &&
              <p className="text-xs text-muted-foreground">Original · {friendlyName(option.costType)} · {money(option.amountCents)}</p>}
            <Attribution option={option} context={context} performer={row.performedByName} />
            {option.linked && option.invoiceLineId === null && <Label className="grid grid-cols-1 gap-2">Original invoice line
              <NativeSelect value={row.invoiceLineId?.toString() ?? ""} placeholder="Match a line"
                options={unmatched.filter(line => line.invoiceLineId === row.invoiceLineId || !assigned.has(line.invoiceLineId))
                  .map(line => ({
                    value: String(line.invoiceLineId),
                    label: [line.description, money(line.amountCents), "#" + line.invoiceLineId,
                      line.amountCents === option.amountCents ? "Same amount" : ""].filter(Boolean).join(" · "),
                  }))}
                onValueChange={value => patch({ invoiceLineId: value ? Number(value) : null })} />
            </Label>}
          </>}
          {!option && <h4 className="font-medium">New charge or reduction</h4>}
          {option ? <details>
            <summary className="cursor-pointer py-1 text-sm font-medium text-primary">Edit cost</summary>
            <ChargeFields row={row} original={option} patch={patch} />
          </details> : <ChargeFields row={row} patch={patch} />}
          {!option?.linked && <div className="flex items-center justify-between gap-2">
            <StatusPill tone="info">{option ? "Added from shipment" : "New adjustment"}</StatusPill>
            <Button variant="ghost" size="sm" onClick={() => onChange(costs.filter((_, position) => position !== index))}>Remove</Button>
          </div>}
        </section>;
      })}
    </div>
    {available.length > 0 && <section aria-label="Available shipment costs" className="space-y-2">
      <h3 className="font-medium">Other costs on this shipment</h3>
      {available.map(option => <div key={option.chargeId} className="rounded-lg border p-3">
        <p className="font-medium">{option.description} · {money(option.amountCents)}</p>
        <p className="text-xs text-muted-foreground">Charge #{option.chargeId} · {friendlyName(option.costType)} {option.invoiceDate}</p>
        <Attribution option={option} context={context} />
        <Button size="sm" variant="outline" className="mt-2" onClick={() => onChange([...costs, savedCost(option)])}>
          Include charge #{option.chargeId}
        </Button>
      </div>)}
    </section>}
    <Button variant="outline" onClick={() => onChange([...costs, newCost()])}>Add charge or reduction</Button>
  </div>;
}
