import { useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "wouter";
import { z } from "zod";
import { formatIntegerCents } from "@shared/utils/format-integer-cents";
import { poLandedCostsResponseSchema, type PoLandedCostsResponse, type PoLandedCostRecord,
  PO_LANDED_COST_ALLOCATION_METHODS, type PoLandedCostAllocationMethod } from "@shared/procurement/po-landed-cost";
import { fixedChargeMethods } from "@shared/procurement/charge-allocation-policy";
import { ChargeAllocationReview, useChargePreview } from "./ChargeAllocationReview";
import { invalidatePurchaseCosts } from "@/lib/invalidate-purchase-costs";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { createFinancialCommandIntentStore, financialCommandFetchJson, financialCommandNeedsRecovery,
  financialCommandRetryDelay, shouldRetryFinancialCommand } from "@/lib/financial-command";
import { useToast } from "@/hooks/use-toast";
import { useAuth } from "@/lib/auth";
import { useProcurementNavigation } from "@/hooks/use-procurement-navigation";
import { DirectChargeBillLink } from "./DirectChargeBillLink";

const savedChargeSchema = poLandedCostsResponseSchema.extend({
  revaluation: z.object({
    lotsUpdated: z.number().int().nonnegative(), cogsRowsUpdated: z.number().int().nonnegative(),
    totalCogsDeltaCents: z.number().int().safe(),
  }).strict(),
});

const methodLabels: Record<PoLandedCostAllocationMethod, string> = {
  by_volume: "Volume", by_weight: "Weight", by_chargeable_weight: "Chargeable weight",
  by_value: "Product value", by_quantity: "Quantity", by_line_count: "Equal split",
};

type Selection = { charge: PoLandedCostRecord; operation: "update" | "remove" };
type Change = { method: "DELETE"; body: { expectedUpdatedAt: string } }
  | { method: "PATCH"; body: { allocationMethod: PoLandedCostAllocationMethod }; version: string };

export function PoDirectCharges({ costs, canManage, linked }: {
  costs: PoLandedCostsResponse; canManage: boolean; linked: boolean;
}) {
  const [selection, setSelection] = useState<Selection | null>(null);
  const [method, setMethod] = useState<PoLandedCostAllocationMethod>("by_value");
  const store = useRef(createFinancialCommandIntentStore(() => crypto.randomUUID()));
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const { user, hasPermission } = useAuth();
  const navigation = useProcurementNavigation();
  const canLink = hasPermission("purchasing", "view") && hasPermission("purchasing", "edit")
    && hasPermission("purchasing", "approve");
  const selected = selection?.charge;
  const removing = selection?.operation === "remove";
  const canRemove = canManage && !linked && !costs.hasActiveInboundShipment;
  const available = !!selected && canManage && (!removing || canRemove) && costs.charges.some(
    row => row.id === selected.id && row.updatedAt === selected.updatedAt && row.vendorInvoiceId === null,
  );
  const endpoint = `/api/purchase-orders/${costs.purchaseOrderId}/landed-costs/${selected?.id}`;
  const body = { allocationMethod: method };
  const review = useChargePreview({ endpoint, body, updatedAt: selected?.updatedAt ?? null });
  const verified = selected && review.result && !review.result.pending
    && review.result.lines.reduce((sum, line) => sum + BigInt(line.cents), BigInt(0)) === BigInt(selected.amountCents);
  const save = useMutation({
    retry: shouldRetryFinancialCommand, retryDelay: financialCommandRetryDelay,
    mutationFn: async (change: Change) => {
      if (!selected || !available) throw new Error("Review the latest charge and permissions.");
      const key = store.current.acquire({ endpoint, change });
      const headers = new Headers({ "Idempotency-Key": key, "Content-Type": "application/json" });
      if (change.method === "PATCH") headers.set("X-Allocation-Version", change.version);
      try {
        const raw = await financialCommandFetchJson<unknown>(endpoint, {
          method: change.method, credentials: "include", headers, body: JSON.stringify(change.body),
        });
        const result = savedChargeSchema.safeParse(raw);
        const updated = result.data?.charges.find(row => row.id === selected.id);
        if (!result.success || result.data.purchaseOrderId !== selected.purchaseOrderId
          || (change.method === "DELETE" ? !!updated : updated?.allocationMethod !== change.body.allocationMethod
            || updated.amountCents !== selected.amountCents || result.data.pendingChargeIds?.includes(selected.id)))
          throw new Error("The change could not be verified. Retry to recover the saved result.");
        store.current.complete(key);
      } catch (error) {
        if (!financialCommandNeedsRecovery(error)) {
          store.current.fail(key, error);
          review.clear();
        }
        throw error;
      }
    },
    onSuccess: async () => {
      setSelection(null);
      await invalidatePurchaseCosts(queryClient);
      toast({ title: removing ? "Direct charge removed" : "Charge allocation updated" });
    },
  });

  function open(charge: PoLandedCostRecord, operation: Selection["operation"]) {
    save.reset();
    review.clear();
    setMethod(fixedChargeMethods[charge.costType] ?? charge.allocationMethod);
    setSelection({ charge, operation });
  }

  function confirm() {
    if (!selected || !available) return;
    if (removing) save.mutate({ method: "DELETE", body: { expectedUpdatedAt: selected.updatedAt } });
    else if (!review.result) review.preview(() => ({ endpoint, body }));
    else if (verified) save.mutate({ method: "PATCH", body, version: review.result.version });
  }

  const busy = save.isPending || review.pending;
  return (
    <section aria-label="Direct PO charges" className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-medium">Direct PO charges</h3>
        {user && canLink && <DirectChargeBillLink key={`${user.id}:${costs.purchaseOrderId}`} costs={costs}
          userId={user.id} available={canManage && !busy} />}
      </div>
      {costs.charges.map(charge => (
        <div key={charge.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2 text-sm">
          <div className="min-w-0 break-words">
            <p>{charge.description || charge.vendorName || charge.costType.replaceAll("_", " ")}
              {charge.invoiceNumber && <span className="text-muted-foreground"> · {charge.invoiceNumber}</span>}</p>
            <p className="text-xs text-muted-foreground">{methodLabels[charge.allocationMethod]}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {costs.pendingChargeIds?.includes(charge.id) && <Badge variant="outline">Needs allocation</Badge>}
            {charge.vendorInvoiceId !== null && <Link className="text-sm text-primary underline"
              href={navigation.childHref(`/ap-invoices/${charge.vendorInvoiceId}`)}>Managed by AP</Link>}
            <span className="font-medium tabular-nums">{formatIntegerCents(charge.amountCents, charge.currency)}</span>
            {canManage && charge.vendorInvoiceId === null && (
              <Button type="button" size="sm" variant="outline" disabled={busy}
                onClick={() => open(charge, "update")}>Review split</Button>
            )}
            {canRemove && charge.vendorInvoiceId === null && (
              <Button type="button" size="sm" variant="outline" disabled={busy}
                onClick={() => open(charge, "remove")}>Remove</Button>
            )}
          </div>
        </div>
      ))}
      {selected && <Dialog open onOpenChange={open => { if (!open && !busy) setSelection(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{removing ? "Remove direct charge?" : "Review charge allocation"}</DialogTitle>
            <DialogDescription>
              {removing ? "Remove" : "Allocate"} {formatIntegerCents(selected.amountCents, selected.currency)} for {selected.invoiceNumber || selected.description
                || selected.costType.replaceAll("_", " ")}. This can change inventory value and the cost of goods already sold.
            </DialogDescription>
          </DialogHeader>
          {!removing && <>
            <Select value={method} disabled={busy || !available || !!fixedChargeMethods[selected.costType]}
              onValueChange={value => {
                setMethod(z.enum(PO_LANDED_COST_ALLOCATION_METHODS).parse(value));
                review.clear();
                save.reset();
              }}>
              <SelectTrigger aria-label="Split by"><SelectValue /></SelectTrigger>
              <SelectContent>
                {PO_LANDED_COST_ALLOCATION_METHODS.map(item =>
                  <SelectItem value={item} key={item}>{methodLabels[item]}</SelectItem>)}
              </SelectContent>
            </Select>
            {review.result && <ChargeAllocationReview result={review.result} />}
            {review.result && !review.result.pending && !verified &&
              <p role="alert" className="text-sm text-destructive">The amount changed. Reload the order and review it again.</p>}
          </>}
          {!available && <p role="alert" className="text-sm text-destructive">Reload the charge and check your permissions.</p>}
          {save.isError && <p role="alert" className="text-sm text-destructive">
            {save.error instanceof Error ? save.error.message : "Unable to verify this change. Retry to check the result."}
          </p>}
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="outline" disabled={busy} onClick={() => setSelection(null)}>Cancel</Button>
            <Button variant={removing ? "destructive" : "default"} onClick={confirm}
              disabled={busy || !available || (!removing && !!review.result && !verified)}>
              {save.isPending ? "Saving…" : removing ? "Remove charge" : review.pending ? "Calculating…"
                : review.result ? "Save allocation" : "Preview allocation"}
            </Button>
          </div>
        </DialogContent>
      </Dialog>}
    </section>
  );
}
