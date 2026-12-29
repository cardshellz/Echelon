import { z } from "zod";
import { purchaseApprovalInputSchema } from "./purchase-approval-command";
import { RECEIVABLE_PO_STATUSES } from "./purchase-order-status";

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

/** Navigation eligibility only. Receiving checks actual custody and quantities
 * again when opening and posting a receipt. */
export function canOfferWorkspaceReceipt(
  order: Pick<WorkspaceSnapshot["order"], "status" | "physicalStatus">,
  openPieces: number | null,
): boolean {
  return RECEIVABLE_PO_STATUSES.includes(order.status)
    && order.physicalStatus !== "cancelled" && order.physicalStatus !== "short_closed"
    && openPieces !== null && openPieces > 0;
}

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

// An opt-in staff read. The default v1 response, agent scope and approval
// precondition do not change when the overview requests cost comparisons.
export const lineCostPreference = 'include="line-costs"';
// Older clients reject unknown response fields. Negotiate the richer projection
// independently, without changing their preference or the default v1 response.
export const lineComponentPreference = 'include="line-cost-components"';
// Progress explains AP holds to staff without changing what payment or close
// commands can do. Older strict clients must not receive the additional fields.
export const orderProgressPreference = 'include="order-progress"';
export type WorkspaceCostRead = boolean | "components" | "progress";
const signedAmount = z.number().int().safe();
const lineBilling = z.object({
  invoiceIds: z.array(workspaceId).min(1),
  billedPieces: z.number().int().safe().nonnegative(),
  unmatchedPieces: z.number().int().safe().nonnegative(),
  receiptState: z.enum(["matched", "waiting", "review"]).optional(),
  billedCents: signedAmount,
  unitMills: signedAmount.nullable(),
  differenceCents: signedAmount.nullable(),
  priceVariance: z.boolean(),
}).strict();
export type WorkspaceLineBilling = z.infer<typeof lineBilling>;

/** Amounts are extended costs in cents, never rounded per-piece rates. The
 * selected cost owner determines the common coverage and supplier source. */
export const workspaceCostComponentsSchema = z.object({
  source: z.enum(["order", "invoice", "receipt"]),
  status: z.enum(["estimate", "shipping_pending", "review_required", "cancelled"]),
  pieces: z.number().int().positive().safe().nullable(),
  productCents: metric,
  packagingCents: metric,
  packagingIncluded: z.literal(true).optional(),
  adjustmentCents: signedAmount.nullable(),
  inboundCents: signedAmount.nullable(),
  landedCents: signedAmount.nullable(),
}).strict().superRefine((line, ctx) => {
  const { productCents, packagingCents, adjustmentCents, inboundCents, landedCents, pieces } = line;
  const supplier = [productCents, packagingCents, adjustmentCents];
  const amounts = [...supplier, inboundCents, landedCents];
  if (line.packagingIncluded && packagingCents !== 0) {
    ctx.addIssue({ code: "custom", message: "Included packaging cannot also be priced separately" });
  }
  if (line.status === "estimate") {
    if (!pieces || !amounts.every(Number.isSafeInteger)
      || BigInt(productCents!) + BigInt(packagingCents!) + BigInt(adjustmentCents!) + BigInt(inboundCents!) !== BigInt(landedCents!)) {
      ctx.addIssue({ code: "custom", message: "Unit cost components must reconcile to the landed amount" });
    }
  } else if (landedCents !== null
    || (line.status === "shipping_pending" && (!pieces || !supplier.every(Number.isSafeInteger) || inboundCents !== null))
    || (line.status === "cancelled" && (pieces !== null || amounts.some(value => value !== null)))) {
    ctx.addIssue({ code: "custom", message: "Unsupported unit costs must not be presented as estimates" });
  }
});
export type WorkspaceCostComponents = z.infer<typeof workspaceCostComponentsSchema>;

const workspaceLineCosts = z.object({
  awaitingReceipts: z.boolean().optional(),
  awaitingExceptions: z.array(z.object({
    index: z.number().int().safe().nonnegative(), id: z.string().regex(/^[1-9]\d{0,18}$/), sourceFingerprint: workspaceVersion,
  }).strict()).min(1).optional(),
  billingReview: z.object({ code: label, message: label }).strict().nullable().optional(),
  lines: z.array(z.object({
    lineId: workspaceId, orderCents: signedAmount.nullable(), unitMills: signedAmount.nullable(),
    billing: lineBilling.nullable(),
    components: workspaceCostComponentsSchema.optional(),
    landed: z.object({ totalCents: signedAmount, pieces: z.number().int().safe().positive() }).strict().nullable(),
  }).strict()),
  landedIssue: label.nullable(),
  adjustmentCents: signedAmount.nullable(),
}).strict();
export type WorkspaceLineCosts = z.infer<typeof workspaceLineCosts>;

export const procurementWorkspaceSchema = workspaceSnapshotSchema.extend({
  lineCosts: workspaceLineCosts.optional(),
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
  if (view.lineCosts) {
    if (view.approvalReview || ["draft", "pending_approval", "cancelled"].includes(view.order.status)) {
      ctx.addIssue({ code: "custom", message: "Line comparisons require an active or completed order" });
    }
    const lines = new Map(view.order.lines.map(line => [line.id, line]));
    const invoices = new Set(view.sources.invoices.filter(invoice => invoice.status !== "voided").map(invoice => invoice.id));
    const costs = view.lineCosts.lines;
    const progress = view.lineCosts.awaitingReceipts !== undefined;
    const alerts = view.lineCosts.awaitingExceptions ?? [];
    if (alerts.length && (!progress || !costs.some(row => row.billing?.receiptState === "waiting")
      || new Set(alerts.map(row => row.index)).size !== alerts.length
      || new Set(alerts.map(row => row.id)).size !== alerts.length
      || alerts.some(({ index }) => {
        const issue = view.exceptions[index];
        return issue?.owner !== "purchasing" || issue.sourceId !== view.order.id
          || !["PO_OPEN_MATCH_MISMATCH", "PO_ACKNOWLEDGED_MATCH_MISMATCH"].includes(issue.code);
      }))) {
      ctx.addIssue({ code: "custom", message: "Invalid receipt timing exception references" });
    }
    if ((progress !== (view.lineCosts.billingReview !== undefined))
        || costs.some(row => row.billing && (row.billing.receiptState !== undefined) !== progress)
        || (view.lineCosts.awaitingReceipts && (view.lineCosts.billingReview ||
          !costs.some(row => row.billing?.receiptState === "waiting") ||
          costs.some(row => row.billing?.receiptState === "review")))) {
      ctx.addIssue({ code: "custom", message: "Inconsistent invoice receipt progress" });
    }
    if (costs.some(row => row.components) && costs.some(row => !row.components)) {
      ctx.addIssue({ code: "custom", message: "Component coverage must include every order line" });
    }
    if (costs.length !== lines.size || new Set(costs.map(line => line.lineId)).size !== costs.length) {
      ctx.addIssue({ code: "custom", message: "Line costs must cover each purchase line exactly once" });
    }
    for (const row of costs) {
      const line = lines.get(row.lineId);
      const bill = row.billing;
      if (!line || (row.landed && view.lineCosts.landedIssue)) {
        ctx.addIssue({ code: "custom", message: "Line costs disagree with the order or invoice evidence" });
        continue;
      }
      const components = row.components;
      if (components && (components.status === "estimate"
        ? !row.landed || components.pieces !== row.landed.pieces || components.landedCents !== row.landed.totalCents ||
          view.lineCosts.adjustmentCents !== 0 || view.order.currency !== "USD"
        : row.landed !== null)) {
        ctx.addIssue({ code: "custom", message: "Unit costs disagree with the cost owner's estimate" });
      }
      if (!bill) continue;
      if (bill.unmatchedPieces > bill.billedPieces) {
        ctx.addIssue({ code: "custom", message: "Unmatched quantity exceeds invoiced quantity" });
      }
      if (bill.receiptState === "waiting" && (!bill.unmatchedPieces || !line.openPieces)) {
        ctx.addIssue({ code: "custom", message: "Awaiting receipt requires held pieces and an open commitment" });
      }
      if (new Set(bill.invoiceIds).size !== bill.invoiceIds.length || bill.invoiceIds.some(id => !invoices.has(id))) {
        ctx.addIssue({ code: "custom", message: "Line costs must use unique active invoice sources" });
      }
      if (bill.differenceCents !== null && (row.orderCents === null || !bill.billedPieces
        || line.orderedPieces !== bill.billedPieces
        || ![bill.billedCents, row.orderCents, bill.differenceCents].every(Number.isSafeInteger)
        || BigInt(bill.billedCents) - BigInt(row.orderCents) !== BigInt(bill.differenceCents)
        || (bill.differenceCents !== 0 && !bill.priceVariance))) {
        ctx.addIssue({ code: "custom", message: "Invalid invoice line difference" });
      }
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
