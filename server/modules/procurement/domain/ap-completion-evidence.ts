import { z } from "zod";
import type { InvoiceSettlement } from "@shared/procurement/ap-invoice-settlement";
import type { PaymentBalance } from "@shared/procurement/ap-payment-contract";
import { poFinancialEvidenceIdSchema as id } from "@shared/procurement/po-financial-evidence";
import { poFinancialWorkflowSchema } from "@shared/procurement/po-financial-workflow";
import type { ShipmentCostBillingOwnership } from "@shared/procurement/shipment-billing-ownership";
import type { InvoiceCreditEvidence } from "./invoice-credit-evidence";
import type { PoFinancialEvidenceInput } from "./po-financial-evidence";

export const apCompletionSchema = z.object({
  purchaseOrderId: id,
  state: z.enum(["complete", "open", "review_required"]),
  version: z.string().regex(/^[0-9a-f]{64}$/),
  issues: z.array(z.object({ code: z.string().min(1), message: z.string().min(1), invoiceId: id.nullable() }).strict()),
  workflow: poFinancialWorkflowSchema,
  invoiceIds: z.array(id),
  paymentIds: z.array(id),
  creditIds: z.array(id),
}).strict().refine(row => row.purchaseOrderId === row.workflow.purchaseOrderId
  && (row.state === "complete") === (row.issues.length === 0));

export type ApCompletion = z.infer<typeof apCompletionSchema>;
export type Report = (state: "open" | "review_required", code: string, message: string, invoiceId?: number | null) => void;

type SupplierDocument = { id: number; vendorId: number; currency: string; status: string };

export const invoiceClaimSchema = z.object({
  invoiceId: id,
  sourceId: id,
  kind: z.enum(["order", "shipment", "direct"]),
  ownerId: id,
}).strict();

export type CompletionInvoice = SupplierDocument & {
  claims: Array<z.infer<typeof invoiceClaimSchema>>;
  invoicedAmountCents: number;
  paidAmountCents: number;
  creditedAmountCents: number;
  balanceCents: number;
  inboundShipmentId: number | null;
  match: InvoiceSettlement;
  priceReview: { id: number; accepted: boolean; lines: InvoiceSettlement["lines"] } | null;
  credits: InvoiceCreditEvidence[];
  lines: Array<{ id: number; freightCostId: number | null; lineTotalCents: number }>;
};

export type CompletionPayment = SupplierDocument & {
  totalAmountCents: number;
  balance: PaymentBalance;
  advanceOrderId: number | null;
  applications: Array<{ id: number; invoiceId: number; appliedAmountCents: number }>;
};

export type CompletionCredit = SupplierDocument & {
  sourceInvoiceId: number;
  totalAmountCents: number;
  source: SupplierDocument | null;
  lines: Array<{
    line: { id: number; invoiceLineId: number; amountCents: number; disposition: unknown; sourceEvidence: unknown };
    source: { vendorInvoiceId: number; purchaseOrderLineId: number | null } | null;
  }>;
  applications: Array<{
    application: { id: number; vendorInvoiceId: number; appliedAmountCents: number };
    reversal: { id: number } | null;
    invoice: SupplierDocument | null;
  }>;
};

export type CompletionCharge = {
  id: number;
  vendorId: number | null;
  currency: string | null;
  amountCents: number | null;
  invoiceId: number | null;
  billing: ShipmentCostBillingOwnership | null;
  shipmentId: number | null;
};

export type ApCompletionEvidence = {
  source: PoFinancialEvidenceInput;
  lines: Array<{ id: number; lineType: string; orderQty: number; receivedQty: number | null; lineTotalCents: number | null;
    cancelledQty: number | null; status: string; closeShortReason: string | null }>;
  charges: CompletionCharge[];
  ambiguousShipment: boolean;
  invoices: CompletionInvoice[];
  payments: CompletionPayment[];
  credits: CompletionCredit[];
  returns: Array<{ id: number; resolution: string; creditState: string | null; creditIds: number[] }>;
  departures: Array<{
    id: number; lineId: number; quantity: number; unitsPerVariant: number; reference: string;
    observationId: number; receivingLineId: number; productId: number; productVariantId: number; orderedProductId: number;
  }>;
};

export const sortedIds = (values: readonly number[]) => [...new Set(values)].sort((left, right) => left - right);
