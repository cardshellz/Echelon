import { useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";
import { formatIntegerCents } from "@shared/utils/format-integer-cents";
import { poLandedCostsResponseSchema, type PoLandedCostsResponse, type PoLandedCostRecord } from "@shared/procurement/po-landed-cost";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { createFinancialCommandIntentStore, financialCommandFetchJson, financialCommandNeedsRecovery,
  financialCommandRetryDelay, shouldRetryFinancialCommand } from "@/lib/financial-command";
import { useToast } from "@/hooks/use-toast";

const removedChargeSchema = poLandedCostsResponseSchema.extend({
  revaluation: z.object({
    lotsUpdated: z.number().int().nonnegative(), cogsRowsUpdated: z.number().int().nonnegative(),
    totalCogsDeltaCents: z.number().int().safe(),
  }).strict(),
});

export function PoDirectCharges({ costs, canRemove }: { costs: PoLandedCostsResponse; canRemove: boolean }) {
  const [selected, setSelected] = useState<PoLandedCostRecord | null>(null);
  const store = useRef(createFinancialCommandIntentStore(() => crypto.randomUUID()));
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const path = `/api/purchase-orders/${costs.purchaseOrderId}`;
  const remove = useMutation({
    retry: shouldRetryFinancialCommand, retryDelay: financialCommandRetryDelay,
    mutationFn: async (charge: PoLandedCostRecord) => {
      if (!canRemove || costs.hasActiveInboundShipment || charge.vendorInvoiceId !== null)
        throw new Error("Review the charge and current permissions before removing it.");
      const endpoint = `${path}/landed-costs/${charge.id}`;
      const body = { expectedUpdatedAt: charge.updatedAt };
      const key = store.current.acquire({ endpoint, body });
      try {
        const raw = await financialCommandFetchJson<unknown>(endpoint, {
          method: "DELETE", credentials: "include",
          headers: { "Idempotency-Key": key, "Content-Type": "application/json" }, body: JSON.stringify(body),
        });
        const result = removedChargeSchema.safeParse(raw);
        if (!result.success || result.data.purchaseOrderId !== charge.purchaseOrderId
          || result.data.charges.some(row => row.id === charge.id))
          throw new Error("The removal could not be verified. Retry to recover the saved result.");
        store.current.complete(key);
      } catch (error) {
        if (!financialCommandNeedsRecovery(error)) store.current.fail(key, error);
        throw error;
      }
    },
    onSuccess: async () => {
      setSelected(null);
      await queryClient.invalidateQueries({
        predicate: query => typeof query.queryKey[0] === "string" && (query.queryKey[0] === path
          || query.queryKey[0].startsWith(path + "/") || query.queryKey[0] === "/api/purchase-orders"),
      });
      toast({ title: "Direct charge removed" });
    },
  });
  return (
    <section aria-label="Direct PO charges" className="space-y-2">
      <h3 className="text-sm font-medium">Direct PO charges</h3>
      {costs.charges.map(charge => (
        <div key={charge.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2 text-sm">
          <div className="min-w-0 break-words">
            <p>{charge.description || charge.vendorName || charge.costType.replaceAll("_", " ")}
              {charge.invoiceNumber && <span className="text-muted-foreground"> · {charge.invoiceNumber}</span>}</p>
            <p className="text-xs text-muted-foreground capitalize">{charge.allocationMethod.replaceAll("_", " ")}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {costs.pendingChargeIds?.includes(charge.id) && <Badge variant="outline">Needs allocation</Badge>}
            {charge.vendorInvoiceId !== null && <Badge variant="outline">Managed by AP</Badge>}
            <span className="font-medium tabular-nums">{formatIntegerCents(charge.amountCents, charge.currency)}</span>
            {canRemove && !costs.hasActiveInboundShipment && charge.vendorInvoiceId === null && (
              <Button type="button" size="sm" variant="outline" disabled={remove.isPending}
                onClick={() => { remove.reset(); setSelected(charge); }}>Remove</Button>
            )}
          </div>
        </div>
      ))}
      {selected && <Dialog open onOpenChange={open => { if (!open && !remove.isPending) setSelected(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Remove direct charge?</DialogTitle>
            <DialogDescription>
              Remove {formatIntegerCents(selected.amountCents, selected.currency)} for {selected.invoiceNumber || selected.description
                || selected.costType.replaceAll("_", " ")}. This can change inventory value and the cost of goods already sold.
            </DialogDescription>
          </DialogHeader>
          {remove.error && <p role="alert" className="text-sm text-destructive">{remove.error.message}</p>}
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="outline" disabled={remove.isPending} onClick={() => setSelected(null)}>Cancel</Button>
            <Button variant="destructive" disabled={remove.isPending || !canRemove || costs.hasActiveInboundShipment}
              onClick={() => remove.mutate(selected)}>{remove.isPending ? "Removing…" : "Remove charge"}</Button>
          </div>
        </DialogContent>
      </Dialog>}
    </section>
  );
}
