import { useEffect, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link, useLocation, useSearch } from "wouter";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { ActionFooter, MetricStrip, StatusPill } from "@/components/ui/workspace";
import { useAuth } from "@/lib/auth";
import { FinancialCommandRequestError } from "@/lib/financial-command";
import { useProcurementNavigation } from "@/hooks/use-procurement-navigation";
import { isImmutableRecommendationPurchaseOrder } from "@/features/po-edit/purchase-order-editability";
import {
  listSuppliers, reviewSupplier, supplierSourceSchema, type ReviewedSupplier, type SupplierSource,
} from "@/features/po-edit/po-revision-command";
import type { PoRevision } from "@/features/po-edit/use-po-revision";
import { formatWorkspaceMoney } from "./purchase-workspace-format";

type Review = ReviewedSupplier & { vendorName: string };
type Props = { order: SupplierSource & { vendor?: { name?: string } | null }; revision: PoRevision; disabled: boolean };

function ReviewedTerms({ review }: { review: Review }) {
  const { preview } = review;
  const money = (value: number) => formatWorkspaceMoney(value, preview.currency);
  return <section aria-label="Reviewed supplier terms" className="space-y-3">
    <h3 className="break-words font-semibold">{review.vendorName}</h3>
    <MetricStrip metrics={[
      { label: "Current order", value: money(preview.beforeTotalCents) },
      { label: "Revised order", value: money(preview.afterTotalCents) },
    ]} />
    <ol className="divide-y">
      {preview.lines.map(line => <li key={line.lineId} className="flex flex-wrap items-center justify-between gap-2 py-3">
        <div className="min-w-0">
          <p className="break-words font-medium">Line {line.lineNumber} · {line.name}</p>
          <p className="break-words text-muted-foreground">{line.orderQty.toLocaleString()} pieces · {line.vendorSku ? "Supplier SKU " + line.vendorSku : "Supplier SKU not recorded"}</p>
        </div>
        <p className="tabular-nums">{money(line.oldTotalCents)} → {money(line.newTotalCents)}</p>
      </li>)}
    </ol>
    {preview.adjustments?.length ? <section className="space-y-1">
      <h4 className="font-medium">Check these unchanged charges and discounts</h4>
      {preview.adjustments.map(row => <p key={row.lineId} className="flex justify-between gap-2">
        <span className="min-w-0 break-words">Line {row.lineNumber} · {row.description}</span>
        <span className="tabular-nums">{money(row.amountCents)}</span>
      </p>)}
    </section> : null}
    <p className="break-words text-muted-foreground">{review.reason}</p>
    <p>This replaces payment terms and the ship-from address with the new supplier defaults. Check contacts, references and confirmed delivery again.</p>
    {preview.requiresReapproval && <p><StatusPill tone="attention">New approval required</StatusPill> This order will return to draft. Approve it again before sending.</p>}
  </section>;
}

function SupplierForm({ order, revision, disabled, onClose }: Props & { onClose(): void }) {
  const { user, hasPermission } = useAuth();
  const navigation = useProcurementNavigation();
  const [source] = useState(order);
  const [vendorId, setVendorId] = useState("");
  const [reason, setReason] = useState("");
  const [review, setReview] = useState<Review | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const saved = revision.saved?.body.kind === "supplier" ? revision.saved : null;
  const previous = saved?.body.kind === "supplier" ? saved.body.change : null;
  const suppliers = useQuery({
    queryKey: ["po-supplier-options", user?.id], queryFn: ({ signal }) => listSuppliers(signal),
    enabled: !previous && !review, gcTime: 0, retry: false, refetchOnWindowFocus: false,
  });
  const choices = suppliers.data?.filter(item => item.id !== source.vendorId) ?? [];
  const selected = choices.find(item => String(item.id) === vendorId);
  const preview = useMutation({
    mutationFn: async () => {
      if (!selected) throw new Error("Select a supplier first.");
      const result = await reviewSupplier(source, { vendorId: selected.id, reason, expectedUpdatedAt: source.updatedAt });
      return { ...result, vendorName: selected.name };
    },
    retry: false,
    onSuccess: result => { setReview(result); setConfirmed(false); },
  });
  const change = previous ?? review;
  const apply = useMutation({
    mutationFn: async () => {
      if (!change || (!saved && !confirmed)) throw new Error("Review and confirm the supplier change first.");
      const result = await revision.submit({ kind: "supplier", purchaseOrderId: source.id, change }, saved ?? undefined);
      if (!result) throw new Error("The supplier change could not be verified.");
      return result;
    },
    retry: false, networkMode: "always",
  });
  const failure = apply.error ?? preview.error;
  const blocked = failure instanceof FinancialCommandRequestError &&
    ["PO_SUPPLIER_HISTORY_EXISTS", "PO_SUPPLIER_CHARGE_REVIEW"].includes(failure.code ?? "");
  const stale = !previous && !apply.isSuccess && (order.updatedAt !== source.updatedAt || order.vendorId !== source.vendorId);
  const working = preview.isPending || apply.isPending || revision.pending;
  const rejectedReview = !!apply.error && !previous;
  const locked = working || disabled || stale || revision.blocked;
  if (apply.data) return <div className="space-y-4">
    <p role="status">Supplier changed. Revision {apply.data.revisionNumber} is a draft. Review the new terms before approval.</p>
    <Button className="min-h-11" onClick={onClose}>Return to order</Button>
  </div>;
  return <div className="min-w-0 space-y-4 text-sm">
    {!change ? <fieldset disabled={locked} className="space-y-3">
      <div className="space-y-1">
        <Label htmlFor="change-po-supplier">New supplier</Label>
        <Select value={vendorId} disabled={locked || suppliers.isFetching}
          onValueChange={value => { setVendorId(value); preview.reset(); }}>
          <SelectTrigger id="change-po-supplier" className="min-h-11"><SelectValue placeholder="Select supplier" /></SelectTrigger>
          <SelectContent>{choices.map(item => <SelectItem key={item.id} value={String(item.id)}>{item.name} · {item.code}</SelectItem>)}</SelectContent>
        </Select>
        {suppliers.isError && <p role="alert">Supplier list unavailable. <Button variant="outline" onClick={() => void suppliers.refetch()}>Retry</Button></p>}
        {suppliers.isSuccess && !choices.length && <p>No other active suppliers found.</p>}
      </div>
      <div className="space-y-1">
        <Label htmlFor="supplier-change-note">Reason for changing supplier</Label>
        <Textarea id="supplier-change-note" value={reason} maxLength={1000} placeholder="Enter at least 10 characters"
          onChange={event => setReason(event.target.value)} />
      </div>
    </fieldset> : <ReviewedTerms review={change} />}
    {stale && <p role="alert">This order changed. Reopen the supplier review using the latest order.</p>}
    {failure && <p role="alert" className="text-destructive">{failure.message}</p>}
    {blocked && !previous ? <div className="space-y-3">
      <p>Keep this supplier on the original order. Review its shipments, receipts, bills, payments and dispatches. Resolve open work before ordering the remaining goods separately.</p>
      <div className="flex flex-wrap gap-2">
        <Button asChild variant="outline" className="min-h-11"><Link href={navigation.childHref(`/procurement/orders/${order.id}`)}>Review original order</Link></Button>
        {hasPermission("purchasing", "create") && selected &&
          <Button asChild className="min-h-11"><Link href={`/purchase-orders/new?vendor_id=${selected.id}`}>Draft replacement order</Link></Button>}
      </div>
    </div> : previous ? <div className="space-y-2">
      <p>Check this saved request before making another change. A retry uses the original supplier and prices.</p>
      <Button disabled={working || disabled} className="min-h-11" onClick={() => apply.mutate()}>Retry saved supplier change</Button>
    </div> : change ? <>
      <Label className="flex min-h-11 items-center gap-3">
        <Checkbox checked={confirmed} disabled={locked || rejectedReview} onCheckedChange={value => setConfirmed(value === true)} />
        I verified the supplier, mapped items and revised prices.
        {change.preview.adjustments?.length ? " I also verified the unchanged charges and discounts." : null}
      </Label>
      <ActionFooter className="sticky bottom-0"
        secondaryAction={<Button variant="outline" disabled={working} onClick={() => { setReview(null); setConfirmed(false); apply.reset(); }}>Keep editing</Button>}
        primaryAction={<Button className="min-h-11 h-auto whitespace-normal" disabled={locked || rejectedReview || !confirmed} onClick={() => apply.mutate()}>
          {change.preview.requiresReapproval ? "Change supplier and return to draft" : "Apply supplier change"}
        </Button>} />
    </> : <ActionFooter
      secondaryAction={<Button variant="outline" disabled={working} onClick={onClose}>Cancel</Button>}
      primaryAction={<Button className="min-h-11" disabled={locked || !selected || reason.trim().length < 10} onClick={() => preview.mutate()}>
        {preview.isPending ? "Checking prices…" : "Review supplier change"}
      </Button>} />}
  </div>;
}

export function PoSupplierChange({ order, revision, disabled }: Props) {
  const { user, hasPermission } = useAuth();
  const [path, navigate] = useLocation();
  const search = useSearch();
  const params = new URLSearchParams(search);
  const requests = params.getAll("changeSupplier");
  const requested = requests.length === 1 && requests[0] === "1" && !params.has("editPo");
  const [open, setOpen] = useState(requested);
  useEffect(() => { if (requested) setOpen(true); }, [requested]);
  const recovering = revision.saved?.body.kind === "supplier";
  const source = supplierSourceSchema.safeParse(order);
  if (!hasPermission("purchasing", "edit") || !source.success ||
      (order.status !== "draft" && !hasPermission("purchasing", "approve")) ||
      (!recovering && (isImmutableRecommendationPurchaseOrder(order) || order.status === "cancelled"))) return null;
  function close() {
    if (revision.pending) return;
    setOpen(false);
    if (requested) {
      params.delete("changeSupplier");
      navigate(path + (params.size ? "?" + params.toString() : ""), { replace: true });
    }
  }
  return <>
    <Button variant="link" className="min-h-11 px-1" disabled={disabled || (revision.blocked && !recovering)}
      onClick={() => setOpen(true)}>{recovering ? "Check saved supplier change" : "Change supplier"}</Button>
    <Dialog open={open} onOpenChange={value => value ? setOpen(true) : close()}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] max-w-xl overflow-y-auto [&>*]:min-w-0">
        <DialogHeader className="pr-8 text-left">
          <DialogTitle>Change supplier</DialogTitle>
          <DialogDescription>{order.vendor?.name ?? `Supplier #${order.vendorId}`} · Check product mappings and prices before changing this order.</DialogDescription>
        </DialogHeader>
        <SupplierForm key={user?.id} order={order} revision={revision} disabled={disabled} onClose={close} />
      </DialogContent>
    </Dialog>
  </>;
}
