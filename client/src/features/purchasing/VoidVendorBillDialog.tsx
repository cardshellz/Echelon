import React, { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, CheckCircle2, RefreshCw, XCircle } from "lucide-react";
import { readIntegerCents } from "@shared/money-read";
import { formatPaymentCalendarDate } from "@shared/procurement/ap-payment-contract";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { ApPaymentRecovery } from "./ApPaymentRecovery";
import { InvoiceTransitionReview } from "./InvoiceTransitionReview";
import { invalidateApInvoiceQueries, invalidateApPaymentQueries } from "./ap-work-list-query";
import { useApPaymentCommands } from "./use-ap-payment-commands";
import { formatPaymentAmount, recordPaymentInputSchema } from "@/lib/ap-payment-command";
import { invalidatePurchaseCosts } from "@/lib/invalidate-purchase-costs";

export interface SiblingOpenInvoiceOption {
  id: number;
  invoiceNumber: string;
  balanceCents: number;
}

interface LoadedPaymentDetail {
  id: number;
  paymentNumber: string;
  vendorId: number;
  status: string;
  totalAmountCents: number;
  paymentDate: string;
  paymentCalendarDate: string | null;
  paymentDateSource: "recorded_calendar_date" | "legacy_timestamp";
  paymentMethod: "ach" | "check" | "wire" | "credit_card" | "other";
  referenceNumber: string | null;
  checkNumber: string | null;
  bankAccountLabel: string | null;
  notes: string | null;
  allocations: Array<{
    id: number;
    vendorInvoiceId: number;
    appliedAmountCents: number;
    invoiceNumber: string | null;
  }>;
}

type PaymentDispositionMode = "void_duplicate_payments" | "preserve_real_payments";

function toCalendarDateString(payment: {
  paymentCalendarDate: string | null;
  paymentDate: string;
}): string {
  if (payment.paymentCalendarDate && /^\d{4}-\d{2}-\d{2}$/.test(payment.paymentCalendarDate)) {
    return payment.paymentCalendarDate;
  }
  const isoMatch = /^(\d{4}-\d{2}-\d{2})/.exec(payment.paymentDate);
  if (isoMatch) return isoMatch[1];
  return new Date().toISOString().slice(0, 10);
}

function normalizeMethod(raw: string): "ach" | "check" | "wire" | "credit_card" | "other" {
  if (raw === "ach" || raw === "check" || raw === "wire" || raw === "credit_card" || raw === "other") {
    return raw;
  }
  return "other";
}

export function VoidVendorBillDialog(props: {
  invoiceId: number;
  siblingOpenInvoices?: SiblingOpenInvoiceOption[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const { invoiceId, siblingOpenInvoices = [], onClose, onSaved } = props;
  const queryClient = useQueryClient();
  const paymentCommands = useApPaymentCommands();

  const [reason, setReason] = useState("Duplicate vendor bill");
  const [disposition, setDisposition] = useState<PaymentDispositionMode>("void_duplicate_payments");
  const [targetInvoiceId, setTargetInvoiceId] = useState<string>(() =>
    siblingOpenInvoices[0] ? String(siblingOpenInvoices[0].id) : "unapplied",
  );
  const [unwinding, setUnwinding] = useState(false);
  const [unwindError, setUnwindError] = useState<string | null>(null);
  const [readyForInvoiceVoid, setReadyForInvoiceVoid] = useState(false);

  const invoiceQuery = useQuery<any>({
    queryKey: [`/api/vendor-invoices/${invoiceId}`],
    queryFn: async () => {
      const res = await fetch(`/api/vendor-invoices/${invoiceId}`, { credentials: "include" });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || "Unable to load vendor bill details.");
      }
      return res.json();
    },
    staleTime: 0,
  });

  const activePaymentIds = useMemo(() => {
    const payments: any[] = invoiceQuery.data?.payments ?? [];
    const ids = payments
      .filter((p) => p.paymentStatus !== "voided")
      .map((p) => Number(p.apPaymentId))
      .filter((id) => Number.isInteger(id) && id > 0);
    return [...new Set(ids)];
  }, [invoiceQuery.data?.payments]);

  const paymentDetailsQuery = useQuery<LoadedPaymentDetail[]>({
    queryKey: [`/api/vendor-invoices/${invoiceId}/active-payment-details`, activePaymentIds],
    enabled: invoiceQuery.isSuccess && activePaymentIds.length > 0,
    staleTime: 0,
    queryFn: async () => {
      const loaded = await Promise.all(
        activePaymentIds.map(async (paymentId) => {
          const res = await fetch(`/api/ap-payments/${paymentId}`, { credentials: "include" });
          if (!res.ok) {
            const body = await res.json().catch(() => ({}));
            throw new Error(body.error || `Unable to load payment #${paymentId}.`);
          }
          const raw = await res.json();
          return {
            id: Number(raw.id),
            paymentNumber: String(raw.paymentNumber),
            vendorId: Number(raw.vendorId),
            status: String(raw.status),
            totalAmountCents: readIntegerCents(raw.totalAmountCents, "payment.totalAmountCents", true),
            paymentDate: String(raw.paymentDate),
            paymentCalendarDate: raw.paymentCalendarDate ? String(raw.paymentCalendarDate).slice(0, 10) : null,
            paymentDateSource:
              raw.paymentDateSource === "recorded_calendar_date" ? "recorded_calendar_date" : "legacy_timestamp",
            paymentMethod: normalizeMethod(String(raw.paymentMethod || "other")),
            referenceNumber: raw.referenceNumber ? String(raw.referenceNumber) : null,
            checkNumber: raw.checkNumber ? String(raw.checkNumber) : null,
            bankAccountLabel: raw.bankAccountLabel ? String(raw.bankAccountLabel) : null,
            notes: raw.notes ? String(raw.notes) : null,
            allocations: Array.isArray(raw.allocations)
              ? raw.allocations.map((a: any) => ({
                  id: Number(a.id),
                  vendorInvoiceId: Number(a.vendorInvoiceId),
                  appliedAmountCents: readIntegerCents(a.appliedAmountCents, "alloc.appliedAmountCents", true),
                  invoiceNumber: a.invoiceNumber ? String(a.invoiceNumber) : null,
                }))
              : [],
          } satisfies LoadedPaymentDetail;
        }),
      );
      return loaded.filter((p) => p.status !== "voided");
    },
  });

  const invoice = invoiceQuery.data;
  const paidCents = invoice ? readIntegerCents(invoice.paidAmountCents ?? 0, "invoice.paidAmountCents", true) : 0;
  const creditedCents = invoice ? readIntegerCents(invoice.creditedAmountCents ?? 0, "invoice.creditedAmountCents", true) : 0;
  const hasCreditHistory = Boolean(invoice?.hasSupplierCreditHistory) || creditedCents > 0;

  const sharedPayments = useMemo(() => {
    return (paymentDetailsQuery.data ?? []).filter((p) =>
      p.allocations.some((a) => a.vendorInvoiceId !== invoiceId),
    );
  }, [paymentDetailsQuery.data, invoiceId]);

  const effectiveDisposition: PaymentDispositionMode =
    sharedPayments.length > 0 ? "preserve_real_payments" : disposition;

  // Once the bill has $0 paid (either originally unpaid or after unwinding payments),
  // hand straight off to the canonical audited InvoiceTransitionReview("void") modal.
  if (invoiceQuery.isSuccess && invoice && !hasCreditHistory && (paidCents === 0 || readyForInvoiceVoid)) {
    return (
      <InvoiceTransitionReview
        key={`void-review:${invoiceId}:${readyForInvoiceVoid ? "unwound" : "direct"}`}
        invoiceId={invoiceId}
        action="void"
        initialReason={reason}
        onClose={onClose}
        onSaved={() => {
          void invalidateApInvoiceQueries(queryClient);
          void invalidateApPaymentQueries(queryClient);
          void invalidatePurchaseCosts(queryClient);
          onSaved();
        }}
      />
    );
  }

  async function handleUnwindPaymentsAndProceed() {
    if (!invoice || !paymentDetailsQuery.data) return;
    const trimmedReason = reason.trim();
    if (!trimmedReason) return;

    setUnwinding(true);
    setUnwindError(null);
    try {
      const activeDetails = paymentDetailsQuery.data.filter((p) => p.status !== "voided");
      let remainingTargetBalance =
        targetInvoiceId !== "unapplied"
          ? siblingOpenInvoices.find((b) => String(b.id) === targetInvoiceId)?.balanceCents ?? 0
          : 0;
      const chosenTargetId =
        targetInvoiceId !== "unapplied" ? Number(targetInvoiceId) : null;

      for (const p of activeDetails) {
        await paymentCommands.execute({
          operation: "void_payment",
          paymentId: p.id,
          payload: {
            reason:
              effectiveDisposition === "void_duplicate_payments"
                ? `Voided duplicate payment entry with duplicate bill ${invoice.invoiceNumber}: ${trimmedReason}`
                : `Reallocating payment off voided bill ${invoice.invoiceNumber}: ${trimmedReason}`,
          },
        });

        if (effectiveDisposition === "preserve_real_payments") {
          const preservedSiblingAllocs = p.allocations
            .filter((a) => a.vendorInvoiceId !== invoiceId)
            .map((a) => ({
              vendorInvoiceId: a.vendorInvoiceId,
              appliedAmountCents: a.appliedAmountCents,
            }));
          const preservedCents = preservedSiblingAllocs.reduce(
            (sum, a) => sum + a.appliedAmountCents,
            0,
          );
          const freedCents = Math.max(0, p.totalAmountCents - preservedCents);

          const nextAllocs = [...preservedSiblingAllocs];
          if (chosenTargetId && remainingTargetBalance > 0 && freedCents > 0) {
            const existingIdx = nextAllocs.findIndex((a) => a.vendorInvoiceId === chosenTargetId);
            const addCents = Math.min(freedCents, remainingTargetBalance);
            if (addCents > 0) {
              if (existingIdx >= 0) {
                nextAllocs[existingIdx] = {
                  ...nextAllocs[existingIdx],
                  appliedAmountCents: nextAllocs[existingIdx].appliedAmountCents + addCents,
                };
              } else {
                nextAllocs.push({
                  vendorInvoiceId: chosenTargetId,
                  appliedAmountCents: addCents,
                });
              }
              remainingTargetBalance -= addCents;
            }
          }

          const replacementPayload = recordPaymentInputSchema.parse({
            vendorId: p.vendorId,
            paymentDate: toCalendarDateString(p),
            paymentMethod: p.paymentMethod,
            totalAmountCents: p.totalAmountCents,
            referenceNumber: p.referenceNumber ?? undefined,
            checkNumber: p.checkNumber ?? undefined,
            bankAccountLabel: p.bankAccountLabel ?? undefined,
            notes: p.notes
              ? `${p.notes} (preserved from voided bill ${invoice.invoiceNumber})`
              : `Preserved from voided bill ${invoice.invoiceNumber}`,
            allocations: nextAllocs,
          });
          await paymentCommands.execute({
            operation: "record_payment",
            originInvoiceId: chosenTargetId,
            payload: replacementPayload,
          });
        }
      }

      await queryClient.invalidateQueries({ queryKey: [`/api/vendor-invoices/${invoiceId}`] });
      void invalidateApInvoiceQueries(queryClient);
      void invalidateApPaymentQueries(queryClient);
      await invoiceQuery.refetch();
      setReadyForInvoiceVoid(true);
    } catch (err) {
      setUnwindError(err instanceof Error ? err.message : "Could not unwind applied payments.");
    } finally {
      setUnwinding(false);
    }
  }

  const busy = invoiceQuery.isLoading || paymentDetailsQuery.isLoading || unwinding || paymentCommands.pending;

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !unwinding) onClose(); }}>
      <DialogContent className="max-w-xl max-h-[92dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <XCircle className="h-5 w-5 text-destructive" />
            Void Vendor Bill {invoice?.invoiceNumber ? `#${invoice.invoiceNumber}` : ""}
          </DialogTitle>
          <DialogDescription>
            Vendor bills are voided (never erased) to preserve document numbering and audit history while removing them from PO totals and AP balances.
          </DialogDescription>
        </DialogHeader>

        <ApPaymentRecovery commands={paymentCommands} />

        {invoiceQuery.isLoading || paymentDetailsQuery.isLoading ? (
          <div role="status" className="flex items-center gap-2 py-8 justify-center text-sm text-muted-foreground">
            <RefreshCw className="h-4 w-4 animate-spin" />
            Checking bill payments and settlement records…
          </div>
        ) : invoiceQuery.isError || paymentDetailsQuery.isError ? (
          <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive space-y-2">
            <p>{(invoiceQuery.error ?? paymentDetailsQuery.error)?.message || "Failed to load bill records."}</p>
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                void invoiceQuery.refetch();
                void paymentDetailsQuery.refetch();
              }}
            >
              Retry
            </Button>
          </div>
        ) : hasCreditHistory ? (
          <div role="alert" className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
            This bill has supplier credit history ({formatPaymentAmount(creditedCents)} credited) and cannot be voided directly. Review its linked supplier credit documents first.
          </div>
        ) : (
          <div className="space-y-4 text-sm">
            <div className="rounded-md border border-amber-300 bg-amber-50/70 dark:bg-amber-950/30 p-3 space-y-2">
              <div className="flex items-start gap-2">
                <AlertTriangle className="h-4 w-4 text-amber-700 dark:text-amber-400 shrink-0 mt-0.5" />
                <div>
                  <p className="font-medium text-amber-950 dark:text-amber-200">
                    {formatPaymentAmount(paidCents)} in recorded payment(s) is currently applied to this bill
                  </p>
                  <p className="text-xs text-amber-800 dark:text-amber-300 mt-0.5">
                    Choose how to handle {activePaymentIds.length === 1 ? "this payment" : `these ${activePaymentIds.length} payments`} so we can unwind the bill cleanly in one workflow:
                  </p>
                </div>
              </div>

              <div className="rounded border bg-background divide-y text-xs">
                {(paymentDetailsQuery.data ?? []).map((p) => (
                  <div key={p.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                    <div className="space-y-0.5">
                      <div className="font-mono font-medium">
                        {p.paymentNumber}{" "}
                        <span className="font-sans font-normal text-muted-foreground uppercase">
                          · {p.paymentMethod} · {formatPaymentCalendarDate(p)}
                        </span>
                      </div>
                      {p.referenceNumber && (
                        <div className="font-mono text-muted-foreground">Ref: {p.referenceNumber}</div>
                      )}
                    </div>
                    <div className="font-mono font-semibold">{formatPaymentAmount(p.totalAmountCents)}</div>
                  </div>
                ))}
              </div>
            </div>

            <div className="space-y-2">
              <Label>How should the applied payment(s) be handled?</Label>
              <label
                className={`flex items-start gap-2.5 rounded-md border p-3 cursor-pointer ${
                  effectiveDisposition === "void_duplicate_payments"
                    ? "border-primary bg-primary/5"
                    : "hover:bg-muted/40"
                } ${sharedPayments.length > 0 ? "opacity-50 cursor-not-allowed" : ""}`}
              >
                <input
                  type="radio"
                  name="void-payment-disposition"
                  className="mt-1"
                  checked={effectiveDisposition === "void_duplicate_payments"}
                  disabled={sharedPayments.length > 0 || busy}
                  onChange={() => setDisposition("void_duplicate_payments")}
                />
                <div className="space-y-0.5">
                  <div className="font-medium">
                    Duplicate payment entry — void {activePaymentIds.length === 1 ? "this payment" : "these payments"} &amp; void bill
                  </div>
                  <div className="text-xs text-muted-foreground">
                    Use this when the wire/payment was already recorded on the real PO bill and was accidentally entered a second time on this duplicate bill.
                  </div>
                  {sharedPayments.length > 0 && (
                    <div className="text-xs text-amber-700 font-medium mt-1">
                      Unavailable because {sharedPayments.map((s) => s.paymentNumber).join(", ")} is also applied to another bill.
                    </div>
                  )}
                </div>
              </label>

              <label
                className={`flex items-start gap-2.5 rounded-md border p-3 cursor-pointer ${
                  effectiveDisposition === "preserve_real_payments"
                    ? "border-primary bg-primary/5"
                    : "hover:bg-muted/40"
                }`}
              >
                <input
                  type="radio"
                  name="void-payment-disposition"
                  className="mt-1"
                  checked={effectiveDisposition === "preserve_real_payments"}
                  disabled={busy}
                  onChange={() => setDisposition("preserve_real_payments")}
                />
                <div className="space-y-2 w-full">
                  <div>
                    <div className="font-medium">
                      Real payment on wrong/duplicate bill — keep wire active &amp; void this bill
                    </div>
                    <div className="text-xs text-muted-foreground">
                      Voids the misallocated payment link and immediately re-records the real payment so your cash disbursement stays intact.
                    </div>
                  </div>
                  {effectiveDisposition === "preserve_real_payments" && siblingOpenInvoices.length > 0 && (
                    <div className="space-y-1 pt-1">
                      <Label className="text-xs">Where should the preserved payment go?</Label>
                      <select
                        className="w-full border rounded-md h-9 px-2.5 text-xs bg-background"
                        value={targetInvoiceId}
                        disabled={busy}
                        onChange={(e) => setTargetInvoiceId(e.target.value)}
                      >
                        {siblingOpenInvoices.map((sib) => (
                          <option key={sib.id} value={String(sib.id)}>
                            Apply to open PO bill {sib.invoiceNumber} (due {formatPaymentAmount(sib.balanceCents)})
                          </option>
                        ))}
                        <option value="unapplied">Keep as unapplied vendor payment credit</option>
                      </select>
                    </div>
                  )}
                </div>
              </label>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="void-paid-bill-reason">Void Reason *</Label>
              <Textarea
                id="void-paid-bill-reason"
                value={reason}
                maxLength={2000}
                rows={2}
                disabled={busy}
                onChange={(e) => setReason(e.target.value)}
                placeholder="e.g. Duplicate auto-created PO bill"
              />
            </div>

            {unwindError && (
              <p role="alert" className="text-xs text-destructive rounded border border-destructive/40 bg-destructive/5 p-2.5">
                {unwindError}
              </p>
            )}
          </div>
        )}

        <div className="flex justify-end gap-2 border-t pt-3">
          <Button variant="outline" disabled={unwinding} onClick={onClose}>
            Cancel
          </Button>
          {!hasCreditHistory && invoiceQuery.isSuccess && paymentDetailsQuery.isSuccess && (
            <Button
              variant="destructive"
              disabled={busy || paymentCommands.blocked || !reason.trim()}
              onClick={() => void handleUnwindPaymentsAndProceed()}
            >
              {unwinding ? (
                <>
                  <RefreshCw className="h-4 w-4 mr-1.5 animate-spin" />
                  Unwinding payments…
                </>
              ) : (
                <>
                  <CheckCircle2 className="h-4 w-4 mr-1.5" />
                  Unwind Payment(s) &amp; Review Bill Void →
                </>
              )}
            </Button>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
