import { z } from "zod";
import { poReopenApply, poReopenPreview, poReopenRequest, poReopenResult, type PoReopenRequest } from "@shared/procurement/po-reopen";
import { deliveryScheduleCommand, deliveryScheduleResult } from "@shared/procurement/po-delivery-schedule";
import {
  poSupplierChangeApplySchema, poSupplierChangePreviewSchema, poSupplierChangeRequestSchema, poSupplierChangeResultSchema,
  type PoSupplierChangeRequest,
} from "@shared/procurement/po-supplier-change";
import { poAmendmentIdSchema as id } from "@shared/procurement/po-quantity-amendment";
import { canonicalJson } from "@shared/utils/canonical-json";
import { financialCommandFetchJson, financialCommandNeedsRecovery, FinancialCommandRequestError } from "@/lib/financial-command";
import { createPersistentFinancialIntentStore } from "@/lib/persistent-financial-intent";

const cents = z.number().int().nonnegative().safe();
const timestamp = z.string().datetime({ offset: true });
export const supplierSourceSchema = z.object({
  id, updatedAt: timestamp, status: z.string().min(1), vendorId: id, totalCents: cents,
  currency: z.string().nullish(),
});
export type SupplierSource = z.infer<typeof supplierSourceSchema>;

export async function listSuppliers(signal: AbortSignal) {
  const result = await financialCommandFetchJson<unknown>("/api/vendors", {
    signal, credentials: "include", cache: "no-store", redirect: "error",
  });
  const suppliers = z.array(z.object({ id, code: z.string().min(1), name: z.string().min(1), active: z.union([z.literal(1), z.literal(0)]) })).safeParse(result);
  if (!suppliers.success || new Set(suppliers.data.map(item => item.id)).size !== suppliers.data.length) {
    throw new Error("The supplier list could not be verified. Reload before making a change.");
  }
  return suppliers.data.filter(item => item.active === 1);
}

function request(path: string, body: unknown, key?: string) {
  return financialCommandFetchJson<unknown>(path, {
    method: "POST", credentials: "include", cache: "no-store", redirect: "error",
    headers: { "Content-Type": "application/json", ...(key ? { "Idempotency-Key": key } : {}) },
    body: JSON.stringify(body),
  });
}

export async function reviewSupplier(source: SupplierSource, change: PoSupplierChangeRequest) {
  const order = supplierSourceSchema.parse(source);
  const terms = poSupplierChangeRequestSchema.parse(change);
  if (terms.vendorId === order.vendorId || terms.expectedUpdatedAt !== order.updatedAt) {
    throw new Error("Check the selected supplier and the current order version.");
  }
  const raw = await request(`/api/purchase-orders/${order.id}/supplier-change/preview`, terms);
  const parsed = poSupplierChangePreviewSchema.safeParse(raw);
  if (!parsed.success || parsed.data.purchaseOrderId !== order.id || parsed.data.expectedUpdatedAt !== order.updatedAt ||
      parsed.data.currentVendorId !== order.vendorId || parsed.data.vendorId !== terms.vendorId ||
      parsed.data.beforeTotalCents !== order.totalCents || (order.currency && parsed.data.currency !== order.currency) ||
      (order.status !== "draft" && !parsed.data.requiresReapproval) ||
      new Set(parsed.data.lines.map(line => line.lineId)).size !== parsed.data.lines.length) {
    throw new Error("The supplier review does not match this order. Reload and review again.");
  }
  return { ...terms, previewVersion: parsed.data.previewVersion, preview: parsed.data };
}

export async function previewReopen(poId: number, change: PoReopenRequest) {
  const requestBody = poReopenRequest.parse(change);
  const response = await request(`/api/purchase-orders/${id.parse(poId)}/reopen/preview`, requestBody);
  const review = poReopenPreview.safeParse(response);
  if (!review.success || review.data.purchaseOrderId !== poId || review.data.expectedUpdatedAt !== requestBody.expectedUpdatedAt) {
    throw new Error("This review does not match the order. Reload before returning it to draft.");
  }
  return review.data;
}

const reviewedSupplier = poSupplierChangeApplySchema.extend({ preview: poSupplierChangePreviewSchema }).strict();
export type ReviewedSupplier = z.infer<typeof reviewedSupplier>;
const supplierChange = reviewedSupplier.extend({ vendorName: z.string().min(1) }).strict().refine(item =>
  item.vendorId === item.preview.vendorId && item.preview.currentVendorId !== item.vendorId &&
  item.expectedUpdatedAt === item.preview.expectedUpdatedAt && item.previewVersion === item.preview.previewVersion);
const headerPatch = z.object({
  incoterms: z.string().trim().min(1).max(10).optional(), discountCents: cents.optional(),
  taxCents: cents.optional(), shippingCostCents: cents.optional(),
  overReceiptTolerancePct: z.number().finite().nonnegative().max(100).optional(),
}).strict().refine(value => Object.values(value).filter(field => field !== undefined).length === 1);
export type HeaderPatch = z.infer<typeof headerPatch>;
const changeBody = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("reopen"), purchaseOrderId: id, change: poReopenApply }).strict(),
  z.object({ kind: z.literal("schedule"), purchaseOrderId: id, change: deliveryScheduleCommand }).strict(),
  z.object({ kind: z.literal("supplier"), purchaseOrderId: id, change: supplierChange }).strict(),
  z.object({ kind: z.literal("charges"), purchaseOrderId: id, expectedUpdatedAt: timestamp, patch: headerPatch }).strict(),
]);
const savedChange = z.object({
  version: z.literal(1), userId: z.string().min(1), key: z.string().uuid(), body: changeBody,
}).strict();
export type ChangeReceipt = z.infer<typeof savedChange>;
type Persistence = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export function revisionStore(storage: () => Persistence, userId: string, purchaseOrderId: number) {
  id.parse(purchaseOrderId);
  if (!userId.trim()) throw new Error("Sign in to change this order.");
  return createPersistentFinancialIntentStore<ChangeReceipt["body"], ChangeReceipt>({
    userId, storage, storageKey: `echelon:po-revision:v1:${encodeURIComponent(userId)}:${purchaseOrderId}`,
    parse: raw => savedChange.refine(item => item.body.purchaseOrderId === purchaseOrderId &&
      (item.body.kind !== "supplier" || item.body.change.preview.purchaseOrderId === purchaseOrderId)).parse(raw),
    messages: {
      read: "Restore session storage to check the saved order change.",
      corrupt: "The saved change cannot be verified. Restore it before changing this order.",
      save: "The request could not be saved. Restore session storage before continuing.",
      unresolved: "A previous change is unconfirmed. Resolve the saved request first.",
      clear: "Could not clear the confirmed request. Check the saved change again.",
    },
  });
}

async function postRevision({ body, key }: ChangeReceipt) {
  const base = `/api/purchase-orders/${body.purchaseOrderId}`;
  const unconfirmed = "The result could not be verified. Retry the saved change to check its original outcome.";
  if (body.kind === "reopen") {
    const result = poReopenResult.safeParse(await request(base + "/reopen/apply", body.change, key));
    if (!result.success || result.data.purchaseOrderId !== body.purchaseOrderId ||
        result.data.previewVersion !== body.change.previewVersion ||
        Date.parse(result.data.updatedAt) <= Date.parse(body.change.expectedUpdatedAt)) throw new Error(unconfirmed);
    return null;
  }
  if (body.kind === "supplier") {
    const { vendorId, expectedUpdatedAt, reason, previewVersion } = body.change;
    const result = poSupplierChangeResultSchema.safeParse(await request(base + "/supplier-change/apply",
      poSupplierChangeApplySchema.parse({ vendorId, expectedUpdatedAt, reason, previewVersion }), key));
    if (!result.success || result.data.purchaseOrderId !== body.purchaseOrderId ||
        result.data.vendorId !== vendorId || result.data.previewVersion !== previewVersion) throw new Error(unconfirmed);
    return result.data;
  }
  if (body.kind === "schedule") {
    const change = body.change;
    const response = await financialCommandFetchJson<unknown>(base + "/delivery-schedule", {
      method: "PATCH", credentials: "include", cache: "no-store", redirect: "error",
      headers: { "Content-Type": "application/json", "Idempotency-Key": key },
      body: JSON.stringify(change),
    });
    const saved = deliveryScheduleResult.safeParse(response);
    if (!saved.success || saved.data.id !== body.purchaseOrderId ||
        (change.expectedDeliveryDate !== undefined && saved.data.expectedDeliveryDate !== change.expectedDeliveryDate) ||
        (change.confirmedDeliveryDate !== undefined && saved.data.confirmedDeliveryDate !== change.confirmedDeliveryDate) ||
        (change.approval && (saved.data.revisionNumber < 1 || saved.data.updatedAt === change.expectedUpdatedAt))) {
      throw new Error(unconfirmed);
    }
    return null;
  }
  const response = await financialCommandFetchJson<unknown>(base + "/incoterms-charges", {
    method: "PATCH", credentials: "include", cache: "no-store", redirect: "error",
    headers: { "Content-Type": "application/json", "Idempotency-Key": key },
    body: JSON.stringify({ ...body.patch, expectedUpdatedAt: body.expectedUpdatedAt }),
  });
  const header = z.object({ id, status: z.literal("draft"), updatedAt: timestamp }).passthrough().safeParse(response);
  if (!header.success || header.data.id !== body.purchaseOrderId || Object.entries(body.patch).some(([field, value]) => {
    const recorded = header.data[field];
    return field === "overReceiptTolerancePct" && typeof recorded === "string"
      ? !/^\d+(?:\.\d+)?$/.test(recorded) || Number(recorded) !== value : recorded !== value;
  })) throw new Error(unconfirmed);
  return null;
}

// A retry must match the recorded operation, supplier, totals and revision. A
// generic conflict or sign-in failure cannot resolve an earlier lost response.
export async function executeRevision(store: ReturnType<typeof revisionStore>, saved: ChangeReceipt) {
  const current = store.read();
  if (!current || canonicalJson(current) !== canonicalJson(saved)) throw new Error("The saved request changed. Reload this order.");
  try {
    const result = await postRevision(current);
    store.complete(current.key);
    return result;
  } catch (error) {
    if (error instanceof FinancialCommandRequestError && !financialCommandNeedsRecovery(error) &&
          (error.idempotencyReplayed !== null || (error.code?.startsWith("PO_") && [400, 409, 422].includes(error.status ?? 0)))) {
      store.complete(current.key);
    }
    throw error;
  }
}
