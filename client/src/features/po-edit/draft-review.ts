import { z } from "zod";
import { PO_LINE_TYPES } from "@shared/procurement/po-line-type";
import { canUseFullPurchaseOrderEditor } from "./purchase-order-editability";

const id = z.number().int().positive().max(2_147_483_647);
const amount = z.number().int().safe();
const identity = z.object({ id, status: z.string().min(1) }).passthrough();
const line = z.object({
  id, purchaseOrderId: id.optional(), status: z.string().min(1), lineType: z.enum(PO_LINE_TYPES).nullish(),
  vendorSku: z.string().max(100).nullish(), notes: z.string().nullish(), description: z.string().nullish(),
  orderQty: z.number().int().nonnegative().max(2_147_483_647), unitCostMills: amount.nullish(),
  unitCostCents: amount.nullish(), totalProductCostCents: amount.nullish(), packagingCostCents: amount.nullish(),
  discountCents: amount.nullish(), taxCents: amount.nullish(),
}).passthrough();
const draft = identity.extend({
  vendorId: id, vendor: z.object({ id, name: z.string().min(1) }).passthrough(),
  updatedAt: z.string().datetime({ offset: true }), totalCents: amount, currency: z.string().nullish(),
  shippingCostCents: amount.nullish(), taxCents: amount.nullish(), discountCents: amount.nullish(),
  paymentTermsDays: z.number().int().nonnegative().nullish(), paymentTermsType: z.string().nullish(),
  expectedDeliveryDate: z.string().datetime({ offset: true }).or(z.string().date()).nullish(),
  incoterms: z.string().nullish(), vendorNotes: z.string().nullish(), internalNotes: z.string().nullish(),
  shipToAddress: z.string().nullish(), referenceNumber: z.string().nullish(),
  lines: z.array(line),
});

// Validate replacement scope before hydrating the editor. Missing or duplicated
// identities must never cause line cancellation or insertion on a later save.
export function readPurchaseDraft(raw: unknown, requestedId: number) {
  const source = identity.safeParse(raw);
  if (!source.success || source.data.id !== requestedId) throw new Error("The purchase order could not be verified.");
  if (!canUseFullPurchaseOrderEditor(source.data)) return source.data;
  const parsed = draft.safeParse(raw);
  if (!parsed.success || parsed.data.vendorId !== parsed.data.vendor.id ||
      new Set(parsed.data.lines.map(item => item.id)).size !== parsed.data.lines.length ||
      parsed.data.lines.some(item => item.purchaseOrderId !== undefined && item.purchaseOrderId !== requestedId)) {
    throw new Error("The saved supplier, lines or version could not be verified. Reload this purchase order.");
  }
  return parsed.data;
}

export function deliveryDateForSave(value: string, saved: string | null | undefined) {
  // The date input displays a calendar day. An untouched timestamp retains its
  // original precision instead of silently moving delivery to midnight.
  return value && saved?.slice(0, 10) === value ? saved : value || null;
}

const reviewedSource = z.object({ id, updatedAt: z.string().datetime({ offset: true }) });
export function captureDraftVersion(source: unknown, expectedId: number | null) {
  const parsed = reviewedSource.safeParse(source);
  return parsed.success && parsed.data.id === expectedId ? parsed.data : null;
}
export type DraftVersion = NonNullable<ReturnType<typeof captureDraftVersion>>;
export function isCurrentDraftVersion(review: DraftVersion | null, current: DraftVersion | null) {
  return !!review && !!current && review.id === current.id && review.updatedAt === current.updatedAt;
}

export function draftLineMetadata(line: { vendorSku?: string | null; notes?: string | null }) {
  return { vendor_sku: line.vendorSku ?? null, notes: line.notes ?? null };
}
