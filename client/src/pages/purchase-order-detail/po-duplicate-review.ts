import { z } from "zod";
import type { PurchaseOrderEntryCommand } from "@shared/procurement/purchase-order-entry-command";

const duplicateSource = z.object({
  id: z.number().int().positive().max(2_147_483_647),
  poNumber: z.string().trim().min(1),
  updatedAt: z.string().datetime({ offset: true }),
  lines: z.array(z.object({ status: z.string().min(1) })),
});

export function reviewPoDuplicate(source: unknown, purchaseOrderId: number, actor: string | null) {
  const parsed = duplicateSource.safeParse(source);
  if (!parsed.success || !actor || parsed.data.id !== purchaseOrderId) return null;
  const { poNumber, updatedAt, lines } = parsed.data;
  const lineCount = lines.filter(line => line.status !== "cancelled").length;
  return lineCount ? { purchaseOrderId, poNumber, updatedAt, lineCount, actor } : null;
}

export type PoDuplicateReview = NonNullable<ReturnType<typeof reviewPoDuplicate>>;

export function duplicateCommand(review: PoDuplicateReview, current: PoDuplicateReview | null): PurchaseOrderEntryCommand {
  if (!current || review.purchaseOrderId !== current.purchaseOrderId || review.actor !== current.actor ||
      review.updatedAt !== current.updatedAt || review.lineCount !== current.lineCount || review.poNumber !== current.poNumber) {
    throw new Error("The order or your access changed. Review the latest purchase order before duplicating.");
  }
  return { action: "duplicate", targetId: review.purchaseOrderId, payload: { expected_updated_at: review.updatedAt } };
}
