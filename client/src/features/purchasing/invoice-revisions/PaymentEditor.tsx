import { PAYMENT_CORRECTION_METHODS, type RevisionPayment } from "@shared/procurement/payment-correction";
import type { InvoiceRevisionContext } from "@shared/procurement/invoice-revision";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/select";
import { StatusPill } from "@/components/ui/workspace";
import { formatPaymentAmount as money } from "@/lib/ap-payment-command";
import { captureDraft, paymentMethodLabel, type CaptureDraft, type CashDraft } from "./draft";

export function SavedPayment({ row }: { row: RevisionPayment }) {
  return <div className="space-y-1">
    <p className="font-medium">{row.paymentNumber} · {money(row.totalAmountCents)}</p>
    <p className="text-sm">{row.paymentDate ?? "Date unknown"} · {paymentMethodLabel(row.paymentMethod)} · {row.referenceNumber ?? "No reference"}</p>
    {row.paymentDateSource === "legacy_timestamp" && <p className="text-xs text-muted-foreground">
      Date from the original timestamp. Verify the bank date.
    </p>}
    {row.appliedAmountCents !== row.totalAmountCents && <p>Applied here {money(row.appliedAmountCents)}</p>}
  </div>;
}

function CaptureFields({ value, onChange }: { value: CaptureDraft; onChange: (draft: CaptureDraft) => void }) {
  return <div className="grid gap-3 sm:grid-cols-2">
    <Label className="grid grid-cols-1 gap-2">Payment date
      <Input type="date" value={value.paymentDate} onChange={event => onChange({ ...value, paymentDate: event.target.value })} />
    </Label>
    <Label className="grid grid-cols-1 gap-2">Method
      <NativeSelect value={value.paymentMethod} placeholder="Choose method"
        options={PAYMENT_CORRECTION_METHODS.map(method => ({ value: method, label: paymentMethodLabel(method) }))}
        onValueChange={method => onChange({ ...value, paymentMethod: method })} />
    </Label>
    <Label className="grid grid-cols-1 gap-2">Amount (USD)
      <Input inputMode="decimal" value={value.amount} placeholder="0.00" onChange={event => onChange({ ...value, amount: event.target.value })} />
    </Label>
    <Label className="grid grid-cols-1 gap-2">Payment reference
      <Input value={value.referenceNumber} required placeholder="Bank or card reference (required)" maxLength={100}
        onChange={event => onChange({ ...value, referenceNumber: event.target.value })} />
    </Label>
  </div>;
}

export function PaymentEditor({ context, cash, onChange }: {
  context: InvoiceRevisionContext;
  cash: CashDraft;
  onChange: (cash: CashDraft) => void;
}) {
  const { replacement, additions } = cash;
  const count = additions.length + (replacement ? 1 : 0);
  return <section aria-label="Review payments" className="space-y-4 text-sm">
    <div>
      <h3 className="font-semibold">Recorded payments · {money(context.paidCents)}</h3>
      <p className="text-muted-foreground">Keep confirmed payments. Correct only the records that differ from the bank statement. No money will be sent.</p>
    </div>
    {!context.canCorrectPayments && context.paymentReason && <p>{context.paymentReason}</p>}
    {context.payments.map(row => {
      const correcting = replacement?.paymentId === row.paymentId;
      return <section aria-label={row.paymentNumber} key={row.paymentId} className="space-y-3 rounded-lg border p-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <SavedPayment row={row} />
          <StatusPill tone={correcting ? "attention" : "neutral"}>{correcting ? "Replace record" : "Keep"}</StatusPill>
        </div>
        {correcting ? <>
          <p className="text-muted-foreground">The original record will be voided and retained in history. Enter its replacement below.</p>
          <CaptureFields value={replacement.capture} onChange={capture => onChange({ ...cash, replacement: { ...replacement, capture } })} />
          <Button variant="outline" size="sm" onClick={() => onChange({ ...cash, replacement: null })}>Keep original payment</Button>
        </> : row.canReplace && context.canCorrectPayments ? (
          <Button variant="outline" size="sm" disabled={!!replacement || count === 2} aria-label={"Correct " + row.paymentNumber}
            onClick={() => onChange({ ...cash, replacement: { paymentId: row.paymentId, capture: captureDraft(row) } })}>Correct payment</Button>
        ) : row.reason && <p className="text-xs text-muted-foreground">{row.reason}</p>}
      </section>;
    })}
    {additions.map((value, index) => <section key={index} aria-label={"Missing payment " + (index + 1)} className="space-y-3 rounded-lg border p-3">
      <h4 className="font-medium">Payment already made</h4>
      <CaptureFields value={value} onChange={next => onChange({ ...cash, additions: additions.map((item, i) => i === index ? next : item) })} />
      <Button size="sm" variant="ghost" onClick={() => onChange({ ...cash, additions: additions.filter((_, i) => i !== index) })}>Remove from revision</Button>
    </section>)}
    {count < 2 && context.canCorrectPayments && <Button variant="outline"
      onClick={() => onChange({ ...cash, additions: [...additions, captureDraft()] })}>Add missing payment</Button>}
  </section>;
}
