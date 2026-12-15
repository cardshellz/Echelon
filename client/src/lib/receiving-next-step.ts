import { z } from "zod";

const id = z.number().int().positive().safe();
export const shipmentOptionsSchema = z.object({
  shipmentId: id,
  shipmentNumber: z.string().nullable(),
  unlinkedLineCount: z.number().int().nonnegative().safe(),
  purchaseOrders: z.array(z.object({
    shipmentId: id,
    purchaseOrderId: id,
    poNumber: z.string().nullable(),
    action: z.enum(["open_existing_receipt", "create_receipt", "repair_empty_receipt", "void_zero_post_receipt", "blocked"]),
    receivable: z.boolean(),
    remainingBaseQty: z.number().int().nonnegative().safe().nullable(),
    existingReceiptId: id.nullable(),
    existingReceiptStatus: z.string().nullable(),
    reason: z.string().nullable(),
  })).nonempty(),
});

export type ReceiptNextStep =
  | { kind: "resume"; receiptId: number; po: string }
  | { kind: "create"; purchaseOrderId: number; po: string; remaining: number }
  | { kind: "review"; message: string };

const unknown: Extract<ReceiptNextStep, { kind: "review" }> = {
  kind: "review",
  message: "Remaining deliveries could not be verified. Check the shipment before receiving more.",
};

// A missing create action can also mean an open receipt, a repair or a
// coverage issue. Only the shipment service can determine receivability.
export function receiptNextStep(shipmentId: number, closedReceiptId: number, summary: unknown): ReceiptNextStep {
  const result = shipmentOptionsSchema.safeParse(summary);
  if (!result.success || result.data.shipmentId !== shipmentId) return unknown;
  const options = result.data.purchaseOrders;
  if (options.some(option => option.shipmentId !== shipmentId)) return unknown;

  const open = options.find(option => option.action === "open_existing_receipt");
  if (open) {
    if (!open.receivable || !open.existingReceiptId || open.existingReceiptId === closedReceiptId
        || !["draft", "open", "receiving", "verified"].includes(open.existingReceiptStatus ?? "")) return unknown;
    return { kind: "resume", receiptId: open.existingReceiptId, po: open.poNumber ?? `PO #${open.purchaseOrderId}` };
  }
  const next = options.find(option => option.receivable && option.action === "create_receipt");
  if (next) {
    if (!next.remainingBaseQty) return unknown;
    return { kind: "create", purchaseOrderId: next.purchaseOrderId, po: next.poNumber ?? `PO #${next.purchaseOrderId}`, remaining: next.remainingBaseQty };
  }
  if (result.data.unlinkedLineCount > 0 || options.some(option => option.remainingBaseQty === null)) return unknown;

  const blocked = options.find(option => option.action !== "blocked" || option.remainingBaseQty !== 0);
  if (blocked) return { kind: "review", message: blocked.reason || unknown.message };
  return { kind: "review", message: "Review the shipment and its costs. Viewing costs does not apply or finalize them." };
}
