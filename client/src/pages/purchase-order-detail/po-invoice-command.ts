import { z } from "zod";
import { canonicalJson } from "@shared/utils/canonical-json";
import { FinancialCommandRequestError, financialCommandFetchJson } from "@/lib/financial-command";
import { createPersistentFinancialIntentStore } from "@/lib/persistent-financial-intent";

const id = z.number().int().positive().max(2_147_483_647);
const reference = z.string().trim().min(1).max(100);
export const linkedBillList = z.array(z.object({ id, invoiceNumber: reference, status: z.string().min(1) }));
const days = z.number().int().nonnegative().max(2_147_483_647);
const terms = z.string().trim().max(20);
const purchase = z.object({
  id, poNumber: reference, vendorId: id, currency: z.literal("USD").nullish(),
  updatedAt: z.string().datetime({ offset: true }).nullish(),
  totalCents: z.number().int().safe().nonnegative(),
  paymentTermsDays: days.nullish(), paymentTermsType: terms.nullish(),
});
const payload = z.object({
  invoiceNumber: reference, vendorId: id, currency: z.literal("USD"),
  paymentTermsDays: days.optional(), paymentTermsType: terms.optional(),
  invoiceDate: z.string().date().optional(), dueDate: z.string().date().optional(),
  notes: z.string().trim().max(10_000).optional(), internalNotes: z.string().min(1).max(10_000),
  poIds: z.tuple([id]),
}).strict();
const saved = z.object({
  version: z.literal(1), userId: z.string().min(1),
  key: z.string().regex(/^po-invoice-[a-zA-Z0-9-]{8,80}$/), body: payload,
}).strict();
const created = z.object({ id, vendorId: id, invoiceNumber: reference, currency: z.literal("USD") });

export type InvoiceForm = { invoiceNumber: string; invoiceDate: string; dueDate: string; notes: string };
export type PoInvoiceIntent = z.infer<typeof saved>;
export type InvoiceSource = z.infer<typeof purchase>;

export function invoiceSource(value: unknown, poId: number | null): InvoiceSource | null {
  const parsed = purchase.safeParse(value);
  return parsed.success && parsed.data.id === poId ? parsed.data : null;
}

export function invoiceBody(source: InvoiceSource, form: InvoiceForm): PoInvoiceIntent["body"] {
  const parsed = payload.safeParse({
    vendorId: source.vendorId, currency: source.currency ?? "USD",
    paymentTermsDays: source.paymentTermsDays ?? undefined, paymentTermsType: source.paymentTermsType ?? undefined,
    invoiceNumber: form.invoiceNumber, invoiceDate: form.invoiceDate || undefined, dueDate: form.dueDate || undefined,
    notes: form.notes.trim() || undefined, internalNotes: "Auto-created from " + source.poNumber,
    poIds: [source.id],
  });
  if (!parsed.success) throw new Error("Check the invoice number, dates and supplier terms before creating the bill.");
  return parsed.data;
}

export function poInvoiceRecovery(storage: () => Pick<Storage, "getItem" | "setItem" | "removeItem">, actor: string, poId: number) {
  return createPersistentFinancialIntentStore<PoInvoiceIntent["body"], PoInvoiceIntent>({
    storage, userId: actor, storageKey: "echelon:po-invoice:v1:" + encodeURIComponent(actor) + ":" + poId,
    parse(value) {
      const intent = saved.parse(value);
      if (intent.body.poIds[0] !== poId) throw new Error("Saved invoice belongs to another order.");
      return intent;
    },
    messages: {
      read: "Invoice recovery is unavailable. Enable browser session storage before creating a bill.",
      corrupt: "The saved invoice request cannot be verified. Check the linked invoices before continuing.",
      unresolved: "A previous invoice request is unresolved. Review the saved request first.",
      save: "Could not save the request for recovery. No invoice was submitted.",
      clear: "Could not clear the saved request. Review the linked invoices before continuing.",
    },
  });
}

export async function sendPoInvoice(intent: PoInvoiceIntent, store: ReturnType<typeof poInvoiceRecovery>) {
  if (store.userId !== intent.userId || canonicalJson(store.read()) !== canonicalJson(intent)) {
    throw new Error("The saved invoice request changed. Reopen the invoice to review it.");
  }
  const { key, body } = intent;
  try {
    const raw = await financialCommandFetchJson<unknown>("/api/vendor-invoices", {
      method: "POST", credentials: "include",
      headers: { "Content-Type": "application/json", "Idempotency-Key": key },
      body: JSON.stringify(body),
    });
    const result = created.safeParse(raw);
    if (!result.success || result.data.vendorId !== body.vendorId || result.data.invoiceNumber !== body.invoiceNumber) {
      throw new Error("The created bill could not be verified. Check the linked invoices or retry the saved request.");
    }
    store.complete(key);
    return result.data;
  } catch (failure) {
    // A 409 from the request middleware can mean the first attempt is still in flight.
    // Only release a rejected request after a validation failure or AP's duplicate verdict.
    if (failure instanceof FinancialCommandRequestError && !failure.ambiguous &&
        (failure.status === 400 || failure.code === "AP_INVOICE_DUPLICATE")) store.complete(key);
    throw failure;
  }
}
