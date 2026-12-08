import type { DropshipVendorStandingReason } from "../../../../shared/schema/dropship.schema";
import { DROPSHIP_ENTITLEMENT_GRACE_HOURS, type DropshipEntitlementStatus } from "./auth";

export type DropshipProvisionedVendorStatus =
  | "onboarding"
  | "active"
  | "lapsed"
  | "suspended"
  | "paused"
  | "closed";

export interface ResolveDropshipVendorStatusInput {
  currentStatus?: string | null;
  entitlementStatus: DropshipEntitlementStatus;
}

export function resolveDropshipVendorProvisioningStatus(
  input: ResolveDropshipVendorStatusInput,
): DropshipProvisionedVendorStatus {
  if (
    input.currentStatus === "closed"
    || input.currentStatus === "paused"
    || input.currentStatus === "suspended"
  ) {
    return input.currentStatus;
  }

  if (input.entitlementStatus === "suspended") {
    return "suspended";
  }

  if (input.entitlementStatus === "lapsed" || input.entitlementStatus === "not_entitled") {
    return "lapsed";
  }

  if (input.currentStatus === "active") {
    return "active";
  }

  return "onboarding";
}

export interface ResolveDropshipMembershipStandingSyncInput {
  currentStatus: string | null;
  currentStandingReason: DropshipVendorStandingReason | null;
  currentPausedAt: Date | null;
  currentMembershipGraceEndsAt: Date | null;
  entitlementStatus: DropshipEntitlementStatus;
  checkedAt: Date;
  graceHours?: number;
}

export interface DropshipMembershipStandingSyncDecision {
  status: DropshipProvisionedVendorStatus;
  standingReason: DropshipVendorStandingReason | null;
  pausedAt: Date | null;
  membershipGraceEndsAt: Date | null;
  bumpStandingRevision: boolean;
}

/**
 * Resolves vendor standing across `.ops` membership transitions, including the
 * 72h `membership_grace` pause window (`DRP-R03` / `F-08`) while preserving
 * `dropship_vendors_standing_chk` (`status = 'paused'` <=> `standing_reason` & `paused_at` NOT NULL).
 */
export function resolveDropshipMembershipStandingSync(
  input: ResolveDropshipMembershipStandingSyncInput,
): DropshipMembershipStandingSyncDecision {
  const graceMs = (input.graceHours ?? DROPSHIP_ENTITLEMENT_GRACE_HOURS) * 3_600_000;

  if (input.currentStatus === "closed" || input.currentStatus === "suspended") {
    return {
      status: input.currentStatus,
      standingReason: null,
      pausedAt: null,
      membershipGraceEndsAt: null,
      bumpStandingRevision: false,
    };
  }

  // Operator or funding pauses stay owned by their respective clearing workflows,
  // unless membership hard-suspends or hard-lapses? Wait: funding/operator pauses
  // stay paused until lifted; when lifted, resumeVendor resolves current entitlement_status.
  if (input.currentStatus === "paused" && input.currentStandingReason !== "membership_grace") {
    return {
      status: "paused",
      standingReason: input.currentStandingReason ?? "operator",
      pausedAt: input.currentPausedAt ?? input.checkedAt,
      membershipGraceEndsAt: null,
      bumpStandingRevision: false,
    };
  }

  if (input.currentStatus === "paused" && input.currentStandingReason === "membership_grace") {
    if (input.entitlementStatus === "active") {
      return {
        status: "active",
        standingReason: null,
        pausedAt: null,
        membershipGraceEndsAt: null,
        bumpStandingRevision: true,
      };
    }
    if (input.entitlementStatus === "suspended") {
      return {
        status: "suspended",
        standingReason: null,
        pausedAt: null,
        membershipGraceEndsAt: null,
        bumpStandingRevision: true,
      };
    }
    if (input.entitlementStatus === "grace") {
      const pausedAt = input.currentPausedAt ?? input.checkedAt;
      const graceEndsAt = input.currentMembershipGraceEndsAt ?? new Date(pausedAt.getTime() + graceMs);
      if (input.checkedAt.getTime() >= graceEndsAt.getTime()) {
        return {
          status: "lapsed",
          standingReason: null,
          pausedAt: null,
          membershipGraceEndsAt: graceEndsAt,
          bumpStandingRevision: true,
        };
      }
      return {
        status: "paused",
        standingReason: "membership_grace",
        pausedAt,
        membershipGraceEndsAt: graceEndsAt,
        bumpStandingRevision: false,
      };
    }
    return {
      status: "lapsed",
      standingReason: null,
      pausedAt: null,
      membershipGraceEndsAt: input.currentMembershipGraceEndsAt,
      bumpStandingRevision: true,
    };
  }

  if (input.currentStatus === "active" && input.entitlementStatus === "grace") {
    const graceEndsAt = input.currentMembershipGraceEndsAt ?? new Date(input.checkedAt.getTime() + graceMs);
    if (input.checkedAt.getTime() >= graceEndsAt.getTime()) {
      return {
        status: "lapsed",
        standingReason: null,
        pausedAt: null,
        membershipGraceEndsAt: graceEndsAt,
        bumpStandingRevision: true,
      };
    }
    return {
      status: "paused",
      standingReason: "membership_grace",
      pausedAt: input.checkedAt,
      membershipGraceEndsAt: graceEndsAt,
      bumpStandingRevision: true,
    };
  }

  const nextStatus = resolveDropshipVendorProvisioningStatus({
    currentStatus: input.currentStatus,
    entitlementStatus: input.entitlementStatus,
  });
  const graceEndsAt = nextStatus === "onboarding" && input.entitlementStatus === "grace"
    ? (input.currentMembershipGraceEndsAt ?? new Date(input.checkedAt.getTime() + graceMs))
    : null;

  return {
    status: nextStatus,
    standingReason: null,
    pausedAt: null,
    membershipGraceEndsAt: graceEndsAt,
    bumpStandingRevision: input.currentStatus !== null && nextStatus !== input.currentStatus,
  };
}
