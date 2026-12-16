import React, { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import { usePurchaseTaxTypes } from "@/features/purchasing/PurchaseTaxTypes";
import { apiRequest } from "@/lib/queryClient";
import { useAuth } from "@/lib/auth";
import { ChargeAllocationReview, useChargePreview } from "./ChargeAllocationReview";
import { defaultChargeMethod, fixedChargeMethods } from "@shared/procurement/charge-allocation-policy";
import { createFinancialCommandIntentStore, financialCommandFetchJson } from "@/lib/financial-command";
import { invalidatePurchaseCosts } from "@/lib/invalidate-purchase-costs";
import {
  poLandedCostsResponseSchema,
  type PoLandedCostsResponse,
} from "@shared/procurement/po-landed-cost";

export interface PoLinkedShipmentOption {
  id: number;
  number: string;
  status: string;
}

const PO_DIRECT_COST_TYPE_OPTIONS = [
  { value: "freight", label: "Freight / Carrier Shipping" },
  { value: "duty", label: "Customs Duty" },
  { value: "tariff", label: "Import Tariff" },
  { value: "brokerage", label: "Customs Brokerage" },
  { value: "insurance", label: "Cargo Insurance" },
  { value: "drayage", label: "Drayage / Port Trucking" },
  { value: "port_handling", label: "Port Handling" },
  { value: "other", label: "Other Landed Charge" },
];

const SHIPMENT_COST_TYPE_OPTIONS = [
  { value: "freight", label: "Freight / Carrier Shipping" },
  { value: "duty", label: "Customs Duty / Tariff" },
  { value: "tax", label: "Import VAT / Sales Tax" },
  { value: "brokerage", label: "Customs Brokerage" },
  { value: "insurance", label: "Cargo Insurance" },
  { value: "drayage", label: "Drayage / Port Trucking" },
  { value: "port_handling", label: "Port Handling" },
  { value: "other", label: "Other Landed Charge" },
];

function parseUsdToCents(raw: string): number {
  const trimmed = raw.trim();
  if (!/^(?:\d+(?:\.\d{0,2})?|\.\d{1,2})$/.test(trimmed)) {
    throw new Error("Enter a valid non-negative USD amount with up to 2 decimal places.");
  }
  const [whole = "0", fraction = ""] = trimmed.split(".");
  const cents = BigInt(whole || "0") * BigInt(100) + BigInt(fraction.padEnd(2, "0"));
  if (cents <= BigInt(0)) {
    throw new Error("Enter a positive USD amount.");
  }
  if (cents > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error("Amount exceeds the supported limit.");
  }
  return Number(cents);
}

export function usePoDirectLandedCosts(poId: number | null, enabled: boolean) {
  return useQuery<PoLandedCostsResponse>({
    queryKey: [`/api/purchase-orders/${poId}/landed-costs`],
    enabled: Boolean(poId) && enabled,
    queryFn: async () => {
      const res = await fetch(`/api/purchase-orders/${poId}/landed-costs`, {
        credentials: "include",
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body?.error || "Failed to load PO landed costs");
      }
      const summary = poLandedCostsResponseSchema.parse(await res.json());
      if (summary.purchaseOrderId !== poId) throw new Error("Freight response belongs to another order.");
      return summary;
    },
  });
}

export function PoSeamlessFreightDutyDialog(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  poId: number;
  poNumber: string;
  activeShipments: PoLinkedShipmentOption[];
}) {
  const { open, onOpenChange, poId, poNumber, activeShipments } = props;
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const hasShipments = activeShipments.length > 0;
  const { hasPermission } = useAuth();
  const canOverride = hasPermission("purchasing", "approve");
  const [intents] = useState(() => createFinancialCommandIntentStore(() => crypto.randomUUID()));

  const [selectedShipmentId, setSelectedShipmentId] = useState<string>(() =>
    activeShipments[0] ? String(activeShipments[0].id) : "",
  );
  const [costType, setCostType] = useState<string>("freight");
  const [taxTypeId, setTaxTypeId] = useState<string>("");
  const [amount, setAmount] = useState<string>("");
  const [allocationMethod, setAllocationMethod] = useState<string>("default");
  const [invoiceNumber, setInvoiceNumber] = useState<string>("");
  const [costDate, setCostDate] = useState<string>("");
  const [description, setDescription] = useState<string>("");

  const needsTaxType = hasShipments && costType === "tax";
  const purchaseTaxTypes = usePurchaseTaxTypes(open && needsTaxType);

  React.useEffect(() => {
    if (open && activeShipments.length > 0) {
      const exists = activeShipments.some((s) => String(s.id) === selectedShipmentId);
      if (!exists) setSelectedShipmentId(String(activeShipments[0].id));
    }
  }, [open, activeShipments, selectedShipmentId]);

  const { data: vendors = [] } = useQuery<Array<{ id: number; name: string }>>({
    queryKey: ["/api/vendors"],
    enabled: open,
  });
  const [vendorId, setVendorId] = useState<string>("none");

  const review = useChargePreview({ poId, selectedShipmentId, hasShipments, costType, amount, vendorId,
    allocationMethod, taxTypeId, invoiceNumber, costDate, description });

  function resetForm() {
    review.clear();
    setCostType("freight");
    setTaxTypeId("");
    setAmount("");
    setAllocationMethod("default");
    setVendorId("none");
    setInvoiceNumber("");
    setCostDate("");
    setDescription("");
  }

  function request() {
    const amountCents = parseUsdToCents(amount);
    const supplier = vendorId === "none" ? null : Number(vendorId);
    const common = { costType, vendorId: supplier, description: description.trim() || null, currency: "USD" };
    const selected = allocationMethod === "default" ? null : allocationMethod;
    if (!hasShipments) {
      return { endpoint: "/api/purchase-orders/" + poId + "/landed-costs",
        body: { ...common, amountCents, allocationMethod: selected ?? defaultChargeMethod(costType, null),
          invoiceNumber: invoiceNumber.trim() || null, costDate: costDate || null } };
    }
    const shipment = activeShipments.find(row => String(row.id) === selectedShipmentId);
    if (!shipment) throw new Error("Select a shipment.");
    if (shipment.status === "closed") throw new Error("Open " + shipment.number + " and reopen costing before adding a late charge.");
    if (needsTaxType && !taxTypeId) throw new Error("Choose a tax type.");
    return { endpoint: "/api/inbound-shipments/" + shipment.id + "/costs",
      body: { ...common, estimatedCents: amountCents, actualCents: amountCents, exchangeRate: "1",
        allocationMethod: selected, invoiceDate: costDate || null,
        ...(invoiceNumber.trim() ? { sourceReference: invoiceNumber.trim() } : {}),
        ...(needsTaxType ? { taxTypeId: Number(taxTypeId) } : {}), reason: "Added from PO " + poNumber } };
  }

  const saveMutation = useMutation({
    mutationFn: async () => {
      if (!review.result) throw new Error("Review how the charge is split first.");
      const { endpoint, body } = request();
      const version = review.result.version;
      const payload = hasShipments ? { ...body, allocationVersion: version } : body;
      const key = intents.acquire({ endpoint, payload, version });
      try {
        await financialCommandFetchJson(endpoint, {
          method: "POST", credentials: "include",
          headers: { "Content-Type": "application/json", "Idempotency-Key": key, "X-Allocation-Version": version },
          body: JSON.stringify(payload),
        });
        intents.complete(key);
        return review.result.pending;
      } catch (error) {
        intents.fail(key, error);
        throw error;
      }
    },
    onSuccess: async pending => {
      await invalidatePurchaseCosts(queryClient);
      await queryClient.invalidateQueries({
        predicate: q => typeof q.queryKey[0] === "string" && (q.queryKey[0].startsWith("/api/purchase-orders")
          || q.queryKey[0].startsWith("/api/inbound-shipments")),
      });
      resetForm();
      onOpenChange(false);
      toast({ title: "Charge saved", description: pending
        ? "Allocation is pending. Receiving can continue." : "Review the cost impact before final approval." });
    },
    onError: (err: Error) => {
      review.clear();
      let cleanMessage = err.message;
      const jsonStart = cleanMessage.indexOf("{");
      if (jsonStart >= 0) {
        try {
          const parsed = JSON.parse(cleanMessage.slice(jsonStart));
          if (typeof parsed?.error === "string" && parsed.error.trim().length > 0) {
            cleanMessage = parsed.error.trim();
          }
        } catch {
          // keep original message
        }
      }
      toast({
        title: "Could not save landed charge",
        description: cleanMessage,
        variant: "destructive",
      });
    },
  });

  const costTypeOptions = hasShipments ? SHIPMENT_COST_TYPE_OPTIONS : PO_DIRECT_COST_TYPE_OPTIONS;

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!saveMutation.isPending) onOpenChange(next); }}>
      <DialogContent className="max-w-lg max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Add Freight, Duty, or Tariff</DialogTitle>
          <DialogDescription>
            {hasShipments ? "Record one bill on the shipment. Review the split before saving."
              : "Record one bill on " + poNumber + ". It stays on this order if you link a shipment later."}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3.5">
          {hasShipments && activeShipments.length > 1 && (
            <div className="space-y-1.5">
              <Label>Target Inbound Shipment</Label>
              <Select value={selectedShipmentId} onValueChange={setSelectedShipmentId}>
                <SelectTrigger className="h-9">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {activeShipments.map((s) => (
                    <SelectItem key={s.id} value={String(s.id)}>
                      {s.number} ({s.status.replace(/_/g, " ")})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label>Charge Type *</Label>
              <Select
                value={costType}
                onValueChange={(val) => {
                  setCostType(val);
                  setAllocationMethod("default");
                }}
              >
                <SelectTrigger className="h-9">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {costTypeOptions.map((opt) => (
                    <SelectItem key={opt.value} value={opt.value}>
                      {opt.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-1.5">
              <Label>Amount (USD) *</Label>
              <Input
                type="number"
                step="0.01"
                min="0.01"
                placeholder="0.00"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                className="h-9 font-mono"
              />
            </div>
          </div>

          {needsTaxType && (
            <div className="space-y-1.5">
              <Label htmlFor="po-seamless-tax-type">Tax Rule *</Label>
              <select
                id="po-seamless-tax-type"
                className="w-full rounded-md border bg-background px-3 py-2 text-sm"
                value={taxTypeId}
                onChange={(e) => setTaxTypeId(e.target.value)}
              >
                <option value="">Choose configured tax type...</option>
                {purchaseTaxTypes.data?.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.code} · {t.name} ({t.treatment})
                  </option>
                ))}
              </select>
              {!purchaseTaxTypes.isLoading && (purchaseTaxTypes.data?.length ?? 0) === 0 && (
                <p className="text-xs text-amber-700">
                  No VAT/sales tax types are configured in Settings → Procurement. Use Customs Duty / Tariff for US import duties.
                </p>
              )}
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label>Split Across Items By</Label>
              <Select value={allocationMethod} disabled={!canOverride || !!fixedChargeMethods[costType]} onValueChange={setAllocationMethod}>
                <SelectTrigger className="h-9">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="default">{fixedChargeMethods[costType] === "by_line_count" ? "Equal split" :
                    costType === "port_handling" ? "By quantity" : hasShipments && !fixedChargeMethods[costType] && costType !== "insurance"
                    ? "Shipment default" : "By product value"}</SelectItem>
                  <SelectItem value="by_value">By Product Value ($)</SelectItem>
                  <SelectItem value="by_quantity">By Quantity (Pieces)</SelectItem>
                  <SelectItem value="by_line_count">By Line Count (Equal)</SelectItem>
                  <SelectItem value="by_volume">By Volume (CBM)</SelectItem>
                  <SelectItem value="by_weight">By Weight (kg)</SelectItem>
                  <SelectItem value="by_chargeable_weight">By Chargeable Weight</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-1.5">
              <Label>Carrier / Broker (Optional)</Label>
              <Select value={vendorId} onValueChange={setVendorId}>
                <SelectTrigger className="h-9">
                  <SelectValue placeholder="None" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="none">None / Unspecified</SelectItem>
                  {vendors.map((v) => (
                    <SelectItem key={v.id} value={String(v.id)}>
                      {v.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label>Bill / Reference # (Optional)</Label>
              <Input
                placeholder="e.g. CBP-7501 or UPS-9921"
                value={invoiceNumber}
                onChange={(e) => setInvoiceNumber(e.target.value)}
                className="h-9"
              />
            </div>

            <div className="space-y-1.5">
              <Label>Bill Date (Optional)</Label>
              <Input
                type="date"
                value={costDate}
                onChange={(e) => setCostDate(e.target.value)}
                className="h-9"
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <Label>Description / Notes</Label>
            <Input
              placeholder="e.g. Ocean LCL drayage + customs entry"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              className="h-9"
            />
          </div>

          {review.result && <ChargeAllocationReview result={review.result} />}
          <div className="flex justify-end gap-2 pt-2">
            <Button
              type="button"
              variant="outline"
              disabled={saveMutation.isPending}
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              disabled={saveMutation.isPending || review.pending || !amount.trim()}
              onClick={() => review.result ? saveMutation.mutate() : review.preview(request)}
            >
              {saveMutation.isPending ? "Saving…" : review.pending ? "Calculating…" : review.result ? "Save charge" : "Review split"}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
