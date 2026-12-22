import type { ReactNode } from "react";
import { TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { WorkspacePanel } from "@/components/ui/workspace";
import { INCOTERMS_CHARGES, paymentTerms } from "@shared/procurement/po-draft-details";
import type { DraftOptions } from "./draft-options";

export function PoEditorSections({ includeLines = true, disabled = false }: {
  includeLines?: boolean; disabled?: boolean;
}) {
  return <TabsList aria-label="Edit purchase order sections" className="grid h-auto w-full grid-cols-2 gap-1 sm:flex sm:w-fit sm:flex-wrap">
    {includeLines && <TabsTrigger disabled={disabled} className="whitespace-normal px-2 text-xs sm:text-sm" value="items">Line items</TabsTrigger>}
    <TabsTrigger disabled={disabled} className="whitespace-normal px-2 text-xs sm:text-sm" value="details">Order details</TabsTrigger>
    <TabsTrigger disabled={disabled} className="whitespace-normal px-2 text-xs sm:text-sm" value="charges">Charges &amp; discounts</TabsTrigger>
    <TabsTrigger disabled={disabled} className="whitespace-normal px-2 text-xs sm:text-sm" value="notes">Notes &amp; references</TabsTrigger>
  </TabsList>;
}

type Props = { values: DraftOptions; onChange(values: DraftOptions): void; disabled: boolean };
const terms = { net: "Net", cod: "Cash on delivery", prepaid: "Prepaid", cia: "Cash in advance", credit_card: "Credit card" };

export function DraftDeliveryTerms({ values, onChange, disabled }: Props) {
  return <div className="grid gap-3 sm:grid-cols-2">
    <div className="space-y-1">
      <Label htmlFor="po-payment-terms">Payment terms</Label>
      <Select disabled={disabled} value={values.paymentTermsType || "unset"} onValueChange={value => {
        const type = value === "unset" ? "" : value;
        onChange({ ...values, paymentTermsType: type, paymentTermsDays: type === "net" ? values.paymentTermsDays : "" });
      }}>
        <SelectTrigger id="po-payment-terms"><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value="unset">Not set</SelectItem>
          {values.paymentTermsType && !Object.hasOwn(terms, values.paymentTermsType) &&
            <SelectItem disabled value={values.paymentTermsType}>{values.paymentTermsType}</SelectItem>}
          {paymentTerms.map(value => <SelectItem key={value} value={value}>{terms[value]}</SelectItem>)}
        </SelectContent>
      </Select>
    </div>
    <div className="space-y-1">
      <Label htmlFor="po-payment-days">Payment terms (days)</Label>
      <Input disabled={disabled || values.paymentTermsType !== "net"} id="po-payment-days" inputMode="numeric"
        value={values.paymentTermsDays} maxLength={4} placeholder="Not set"
        onChange={e => onChange({ ...values, paymentTermsDays: e.target.value })} />
    </div>
    <div className="space-y-1 sm:col-span-2">
      <Label htmlFor="po-delivery-address">Delivery destination</Label>
      <Textarea disabled={disabled} id="po-delivery-address" value={values.shipToAddress} rows={2}
        maxLength={10000} placeholder="Ship-to address override"
        onChange={e => onChange({ ...values, shipToAddress: e.target.value })} />
    </div>
  </div>;
}
export function DraftOrderCharges({ values, onChange, disabled, incoterms, summary, extra }: Props & {
  incoterms: string; summary: ReactNode; extra: ReactNode;
}) {
  const applicable = INCOTERMS_CHARGES[incoterms];
  return <div className="grid min-w-0 gap-3 md:grid-cols-2">
    <WorkspacePanel title="Supplier charges" description="Record carrier charges with the inbound shipment.">
      <div className="grid gap-3">
        {([["discountCents", "Discount", true], ["shippingCostCents", "Supplier freight", applicable?.shipping],
          ["taxCents", "Supplier tax / duties", applicable?.tax]] as const).map(([key, label, allowed]) =>
          <div key={key} className="space-y-1">
            <Label htmlFor={"po-" + key}>{label} (USD)</Label>
            <Input id={"po-" + key} inputMode="decimal" maxLength={20} disabled={disabled}
              value={values[key]} onChange={e => onChange({ ...values, [key]: e.target.value })} />
            {allowed === false && <p className="text-xs text-muted-foreground">{incoterms} excludes new {label.toLowerCase()} charges.</p>}
          </div>)}
        {extra}
      </div>
    </WorkspacePanel>
    <WorkspacePanel title="Order total">{summary}</WorkspacePanel>
  </div>;
}
