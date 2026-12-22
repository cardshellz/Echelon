import { z } from "zod";
import { configuredShopifyTestStore } from "./shopify-test-store";
import type { DropshipMembershipEntitlementResult } from "./auth";

const identifier = z.string().min(1).max(255).regex(/^[a-zA-Z0-9_-]+$/);
const grantSchema = z.object({
  vendorId: z.number().int().positive().max(2_147_483_647),
  memberId: identifier,
  membershipSubscriptionId: identifier,
  dropshipPlanId: identifier,
}).strict();

export const QA_ACCESS_REASON = "INTERNAL_QA_ACCESS";
export type QaAccessGrant = z.infer<typeof grantSchema>;

/** An operator must separately authorize an existing QA vendor. A QA marker,
 * a Shopify target or an active storefront subscription alone never grants access. */
export function configuredQaAccess(env: NodeJS.ProcessEnv): QaAccessGrant | null {
  const raw = env.DROPSHIP_QA_ACCESS;
  if (!raw || raw.length > 1024) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    // Reject malformed authorization without logging its contents.
    return null;
  }
  const grant = grantSchema.safeParse(value);
  if (!grant.success || configuredShopifyTestStore(env)?.vendorId !== grant.data.vendorId) return null;
  return grant.data;
}

export interface QaMembershipCandidate {
  subscription: Record<string, unknown>;
  plan: Record<string, unknown> | null;
}

/** This is an operator entitlement, never a paid subscription. Keep the .ops
 * plan for pricing. Never copy the storefront subscription into a billing link. */
export function resolveQaAccess(input: {
  grant: QaAccessGrant;
  normal: DropshipMembershipEntitlementResult;
  memberStatus: string | null;
  vendor: { id: number; member_id: string; status: string; qa: unknown; standing_reason: string | null };
  subscriptions: readonly QaMembershipCandidate[];
  channelEnabled: boolean;
}): DropshipMembershipEntitlementResult | null {
  const { grant, normal, vendor, subscriptions } = input;
  if (normal.memberId !== grant.memberId || normal.status !== "lapsed" || !normal.includesDropship
    || normal.planId !== grant.dropshipPlanId || !normal.subscriptionId || !normal.cardShellzEmail
    || input.memberStatus !== "active" || !input.channelEnabled
    || vendor.id !== grant.vendorId || vendor.member_id !== grant.memberId || vendor.qa !== true
    || !["lapsed", "onboarding", "active"].includes(vendor.status) || vendor.standing_reason !== null) return null;

  const historical = subscriptions.find(row => row.subscription.id === normal.subscriptionId);
  if (historical?.plan?.is_active !== true || historical.plan.id !== grant.dropshipPlanId
    || historical.plan.exclusivity_group !== "dropship"
    || historical.subscription.member_id !== grant.memberId || historical.subscription.plan_id !== grant.dropshipPlanId
    || historical.subscription.status !== "downgraded" || historical.subscription.billing_status !== "current"
    || historical.subscription.scheduled_plan_id !== null) return null;
  // A current, delinquent, paused or scheduled add-on must resolve through normal billing.
  if (subscriptions.some(({ plan, subscription }) => plan?.exclusivity_group === "dropship"
    && (!["downgraded", "cancelled", "expired", "upgraded"].includes(String(subscription.status))
      || subscription.scheduled_plan_id !== null))) return null;
  const membership = subscriptions.find(row => row.subscription.id === grant.membershipSubscriptionId);
  if (membership?.plan?.is_active !== true || membership.plan.exclusivity_group !== "storefront_membership"
    || membership.plan.id !== membership.subscription.plan_id || membership.subscription.member_id !== grant.memberId
    || membership.subscription.billing_interval !== "lifetime" || membership.subscription.cycle_ends_at !== null
    || membership.subscription.scheduled_plan_id !== null || membership.subscription.status !== "active"
    || membership.subscription.billing_status !== "current") return null;

  return { ...normal, subscriptionId: null, status: "active", reasonCode: QA_ACCESS_REASON };
}
