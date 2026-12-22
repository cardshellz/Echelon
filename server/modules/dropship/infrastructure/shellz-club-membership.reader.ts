import type { Pool, PoolClient } from "pg";
import { pool as defaultPool } from "../../../db";
import type {
  DropshipEntitlementSnapshot,
  DropshipMemberIdentity,
} from "../application";
import type { DropshipClock } from "../application/dropship-ports";
import { configuredQaAccess, resolveQaAccess } from "../domain/qa-site-access";
import {
  evaluateDropshipMembershipEntitlement,
  normalizeCardShellzEmail,
  resolveDropshipPlanAccess,
} from "../domain/auth";

interface MemberJsonRow {
  member: Record<string, unknown>;
}

interface SubscriptionPlanJsonRow {
  subscription: Record<string, unknown>;
  plan: Record<string, unknown> | null;
}

interface PlanChannelAccessRow {
  plan_id: string;
  channel_id: number;
  enabled: boolean | null;
  channel_name: string | null;
  channel_provider: string | null;
  channel_status: string | null;
}

interface AppSettingsRow {
  settings: Record<string, unknown>;
}

const MAX_MEMBER_SUBSCRIPTIONS = 50;
const defaultMembershipClock: DropshipClock = {
  now: () => new Date(),
};

/**
 * Canonical `.ops` membership reader (`DRP-R03`).
 *
 * Centralizes reads from `membership.members`, `membership.member_subscriptions`,
 * `membership.plans`, and `membership.plan_channel_access` so `.ops` auth, SSO,
 * onboarding, and hourly standing reconciliation share identical plan-access and
 * subscription-cycle semantics with `shellz-club-app`.
 */
export class PgShellzClubMembershipReader {
  constructor(
    private readonly dbPool: Pool = defaultPool,
    private readonly clock: DropshipClock = defaultMembershipClock,
  ) {}

  async resolveMemberByCardShellzEmail(email: string): Promise<DropshipMemberIdentity | null> {
    const normalizedEmail = normalizeCardShellzEmail(email);
    const client = await this.dbPool.connect();
    try {
      const result = await client.query<MemberJsonRow>(
        `SELECT to_jsonb(m) AS member
         FROM membership.members m
         WHERE LOWER(m.email) = LOWER($1)
         LIMIT 1`,
        [normalizedEmail],
      );
      const member = result.rows[0]?.member;
      if (!member) return null;
      const memberEmail = readOptionalString(member.email);
      const memberId = readOptionalString(member.id);
      if (!memberId || !memberEmail) return null;
      return {
        memberId,
        cardShellzEmail: normalizeCardShellzEmail(memberEmail),
        memberStatus: readOptionalString(member.status),
      };
    } finally {
      client.release();
    }
  }

  async getEntitlementByMemberId(
    memberId: string,
    options: { now?: Date } = {},
  ): Promise<DropshipEntitlementSnapshot | null> {
    const evaluatedAt = options.now ?? this.clock.now();
    const client = await this.dbPool.connect();
    try {
      return await this.getEntitlementByMemberIdWithClient(client, memberId, evaluatedAt);
    } finally {
      client.release();
    }
  }

  async getEntitlementByMemberIdWithClient(
    client: Pick<PoolClient, "query">,
    memberId: string,
    evaluatedAt: Date = this.clock.now(),
  ): Promise<DropshipEntitlementSnapshot | null> {
    const memberResult = await client.query<MemberJsonRow>(
      `SELECT to_jsonb(m) AS member
       FROM membership.members m
       WHERE m.id::text = $1
       LIMIT 1`,
      [memberId],
    );
    const member = memberResult.rows[0]?.member;
    if (!member) return null;

    const resolvedMemberId = readOptionalString(member.id) ?? memberId;
    const memberEmail = readOptionalString(member.email);
    const memberStatus = readOptionalString(member.status);

    const subscriptionsResult = await client.query<SubscriptionPlanJsonRow>(
      `SELECT
         to_jsonb(ms) AS subscription,
         CASE WHEN p.id IS NULL THEN NULL ELSE to_jsonb(p) END AS plan
       FROM membership.member_subscriptions ms
       LEFT JOIN membership.plans p ON p.id::text = ms.plan_id::text
       WHERE ms.member_id::text = $1
       ORDER BY
         CASE
           WHEN COALESCE(LOWER(to_jsonb(ms)->>'status'), 'active') IN ('active', 'pending_downgrade', 'pending_cancellation') THEN 0
           ELSE 1
         END,
         CASE
           WHEN COALESCE(LOWER(to_jsonb(p)->>'includes_dropship'), 'false') = 'true' THEN 0
           ELSE 1
         END,
         COALESCE((NULLIF(to_jsonb(ms)->>'created_at', ''))::timestamptz, to_timestamp(0)) DESC
       LIMIT $2`,
      [resolvedMemberId, MAX_MEMBER_SUBSCRIPTIONS],
    );

    if (subscriptionsResult.rows.length === 0) {
      const evaluated = evaluateDropshipMembershipEntitlement({
        memberId: resolvedMemberId,
        memberEmail,
        memberStatus,
        subscriptionId: null,
        subscriptionStatus: null,
        billingStatus: null,
        cycleEndsAt: null,
        planId: null,
        planName: null,
        planIncludesDropship: true,
        planIsActive: true,
        now: evaluatedAt,
      });
      return toSnapshot(evaluated);
    }

    const planIds = [...new Set(
      subscriptionsResult.rows
        .map((row) => readOptionalString(row.subscription.plan_id))
        .filter((value): value is string => value !== null),
    )];

    const channelGate = await loadChannelGateContext(client, planIds);

    const candidates = subscriptionsResult.rows.map((row, index) => {
      const sub = row.subscription;
      const plan = row.plan;
      const planId = readOptionalString(sub.plan_id);
      const legacyIncludesDropship = readOptionalBoolean(plan?.includes_dropship) === true;
      const planIsActive = readOptionalBoolean(plan?.is_active) ?? true;
      const canonicalAccess = planId ? channelGate.canonicalByPlanId.get(planId) ?? null : null;
      const planAccess = resolveDropshipPlanAccess({
        canonicalChannelEnabled: canonicalAccess?.enabled ?? null,
        legacyIncludesDropship,
        legacyGateConfigured: channelGate.legacyGateConfigured,
        canonicalOverrideDisabled: canonicalAccess?.overrideDisabled === true,
      });

      const evaluated = evaluateDropshipMembershipEntitlement({
        memberId: resolvedMemberId,
        memberEmail,
        memberStatus,
        subscriptionId: readOptionalString(sub.id),
        subscriptionStatus: readOptionalString(sub.status) ?? "active",
        billingStatus: readOptionalString(sub.billing_status) ?? "current",
        cycleEndsAt: readOptionalString(sub.cycle_ends_at),
        planId,
        planName: readOptionalString(plan?.name),
        planIncludesDropship: planAccess.includesDropship,
        planIsActive,
        now: evaluatedAt,
      });

      const createdAtMs = parseOptionalTimestampMs(sub.created_at) ?? 0;
      return {
        evaluated,
        rank: entitlementPriorityRank(evaluated.status, evaluated.includesDropship),
        createdAtMs,
        index,
      };
    });

    candidates.sort((left, right) => {
      if (left.rank !== right.rank) return left.rank - right.rank;
      if (left.createdAtMs !== right.createdAtMs) return right.createdAtMs - left.createdAtMs;
      return left.index - right.index;
    });

    const normal = candidates[0].evaluated;
    const grant = configuredQaAccess(process.env);
    if (grant?.memberId === resolvedMemberId && normal.status === "lapsed"
      && subscriptionsResult.rows.length < MAX_MEMBER_SUBSCRIPTIONS) {
      const vendor = await client.query<Parameters<typeof resolveQaAccess>[0]["vendor"]>(
        `SELECT id, member_id, status, standing_reason, metadata -> 'isQaTestAccount' AS qa
         FROM dropship.dropship_vendors WHERE id = $1 AND member_id = $2`,
        [grant.vendorId, resolvedMemberId],
      );
      if (vendor.rows.length === 1) {
        const qa = resolveQaAccess({
          grant, normal, memberStatus, vendor: vendor.rows[0], subscriptions: subscriptionsResult.rows,
          channelEnabled: channelGate.canonicalByPlanId.get(grant.dropshipPlanId)?.enabled === true,
        });
        if (qa) return toSnapshot(qa);
      }
    }
    return toSnapshot(normal);
  }
}

function entitlementPriorityRank(status: DropshipEntitlementSnapshot["status"], includesDropship: boolean): number {
  if (status === "active") return 0;
  if (status === "grace") return 1;
  if (status === "suspended" && includesDropship) return 2;
  if (status === "lapsed" && includesDropship) return 3;
  if (status === "suspended") return 4;
  if (status === "lapsed") return 5;
  return 6;
}

async function loadChannelGateContext(
  client: Pick<PoolClient, "query">,
  planIds: readonly string[],
): Promise<{
  legacyGateConfigured: boolean;
  canonicalByPlanId: ReadonlyMap<string, { enabled: boolean | null; overrideDisabled: boolean }>;
}> {
  if (planIds.length === 0) {
    return { legacyGateConfigured: false, canonicalByPlanId: new Map() };
  }

  const probe = await client.query<{
    has_channel_access: string | null;
    has_channels: string | null;
    has_app_settings: string | null;
  }>(
    `SELECT
       to_regclass('membership.plan_channel_access')::text AS has_channel_access,
       to_regclass('channels.channels')::text AS has_channels,
       to_regclass('public.app_settings')::text AS has_app_settings`,
  );
  const relations = probe.rows[0];
  let configuredChannelId: number | null = null;
  let legacyFallbackEnabled = true;

  if (relations?.has_app_settings) {
    const settingsRes = await client.query<AppSettingsRow>(
      `SELECT to_jsonb(s) AS settings FROM public.app_settings s LIMIT 2`,
    );
    if (settingsRes.rows.length === 1) {
      const settings = settingsRes.rows[0].settings ?? {};
      const rawChannelId = Number(settings.dropship_channel_id);
      if (Number.isSafeInteger(rawChannelId) && rawChannelId > 0) {
        configuredChannelId = rawChannelId;
      }
      if (typeof settings.dropship_channel_gate_legacy_fallback === "boolean") {
        legacyFallbackEnabled = settings.dropship_channel_gate_legacy_fallback;
      }
    }
  }

  if (!relations?.has_channel_access || !relations?.has_channels) {
    return {
      legacyGateConfigured: configuredChannelId !== null && !legacyFallbackEnabled,
      canonicalByPlanId: new Map(),
    };
  }

  const accessRes = await client.query<PlanChannelAccessRow>(
    `SELECT
       a.plan_id::text AS plan_id,
       a.channel_id,
       a.enabled,
       c.name AS channel_name,
       c.provider AS channel_provider,
       c.status AS channel_status
     FROM membership.plan_channel_access a
     INNER JOIN channels.channels c ON c.id = a.channel_id
     WHERE a.plan_id::text = ANY($1::text[])`,
    [planIds],
  );

  const canonicalByPlanId = new Map<string, { enabled: boolean | null; overrideDisabled: boolean }>();
  for (const planId of planIds) {
    const rows = accessRes.rows.filter((row) => row.plan_id === planId);
    const matchingRows = rows.filter((row) => {
      const channelActive = ["", "active"].includes(String(row.channel_status ?? "").trim().toLowerCase());
      if (!channelActive) return false;
      if (configuredChannelId !== null) return row.channel_id === configuredChannelId;
      return String(row.channel_provider ?? "").trim().toLowerCase() === "dropship"
        || String(row.channel_name ?? "").trim().toLowerCase().includes("dropship");
    });

    if (matchingRows.length === 0) {
      canonicalByPlanId.set(planId, { enabled: null, overrideDisabled: false });
      continue;
    }
    const anyEnabled = matchingRows.some((row) => row.enabled === true);
    const explicitlyDisabled = !anyEnabled && matchingRows.some((row) => row.enabled === false);
    canonicalByPlanId.set(planId, {
      enabled: anyEnabled ? true : (explicitlyDisabled ? false : null),
      overrideDisabled: explicitlyDisabled,
    });
  }

  return {
    legacyGateConfigured: configuredChannelId !== null && !legacyFallbackEnabled,
    canonicalByPlanId,
  };
}

function toSnapshot(evaluated: ReturnType<typeof evaluateDropshipMembershipEntitlement>): DropshipEntitlementSnapshot {
  return {
    memberId: evaluated.memberId,
    cardShellzEmail: evaluated.cardShellzEmail,
    planId: evaluated.planId,
    planName: evaluated.planName,
    subscriptionId: evaluated.subscriptionId,
    includesDropship: evaluated.includesDropship,
    status: evaluated.status,
    reasonCode: evaluated.reasonCode,
  };
}

function readOptionalString(value: unknown): string | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return null;
}

function readOptionalBoolean(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function parseOptionalTimestampMs(value: unknown): number | null {
  if (value instanceof Date && Number.isFinite(value.getTime())) {
    return value.getTime();
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}
