import { DropshipError } from "./errors";

export const DROPSHIP_ENTITLEMENT_GRACE_HOURS = 72;
export const DROPSHIP_EMAIL_MFA_TTL_MINUTES = 10;

export const dropshipSensitiveActionEnum = [
  "account_bootstrap",
  "connect_store",
  "disconnect_store",
  "change_password",
  "change_contact_email",
  "password_reset",
  "register_passkey",
  "activate_account",
  "add_funding_method",
  "remove_funding_method",
  "wallet_funding_high_value",
  "manage_catalog_selection",
  "bulk_listing_push",
  "high_risk_order_acceptance",
  "manage_notification_preferences",
] as const;

export type DropshipSensitiveAction = typeof dropshipSensitiveActionEnum[number];
export type DropshipStepUpMethod = "passkey" | "email_mfa";
export type DropshipAuthMethod = "passkey" | "password" | "email_mfa" | "sso_handoff";
export type DropshipEntitlementStatus =
  | "active"
  | "grace"
  | "lapsed"
  | "suspended"
  | "not_entitled";

export type DropshipPlanAccessSource =
  | "canonical_channel"
  | "canonical_override"
  | "legacy_fallback"
  | "unconfigured";

export interface ResolveDropshipPlanAccessInput {
  canonicalChannelEnabled: boolean | null;
  legacyIncludesDropship: boolean;
  legacyGateConfigured: boolean;
  canonicalOverrideDisabled?: boolean;
}

export interface DropshipPlanAccessDecision {
  includesDropship: boolean;
  source: DropshipPlanAccessSource;
}

/**
 * Mirrors `shellz-club-app/server/domain/dropship-plan-access.ts` 1-to-1 so
 * membership eligibility never drifts between `cardshellz.com` and `.ops`.
 */
export function resolveDropshipPlanAccess(
  input: ResolveDropshipPlanAccessInput,
): DropshipPlanAccessDecision {
  if (input.canonicalOverrideDisabled === true) {
    return { includesDropship: false, source: "canonical_override" };
  }
  if (input.canonicalChannelEnabled !== null) {
    return {
      includesDropship: input.canonicalChannelEnabled === true,
      source: "canonical_channel",
    };
  }
  if (!input.legacyGateConfigured) {
    return {
      includesDropship: input.legacyIncludesDropship === true,
      source: "legacy_fallback",
    };
  }
  return {
    includesDropship: false,
    source: "unconfigured",
  };
}

export interface DropshipAuthenticatedPrincipal {
  memberId: string;
  cardShellzEmail: string;
  hasPasskey: boolean;
  authMethod: DropshipAuthMethod;
}

export interface DropshipSessionPrincipal extends DropshipAuthenticatedPrincipal {
  authIdentityId: number;
  entitlementStatus: Extract<DropshipEntitlementStatus, "active" | "grace">;
  authenticatedAt: string;
}

export interface DropshipSensitiveActionProofLike {
  method: DropshipStepUpMethod;
  expiresAt: string | Date;
}

export type DropshipSensitiveActionProofEvaluation =
  | { valid: true }
  | {
      valid: false;
      reason: "missing_or_expired";
      requiredMethod?: DropshipStepUpMethod;
      proofMethod?: DropshipStepUpMethod;
    }
  | {
      valid: false;
      reason: "method_mismatch";
      requiredMethod: DropshipStepUpMethod;
      proofMethod: DropshipStepUpMethod;
    };

export const DROPSHIP_PASSWORD_MIN_LENGTH = 12;
export const DROPSHIP_PASSWORD_MAX_LENGTH = 256;
export const DROPSHIP_EMAIL_CHALLENGE_MAX_ATTEMPTS = 5;
export const DROPSHIP_SENSITIVE_ACTION_PROOF_TTL_MINUTES = 10;

export interface DropshipMembershipEntitlementInput {
  memberId: string;
  memberEmail: string | null;
  memberStatus: string | null;
  subscriptionId: string | null;
  subscriptionStatus: string | null;
  billingStatus: string | null;
  cycleEndsAt?: Date | string | null;
  planId: string | null;
  planName: string | null;
  planIncludesDropship: boolean | null;
  planIsActive: boolean | null;
  now?: Date;
}

export interface DropshipMembershipEntitlementResult {
  memberId: string;
  cardShellzEmail: string | null;
  planId: string | null;
  planName: string | null;
  subscriptionId: string | null;
  includesDropship: boolean;
  status: DropshipEntitlementStatus;
  reasonCode: string;
}

export function normalizeCardShellzEmail(email: string): string {
  const normalized = email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) {
    throw new DropshipError("INVALID_CARD_SHELLZ_EMAIL", "Card Shellz account email is invalid.", {
      email,
    });
  }

  return normalized;
}

export function assertDropshipPasswordPolicy(password: string): void {
  if (
    password.length < DROPSHIP_PASSWORD_MIN_LENGTH ||
    password.length > DROPSHIP_PASSWORD_MAX_LENGTH
  ) {
    throw new DropshipError("DROPSHIP_PASSWORD_POLICY_FAILED", "Password does not meet length requirements.", {
      minLength: DROPSHIP_PASSWORD_MIN_LENGTH,
      maxLength: DROPSHIP_PASSWORD_MAX_LENGTH,
    });
  }

  if (!/[a-z]/.test(password) || !/[A-Z]/.test(password) || !/[0-9]/.test(password)) {
    throw new DropshipError(
      "DROPSHIP_PASSWORD_POLICY_FAILED",
      "Password must include uppercase, lowercase, and numeric characters.",
    );
  }
}

export function resolveSensitiveActionStepUp(
  principal: DropshipAuthenticatedPrincipal,
  action: DropshipSensitiveAction,
): DropshipStepUpMethod {
  if (!dropshipSensitiveActionEnum.includes(action)) {
    throw new DropshipError("UNKNOWN_DROPSHIP_SENSITIVE_ACTION", "Sensitive action is not recognized.", {
      action,
    });
  }

  return principal.hasPasskey ? "passkey" : "email_mfa";
}

export function evaluateSensitiveActionProof(input: {
  principal: DropshipAuthenticatedPrincipal;
  action: DropshipSensitiveAction;
  proof: DropshipSensitiveActionProofLike | null | undefined;
  now: Date;
}): DropshipSensitiveActionProofEvaluation {
  const requiredMethod = resolveSensitiveActionStepUp(input.principal, input.action);
  if (!input.proof) {
    return { valid: false, reason: "missing_or_expired", requiredMethod };
  }

  const expiresAt = input.proof.expiresAt instanceof Date
    ? input.proof.expiresAt
    : new Date(input.proof.expiresAt);
  if (!Number.isFinite(expiresAt.getTime()) || expiresAt.getTime() <= input.now.getTime()) {
    return {
      valid: false,
      reason: "missing_or_expired",
      requiredMethod,
      proofMethod: input.proof.method,
    };
  }

  if (input.proof.method !== requiredMethod) {
    return {
      valid: false,
      reason: "method_mismatch",
      requiredMethod,
      proofMethod: input.proof.method,
    };
  }

  return { valid: true };
}

export function evaluateDropshipMembershipEntitlement(
  input: DropshipMembershipEntitlementInput,
): DropshipMembershipEntitlementResult {
  const includesDropship = input.planIncludesDropship === true;
  const planActive = input.planIsActive !== false;
  const memberStatus = (input.memberStatus || "active").toLowerCase();
  const subscriptionStatus = (input.subscriptionStatus || "").toLowerCase();
  const billingStatus = (input.billingStatus || "").toLowerCase();

  if (memberStatus === "suspended" || memberStatus === "disabled" || memberStatus === "closed") {
    return buildEntitlementResult(input, includesDropship, "suspended", "MEMBER_SUSPENDED");
  }

  if (!includesDropship || !planActive) {
    return buildEntitlementResult(input, includesDropship, "not_entitled", "PLAN_NOT_DROPSHIP_ENABLED");
  }

  if (!input.subscriptionId) {
    return buildEntitlementResult(input, includesDropship, "lapsed", "NO_ACTIVE_SUBSCRIPTION");
  }

  if (subscriptionStatus === "paused" || billingStatus === "paused") {
    return buildEntitlementResult(input, includesDropship, "suspended", "SUBSCRIPTION_PAUSED");
  }

  if (billingStatus === "unpaid" || billingStatus === "cancelled") {
    return buildEntitlementResult(
      input,
      includesDropship,
      "lapsed",
      subscriptionStatus === "active" || subscriptionStatus === "pending_cancellation" || subscriptionStatus === "pending_downgrade"
        ? "BILLING_UNPAID"
        : "SUBSCRIPTION_NOT_ACTIVE",
    );
  }

  const isInActiveCycleStatus =
    subscriptionStatus === "active"
    || subscriptionStatus === "pending_cancellation"
    || subscriptionStatus === "pending_downgrade";

  if (isInActiveCycleStatus && input.cycleEndsAt !== undefined && input.cycleEndsAt !== null) {
    if (!input.now) {
      throw new DropshipError(
        "DROPSHIP_ENTITLEMENT_CLOCK_REQUIRED",
        "Deterministic reference timestamp is required when evaluating subscription cycle expiry.",
      );
    }
    const cycleEnd = input.cycleEndsAt instanceof Date
      ? input.cycleEndsAt
      : new Date(input.cycleEndsAt);
    if (!Number.isFinite(cycleEnd.getTime()) || cycleEnd.getTime() <= input.now.getTime()) {
      return buildEntitlementResult(input, includesDropship, "lapsed", "SUBSCRIPTION_CYCLE_EXPIRED");
    }
  }

  if (isInActiveCycleStatus && (billingStatus === "current" || billingStatus === "")) {
    return buildEntitlementResult(input, includesDropship, "active", "ENTITLED");
  }

  if (isInActiveCycleStatus && billingStatus === "past_due") {
    return buildEntitlementResult(input, includesDropship, "grace", "BILLING_PAST_DUE_GRACE");
  }

  return buildEntitlementResult(input, includesDropship, "lapsed", "SUBSCRIPTION_NOT_ACTIVE");
}

function buildEntitlementResult(
  input: DropshipMembershipEntitlementInput,
  includesDropship: boolean,
  status: DropshipEntitlementStatus,
  reasonCode: string,
): DropshipMembershipEntitlementResult {
  return {
    memberId: input.memberId,
    cardShellzEmail: input.memberEmail ? normalizeCardShellzEmail(input.memberEmail) : null,
    planId: input.planId,
    planName: input.planName,
    subscriptionId: input.subscriptionId,
    includesDropship,
    status,
    reasonCode,
  };
}
