import { z } from "zod";

export const holdTeams = { warehouse: "Warehouse lead", service: "Customer service", management: "Management" };
export const holdTeamSchema = z.enum(["warehouse", "service", "management"]);
export const holdReasons = {
  missing: "Missing inventory",
  damaged: "Damaged item",
  restock: "Awaiting restock",
  preorder: "Pre-order",
  address: "Address issue",
  customer: "Customer request",
  other: "Other",
};
export const holdReviewPolicy = {
  warehouse: { minutes: 30, label: "Warehouse lead · 30 minutes" },
  address: { minutes: 120, label: "Customer service · 2 hours" },
  customer: { minutes: null, label: "Customer service · selected time" },
} as const;
export function reviewPolicy(reason: string) {
  return reason === "address" || reason === "customer" ? holdReviewPolicy[reason] : holdReviewPolicy.warehouse;
}

const reasonSchema = z.enum(["missing", "damaged", "restock", "preorder", "address", "customer", "other"]);
export const holdId = z.number().int().positive().max(2147483647);
const timestamp = z.string().datetime({ offset: true });
const note = z.string().trim().min(1).max(500);
const target = { commandId: z.string().uuid(), version: z.string().regex(/^[a-f0-9]{64}$/) };
export const placeHoldSchema = z
  .object({
    ...target,
    reason: reasonSchema,
    note: note.optional(),
    reviewAt: timestamp.optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.reason === "other" && !value.note)
      ctx.addIssue({ code: "custom", message: "Explain what needs review." });
    if ((value.reason === "customer") !== !!value.reviewAt)
      ctx.addIssue({ code: "custom", message: "Choose a review date for customer requests only." });
  });
export const reviewHoldSchema = z.discriminatedUnion("action", [
  z.object({ ...target, action: z.literal("release"), note }).strict(),
  z.object({ ...target, action: z.literal("override"), note }).strict(),
  z.object({ ...target, action: z.literal("extend"), note, reviewAt: timestamp }).strict(),
  z.object({ ...target, action: z.literal("assign"), note, team: holdTeamSchema }).strict(),
]);
export type PlaceHold = z.infer<typeof placeHoldSchema>;
export type ReviewHold = z.infer<typeof reviewHoldSchema>;
export type HoldTeam = z.infer<typeof holdTeamSchema>;
export type HoldReason = PlaceHold["reason"];

export const holdRecordSchema = z.object({
  orderId: holdId,
  orderNumber: z.string(),
  itemId: holdId.nullable(),
  sku: z.string().nullable(),
  reason: z.string(),
  note: z.string().nullable(),
  owner: holdTeamSchema.nullable(),
  placedBy: z.string().nullable(),
  placedAt: timestamp.nullable(),
  reviewAt: timestamp.nullable(),
  overdue: z.boolean(),
  kind: z.enum(["manual", "legacy", "system"]),
  sync: z.enum(["queued", "processed", "failed", "unknown", "review", "none"]),
  lastDecision: z.string().nullable(),
});
export type HoldRecord = z.infer<typeof holdRecordSchema>;
export const holdDetailSchema = z.object({
  orderId: holdId,
  orderNumber: z.string(),
  version: target.version,
  blocked: z.string().nullable(),
  canReview: z.boolean(),
  canOverride: z.boolean(),
  wholeHeld: z.boolean(),
  holds: z.array(holdRecordSchema),
  items: z.array(
    z.object({
      id: holdId,
      sku: z.string(),
      quantity: z.number().int().nonnegative(),
      eligible: z.boolean(),
    }),
  ),
});
export type HoldDetail = z.infer<typeof holdDetailSchema>;
export const holdPageSchema = z.object({
  total: z.number().int().nonnegative(),
  overdue: z.number().int().nonnegative(),
  rows: z.array(holdRecordSchema),
});
export const holdResultSchema = z.object({
  orderId: holdId,
  itemId: holdId.nullable(),
  action: z.enum(["place", "release", "assign", "extend", "override"]),
  sync: holdRecordSchema.shape.sync,
  replayed: z.boolean(),
});
export type HoldResult = z.infer<typeof holdResultSchema>;
export const HOLD_PAGE_SIZE = 25;
export const HOLD_REFRESH_MS = 60000;
export function canReviewHolds(permissions: readonly string[]): boolean {
  return permissions.includes("orders:hold") && permissions.includes("orders:resolve_exception");
}
