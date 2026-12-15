import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "wouter";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { useProcurementNavigation } from "@/hooks/use-procurement-navigation";
import { AssignedDeliveryError, deliveryOptions, deliveryPageSize, searchDeliveries, shipmentSource, type DeliverySource } from "@/lib/delivery-source";
import { fetchShipmentReceiptResolution, requiresReceiptUnitReview, type ShipmentReceiptPackResolution } from "@/lib/shipment-receipt-units";
import { ShipmentReceiptPackResolutionDialog } from "./ShipmentReceiptPackResolutionDialog";
import { ShipmentCustodyReceiptLinks } from "./ShipmentCustodyReceiptLinks";

type Selection = { kind: "po" | "shipment"; id: number };
type Options = Awaited<ReturnType<typeof deliveryOptions>>;
type StartProps = {
  disabled: boolean;
  onStart(source: DeliverySource): void;
};

function FindSource({ kind, onChoose }: { kind: Selection["kind"]; onChoose(value: Selection): void }) {
  const [input, setInput] = useState("");
  const [term, setTerm] = useState("");
  const [offset, setOffset] = useState(0);
  useEffect(() => {
    const timer = window.setTimeout(() => { setTerm(input); setOffset(0); }, 200);
    return () => window.clearTimeout(timer);
  }, [input]);
  const result = useQuery({
    queryKey: ["delivery-search", kind, term, offset],
    queryFn: ({ signal }) => searchDeliveries(kind, term, offset, signal),
    retry: false, staleTime: 0,
  });
  const label = kind === "po" ? "Search orders" : "Search shipments";
  return <div className="space-y-2">
    <Input type="search" value={input} aria-label={label} placeholder={label} onChange={event => setInput(event.target.value)}
      autoComplete="off" maxLength={200} className="h-11 text-base" />
    {term !== input || result.isFetching ? <p role="status">Looking for deliveries…</p>
      : result.isError ? <div role="alert" className="text-sm">{result.error.message} <Button variant="outline" onClick={() => void result.refetch()}>Retry</Button></div>
      : result.data && <>
        {!result.data.items.length && <p className="text-sm text-muted-foreground">No matches. Check the reference or choose another source.</p>}
        <ul className="max-h-[42dvh] divide-y overflow-y-auto">
          {result.data.items.map(item => <li key={item.id}>
            <Button variant="ghost" className="h-auto min-h-11 w-full justify-start whitespace-normal break-words text-left"
              onClick={() => onChoose({ kind, id: item.id })}>
              <span>{item.label}<span className="block text-sm font-normal text-muted-foreground">{item.detail}</span></span>
            </Button>
          </li>)}
        </ul>
        {result.data.total > deliveryPageSize && <div className="flex justify-between gap-2">
          <Button variant="outline" disabled={offset === 0} onClick={() => setOffset(offset - deliveryPageSize)}>Previous</Button>
          <Button variant="outline" disabled={offset + deliveryPageSize >= result.data.total} onClick={() => setOffset(offset + deliveryPageSize)}>Next</Button>
        </div>}
      </>}
  </div>;
}

function PurchaseDelivery({ data, disabled, onStart, chooseShipment }: StartProps & {
  data: Extract<Options, { kind: "po" }>; chooseShipment(id: number): void;
}) {
  const navigation = useProcurementNavigation();
  const { poDirect, purchaseOrderId, shipmentOptions } = data;
  return <div className="space-y-3 text-sm">
    <h3 className="font-semibold">{data.poNumber}</h3>
    {shipmentOptions.map(option => <div key={option.shipmentId} className="space-y-2 rounded-lg border p-3">
      <p className="font-medium">{option.shipmentNumber ?? `Shipment #${option.shipmentId}`}</p>
      {option.reason && <p className="text-muted-foreground">{option.reason}</p>}
      {option.action === "open_existing_receipt" && option.existingReceiptId
        ? <Button asChild><Link href={navigation.childHref(`/receiving?open=${option.existingReceiptId}`)}>Open receipt</Link></Button>
        : option.receivable && option.action === "create_receipt"
          ? <Button disabled={disabled} onClick={() => chooseShipment(option.shipmentId)}>Choose this shipment</Button>
          : <Button variant="outline" asChild><Link href={navigation.childHref(`/shipments/${option.shipmentId}`)}>Review shipment</Link></Button>}
    </div>)}
    <div className="space-y-2">
      <p>{poDirect.reason || poDirect.warning}</p>
      <ShipmentCustodyReceiptLinks coverage={poDirect} />
      {poDirect.allowed && <Button className="min-h-11 w-full" data-testid="btn-create-receipt" disabled={disabled}
        variant={shipmentOptions.length ? "outline" : "default"} onClick={() => onStart({ kind: "purchase", purchaseOrderId })}>
        {shipmentOptions.length ? "Receive unassigned items" : "Start receipt"}
      </Button>}
    </div>
  </div>;
}

function ShipmentDelivery({ data, disabled, onStart }: StartProps & { data: Extract<Options, { kind: "shipment" }> }) {
  const navigation = useProcurementNavigation();
  const [chosen, setChosen] = useState<ShipmentReceiptPackResolution[]>([]);
  const [review, setReview] = useState<ShipmentReceiptPackResolution | null>(null);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string>();
  const busy = disabled || checking;
  const { shipmentId } = data;
  async function toggle(purchaseOrderId: number, select: boolean) {
    setError(undefined);
    const others = chosen.filter(plan => plan.purchaseOrderId !== purchaseOrderId);
    if (!select) { setChosen(others); return; }
    setChecking(true);
    try {
      const plan = await fetchShipmentReceiptResolution({ shipmentId, purchaseOrderId });
      if (requiresReceiptUnitReview(plan)) setReview(plan);
      else setChosen([...others, plan]);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Receipt units could not be verified.");
    } finally { setChecking(false); }
  }
  return <div className="space-y-3 text-sm">
    <h3 className="font-semibold">{data.shipmentNumber ?? `Shipment #${shipmentId}`}</h3>
    <p>Select the orders that arrived together. Each item stays linked to its original order line.</p>
    <ul className="divide-y">
      {data.purchaseOrders.map(item => <li key={item.purchaseOrderId} className="py-2">
        <Label className="flex min-h-11 items-center gap-3">
          {item.action === "create_receipt" && item.receivable && <Checkbox
            checked={chosen.some(plan => plan.purchaseOrderId === item.purchaseOrderId)}
            disabled={busy || !!review} onCheckedChange={value => void toggle(item.purchaseOrderId, value === true)} />}
          <span className="min-w-0 break-words font-medium">
            {item.poNumber ?? `PO #${item.purchaseOrderId}`}
            <span className="block font-normal text-muted-foreground">
              {item.remainingBaseQty === null ? "Check quantities" : `${item.remainingBaseQty.toLocaleString()} pieces remaining`}
            </span>
          </span>
        </Label>
        {item.action === "open_existing_receipt" && item.existingReceiptId
          ? <Button variant="outline" asChild><Link href={navigation.childHref(`/receiving?open=${item.existingReceiptId}`)}>Open receipt #{item.existingReceiptId}</Link></Button>
          : item.reason && <p className="text-muted-foreground">{item.reason}</p>}
      </li>)}
    </ul>
    {data.unlinkedLineCount > 0 && <p role="alert">Some items have no order link. Review the shipment before receiving them.</p>}
    {error && <p role="alert" className="text-destructive">{error}</p>}
    <Button className="min-h-11 w-full" disabled={busy || !!review || !chosen.length} data-testid="btn-create-receipt"
      onClick={() => onStart(shipmentSource(shipmentId, chosen.map(plan => plan.purchaseOrderId),
        chosen.flatMap(plan => plan.receiptUnitSelections ?? [])))}>
      {checking ? "Checking units…" : chosen.length > 1 ? `Start one receipt for ${chosen.length} orders` : "Start receipt"}
    </Button>
    {review && <ShipmentReceiptPackResolutionDialog open resolution={review} confirmLabel="Use these units"
      onOpenChange={open => { if (!open) setReview(null); }}
      onRefresh={async selections => setReview(await fetchShipmentReceiptResolution(review, selections))}
      onCreateReceipt={() => {
        setChosen([...chosen.filter(plan => plan.purchaseOrderId !== review.purchaseOrderId), review]);
        setReview(null);
      }} />}
  </div>;
}

export function DeliveryPicker({ initial, disabled, failure, onStart, onChange }: StartProps & {
  initial: { kind: Selection["kind"]; id: number | null }; failure: Error | null; onChange(): void;
}) {
  const [selection, setSelection] = useState(initial);
  const result = useQuery({
    queryKey: ["delivery-options", selection.kind, selection.id],
    enabled: !!selection.id, retry: false, staleTime: 0, refetchOnWindowFocus: false, refetchOnReconnect: false,
    queryFn: ({ signal }) => deliveryOptions(selection.kind, selection.id!, signal),
  });
  const navigation = useProcurementNavigation();
  const choose = (next: Selection) => { setSelection(next); onChange(); };
  if (!selection.id) return <FindSource kind={selection.kind} onChoose={choose} />;
  return <div className="space-y-3">
    <Button variant="ghost" disabled={disabled} onClick={() => { setSelection({ ...initial, id: null }); onChange(); }}>Change delivery</Button>
    {result.isFetching ? <p role="status">Checking receiving options…</p> :
      result.isError || !result.data ? <div role="alert" className="text-sm">
        <p>{result.error?.message ?? "Delivery options are unavailable."}</p>
        <Button variant="outline" onClick={() => void result.refetch()}>Retry</Button>
      </div> : result.data.kind === "po"
        ? <PurchaseDelivery data={result.data} disabled={disabled} onStart={onStart} chooseShipment={id => choose({ kind: "shipment", id })} />
        : <ShipmentDelivery data={result.data} disabled={disabled} onStart={onStart} />}
    {failure && <div role="alert" className="space-y-2 rounded-lg border p-3 text-sm">
      <p>{failure.message}</p>
      {failure instanceof AssignedDeliveryError && failure.shipmentIds.map(id =>
        <Link key={id} className="flex min-h-11 items-center text-primary underline" href={navigation.childHref(`/shipments/${id}`)}>
          Open shipment #{id}
        </Link>)}
    </div>}
  </div>;
}
