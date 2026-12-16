import React, { useEffect, useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";
import { ApPaymentRecovery } from "./ApPaymentRecovery";
import type { ApPaymentCommands } from "./use-ap-payment-commands";
import { parsePaymentAmount } from "@/lib/ap-payment-command";
import { formatIntegerCents } from "@shared/utils/format-integer-cents";
import {
  computeDepositAmountFromPercent,
  computeRemainingPoDepositBalanceCents,
  PO_DEPOSIT_PRESET_PERCENTS,
  poDepositsResponseSchema,
  type PoDepositPaymentMethod,
  type PoDepositsResponse,
} from "@shared/procurement/po-deposit";

const PAYMENT_METHOD_OPTIONS: { value: PoDepositPaymentMethod; label: string }[] = [
  { value: "wire", label: "Wire Transfer" },
  { value: "ach", label: "ACH Transfer" },
  { value: "credit_card", label: "Credit Card" },
  { value: "check", label: "Check" },
  { value: "other", label: "Other" },
];

function todayCalendarDate(): string {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function centsToInputDollars(cents: number): string {
  const amount = BigInt(cents);
  return `${amount / BigInt(100)}.${String(amount % BigInt(100)).padStart(2, "0")}`;
}

export function usePoDeposits(poId: number | null, enabled: boolean) {
  return useQuery<PoDepositsResponse>({
    queryKey: [`/api/purchase-orders/${poId}/deposits`],
    enabled: Boolean(poId) && enabled,
    queryFn: async () => {
      const res = await fetch(`/api/purchase-orders/${poId}/deposits`, {
        credentials: "include",
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body?.error || "Failed to load PO deposits");
      }
      const raw = await res.json();
      const summary = poDepositsResponseSchema.parse(raw);
      if (summary.purchaseOrderId !== poId) throw new Error("Advance history does not match this order.");
      return summary;
    },
  });
}

export function PoDepositDialog(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  poId: number;
  poNumber: string;
  vendorId: number;
  commands: ApPaymentCommands;
  eligible: boolean;
  poTotalCents: number;
  alreadyCommittedCashCents: number;
}) {
  const { open, onOpenChange, poId, poNumber, poTotalCents, alreadyCommittedCashCents } = props;
  const { commands, eligible, vendorId } = props;
  const initializedFor = useRef<number | null>(null);
  const [reviewedVendorId, setReviewedVendorId] = useState(vendorId);
  const supplierChanged = reviewedVendorId !== vendorId;

  const remainingCents = computeRemainingPoDepositBalanceCents(
    poTotalCents,
    alreadyCommittedCashCents,
  );

  const [selectedPercent, setSelectedPercent] = useState<number | null>(100);
  const [amountInput, setAmountInput] = useState("");
  const [paymentDate, setPaymentDate] = useState<string>(() => todayCalendarDate());
  const [paymentMethod, setPaymentMethod] = useState<PoDepositPaymentMethod>("wire");
  const [referenceNumber, setReferenceNumber] = useState<string>("");
  const [notes, setNotes] = useState<string>("");
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) {
      initializedFor.current = null;
      return;
    }
    // A background refetch must never overwrite an operator's edits.
    if (initializedFor.current === poId) return;
    initializedFor.current = poId;
    setReviewedVendorId(vendorId);
    setSelectedPercent(remainingCents > 0 && remainingCents === poTotalCents ? 100 : null);
    setAmountInput(remainingCents > 0 ? centsToInputDollars(remainingCents) : "");
    setPaymentDate(todayCalendarDate());
    setPaymentMethod("wire");
    setReferenceNumber("");
    setNotes("");
    setFormError(null);
  }, [open, poId, poTotalCents, remainingCents, vendorId]);

  function applyPercentPreset(percent: number) {
    setSelectedPercent(percent);
    setAmountInput(centsToInputDollars(computeDepositAmountFromPercent(poTotalCents, percent)));
    setFormError(null);
  }

  function applyRemainingBalancePreset() {
    setSelectedPercent(null);
    setAmountInput(centsToInputDollars(remainingCents));
    setFormError(null);
  }

  const recordDepositMutation = useMutation({
    mutationFn: async () => {
      if (!eligible || commands.blocked) throw new Error("Review current payment history and permissions before recording an advance.");
      if (supplierChanged) throw new Error("The supplier changed. Reopen this advance to review the order.");
      if (!referenceNumber.trim()) throw new Error("Enter the payment or check reference.");
      const amountCents = parsePaymentAmount(amountInput);
      if (amountCents <= 0) throw new Error("Enter a positive advance amount.");
      if (selectedPercent != null && amountCents !== computeDepositAmountFromPercent(poTotalCents, selectedPercent)) {
        throw new Error("The order total changed. Review the amount and choose the percentage again.");
      }
      return commands.execute({
        operation: "record_payment",
        originInvoiceId: null,
        advance: { purchaseOrderId: poId, depositPercent: selectedPercent },
        payload: {
          vendorId: reviewedVendorId,
          totalAmountCents: amountCents,
          paymentDate,
          paymentMethod,
          referenceNumber: referenceNumber.trim(),
          notes: notes.trim() || undefined,
          allocations: [],
        },
      });
    },
    onError: (err: Error) => {
      setFormError(err.message);
    },
  });

  return (
    <Dialog open={open} onOpenChange={next => { if (!recordDepositMutation.isPending) onOpenChange(next); }}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Record advance · {poNumber}</DialogTitle>
          <DialogDescription>
            Record money already paid to this supplier. The advance stays available until you apply it to an approved bill.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          {!commands.pending && <ApPaymentRecovery commands={commands} />}
          {supplierChanged && <p role="alert">The supplier changed. Reopen this advance to review the order.</p>}
          {!eligible && !commands.pending && <p role="alert">Review the order and its payment history before recording an advance.</p>}
          {poTotalCents > 0 && (
            <div className="grid grid-cols-3 gap-2 rounded-md border bg-muted/40 p-2.5 text-xs">
              <div>
                <div className="text-muted-foreground">PO Total</div>
                <div className="font-mono font-semibold mt-0.5">
                  {formatIntegerCents(poTotalCents, "USD")}
                </div>
              </div>
              <div>
                <div className="text-muted-foreground">Already covered</div>
                <div className="font-mono font-semibold mt-0.5">
                  {formatIntegerCents(alreadyCommittedCashCents, "USD")}
                </div>
              </div>
              <div>
                <div className="text-muted-foreground">Remaining PO</div>
                <div className="font-mono font-semibold mt-0.5">
                  {formatIntegerCents(remainingCents, "USD")}
                </div>
              </div>
            </div>
          )}

          {poTotalCents > 0 && (
            <div className="space-y-1.5">
              <Label className="text-xs text-muted-foreground">Percentage of order total</Label>
              <div className="flex flex-wrap gap-1.5">
                {PO_DEPOSIT_PRESET_PERCENTS.map((pct) => {
                  const presetCents = computeDepositAmountFromPercent(poTotalCents, pct);
                  const active = selectedPercent === pct;
                  return (
                    <Button
                      key={pct}
                      type="button"
                      size="sm"
                      variant={active ? "default" : "outline"}
                      className="h-8 text-xs font-mono"
                      onClick={() => applyPercentPreset(pct)}
                    >
                      {pct}% ({formatIntegerCents(presetCents, "USD")})
                    </Button>
                  );
                })}
                {alreadyCommittedCashCents > 0 &&
                  remainingCents > 0 &&
                  remainingCents < poTotalCents && (
                    <Button
                      type="button"
                      size="sm"
                      variant={selectedPercent === null && amountInput === centsToInputDollars(remainingCents) ? "default" : "secondary"}
                      className="h-8 text-xs font-mono"
                      onClick={applyRemainingBalancePreset}
                    >
                      Remaining ({formatIntegerCents(remainingCents, "USD")})
                    </Button>
                  )}
              </div>
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <Label htmlFor="po-deposit-amount">Amount (USD) *</Label>
                {selectedPercent != null && (
                  <Badge variant="outline" className="text-[11px]">
                    {selectedPercent}% of PO
                  </Badge>
                )}
              </div>
              <Input
                id="po-deposit-amount"
                inputMode="decimal"
                placeholder="0.00"
                value={amountInput}
                onChange={(e) => {
                  setAmountInput(e.target.value);
                  setSelectedPercent(null);
                  setFormError(null);
                }}
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="po-deposit-date">Payment Date *</Label>
              <Input
                id="po-deposit-date"
                type="date"
                value={paymentDate}
                onChange={(e) => {
                  setPaymentDate(e.target.value);
                  setFormError(null);
                }}
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="po-deposit-method">Payment Method</Label>
              <Select
                value={paymentMethod}
                onValueChange={(val) => setPaymentMethod(val as PoDepositPaymentMethod)}
              >
                <SelectTrigger id="po-deposit-method">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {PAYMENT_METHOD_OPTIONS.map((opt) => (
                    <SelectItem key={opt.value} value={opt.value}>
                      {opt.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="po-deposit-ref">Payment reference *</Label>
              <Input
                id="po-deposit-ref"
                required
                maxLength={100}
                placeholder="e.g. WIRE-90421"
                value={referenceNumber}
                onChange={(e) => setReferenceNumber(e.target.value)}
              />
              <p className="text-xs text-muted-foreground">Use a distinct reference for each installment.</p>
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="po-deposit-notes">Notes (optional)</Label>
            <Input
              id="po-deposit-notes"
              maxLength={2000}
              placeholder="e.g. Paid via wire transfer"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
            />
          </div>

          {formError && !commands.recovery && formError !== commands.error && (
            <p role="alert" className="text-xs text-destructive font-medium">
              {formError}
            </p>
          )}

          <div className="flex justify-end gap-2 pt-1">
            <Button
              type="button"
              variant="outline"
              disabled={recordDepositMutation.isPending}
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              disabled={recordDepositMutation.isPending || commands.blocked || !eligible || supplierChanged || !amountInput.trim() || !paymentDate || !referenceNumber.trim()}
              onClick={() => recordDepositMutation.mutate()}
            >
              {recordDepositMutation.isPending ? "Recording…" : "Record advance"}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
