import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useLocation, useSearch } from "wouter";
import { costFingerprintSchema } from "@shared/procurement/cost-source-contracts";
import { INVOICE_CORRECTION_QUERY_PARAM, INVOICE_COST_QUERY_PARAM } from "@/lib/procurement-navigation";
import { useProcurementNavigation } from "@/hooks/use-procurement-navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";
import { invoiceQuantityContextSchema, invoiceQuantityPreviewSchema, invoiceQuantityApprovalRequestSchema, invoiceQuantityResultSchema,
  type InvoiceQuantityContext, type InvoiceQuantityPreview, type InvoiceQuantityApprovalRequest, type InvoiceQuantityResult, type InvoiceQuantityPreviewRequest } from "@shared/procurement/invoice-quantity-correction";
import { createPortal } from "react-dom";
import { displayMills } from "./invoice-line-costs";
import { editInvoicePricing, initialInvoicePricing, invoicePricingIssue, savedProductConflict, type PricingEdit } from "./invoice-line-pricing-draft";
import { ReviewEditor, type ReviewLine } from "./InvoiceLineCostReview";
import { PurchaseTaxReview } from "./PurchaseTaxReview";
import { invoiceCostComponentsFromForm } from "@/lib/invoice-cost-review-form";
import { invoiceCorrectionMatchesRequest } from "@/lib/invoice-correction-review";
import { InvoiceCorrectionSupplierAmounts } from "./InvoiceCorrectionSupplierAmounts";
import { InvoiceCorrectionCostImpact } from "./InvoiceCorrectionCostImpact";
import { useAuth } from "@/lib/auth";
import { useToast } from "@/hooks/use-toast";
import { invalidatePurchaseCosts } from "@/lib/invalidate-purchase-costs";
import { invoiceLineDraft } from "./invoice-line-editor";
import { exactMoneyAsInput } from "@/lib/exact-money-input";
import { financialCommandFetchJson, FinancialCommandRequestError, financialCommandNeedsRecovery, shouldRetryFinancialCommand, financialCommandRetryDelay } from "@/lib/financial-command";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";

const intentSchema = z.object({ key: z.string().uuid(), body: invoiceQuantityApprovalRequestSchema, preview: invoiceQuantityPreviewSchema }).strict();
type Intent = z.infer<typeof intentSchema>;
const matchNames: Record<InvoiceQuantityPreview["beforeMatch"], string> = {
  matched: "Matched", qty_discrepancy: "Quantity mismatch", price_discrepancy: "Price mismatch", over_billed: "More invoiced than received", pending: "Pending", po_line_missing: "PO line missing",
};
function amount(cents: number, currency: string) {
  const formatted = exactMoneyAsInput(cents, 2).replace(/\B(?=(\d{3})+\.)/g, ",");
  return currency === "USD" ? `$${formatted}` : `${formatted} ${currency}`;
}
export function InvoiceQuantityImpact({ preview, currency, approved = false }: { preview: InvoiceQuantityPreview; currency: string; approved?: boolean }) {
  const afterLineAmount = preview.afterLineAmountCents ?? preview.invoiceLineAmountCents;
  const afterInvoiceAmount = preview.afterInvoiceAmountCents ?? preview.invoiceAmountCents;
  const afterBalance = preview.afterBalanceCents ?? preview.balanceCents;
  const moneyChanged = afterLineAmount !== preview.invoiceLineAmountCents || (preview.afterUnitCostMills ?? preview.recordedUnitCostMills) !== preview.recordedUnitCostMills;
  const perPiece = (value: string) => currency === "USD" ? `$${value}` : `${value} ${currency}`;
  const rows: [string, string, string][] = [
    ["Invoice quantity", preview.beforeQuantity.toLocaleString("en-US"), preview.afterQuantity.toLocaleString("en-US")],
    ["Unit price", `${exactMoneyAsInput(preview.recordedUnitCostMills, 4)} ${currency}`, `${exactMoneyAsInput(preview.afterUnitCostMills ?? preview.recordedUnitCostMills, 4)} ${currency}`],
    ["Invoice line amount", amount(preview.invoiceLineAmountCents, currency), amount(afterLineAmount, currency)],
    ["Line amount per piece", perPiece(preview.beforeAmountPerPiece), perPiece(preview.afterAmountPerPiece)],
    ["Invoice total", amount(preview.invoiceAmountCents, currency), amount(afterInvoiceAmount, currency)],
    ["Cash paid", amount(preview.paidAmountCents, currency), amount(preview.paidAmountCents, currency)],
    ["Balance", amount(preview.balanceCents, currency), amount(afterBalance, currency)],
    ["Match result", matchNames[preview.beforeMatch], matchNames[preview.afterMatch]],
  ];
  if (preview.beforeAllocatedToPoCents != null && preview.afterAllocatedToPoCents != null) {
    rows.push(["Allocated to this PO", amount(preview.beforeAllocatedToPoCents, currency), amount(preview.afterAllocatedToPoCents, currency)]);
  }
  return <div className="space-y-2">
    <p className="rounded bg-muted p-2 text-sm">PO ordered: <strong>{preview.orderedQuantity.toLocaleString("en-US")}</strong> pieces · Received: <strong>{preview.receivedQuantity.toLocaleString("en-US")}</strong> pieces</p>
    <table className="w-full table-fixed text-sm" aria-label="Invoice changes">
      <thead><tr className="border-b"><th className="w-[40%] py-2 text-left">What changes</th><th className="w-[30%] pl-2 text-right">Current</th><th className="w-[30%] pl-2 text-right">After correction</th></tr></thead>
      <tbody>{rows.filter(([name, before, after]) => before !== after || name === "Match result").map(([name, before, after]) => <tr key={name} className="border-b"><th scope="row" className="py-2 pr-2 text-left font-normal break-words">{name}</th><td className="pl-2 text-right break-words">{before}</td><td className={`pl-2 text-right break-words ${before !== after ? `font-semibold ${(name === "Match result" && preview.afterMatch !== "matched") || (name === "Balance" && afterBalance > 0) ? "text-amber-800 dark:text-amber-300" : "text-green-800 dark:text-green-300"}` : ""}`}>{after}</td></tr>)}</tbody>
    </table>
    <div role="group" aria-label="Invoice after changes" className="grid grid-cols-3 gap-2 rounded bg-muted p-2 text-sm">
      <p>Total <strong className="block">{amount(afterInvoiceAmount, currency)}</strong></p>
      <p>Paid <strong className="block">{amount(preview.paidAmountCents, currency)}</strong></p>
      <p>Balance <strong className="block">{amount(afterBalance, currency)}</strong></p>
    </div>
    <p className="text-xs text-muted-foreground">Billed amount per piece after saving: {perPiece(preview.afterAmountPerPiece)}. This is the complete line amount divided by quantity.</p>
    <p className="text-xs text-muted-foreground">{moneyChanged ? "Invoice totals and balance are recalculated. " : ""}Payments, PO quantities and received stock counts stay unchanged.</p>
    {preview.beforeCostComponents && !preview.afterCostComponents && <p className="text-sm text-destructive">This change clears the prior cost breakdown. Inventory costs require a fresh review.</p>}
    {preview.costing && <InvoiceCorrectionCostImpact preview={preview} impact={preview.costing} currency={currency} purchaseOrderId={preview.purchaseOrderId} approved={approved} />}
    {preview.closedPurchaseOrder && <p className="text-sm">The PO stays closed.</p>}
    {preview.otherInvoicedQuantity > 0 && <p className="text-sm">Other invoice lines already cover {preview.otherInvoicedQuantity.toLocaleString("en-US")} pieces.</p>}
    {preview.remainingIssues.length > 0 && <p className="text-sm text-amber-800 dark:text-amber-300">After this change, {preview.remainingIssues.length} invoice line(s) on this PO still need review.</p>}
    {preview.warnings.length > 0 && <details className="rounded border p-2 text-sm"><summary className="cursor-pointer">Cost and inventory details</summary><ul className="mt-2 list-disc space-y-1 pl-5">{preview.warnings.map(warning => <li key={warning}>{warning}</li>)}</ul></details>}
  </div>;
}
interface InvoiceRowActions {
  invoiceLine?: ReviewLine;
  invoiceCurrency?: string;
  invoiceId?: number;
  invoiceStatus?: string;
  removeAction?: React.ReactNode;
  inlineTargetId?: string;
}

function QuantityEditor({ loaded, storageKey, onSaved, setBusy, onReload, onClose, onEditPo, row, invalidate }: {
  row: InvoiceRowActions; invalidate: () => void;
  loaded: InvoiceQuantityContext; storageKey: string; onSaved: () => void; setBusy: (value: boolean) => void; onReload: () => void; onClose: () => void; onEditPo?: () => void;
}) {
  const [context] = useState(loaded); // Freeze the evidence being reviewed until an explicit reload.
  const root = `/api/vendor-invoice-lines/${context.invoiceLineId}/quantity-correction`;
  const recovery = useRef<{ intent: Intent | null; error: string | null } | null>(null);
  if (recovery.current === null) {
    try {
      const raw = sessionStorage.getItem(storageKey);
      const intent = raw === null ? null : intentSchema.parse(JSON.parse(raw));
      if (intent && (intent.preview.invoiceLineId !== context.invoiceLineId || intent.preview.invoiceId !== context.invoiceId
        || !invoiceCorrectionMatchesRequest(intent.preview, intent.body))) throw new Error("Saved confirmation does not match its preview");
      recovery.current = { intent, error: null };
    } catch { recovery.current = { intent: null, error: "A saved confirmation could not be read. Contact an administrator before submitting another correction." }; }
  }
  const [unresolved, setUnresolved] = useState<Intent | null>(recovery.current.intent);
  const active = useRef<Intent | null>(recovery.current.intent);
  const queryClient = useQueryClient();
  const [pricing, setPricing] = useState(() => initialInvoicePricing(context));
  const { quantity, unitPrice, lineAmount, includeCosts, form: costForm } = pricing;
  const [costReviewing, setCostReviewing] = useState(false);
  const [costBusy, setCostBusy] = useState(false);
  const [line] = useState(row.invoiceLine);
  const userId = useAuth().user?.id;
  const [taxOpen, setTaxOpen] = useState(() => {
    if (recovery.current?.intent || recovery.current?.error) return false;
    try { return sessionStorage.getItem(`purchase-tax:${userId}:invoice_line:${context.invoiceLineId}`) !== null; }
    catch { return false; }
  });
  const supportsEconomics = context.current.afterLineAmountCents !== undefined && context.current.afterInvoiceAmountCents !== undefined && context.current.afterBalanceCents !== undefined;
  const confirmationLabel = context.closedPurchaseOrder ? "I approve these invoice changes on the closed PO." : "I reviewed these invoice changes.";
  const [reason, setReason] = useState("");
  const [review, setReview] = useState<InvoiceQuantityPreview | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stale, setStale] = useState(false);
  const [saved, setSaved] = useState<InvoiceQuantityResult | null>(null);
  const preview = useMutation({
    mutationFn: async (request: InvoiceQuantityPreviewRequest) => {
      const result = invoiceQuantityPreviewSchema.parse(await financialCommandFetchJson(`${root}/preview`, { method: "POST", credentials: "include", headers: { "Content-Type": "application/json" }, body: JSON.stringify(request) }));
      if (result.invoiceLineId !== context.invoiceLineId || !invoiceCorrectionMatchesRequest(result, request)) throw new Error("The preview does not match this invoice correction. Reload the invoice.");
      if (!result.previewVersion || !result.costing) throw new Error("The inventory cost preview is unavailable. Reload the invoice before approving this correction.");
      return result;
    },
    onMutate: () => setBusy(true), onSuccess: (result) => { setReview(result); setConfirmed(false); },
    onError: (failure) => { if (failure instanceof FinancialCommandRequestError && failure.code === "INVOICE_QUANTITY_STALE") setStale(true); },
    onSettled: () => setBusy(false),
  });
  const approve = useMutation<InvoiceQuantityResult, Error, Intent>({
    onSettled: () => invalidatePurchaseCosts(queryClient),
    mutationFn: async (intent) => {
      const raw = await financialCommandFetchJson(root, { method: "POST", credentials: "include", headers: { "Content-Type": "application/json", "Idempotency-Key": intent.key }, body: JSON.stringify(intent.body) });
      const result = invoiceQuantityResultSchema.safeParse(raw);
      if (!result.success || result.data.invoiceLineId !== context.invoiceLineId || !invoiceCorrectionMatchesRequest(result.data.preview, intent.body)) throw new FinancialCommandRequestError("The correction may have completed. Retry the saved confirmation to verify it.", { status: 200, code: "INVOICE_QUANTITY_RESPONSE_INVALID", retryable: true, ambiguous: true });
      return result.data;
    },
    retry: shouldRetryFinancialCommand, retryDelay: financialCommandRetryDelay,
    onMutate: () => setBusy(true),
    onSuccess: (result) => {
      setSaved(result); setUnresolved(null); active.current = null; setBusy(false); setStale(false);
      try { sessionStorage.removeItem(storageKey); } catch { setError("Correction saved. The browser could not clear its retry receipt; reopening will safely verify the same confirmation."); }
      onSaved();
    },
    onError: (failure, intent) => {
      const ambiguous = financialCommandNeedsRecovery(failure);
      if (!ambiguous) { try { sessionStorage.removeItem(storageKey); } catch { setError("The browser could not clear the rejected confirmation. Reload before making another correction."); } }
      active.current = ambiguous ? intent : null; setUnresolved(ambiguous ? intent : null); setBusy(false);
      if (failure instanceof FinancialCommandRequestError && [403, 409].includes(failure.status ?? 0)) setStale(true);
    },
  });
  const draft = invoiceLineDraft({ quantity, unitPrice, lineAmount }, context.current);
  const pricingIssue = invoicePricingIssue(context, pricing, draft);
  function editPricing(edit: PricingEdit) {
    setPricing(previous => editInvoicePricing(context, previous, edit));
    setReview(null);
    setConfirmed(false);
    setError(null);
    preview.reset();
    approve.reset();
  }
  const costEvidenceMissing = line && includeCosts && draft.valid && !draft.changed
    && (!costFingerprintSchema.safeParse(line.costReviewVersion).success || line.lineTotalCents !== context.current.invoiceLineAmountCents);
  const blocked = !context.canApprove ? "An Administrator with purchasing approval permission must confirm this correction." : context.blockedReason ?? (!supportsEconomics ? "Current financial evidence is unavailable. Reload the invoice before editing." : null);
  const locked = costBusy || preview.isPending || approve.isPending || unresolved !== null || saved !== null || stale || recovery.current.error !== null;
  const impact = saved?.preview ?? unresolved?.preview ?? review;
  const reviewedChange = !!review && (review.afterQuantity !== review.beforeQuantity
    || (review.afterLineAmountCents ?? review.invoiceLineAmountCents) !== review.invoiceLineAmountCents
    || (review.afterUnitCostMills ?? review.recordedUnitCostMills) !== review.recordedUnitCostMills || review.costComponentsReviewed === true);
  const validReason = reason.trim().length >= 10 && reason.trim().length <= 2000;
  const costBlock = costEvidenceMissing ? "Current cost evidence is unavailable. Reload the invoice to check the amounts."
    : line && includeCosts && context.currency !== "USD" ? "This currency requires separate cost review." : null;
  const canSave = !locked && !blocked && !costBlock && !pricingIssue && reviewedChange && !!review?.previewVersion && !!review?.costing && validReason && confirmed;
  const guidance = blocked ?? costBlock ?? recovery.current.error ?? (stale ? "Reload the invoice and review its latest values."
    : preview.isPending ? "Reviewing your changes…"
    : pricingIssue ? pricingIssue
    : draft.valid && !draft.changed && !includeCosts ? "No changes to save. Edit the quantity, unit price or line amount above."
    : !review ? "Review your changes before saving."
    : !validReason ? "Enter a reason of at least 10 characters."
    : !confirmed ? "Confirm the reviewed changes below to enable Save." : null);
  function updatePreview() {
    if (locked || blocked || costBlock || pricingIssue) return;
    if (!draft.valid) { setError(draft.message); return; }
    if (!draft.changed && !includeCosts) return;
    try {
      const costComponents = includeCosts ? invoiceCostComponentsFromForm(costForm, draft.lineTotalCents) : undefined;
      setError(null);
      preview.mutate({ sourceVersion: context.sourceVersion, quantityPieces: draft.quantityPieces, unitCostMills: draft.unitCostMills,
        lineTotalCents: draft.lineTotalCents, ...(costComponents ? { costComponents } : {}), ...(context.closedPurchaseOrder ? { closedPurchaseOrderConfirmed: true as const } : {}) });
    } catch (failure) { setError(failure instanceof Error ? failure.message : "Check the supplier amounts."); }
  }
  function confirm() {
    if (!review || !canSave || active.current) return;
    try {
      const components = review.costComponentsReviewed ? review.afterCostComponents : null;
      const body = invoiceQuantityApprovalRequestSchema.parse({ sourceVersion: context.sourceVersion, quantityPieces: review.afterQuantity, unitCostMills: review.afterUnitCostMills, lineTotalCents: review.afterLineAmountCents,
        ...(components ? { costComponents: { packagingTreatment: components.packagingTreatment, productMills: components.productMills, packagingMills: components.packagingMills, adjustmentMills: components.adjustmentMills,
          ...(components.adjustments === undefined ? {} : { adjustments: components.adjustments }) } } : {}),
        previewVersion: review.previewVersion, ...(context.closedPurchaseOrder ? { closedPurchaseOrderConfirmed: true } : {}), reason, approvalConfirmed: true });
      const intent: Intent = { key: crypto.randomUUID(), body, preview: review };
      sessionStorage.setItem(storageKey, JSON.stringify(intent)); active.current = intent; setUnresolved(intent); setError(null); approve.mutate(intent);
    } catch { setError("Include a reason of at least 10 characters. Session storage must be available for safe confirmation retries."); }
  }
  const current = context.current;
  const suggestion = context.suggestedQuantity;
  const tax = context.tax;
  const showTax = !!tax && (tax.entries.length > 0 || tax.configuredTypeCount > 0);
  const hasPendingEdit = !draft.valid || draft.changed || includeCosts;
  // A cost-only edit keeps its own approval record and never rematches the bill.
  // A combined correction uses one versioned command, never two successive saves.
  // Temporary imbalances must not lock the inputs needed to finish a split.
  // A cost-only approval is available only once the bill and price are unchanged.
  const canEditCosts = !!line && context.canApprove && context.currency === "USD" && row.invoiceStatus !== "voided";
  const costOnly = canEditCosts && !costBlock && draft.valid && !draft.changed && includeCosts && !impact && !recovery.current.error;
  const showDifference = context.poComparison && draft.valid && current.otherInvoicedQuantity === 0
    && draft.quantityPieces === current.orderedQuantity && context.poComparison.lineTotalCents != null
    && draft.lineTotalCents !== context.poComparison.lineTotalCents;
  const isMismatch = current.beforeMatch !== "matched" && current.beforeMatch !== "pending";
  const savedConflict = !pricing.error && pricing.basis === "source" && savedProductConflict(context);
  const controls = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (row.inlineTargetId && (impact || costReviewing)) controls.current?.scrollIntoView({ block: "nearest" });
  }, [row.inlineTargetId, impact, costReviewing]);
  if (taxOpen) return <PurchaseTaxReview target={{ kind: "invoice_line", id: context.invoiceLineId }}
    embedded={{ proposal: context.poComparison?.suggestedCosts, lineTotalCents: current.invoiceLineAmountCents, onBusy: setBusy, close: onClose }} />;
  return <div className="flex min-h-0 flex-col">
    <div className={impact && row.inlineTargetId ? "ec-invoice-impact min-h-0 space-y-3 overflow-y-auto" : "min-h-0 space-y-3 overflow-y-auto"}>
    {(blocked || recovery.current.error) && <p role="alert" className="text-sm text-destructive">{blocked ?? recovery.current.error}</p>}
    {!impact && !costReviewing && <>
    <fieldset disabled={locked || !!blocked} className="space-y-2">
      <div className="grid gap-3 sm:grid-cols-3">
        <div><Label htmlFor={`invoice-quantity-${context.invoiceLineId}`}>Invoice quantity (pieces)</Label><Input id={`invoice-quantity-${context.invoiceLineId}`} inputMode="numeric" value={quantity} onChange={event => editPricing({ field: "quantity", value: event.target.value })} /></div>
        <div><Label htmlFor={`invoice-unit-price-${context.invoiceLineId}`}>Product unit price ({context.currency})</Label><Input id={`invoice-unit-price-${context.invoiceLineId}`} inputMode="decimal" value={unitPrice} disabled={costForm.packagingTreatment === "combined"} onChange={event => editPricing({ field: "unitPrice", value: event.target.value })} /></div>
        <div><Label htmlFor={`invoice-line-amount-${context.invoiceLineId}`}>Invoice line amount ({context.currency})</Label><Input id={`invoice-line-amount-${context.invoiceLineId}`} inputMode="decimal" value={lineAmount} onChange={event => editPricing({ field: "lineAmount", value: event.target.value })} /></div>
      </div>
      {savedConflict && current.beforeCostComponents && <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
        <p role="alert" className="ec-bill-issue">
          {current.beforeQuantity.toLocaleString("en-US")} × {displayMills(BigInt(current.recordedUnitCostMills), context.currency)} = {displayMills(BigInt(current.beforeQuantity) * BigInt(current.recordedUnitCostMills), context.currency)}.
          {" "}Saved product total {displayMills(BigInt(current.beforeCostComponents.productMills), context.currency)}.
        </p>
        <Button type="button" variant="outline" size="sm" className="min-h-11"
          onClick={() => editPricing({ field: "product", value: costForm.product })}>Use product total</Button>
      </div>}
      {suggestion !== null && suggestion !== current.beforeQuantity && isMismatch && <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" size="sm" className="min-h-11" disabled={quantity === String(suggestion)}
          onClick={() => editPricing({ field: "quantity", value: String(suggestion) })}>
          Use {suggestion.toLocaleString("en-US")} pieces
        </Button>
        <span className="text-xs text-muted-foreground">{context.suggestionReason}</span>
      </div>}
      {suggestion === null && isMismatch && <p className="text-xs text-muted-foreground">{context.suggestionReason}</p>}
    </fieldset>
    {(isMismatch || showDifference) && <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
      <span>Ordered {current.orderedQuantity.toLocaleString("en-US")} · Received {current.receivedQuantity.toLocaleString("en-US")}</span>
      {context.poUnitCostMills != null && <span>PO rate {displayMills(BigInt(context.poUnitCostMills), context.currency)}</span>}
      {context.poLineAmountCents != null && <span>PO total {amount(context.poLineAmountCents, context.currency)}</span>}
      {showDifference && draft.valid && context.poLineAmountCents != null &&
        <strong className="text-foreground">{displayMills((BigInt(draft.lineTotalCents) - BigInt(context.poLineAmountCents)) * BigInt(100), context.currency)} vs PO</strong>}
      {onEditPo && <Button type="button" variant="link" size="sm" className="min-h-11" disabled={locked} onClick={onEditPo}>Edit PO</Button>}
    </div>}
    <fieldset disabled={locked || (!!blocked && !canEditCosts)}>
      <InvoiceCorrectionSupplierAmounts context={context} draft={draft} enabled={includeCosts} form={costForm} priceConflict={savedConflict}
        disabled={locked || (!!blocked && !canEditCosts)}
        onEnable={value => editPricing({ field: "include", value })}
        onProduct={value => editPricing({ field: "product", value })}
        onChange={value => editPricing({ field: "form", value })} />
    </fieldset>
    {showTax && <div className="flex flex-wrap items-center gap-2 text-sm">
      {tax.entries.map(entry => <span key={entry.taxTypeId}>{entry.name} · {displayMills(BigInt(entry.amountMills), context.currency)}</span>)}
      <Button type="button" size="sm" variant="link" className="min-h-11" disabled={locked || hasPendingEdit} onClick={() => setTaxOpen(true)}>
        {tax.entries.length ? "Edit tax" : "Add tax"}
      </Button>
      {hasPendingEdit && <span className="text-xs text-muted-foreground">Finish this edit before changing tax.</span>}
    </div>}
    {!hasPendingEdit && !locked && row.removeAction}
    </>}
    {impact && <InvoiceQuantityImpact preview={impact} currency={context.currency} approved={saved !== null} />}
    {saved && <p role="status" className="rounded border border-green-300 bg-green-50 p-3 font-semibold text-green-900">Invoice correction approved and saved. {matchNames[saved.preview.afterMatch]}. Approval record #{saved.auditEventId}.</p>}
    </div>
    <div ref={controls} className="scroll-mb-5 mt-3 shrink-0 space-y-2 border-t pt-3">
      {costOnly && line ? <ReviewEditor line={line} currency={context.currency} blockedReason={null}
        embedded={{ form: { ...costForm, reason }, pricingIssue, setReason, setReviewing: setCostReviewing }}
        setBusy={busy => { setCostBusy(busy); setBusy(busy); }} onClose={onClose} onSaved={invalidate} onDiscard={onReload} />
      : <>
      {(error || preview.error || approve.error) && <p role="alert" className="text-sm text-destructive">{error ?? approve.error?.message ?? preview.error?.message}</p>}
      {!saved && !unresolved && <>
        {review && <div><Label htmlFor={`invoice-quantity-reason-${context.invoiceLineId}`}>Why are you changing it?</Label><Input id={`invoice-quantity-reason-${context.invoiceLineId}`} value={reason} maxLength={2000} disabled={locked || !!blocked} onChange={(event) => { setReason(event.target.value); setConfirmed(false); }} /></div>}
        {guidance && !blocked && !recovery.current.error && <p id={`invoice-save-guidance-${context.invoiceLineId}`} role="status" className={hasPendingEdit ? "text-sm text-muted-foreground" : "sr-only"}>{guidance}</p>}
        {review && <div className="flex items-start gap-2"><Checkbox id={`invoice-quantity-confirm-${context.invoiceLineId}`} checked={confirmed} disabled={locked || !!blocked || !reviewedChange || !validReason} onCheckedChange={(checked) => setConfirmed(checked === true)} /><Label htmlFor={`invoice-quantity-confirm-${context.invoiceLineId}`}>{confirmationLabel}</Label></div>}
      </>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="outline" aria-label="Close invoice editor" className="min-h-[44px]" disabled={preview.isPending || approve.isPending} onClick={onClose}>Close</Button>
        {!saved && !unresolved && <>
          {review && <Button variant="outline" className="min-h-[44px]" disabled={locked || !!blocked} onClick={() => { setReview(null); setConfirmed(false); setError(null); preview.reset(); }}>Keep editing</Button>}
          {!review && <Button className="min-h-[44px]" disabled={locked || !!blocked || !!costBlock || !!pricingIssue || !draft.valid || (!draft.changed && !includeCosts)} onClick={updatePreview}>{preview.isPending ? "Reviewing…" : "Review changes"}</Button>}
          {review && <Button className="min-h-11" aria-describedby={guidance ? `invoice-save-guidance-${context.invoiceLineId}` : undefined} disabled={!canSave} onClick={confirm}>{approve.isPending ? "Saving correction…" : "Approve & save invoice"}</Button>}
        </>}
        {unresolved && <Button className="min-h-[44px] flex-1" disabled={approve.isPending} onClick={() => approve.mutate(unresolved)}>{approve.isPending ? "Verifying confirmation…" : "Retry saved confirmation"}</Button>}
      </div>
      {stale && !unresolved && <Button className="mt-2 w-full" variant="outline" onClick={onReload}>Reload invoice and review again</Button>}
      </>}
    </div>
  </div>;
}
export function InvoiceQuantityCorrection({ lineId, lineNumber, needsCorrection, onSaved, allowMatched = false, buttonLabel, open: controlledOpen, onOpenChange, hideTrigger = false, ...row }: InvoiceRowActions & {
  lineId: number; lineNumber: number; needsCorrection: boolean; allowMatched?: boolean; onSaved: () => void; buttonLabel?: string;
  open?: boolean; onOpenChange?: (open: boolean) => void; hideTrigger?: boolean;
}) {
  const { user } = useAuth();
  const [path, navigate] = useLocation();
  const search = useSearch();
  const trigger = useRef<HTMLButtonElement>(null);
  const [host, setHost] = useState<HTMLElement | null>(null);
  const params = new URLSearchParams(search);
  // Older links to cost evidence must land in the same editor. Refuse ambiguous targets.
  const corrections = params.getAll(INVOICE_CORRECTION_QUERY_PARAM);
  const costs = params.getAll(INVOICE_COST_QUERY_PARAM);
  const requestedCorrection = corrections.length + costs.length === 1 &&
    (corrections[0] === String(lineId) || (!!row.inlineTargetId && costs[0] === String(lineId)));
  const procurementNavigation = useProcurementNavigation();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [internalOpen, setOpen] = useState(requestedCorrection), [busy, setBusy] = useState(false);
  const open = controlledOpen ?? internalOpen;
  const [editorEpoch, setEditorEpoch] = useState(0);
  useLayoutEffect(() => {
    if (open && row.inlineTargetId) setHost(document.getElementById(row.inlineTargetId));
  }, [open, row.inlineTargetId]);
  useLayoutEffect(() => {
    if (open && host) {
      host.querySelector<HTMLElement>("[role=region]")?.focus({ preventScroll: true });
      host.scrollIntoView({ block: "nearest" });
    }
  }, [host, open]);
  useEffect(() => { if (requestedCorrection) setOpen(true); }, [requestedCorrection]);
  function changeOpen(value: boolean) {
    if (busy) return;
    setOpen(value);
    onOpenChange?.(value);
    if (!value) {
      setEditorEpoch(epoch => epoch + 1);
      trigger.current?.focus({ preventScroll: true });
      if (requestedCorrection) {
        params.delete(INVOICE_CORRECTION_QUERY_PARAM);
        params.delete(INVOICE_COST_QUERY_PARAM);
        navigate(`${path}${params.size ? `?${params.toString()}` : ""}`, { replace: true });
      }
    }
  }
  const storageKey = `invoice-quantity-correction:${user?.id}:${lineId}`;
  const [pendingReceipt, setPendingReceipt] = useState(() => { try { return sessionStorage.getItem(storageKey) !== null; } catch { return false; } });
  const context = useQuery({ queryKey: [`/api/vendor-invoice-lines/${lineId}/quantity-correction`, user?.id, editorEpoch], enabled: open, gcTime: 0, refetchOnWindowFocus: false, retry: false,
    queryFn: async () => {
      const loaded = invoiceQuantityContextSchema.parse(await financialCommandFetchJson(`/api/vendor-invoice-lines/${lineId}/quantity-correction`, { credentials: "include" }));
      if (loaded.invoiceLineId !== lineId || (row.invoiceCurrency && loaded.currency !== row.invoiceCurrency) || (row.invoiceId !== undefined && loaded.invoiceId !== row.invoiceId)
        || loaded.current.invoiceId !== loaded.invoiceId || loaded.current.invoiceLineId !== lineId
        || loaded.current.purchaseOrderId !== loaded.purchaseOrderId || loaded.current.sourceVersion !== loaded.sourceVersion) throw new Error("The loaded correction does not match this invoice line. Reload the invoice.");
      return loaded;
    } });
  useLayoutEffect(() => {
    if (open && context.data && host) host.scrollIntoView({ block: "nearest" });
  }, [open, host, context.data?.invoiceLineId]);
  const editPoHref = context.data ? procurementNavigation.childHref(`/purchase-orders/${context.data.purchaseOrderId}`, { editPo: true }) : null;
  function reload() { changeOpen(false); onSaved(); }
  // A committed correction can clear the mismatch before the browser receives
  // its response. Keep its saved command accessible for verification after reload.
  const available = needsCorrection || allowMatched || pendingReceipt || open;
  const label = pendingReceipt ? "Verify invoice correction" : buttonLabel ?? "Edit invoice line";
  const inline = !!row.inlineTargetId;
  const body = <>
      {context.isLoading && <p>Loading the invoice and PO quantities…</p>}
      {context.error && <p role="alert">{context.error.message}</p>}
      {context.data && <QuantityEditor key={`${lineId}:${editorEpoch}`} loaded={context.data} row={row} invalidate={onSaved} storageKey={storageKey} onSaved={() => {
        setPendingReceipt(false);
        const poRoot = `/api/purchase-orders/${context.data.purchaseOrderId}`;
        // Matching is recomputed across the PO, including its other invoices.
        // Refresh cached exceptions/history as well as the invoice being viewed.
        void queryClient.invalidateQueries({ predicate: ({ queryKey }) => {
          const url = queryKey[0];
          return typeof url === "string" && (url.startsWith("/api/vendor-invoices")
            || url === poRoot || url.startsWith(`${poRoot}/`) || url === "/api/purchase-orders"
            || url.startsWith("/api/purchase-orders?") || url.startsWith("/api/procurement/health")
            || url === `/api/vendor-invoice-lines/${lineId}/quantity-correction`);
        } });
        toast({ title: "Invoice correction saved", description: "Invoice matching and balance were checked. Payments and stock stay unchanged." }); onSaved();
      }} setBusy={setBusy} onReload={reload} onClose={() => changeOpen(false)} onEditPo={editPoHref ? () => navigate(editPoHref) : undefined} />}
      {!context.data && <Button variant="outline" disabled={busy} onClick={() => changeOpen(false)}>Close</Button>}
  </>;
  return <>
    {available && !hideTrigger && <Button ref={trigger} type="button" size="sm" variant={inline ? "link" : "outline"}
      className={inline ? "max-w-full whitespace-normal px-1 min-h-11" : "min-h-11"} aria-expanded={inline ? open : undefined} aria-controls={row.inlineTargetId} disabled={busy}
      onClick={() => changeOpen(!open)} aria-label={open ? `Close line ${lineNumber}` : `${label} for line ${lineNumber}`}>
      {open ? "Close" : inline && !pendingReceipt ? "Edit line" : label}
    </Button>}
    {inline ? open && host && createPortal(
      <section role="region" tabIndex={-1} aria-label={`Edit invoice line ${lineNumber}`} className="space-y-3 bg-muted/40 p-3 text-left text-sm font-normal text-foreground sm:p-4">
        <h3 className="sr-only">Edit invoice line · Line {lineNumber}</h3>
        {body}
      </section>, host) : (
    <Dialog open={open} onOpenChange={changeOpen}><DialogContent className="flex max-h-[90dvh] flex-col overflow-hidden sm:max-w-2xl" onEscapeKeyDown={(event) => { if (busy) event.preventDefault(); }} onInteractOutside={(event) => { if (busy) event.preventDefault(); }}>
      <DialogHeader><DialogTitle>Edit invoice line · Line {context.data?.lineNumber ?? lineNumber}</DialogTitle><DialogDescription>{context.data && <span className="mb-1 block line-clamp-2 font-medium">{context.data.name}</span>}Edit the quantity, unit price and amount. Review changes before saving.</DialogDescription></DialogHeader>
      {body}
    </DialogContent></Dialog>)}
  </>;
}
