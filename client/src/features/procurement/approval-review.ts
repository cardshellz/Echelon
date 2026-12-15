import { z } from "zod";
import { PO_LINE_TYPES } from "@shared/procurement/po-line-type";
import type { ProcurementWorkspace } from "@shared/procurement/workspace";
import type { PurchaseApprovalIntent } from "@/lib/purchase-approval-command";

const id = z.number().int().positive().max(2_147_483_647);
const displayedPurchase = z.object({
  id, poNumber: z.string().min(1), vendorId: id, vendor: z.object({ name: z.string().min(1) }),
  status: z.enum(["draft", "pending_approval"]), currency: z.literal("USD"),
  totalCents: z.number().int().safe().nonnegative(),
  updatedAt: z.string().datetime({ offset: true }),
  approvalLinesFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  lines: z.array(z.object({
    id, lineType: z.enum(PO_LINE_TYPES), orderQty: z.number().int().safe(),
    sku: z.string().nullable(), productName: z.string().nullable(),
  })),
});

// A newer workspace grant cannot be applied to older terms on the screen.
// The owner's fingerprint also covers prices and non-product charges.
export function reviewedApproval(
  detail: unknown,
  view: ProcurementWorkspace,
): PurchaseApprovalIntent | null {
  const parsed = displayedPurchase.safeParse(detail);
  const { order, approvalReview: review } = view;
  if (!parsed.success || !review || !view.actions.some(item => item.id === "approve" && !item.method)) return null;
  const displayed = parsed.data;
  if (String(displayed.id) !== order.id || displayed.poNumber !== order.poNumber ||
      String(displayed.vendorId) !== order.vendorId || displayed.vendor.name !== order.vendorName ||
      displayed.status !== order.status || displayed.currency !== order.currency ||
      displayed.totalCents !== order.totalCents || displayed.totalCents !== review.expectedTotalCents ||
      displayed.updatedAt !== review.expectedUpdatedAt || displayed.approvalLinesFingerprint !== review.expectedLinesFingerprint) return null;
  const products = displayed.lines.filter(line => line.lineType === "product");
  const lines = new Map(products.map(line => [String(line.id), line]));
  if (!lines.size || lines.size !== products.length || lines.size !== order.lines.length) return null;
  for (const row of order.lines) {
    const line = lines.get(row.id);
    if (!line || row.orderedPieces !== line.orderQty || row.sku !== line.sku || row.productName !== line.productName) return null;
  }
  return { purchaseOrderId: displayed.id, workspaceVersion: view.version, ...review };
}
