import { createHash } from "node:crypto";
import { z } from "zod";
import { AppError, ValidationError } from "@shared/errors";
import {
  holdReasons,
  holdTeamSchema,
  reviewPolicy,
  type PlaceHold,
  type ReviewHold,
} from "@shared/types/warehouse-holds";

const minute = 60_000;
export const holdStateSchema = z.object({
  reason: z.string().min(1),
  note: z.string().nullable(),
  owner: holdTeamSchema,
  placedBy: z.string().nullable(),
  placedAt: z.string().datetime().nullable(),
  reviewAt: z.string().datetime().nullable(),
  lastDecision: z.string().nullable(),
  kind: z.enum(["manual", "legacy"]),
});
export type HoldState = z.infer<typeof holdStateSchema>;
export type HoldCommand = PlaceHold | ReviewHold;

export function versionOf(facts: unknown): string {
  return createHash("sha256").update(JSON.stringify(facts)).digest("hex");
}

export function holdConflict(message: string): never {
  throw new AppError(message, "HOLD_CONFLICT", 409);
}

function future(value: string, now: Date): string {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || ms <= now.getTime()) throw new ValidationError("Review time must be in the future.");
  return new Date(ms).toISOString();
}

export function placeHold(input: PlaceHold, isLine: boolean, actor: string, now: Date): HoldState {
  if (input.reason === "address" && isLine)
    throw new ValidationError("Address problems require a whole-order hold.");
  const { minutes } = reviewPolicy(input.reason);
  const service = input.reason === "address" || input.reason === "customer";
  const reviewAt =
    minutes === null ? future(input.reviewAt!, now) : new Date(now.getTime() + minutes * minute).toISOString();
  return {
    reason: holdReasons[input.reason],
    note: input.note ?? null,
    owner: service ? "service" : "warehouse",
    reviewAt,
    placedBy: actor,
    placedAt: now.toISOString(),
    lastDecision: null,
    kind: "manual",
  };
}

export function reviewHold(before: HoldState, input: ReviewHold, actor: string, now: Date): HoldState | null {
  const lastDecision = actor + " · " + input.note;
  switch (input.action) {
    case "release":
    case "override":
      return null;
    case "assign":
      if (before.owner === input.team) throw new ValidationError("Choose another team.");
      return { ...before, owner: input.team, lastDecision };
    case "extend": {
      const reviewAt = future(input.reviewAt, now);
      if (before.reviewAt && reviewAt <= before.reviewAt) throw new ValidationError("Choose a later review time.");
      return { ...before, reviewAt, lastDecision };
    }
  }
}

export function legacyHold(reason: string | null, placedBy: string | null, placedAt: string | null): HoldState {
  return {
    kind: "legacy",
    owner: "warehouse",
    placedBy,
    placedAt,
    reviewAt: null,
    lastDecision: null,
    reason: reason?.trim() || "Legacy hold — review required",
    note: null,
  };
}

export function summarizeHold(state: HoldState, now: Date) {
  const overdue = !state.reviewAt || Date.parse(state.reviewAt) <= now.getTime();
  // Management escalation preserves the assigned team's responsibility for follow-up.
  return { ...state, overdue };
}

export function lineEligible(item: {
  status: string;
  picked: number;
  fulfilled: number;
  held: boolean;
  quantity: number;
  packageCount: number;
  protectedPackage: boolean;
}): boolean {
  return (
    item.status === "pending" &&
    item.quantity > 0 &&
    item.picked === 0 &&
    item.fulfilled === 0 &&
    !item.held &&
    item.packageCount <= 1 &&
    !item.protectedPackage
  );
}

export function blockedReason(order: {
  status: string;
  edit: string | null;
  cancelled: boolean;
  sharedPackage: boolean;
}): string | null {
  if (order.cancelled || ["shipped", "cancelled"].includes(order.status)) return "This order is closed.";
  if (order.edit) return "Order edit in progress. Resolve it in Order Edits.";
  if (order.status === "on_hold") return "Legacy warehouse status requires review.";
  if (order.sharedPackage) return "Shared provider package. Separate the shipments before changing a hold.";
  return null;
}
