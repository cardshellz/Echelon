import { z } from "zod";
import { purchaseApprovalInputSchema } from "./purchase-approval-command";

export const workspaceId = z.string().regex(/^[1-9]\d{0,9}$/).refine(value => Number(value) <= 2_147_483_647);
export const workspaceVersion = z.string().regex(/^[0-9a-f]{64}$/);
const label = z.string().trim().min(1);
const metric = z.number().int().safe().nonnegative().nullable();
const owner = z.enum(["purchasing", "shipping", "receiving", "inventory", "costing", "ap"]);
export type WorkspaceOwner = z.infer<typeof owner>;
const source = z.object({ id: workspaceId, number: label, status: label }).strict();
export type WorkspaceSource = z.infer<typeof source>;
const exception = z.object({ code: label, owner, message: label, sourceId: workspaceId.nullable() }).strict();
export type WorkspaceException = z.infer<typeof exception>;
const sources = z.object({
  shipments: z.array(source),
  receipts: z.array(source),
  invoices: z.array(source),
  payments: z.array(source),
}).strict();

const quantities = {
  orderedPieces: metric, receivedPieces: metric, cancelledPieces: metric, openPieces: metric, assignedPieces: metric,
};
const order = z.object({
  id: workspaceId, poNumber: label, vendorId: workspaceId.nullable(), vendorName: z.string().nullable(),
  createdBy: label.nullable(), recommendationOwned: z.boolean(), status: label, physicalStatus: label, financialStatus: label,
  currency: z.string().regex(/^[A-Z]{3}$/), totalCents: metric,
  lines: z.array(z.object({
    id: workspaceId, sku: z.string().nullable(), productName: z.string().nullable(), ...quantities,
  }).strict()),
}).strict();

export const workspaceSnapshotSchema = z.object({
  version: workspaceVersion, order, sources,
  approvalReview: purchaseApprovalInputSchema.omit({ notes: true }).nullable(),
  balances: z.object({
    ...quantities, unassignedPieces: metric, pendingPutawayPieces: metric,
    billedCents: metric, paidCents: metric, creditedCents: metric, outstandingCents: metric,
    advanceCents: metric, unappliedAdvanceCents: metric,
  }).strict(),
  costing: z.object({ status: z.enum(["no_requests", "pending", "attempted", "review_required"]), pendingCount: metric }).strict(),
  exceptions: z.array(exception),
}).strict();
export type WorkspaceSnapshot = z.infer<typeof workspaceSnapshotSchema>;

// Both ends check that a link belongs to its advertised owner and document.
// No free-form URLs, cross-origin destinations or nested redirects.
export const actionDestinations = {
  review: ["purchasing", "/purchase-orders/:id?tab=lifecycle"],
  edit: ["purchasing", "/purchase-orders/:id/edit"],
  approve: ["purchasing", "/purchase-orders/:id?tab=lifecycle"],
  dispatch: ["purchasing", "/purchase-orders/:id?tab=lifecycle"],
  shipments: ["shipping", "/purchase-orders/:id?tab=shipments"],
  receive: ["receiving", "/receiving?purchaseOrderId=:id"],
  putaway: ["inventory", "/receiving?tab=putaway"],
  invoices: ["ap", "/purchase-orders/:id?tab=invoices"],
  payments: ["ap", "/purchase-orders/:id?tab=payments"],
  costing: ["costing", "/purchase-orders/:id?tab=lifecycle&review=costing"],
  exceptions: ["purchasing", "/purchase-orders/:id?tab=exceptions"],
  history: ["purchasing", "/purchase-orders/:id?tab=history"],
} as const;
export type WorkspaceActionId = keyof typeof actionDestinations;
const action = z.object({
  id: z.enum(Object.keys(actionDestinations) as [WorkspaceActionId, ...WorkspaceActionId[]]),
  owner, label, href: label, method: z.literal("POST").optional(),
}).strict();
export type WorkspaceAction = z.infer<typeof action>;

export const sourceDestinations = {
  shipments: "/shipments/:id?tab=lines",
  receipts: "/receiving?open=:id",
  invoices: "/ap-invoices/:id?tab=lines",
  payments: "/ap-payments?paymentId=:id",
} as const;
function linkedSources(kind: keyof typeof sourceDestinations) {
  return z.array(source.extend({ href: label.nullable() }).refine(
    row => row.href === null || row.href === sourceDestinations[kind].replace(":id", row.id),
    "Invalid source destination",
  ));
}

const completionSection = z.object({
  state: z.enum(["complete", "open", "review_required", "not_applicable"]),
  label, detail: label, actionId: action.shape.id.nullable(),
}).strict();
export const orderCompletionSchema = z.object({
  state: z.enum(["open", "closed", "cancelled", "review_required"]),
  label, physical: completionSection, financial: completionSection, costing: completionSection,
}).strict().superRefine((completion, ctx) => {
  if (completion.state === "closed" && (completion.physical.state !== "complete" ||
      completion.financial.state !== "complete" || !["complete", "not_applicable"].includes(completion.costing.state))) {
    ctx.addIssue({ code: "custom", message: "A closed order must have three verified outcomes" });
  }
});
export type OrderCompletion = z.infer<typeof orderCompletionSchema>;

export const procurementWorkspaceSchema = workspaceSnapshotSchema.extend({
  completion: orderCompletionSchema.optional(),
  order: order.omit({ createdBy: true, recommendationOwned: true }),
  sources: z.object({
    shipments: linkedSources("shipments"), receipts: linkedSources("receipts"),
    invoices: linkedSources("invoices"), payments: linkedSources("payments"),
  }).strict(),
  actions: z.array(action),
  primaryActionId: action.shape.id.nullable(),
}).superRefine((view, ctx) => {
  for (const rows of [view.order.lines, ...Object.values(view.sources)]) {
    if (new Set(rows.map(row => row.id)).size !== rows.length) {
      ctx.addIssue({ code: "custom", message: "Repeated workspace document or line" });
    }
  }
  const seen = new Set<WorkspaceActionId>();
  for (const item of view.actions) {
    const [expectedOwner, path] = actionDestinations[item.id];
    const validTarget = item.method === "POST"
      ? item.id === "approve" && item.href === "/api/v1/procurement/orders/" + view.order.id + "/approve"
      : item.href === path.replace(":id", view.order.id);
    if (seen.has(item.id) || item.owner !== expectedOwner || !validTarget) {
      ctx.addIssue({ code: "custom", message: "Invalid or repeated order action" });
    }
    seen.add(item.id);
  }
  if (view.completion) {
    for (const section of [view.completion.physical, view.completion.financial, view.completion.costing]) {
      if (section.actionId && !seen.has(section.actionId)) {
        ctx.addIssue({ code: "custom", message: "Completion action unavailable" });
      }
    }
  }
  if (view.primaryActionId && !seen.has(view.primaryActionId)) {
    ctx.addIssue({ code: "custom", message: "Primary action unavailable" });
  }
  if (Boolean(view.approvalReview) !== seen.has("approve") ||
      (view.approvalReview && view.approvalReview.expectedTotalCents !== view.order.totalCents)) {
    ctx.addIssue({ code: "custom", message: "Approval evidence is inconsistent" });
  }
});
export type ProcurementWorkspace = z.infer<typeof procurementWorkspaceSchema>;

export const workspaceCommandKey = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{7,199}$/);
export const workspaceApprovalReceipt = z.object({
  outcome: z.literal("succeeded"), commandKey: workspaceCommandKey, orderId: workspaceId,
  status: z.literal("approved"), approvedBy: label, approvedAt: z.string().datetime({ offset: true }),
  totalCents: z.number().int().nonnegative().safe(), currency: z.literal("USD"),
}).strict();
export type WorkspaceApprovalReceipt = z.infer<typeof workspaceApprovalReceipt>;

export const workspaceCommandError = z.object({
  code: label, message: label, commandKey: workspaceCommandKey.nullable(),
  outcome: z.enum(["rejected", "pending", "unknown", "retryable"]),
  retryable: z.boolean(), context: z.object({
    refresh: z.string().regex(/^\/api\/v1\/procurement\/orders\/[1-9]\d*$/).optional(),
    fields: z.array(label).optional(),
  }).strict(), correlationId: label,
}).strict();
