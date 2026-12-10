import React, { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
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
import { useToast } from "@/hooks/use-toast";
import { financialCommandFetchJson } from "@/lib/financial-command";
import { invalidatePurchaseCosts } from "@/lib/invalidate-purchase-costs";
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
  const safe = Math.max(0, Math.trunc(cents));
  const whole = Math.floor(safe / 100);
  const rem = String(safe % 100).padStart(2, "0");
  return `${whole}.${rem}`;
}

function parseUsdToCents(raw: string): number {
  const trimmed = raw.trim();
  if (!/^(?:\d+(?:\.\d{0,2})?|\.\d{1,2})$/.test(trimmed)) {
    throw new Error("Enter a valid USD amount with up to 2 decimal places.");
  }
  const [whole = "0", fraction = ""] = trimmed.split(".");
  const cents = BigInt(whole || "0") * BigInt(100) + BigInt(fraction.padEnd(2, "0"));
  if (cents <= BigInt(0)) {
    throw new Error("Enter a positive USD deposit amount.");
  }
  if (cents > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error("Deposit amount exceeds the supported limit.");
  }
  return Number(cents);
}

function makeIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `po-dep-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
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
      if (Array.isArray(raw)) {
        return {
          purchaseOrderId: poId ?? 1,
          currency: "USD",
          poTotalCents: 0,
          totalDepositCents: 0,
          appliedDepositCents: 0,
          unappliedDepositCents: 0,
          deposits: [],
        };
      }
      return poDepositsResponseSchema.parse(raw);
    },
  });
}

export function PoDepositDialog(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  poId: number;
  poNumber: string;
  poTotalCents: number;
  alreadyCommittedCashCents: number;
}) {
  const { open, onOpenChange, poId, poNumber, poTotalCents, alreadyCommittedCashCents } = props;
  const { toast } = useToast();
  const queryClient = useQueryClient();

  const remainingCents = computeRemainingPoDepositBalanceCents(
    poTotalCents,
    alreadyCommittedCashCents,
  );

  const [selectedPercent, setSelectedPercent] = useState<number | null>(100);
  const [amountInput, setAmountInput] = useState<string>(() =>
    poTotalCents > 0 ? centsToInputDollars(poTotalCents) : "",
  );
  const [paymentDate, setPaymentDate] = useState<string>(() => todayCalendarDate());
  const [paymentMethod, setPaymentMethod] = useState<PoDepositPaymentMethod>("wire");
  const [referenceNumber, setReferenceNumber] = useState<string>("");
  const [notes, setNotes] = useState<string>("");
  const [settleAgainstPo, setSettleAgainstPo] = useState<boolean>(true);
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    if (alreadyCommittedCashCents > 0 && remainingCents > 0 && remainingCents < poTotalCents) {
      setSelectedPercent(null);
      setAmountInput(centsToInputDollars(remainingCents));
    } else if (poTotalCents > 0) {
      setSelectedPercent(100);
      setAmountInput(centsToInputDollars(poTotalCents));
    } else {
      setSelectedPercent(null);
      setAmountInput("");
    }
    setPaymentDate(todayCalendarDate());
    setPaymentMethod("wire");
    setReferenceNumber("");
    setNotes("");
    setSettleAgainstPo(true);
    setFormError(null);
  }, [open, poTotalCents, alreadyCommittedCashCents, remainingCents]);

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
      const amountCents = parseUsdToCents(amountInput);
      return financialCommandFetchJson<any>(`/api/purchase-orders/${poId}/deposits`, {
        method: "POST",
        credentials: "include",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": makeIdempotencyKey(),
        },
        body: JSON.stringify({
          amountCents,
          depositPercent: selectedPercent,
          paymentDate,
          paymentMethod,
          referenceNumber: referenceNumber.trim() || null,
          notes: notes.trim() || null,
          settleAgainstPo,
        }),
      });
    },
    onSuccess: async (result) => {
      await invalidatePurchaseCosts(queryClient);
      await queryClient.invalidateQueries({
        predicate: (q) => {
          const key = q.queryKey[0];
          return (
            typeof key === "string" &&
            (key.startsWith(`/api/purchase-orders/${poId}`) ||
              key === "/api/purchase-orders" ||
              key.startsWith("/api/vendor-invoices") ||
              key.startsWith("/api/ap-payments") ||
              key === "/api/ap/summary")
          );
        },
      });
      onOpenChange(false);
      const settledDirectly =
        settleAgainstPo &&
        Number(result?.depositSummary?.unappliedDepositCents ?? -1) === 0;
      toast({
        title: settledDirectly ? "PO payment recorded & settled" : "PO payment recorded",
        description: result?.paymentNumber
          ? settledDirectly
            ? `Recorded ${result.paymentNumber} (${formatIntegerCents(Number(result.totalAmountCents ?? 0), "USD")}) and settled directly against ${poNumber}.`
            : `Recorded ${result.paymentNumber} (${formatIntegerCents(Number(result.totalAmountCents ?? 0), "USD")}) on ${poNumber}.`
          : "Payment recorded on the AP ledger and linked to this PO.",
      });
    },
    onError: (err: Error) => {
      setFormError(err.message);
    },
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Record PO Payment / Wire · {poNumber}</DialogTitle>
          <DialogDescription>
            Record a full PO payment or split deposit in USD. By default, Echelon settles it directly
            against your PO lines so no separate vendor bill step is needed.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          {poTotalCents > 0 && (
            <div className="grid grid-cols-3 gap-2 rounded-md border bg-muted/40 p-2.5 text-xs">
              <div>
                <div className="text-muted-foreground">PO Total</div>
                <div className="font-mono font-semibold mt-0.5">
                  {formatIntegerCents(poTotalCents, "USD")}
                </div>
              </div>
              <div>
                <div className="text-muted-foreground">Committed Cash</div>
                <div className="font-mono font-semibold text-emerald-700 dark:text-emerald-400 mt-0.5">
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
              <Label className="text-xs text-muted-foreground">Quick Split Presets</Label>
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
              <Label htmlFor="po-deposit-ref">Wire / Trace Ref #</Label>
              <Input
                id="po-deposit-ref"
                placeholder="e.g. WIRE-90421"
                value={referenceNumber}
                onChange={(e) => setReferenceNumber(e.target.value)}
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="po-deposit-notes">Notes (optional)</Label>
            <Input
              id="po-deposit-notes"
              placeholder="e.g. Paid via wire transfer"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
            />
          </div>

          <label className="flex items-start gap-2.5 rounded-md border bg-muted/30 p-2.5 text-xs cursor-pointer">
            <input
              type="checkbox"
              className="mt-0.5 h-4 w-4 rounded border-input"
              checked={settleAgainstPo}
              onChange={(e) => setSettleAgainstPo(e.target.checked)}
            />
            <span className="leading-relaxed">
              <strong className="font-medium text-foreground">Settle directly against PO prices</strong>
              <span className="block text-muted-foreground">
                Automatically closes out PO billing from the PO lines—no separate vendor bill or apply step needed. Uncheck only if you expect a different final invoice from the supplier.
              </span>
            </span>
          </label>

          {formError && (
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
              disabled={recordDepositMutation.isPending || !amountInput.trim() || !paymentDate}
              onClick={() => recordDepositMutation.mutate()}
            >
              {recordDepositMutation.isPending
                ? "Recording…"
                : settleAgainstPo
                  ? "Record & Settle Payment"
                  : "Record Unapplied Deposit"}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
