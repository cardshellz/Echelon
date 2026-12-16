import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { chargePreviewSchema, type ChargePreview } from "@shared/procurement/charge-preview";
import { canonicalJson } from "@shared/utils/canonical-json";

export function useChargePreview(context: unknown) {
  const { toast } = useToast();
  const key = canonicalJson(context);
  const [saved, setSaved] = useState<{ key: string; result: ChargePreview } | null>(null);
  const review = useMutation({
    mutationFn: async (getRequest: () => { endpoint: string; body: unknown }) => {
      const { endpoint, body } = getRequest();
      const response = await apiRequest("POST", endpoint + "/preview", body);
      return { key, result: chargePreviewSchema.parse(await response.json()) };
    },
    onSuccess: setSaved,
    onError: (error: Error) => {
      setSaved(null);
      toast({ title: "Could not preview the split", description: error.message, variant: "destructive" });
    },
  });
  return { result: saved?.key === key ? saved.result : null, clear: () => setSaved(null),
    preview: review.mutate, pending: review.isPending };
}

function displayCents(cents: number) {
  const amount = BigInt(cents);
  return "$" + (amount / BigInt(100)).toLocaleString("en-US") + "." + (amount % BigInt(100)).toString().padStart(2, "0");
}

export function ChargeAllocationReview({ result }: { result: ChargePreview }) {
  return <section aria-label="Allocation preview" aria-live="polite" className="space-y-2 rounded-lg border bg-muted/30 p-3 text-sm">
    {result.pending
      ? <p>Allocation pending. Add the missing measurements or product values, or choose another method. Receiving can continue.</p>
      : <>
        <p className="font-medium">Split across {result.lines.length} {result.lines.length === 1 ? "line" : "lines"}</p>
        <ul className="max-h-48 overflow-y-auto divide-y">
          {result.lines.map(line => <li className="flex justify-between gap-3 py-1.5" key={line.lineId}>
            <span>{line.sku || "Line " + line.lineId}</span>
            <span className="tabular-nums">{displayCents(line.cents)}</span>
          </li>)}
        </ul>
      </>}
  </section>;
}
