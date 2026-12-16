import { z } from "zod";
import {
  directChargeInvoiceApprovalInputSchema, directChargeInvoiceOptionsSchema, directChargeInvoicePreviewInputSchema,
  directChargeInvoicePreviewSchema, directChargeInvoiceResultSchema, directChargeInvoiceSearchSchema,
  type DirectChargeInvoiceOptions, type DirectChargeInvoicePreview, type DirectChargeInvoiceSearch,
} from "@shared/procurement/direct-charge-invoice";
import type { PoLandedCostRecord } from "@shared/procurement/po-landed-cost";
import { canonicalJson } from "@shared/utils/canonical-json";
import { financialCommandFetchJson, FinancialCommandRequestError } from "@/lib/financial-command";
import { createPersistentFinancialIntentStore } from "@/lib/persistent-financial-intent";

const intentSchema = z.object({
  version: z.literal(1), key: z.string().uuid(), userId: z.string().min(1),
  body: z.object({ request: directChargeInvoiceApprovalInputSchema, preview: directChargeInvoicePreviewSchema }).strict(),
}).strict();

export type DirectChargeIntent = z.infer<typeof intentSchema>;
export type BillOption = DirectChargeInvoiceOptions["invoices"][number];

export function createDirectChargeLinkStore(userId: string, orderId: number,
  storage: () => Pick<Storage, "getItem" | "setItem" | "removeItem">) {
  return createPersistentFinancialIntentStore<DirectChargeIntent["body"], DirectChargeIntent>({
    userId, storage, storageKey: `procurement:direct-charge-link:${userId}:${orderId}`,
    parse(raw) {
      const intent = intentSchema.parse(raw);
      const { request, preview } = intent.body;
      if (request.purchaseOrderId !== orderId || preview.purchaseOrderId !== orderId
        || request.previewVersion !== preview.previewVersion || request.chargeIds.length !== preview.charges.length
        || !preview.charges.every(row => request.chargeIds.includes(row.id))) {
        throw new Error("Saved approval does not match the reviewed charges.");
      }
      return intent;
    },
    messages: {
      read: "Browser recovery is unavailable. Reopen the order.",
      corrupt: "The saved approval could not be verified. Check this order before linking a bill.",
      unresolved: "Recover the previous approval before linking another bill.",
      save: "Recovery could not be saved. No approval was sent.",
      clear: "Reopen the order to verify this saved approval.",
    },
  });
}

export async function listDirectChargeBills(endpoint: string, filters: DirectChargeInvoiceSearch, signal: AbortSignal) {
  const { vendorId, search } = directChargeInvoiceSearchSchema.parse(filters);
  const query = new URLSearchParams();
  if (vendorId) query.set("vendorId", String(vendorId));
  if (search) query.set("search", search);
  const options = directChargeInvoiceOptionsSchema.safeParse(await financialCommandFetchJson(
    query.size ? `${endpoint}?${query}` : endpoint, { credentials: "include", signal },
  ));
  if (!options.success || (vendorId && options.data.invoices.some(option => option.vendorId !== vendorId)))
    throw new Error("The available bills could not be verified. Search again.");
  return options.data;
}

export function matchesReviewedCharges(review: DirectChargeInvoicePreview, charges: PoLandedCostRecord[]) {
  return review.charges.length === charges.length && review.charges.every(row => charges.some(charge =>
    charge.purchaseOrderId === review.purchaseOrderId && charge.id === row.id && charge.vendorInvoiceId === null
    && charge.amountCents === row.amountCents && charge.costType === row.costType && charge.vendorId === row.vendorId
    && charge.invoiceNumber === row.invoiceNumber));
}

export async function previewDirectChargeLink(orderId: number, bill: BillOption, charges: PoLandedCostRecord[]) {
  const input = directChargeInvoicePreviewInputSchema.parse({ purchaseOrderId: orderId, chargeIds: charges.map(row => row.id) });
  const result = directChargeInvoicePreviewSchema.safeParse(await financialCommandFetchJson(
    `/api/vendor-invoices/${bill.invoiceId}/direct-charges/preview`, {
      method: "POST", credentials: "include", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input),
    }));
  const review = result.data;
  if (!review || review.purchaseOrderId !== orderId || review.invoiceId !== bill.invoiceId
    || review.invoiceNumber !== bill.invoiceNumber || review.vendorId !== bill.vendorId || review.vendorName !== bill.vendorName
    || review.amountCents !== bill.amountCents || !matchesReviewedCharges(review, charges))
    throw new Error("The bill or charges changed. Reload this order and review the match again.");
  return review;
}

export async function approveDirectChargeLink(intent: DirectChargeIntent) {
  const { request, preview } = intent.body;
  const result = directChargeInvoiceResultSchema.safeParse(await financialCommandFetchJson(
    `/api/vendor-invoices/${preview.invoiceId}/direct-charges/approve`, {
      method: "POST", credentials: "include", headers: { "Content-Type": "application/json", "Idempotency-Key": intent.key },
      body: JSON.stringify(request),
    }));
  if (!result.success || canonicalJson(result.data.preview) !== canonicalJson(preview))
    throw new FinancialCommandRequestError("Retry the saved link to verify the result.", {
      status: 200, code: "DIRECT_CHARGE_LINK_UNVERIFIED", ambiguous: true, retryable: false,
    });
}
