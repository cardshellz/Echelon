import { useState, type FormEvent } from "react";
import {
  quarantineDispositionRequestSchema, type CustodyDepartureKind,
  type ReceivingQuarantineObservation,
} from "@shared/procurement/receiving-quarantine";
import { formatCentsExact } from "@shared/money-read";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import type { QuarantineFormCommand } from "./ReceivingQuarantineForms";

const outcomes = {
  return_replacement: { label: "Return for replacement", effect: "Keep the quantity due on this order." },
  return_credit: { label: "Return for credit", effect: "Close these pieces on the order. Review supplier credit separately." },
  scrap_credit: { label: "Scrap for credit", effect: "Close these pieces as destroyed. Review supplier credit separately." },
  scrap_loss: { label: "Scrap without credit", effect: "Close these pieces and record a loss at the purchase unit cost." },
  unexpected_return: { label: "Record physical return", effect: "Return these goods without changing a purchase order." },
} as const satisfies Record<CustodyDepartureKind, { label: string; effect: string }>;
const purchaseChoices: readonly CustodyDepartureKind[] = ["return_replacement", "return_credit", "scrap_credit", "scrap_loss"];

export function hasDispositionChoices(observation: ReceivingQuarantineObservation) {
  return observation.purchaseOrderLineId !== null && observation.condition !== "unexpected";
}

type Event = ReceivingQuarantineObservation["dispositions"][number];
export function departureSummary(event: Event): string {
  const settlement = event.settlement;
  const label = Object.hasOwn(outcomes, event.kind)
    ? outcomes[event.kind as CustodyDepartureKind].label : event.kind.replaceAll("_", " ");
  if (!settlement) return label;
  const loss = settlement.lossCents === null ? "" : ` · Loss USD ${formatCentsExact(settlement.lossCents)}`;
  return `${label} · ${settlement.closedPieces} pieces closed on PO #${settlement.purchaseOrderId}${loss}`;
}

interface Props {
  observation: ReceivingQuarantineObservation;
  disabled: boolean;
  onSubmit(command: QuarantineFormCommand): void;
  onCancel(): void;
}

export function QuarantineDepartureForm({ observation, disabled, onSubmit, onCancel }: Props) {
  const purchase = hasDispositionChoices(observation);
  const [kind, setKind] = useState<CustodyDepartureKind | null>(purchase ? null : "unexpected_return");
  const [quantity, setQuantity] = useState("");
  const [reason, setReason] = useState("");
  const [reference, setReference] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const title = purchase ? "Return or scrap" : outcomes.unexpected_return.label;
  const qty = /^[0-9]+$/.test(quantity) ? Number(quantity) : 0;
  const validQty = qty > 0 && qty <= observation.unallocatedQty;
  const scrap = kind === "scrap_credit" || kind === "scrap_loss";
  const prefix = `departure-${observation.id}`;
  const resetReview = () => { setConfirmed(false); setError(null); };

  function submit(event: FormEvent) {
    event.preventDefault();
    const request = quarantineDispositionRequestSchema.safeParse({
      kind, expectedVersion: observation.version, observationQty: qty, outcomeReviewed: confirmed,
      reason, evidenceReference: reference,
    });
    if (!validQty || !request.success) {
      setError("Choose an outcome, enter the quantity, reason and evidence, then confirm the physical action.");
      return;
    }
    onSubmit({ observationId: observation.id, path: `/api/receiving/quarantine/${observation.id}/disposition`, body: request.data });
  }

  return <form onSubmit={submit} aria-label={title}>
    <fieldset className="min-w-0 space-y-3" disabled={disabled}>
      <legend className="font-medium">{title} · {observation.description}</legend>
      <p>Choose one outcome for all or part of the {observation.unallocatedQty} available {observation.unitLabel}. You can resolve the rest separately.</p>
      {purchase && <div className="flex flex-wrap gap-2">
        {purchaseChoices.map(choice => <Button key={choice} type="button" size="sm"
          variant={kind === choice ? "default" : "outline"} aria-pressed={kind === choice}
          onClick={() => { setKind(choice); resetReview(); }}>{outcomes[choice].label}</Button>)}
      </div>}
      {kind && <p role="status">{outcomes[kind].effect} This action creates no bill, payment or supplier credit.</p>}
      <Label htmlFor={prefix + "-qty"}>Observed quantity to {scrap ? "scrap" : "return"} ({observation.unitLabel})</Label>
      <Input id={prefix + "-qty"} inputMode="numeric" value={quantity}
        onChange={event => { setQuantity(event.target.value); resetReview(); }} />
      {validQty && <p>{observation.unallocatedQty - qty} {observation.unitLabel} will remain unresolved.</p>}
      <Label htmlFor={prefix + "-proof"}>{scrap ? "Disposal evidence reference" : "Physical return evidence reference"}</Label>
      <Input id={prefix + "-proof"} value={reference} maxLength={200} onChange={event => { setReference(event.target.value); resetReview(); }} />
      <Label htmlFor={prefix + "-reason"}>Resolution reason</Label>
      <Textarea id={prefix + "-reason"} value={reason} maxLength={2000} onChange={event => { setReason(event.target.value); resetReview(); }} />
      {kind && validQty && <div className="flex items-center gap-2">
        <Checkbox id={prefix + "-review"} checked={confirmed} onCheckedChange={value => setConfirmed(value === true)} />
        <Label htmlFor={prefix + "-review"}>I confirm {qty} {observation.unitLabel} {scrap ? "were destroyed" : "left custody"} for this outcome.</Label>
      </div>}
      {error && <p role="alert">{error}</p>}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={!confirmed}>{purchase ? "Confirm outcome" : title}</Button>
        <Button type="button" variant="outline" onClick={onCancel}>Cancel</Button>
      </div>
    </fieldset>
  </form>;
}
