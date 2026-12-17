import { z } from "zod";
import {
  invoiceRevisionApprovalSchema, invoiceRevisionContextSchema, invoiceRevisionPreviewSchema, invoiceRevisionResultSchema,
  type InvoiceRevisionContext, type InvoiceRevisionInput, type InvoiceRevisionPreview,
} from "@shared/procurement/invoice-revision";
import { canonicalJson } from "@shared/utils/canonical-json";
import { financialCommandFetchJson } from "@/lib/financial-command";
import { createPersistentFinancialIntentStore } from "@/lib/persistent-financial-intent";

const requestSchema = z.object({
  invoiceId: z.number().int().positive(),
  input: invoiceRevisionApprovalSchema,
  preview: invoiceRevisionPreviewSchema,
}).strict().refine(row => row.invoiceId === row.preview.invoiceId && row.input.previewVersion === row.preview.previewVersion);
const intentSchema = z.object({
  version: z.literal(1), userId: z.string().min(1), key: z.string().uuid(), body: requestSchema,
}).strict();

export type RevisionRequest = z.infer<typeof requestSchema>;
export type RevisionIntent = z.infer<typeof intentSchema>;

export function endpoint(invoiceId: number) {
  return "/api/vendor-invoices/" + invoiceId + "/revisions";
}

type RecoveryStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export function revisionRecovery(userId: string, invoiceId: number, storage: () => RecoveryStorage = () => window.sessionStorage) {
  return createPersistentFinancialIntentStore<RevisionRequest, RevisionIntent>({
    userId, storage, storageKey: "echelon:ap-revision:v1:" + encodeURIComponent(userId) + ":" + invoiceId,
    parse: raw => {
      const record = intentSchema.parse(raw);
      if (record.body.invoiceId !== invoiceId) throw new Error("Wrong invoice.");
      return record;
    },
    messages: {
      read: "Restore session storage to verify any unresolved revision.",
      corrupt: "The saved revision could not be verified. Check the original approval before continuing.",
      unresolved: "Recover the previous approval before sending another revision.",
      save: "The revision was not sent. Enable session storage to save the approval for safe recovery.",
      clear: "The revision was confirmed. Retry the saved request to clear its receipt safely.",
    },
  });
}

export async function getRevisionContext(invoiceId: number, signal: AbortSignal) {
  const raw = await financialCommandFetchJson(endpoint(invoiceId), { method: "GET", signal, cache: "no-store" });
  const result = invoiceRevisionContextSchema.safeParse(raw);
  if (!result.success || result.data.invoiceId !== invoiceId || result.data.history.some(row => row.preview.invoiceId !== invoiceId)) {
    throw new Error("The invoice revision history could not be verified. Reload to try again.");
  }
  return result.data;
}

export async function previewRevision(context: InvoiceRevisionContext, input: InvoiceRevisionInput) {
  const raw = await financialCommandFetchJson(endpoint(context.invoiceId) + "/preview", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input),
  });
  const result = invoiceRevisionPreviewSchema.safeParse(raw);
  if (!result.success) throw new Error("The revision review could not be verified. Refresh this invoice.");
  const preview = result.data;
  const before = preview.before;
  if (preview.invoiceId !== context.invoiceId || preview.invoiceNumber !== context.invoiceNumber
      || preview.vendorName !== context.vendorName || before.status !== context.status || before.paidCents !== context.paidCents
      || before.amountCents !== context.amountCents || before.balanceCents !== context.balanceCents) {
    throw new Error("The review differs from the original invoice. Reload before continuing.");
  }
  return preview;
}

export function approvalRequest(input: InvoiceRevisionInput, preview: InvoiceRevisionPreview): RevisionRequest {
  return requestSchema.parse({
    invoiceId: preview.invoiceId, preview, input: { ...input, approvalConfirmed: true, previewVersion: preview.previewVersion },
  });
}

export async function sendRevision(intent: RevisionIntent) {
  const { invoiceId, input, preview } = intent.body;
  const raw = await financialCommandFetchJson(endpoint(invoiceId) + "/approve", {
    method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": intent.key }, body: JSON.stringify(input),
  });
  const result = invoiceRevisionResultSchema.safeParse(raw);
  if (!result.success || canonicalJson(result.data.preview) !== canonicalJson(preview)
      || result.data.recordedPaymentIds.length !== input.paymentPlan.payments.length
      || new Set(result.data.recordedPaymentIds).size !== result.data.recordedPaymentIds.length) {
    throw new Error("The returned receipt did not match your review. Recover the saved approval to verify the outcome.");
  }
  return result.data;
}
