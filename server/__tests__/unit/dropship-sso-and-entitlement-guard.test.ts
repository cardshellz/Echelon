import { readdirSync, readFileSync, statSync } from "node:fs";
import { relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  evaluateDropshipMembershipEntitlement,
  resolveDropshipPlanAccess,
} from "../../modules/dropship/domain/auth";
import { resolveDropshipMembershipStandingSync } from "../../modules/dropship/domain/vendor-provisioning";
import {
  listingHoldStateFor,
  vendorOrderAdmissionFor,
} from "../../modules/dropship/domain/vendor-standing";
import {
  HmacDropshipSsoHandoffVerifier,
  signDropshipSsoHandoffToken,
} from "../../modules/dropship/infrastructure/dropship-sso-handoff";
import {
  DropshipAuthService,
  type DropshipAuthIdentityRecord,
  type DropshipAuthIdentityRepository,
} from "../../modules/dropship/application/dropship-auth-service";
import { PgShellzClubMembershipReader } from "../../modules/dropship/infrastructure/shellz-club-membership.reader";

const REPO_ROOT = process.cwd();
const DROPSHIP_ROOT = resolve(REPO_ROOT, "server/modules/dropship");
const ALLOWED_MEMBERSHIP_READERS = new Set([
  "server/modules/dropship/infrastructure/shellz-club-membership.reader.ts",
  "server/modules/dropship/infrastructure/shellz-club-product-cost.adapter.ts",
]);

function walkProductionTsFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry === "__tests__") continue;
    const fullPath = resolve(dir, entry);
    const stats = statSync(fullPath);
    if (stats.isDirectory()) {
      results.push(...walkProductionTsFiles(fullPath));
    } else if (entry.endsWith(".ts") && !entry.endsWith(".test.ts")) {
      results.push(fullPath);
    }
  }
  return results;
}

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/.*$/gm, "");
}

function containsMembershipSchemaSql(source: string): boolean {
  const code = stripComments(source);
  return /\bmembership\.(members|member_subscriptions|plans|plan_channel_access|plan_variant_overrides|plan_collection_exclusions|product_collections|plan_benefit_assignments|plan_benefits|plan_benefit_channel_policies)\b/i.test(code);
}

describe("Dropship Batch 3 SSO & Membership Entitlement Guards (DRP-R03)", () => {
  it("restricts membership.* SQL reads in dropship solely to the canonical membership and product-cost readers", () => {
    const violations: string[] = [];
    for (const filePath of walkProductionTsFiles(DROPSHIP_ROOT)) {
      const rel = relative(REPO_ROOT, filePath).replace(/\\/g, "/");
      const content = readFileSync(filePath, "utf8");
      if (containsMembershipSchemaSql(content) && !ALLOWED_MEMBERSHIP_READERS.has(rel)) {
        violations.push(rel);
      }
    }
    expect(violations).toEqual([]);

    // Prohibited vs permitted guard proof (DRP-R03):
    expect(containsMembershipSchemaSql("SELECT * FROM membership.member_subscriptions WHERE member_id = $1")).toBe(true);
    expect(containsMembershipSchemaSql("// membership.plans belongs to membership\nSELECT * FROM dropship.dropship_vendors")).toBe(false);
  });

  it("matches shellz-club-app resolveDropshipPlanAccess semantics 1-to-1", () => {
    expect(resolveDropshipPlanAccess({
      canonicalChannelEnabled: true,
      legacyIncludesDropship: true,
      legacyGateConfigured: false,
      canonicalOverrideDisabled: true,
    })).toEqual({ includesDropship: false, source: "canonical_override" });

    expect(resolveDropshipPlanAccess({
      canonicalChannelEnabled: true,
      legacyIncludesDropship: false,
      legacyGateConfigured: true,
    })).toEqual({ includesDropship: true, source: "canonical_channel" });

    expect(resolveDropshipPlanAccess({
      canonicalChannelEnabled: false,
      legacyIncludesDropship: true,
      legacyGateConfigured: false,
    })).toEqual({ includesDropship: false, source: "canonical_channel" });

    expect(resolveDropshipPlanAccess({
      canonicalChannelEnabled: null,
      legacyIncludesDropship: true,
      legacyGateConfigured: false,
    })).toEqual({ includesDropship: true, source: "legacy_fallback" });

    expect(resolveDropshipPlanAccess({
      canonicalChannelEnabled: null,
      legacyIncludesDropship: true,
      legacyGateConfigured: true,
    })).toEqual({ includesDropship: false, source: "unconfigured" });
  });

  it("evaluates pending_cancellation, cycle_ends_at expiry, and unpaid billing deterministically", () => {
    const now = new Date("2026-11-29T16:00:00.000Z");
    const base = {
      memberId: "mem-1",
      memberEmail: "seller@cardshellz.test",
      memberStatus: "active",
      subscriptionId: "sub-1",
      subscriptionStatus: "pending_cancellation",
      billingStatus: "current",
      planId: "ops-plan",
      planName: ".ops",
      planIncludesDropship: true,
      planIsActive: true,
      now,
    };

    expect(evaluateDropshipMembershipEntitlement({
      ...base,
      cycleEndsAt: "2026-11-30T00:00:00.000Z",
    })).toMatchObject({ status: "active", reasonCode: "ENTITLED" });

    expect(evaluateDropshipMembershipEntitlement({
      ...base,
      cycleEndsAt: "2026-11-29T16:00:00.000Z",
    })).toMatchObject({ status: "lapsed", reasonCode: "SUBSCRIPTION_CYCLE_EXPIRED" });

    expect(evaluateDropshipMembershipEntitlement({
      ...base,
      subscriptionStatus: "active",
      billingStatus: "unpaid",
    })).toMatchObject({ status: "lapsed", reasonCode: "BILLING_UNPAID" });
  });

  it("enforces Option A <=60s signed single-use SSO handoff tokens without granting step-up MFA proofs", async () => {
    const secret = "s".repeat(48);
    const now = new Date("2026-11-29T16:00:00.000Z");
    const iat = Math.floor(now.getTime() / 1000);
    const verifier = new HmacDropshipSsoHandoffVerifier(secret);

    const validToken = signDropshipSsoHandoffToken({
      iss: "shellz-club-app",
      aud: "cardshellz-ops",
      memberId: "mem-sso-1",
      email: "Seller@CardShellz.test",
      jti: "nonce_0123456789abcdef",
      iat,
      exp: iat + 60,
    }, secret);

    // Forged signature must fail closed.
    expect(() => verifier.verify({
      token: `${validToken.slice(0, -2)}zz`,
      now,
    })).toThrowError(/Invalid Card Shellz sign-in token/);

    // Expired token must fail closed.
    expect(() => verifier.verify({
      token: validToken,
      now: new Date((iat + 61) * 1000),
    })).toThrowError(/expired/i);

    // >60s TTL cannot be minted.
    expect(() => signDropshipSsoHandoffToken({
      iss: "shellz-club-app",
      aud: "cardshellz-ops",
      memberId: "mem-sso-1",
      email: "seller@cardshellz.test",
      jti: "nonce_over_sixty_seconds",
      iat,
      exp: iat + 61,
    }, secret)).toThrowError(/between 1 and 60 seconds/);

    const consumedJtis = new Set<string>();
    let savedIdentity: DropshipAuthIdentityRecord | null = null;
    const repo: DropshipAuthIdentityRepository = {
      findAuthIdentityByMemberId: async () => savedIdentity,
      findAuthIdentityByPrimaryEmail: async () => savedIdentity,
      upsertEmailVerifiedIdentity: async (input) => {
        savedIdentity = {
          authIdentityId: 501,
          memberId: input.memberId,
          primaryEmail: input.cardShellzEmail,
          passwordHash: null,
          passwordHashAlgorithm: null,
          status: "active",
          passkeyEnrolledAt: null,
        };
        return savedIdentity;
      },
      upsertPasswordIdentity: async () => {
        throw new Error("unexpected");
      },
      touchLastLogin: async () => undefined,
      consumeSsoHandoffNonce: async (input) => {
        if (consumedJtis.has(input.jti)) return false;
        consumedJtis.add(input.jti);
        return true;
      },
      createEmailChallenge: async () => {
        throw new Error("unexpected");
      },
      consumeLatestEmailChallenge: async () => {
        throw new Error("unexpected");
      },
    };

    const authService = new DropshipAuthService({
      identity: {
        resolveMemberByCardShellzEmail: async () => ({
          memberId: "mem-sso-1",
          cardShellzEmail: "seller@cardshellz.test",
          memberStatus: "active",
        }),
      },
      entitlement: {
        getEntitlementByMemberId: async () => ({
          memberId: "mem-sso-1",
          cardShellzEmail: "seller@cardshellz.test",
          planId: "ops-plan",
          planName: ".ops",
          subscriptionId: "sub-1",
          includesDropship: true,
          status: "active",
          reasonCode: "ENTITLED",
        }),
      },
      authIdentities: repo,
      passwordHasher: {
        algorithm: "test",
        hash: async (p) => p,
        verify: async () => false,
      },
      emailSender: { sendVerificationCode: async () => undefined },
      codeGenerator: { generateCode: () => "123456" },
      clock: { now: () => now },
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
      challengeSecret: "c".repeat(32),
      ssoHandoffVerifier: verifier,
    });

    const principal = await authService.exchangeSsoHandoff({ token: validToken });
    expect(principal).toMatchObject({
      authIdentityId: 501,
      memberId: "mem-sso-1",
      cardShellzEmail: "seller@cardshellz.test",
      authMethod: "sso_handoff",
      entitlementStatus: "active",
    });

    // Replay of the exact same single-use token must fail closed.
    await expect(authService.exchangeSsoHandoff({ token: validToken })).rejects.toMatchObject({
      code: "DROPSHIP_SSO_TOKEN_REPLAYED",
    });
  });

  it("enforces the 72h membership_grace pause, order hold, zero-qty listing hold, renewal resume, and 72h lapse", () => {
    const t0 = new Date("2026-11-29T12:00:00.000Z");
    const enterGrace = resolveDropshipMembershipStandingSync({
      currentStatus: "active",
      currentStandingReason: null,
      currentPausedAt: null,
      currentMembershipGraceEndsAt: null,
      entitlementStatus: "grace",
      checkedAt: t0,
    });
    expect(enterGrace).toEqual({
      status: "paused",
      standingReason: "membership_grace",
      pausedAt: t0,
      membershipGraceEndsAt: new Date("2026-12-02T12:00:00.000Z"),
      bumpStandingRevision: true,
    });
    expect(vendorOrderAdmissionFor({ status: enterGrace.status, standingReason: enterGrace.standingReason })).toBe("hold");
    expect(listingHoldStateFor(enterGrace.status)).toBe("held");

    // Renewal within 72h resumes cleanly to active.
    const renewed = resolveDropshipMembershipStandingSync({
      currentStatus: enterGrace.status,
      currentStandingReason: enterGrace.standingReason,
      currentPausedAt: enterGrace.pausedAt,
      currentMembershipGraceEndsAt: enterGrace.membershipGraceEndsAt,
      entitlementStatus: "active",
      checkedAt: new Date("2026-11-30T12:00:00.000Z"),
    });
    expect(renewed).toEqual({
      status: "active",
      standingReason: null,
      pausedAt: null,
      membershipGraceEndsAt: null,
      bumpStandingRevision: true,
    });

    // Expiry at 72h transitions to lapsed with standing_reason cleared and listings still held at zero.
    const expired = resolveDropshipMembershipStandingSync({
      currentStatus: enterGrace.status,
      currentStandingReason: enterGrace.standingReason,
      currentPausedAt: enterGrace.pausedAt,
      currentMembershipGraceEndsAt: enterGrace.membershipGraceEndsAt,
      entitlementStatus: "grace",
      checkedAt: new Date("2026-12-02T12:00:00.000Z"),
    });
    expect(expired).toEqual({
      status: "lapsed",
      standingReason: null,
      pausedAt: null,
      membershipGraceEndsAt: new Date("2026-12-02T12:00:00.000Z"),
      bumpStandingRevision: true,
    });
    expect(listingHoldStateFor(expired.status)).toBe("held");
  });

  it("resolves active .ops dropship entitlement when stacked alongside newer .club or Hobby Shop subscriptions", async () => {
    const now = new Date("2026-12-15T18:00:00.000Z");
    const reader = new PgShellzClubMembershipReader(undefined, { now: () => now });
    const queries: string[] = [];

    const fakeClient = {
      async query(sqlText: string) {
        queries.push(sqlText);
        if (sqlText.includes("FROM membership.members m")) {
          return {
            rows: [
              {
                member: {
                  id: "mem-stacked-1",
                  email: "stacked@cardshellz.com",
                  status: "active",
                },
              },
            ],
          };
        }
        if (sqlText.includes("FROM membership.member_subscriptions ms")) {
          return {
            rows: [
              {
                subscription: {
                  id: "sub-hobby-newest",
                  member_id: "mem-stacked-1",
                  plan_id: "plan-hobby",
                  status: "active",
                  billing_status: "current",
                  cycle_ends_at: null,
                  created_at: "2026-12-10T00:00:00.000Z",
                },
                plan: {
                  id: "plan-hobby",
                  name: "Hobby Shop",
                  includes_dropship: false,
                  is_active: true,
                },
              },
              {
                subscription: {
                  id: "sub-ops-older",
                  member_id: "mem-stacked-1",
                  plan_id: "plan-ops",
                  status: "active",
                  billing_status: "current",
                  cycle_ends_at: "2027-06-01T00:00:00.000Z",
                  created_at: "2026-06-01T00:00:00.000Z",
                },
                plan: {
                  id: "plan-ops",
                  name: ".ops",
                  includes_dropship: false,
                  is_active: true,
                },
              },
            ],
          };
        }
        if (sqlText.includes("to_regclass('membership.plan_channel_access')")) {
          return {
            rows: [
              {
                has_channel_access: "membership.plan_channel_access",
                has_channels: "channels.channels",
                has_app_settings: null,
              },
            ],
          };
        }
        if (sqlText.includes("FROM membership.plan_channel_access a")) {
          return {
            rows: [
              {
                plan_id: "plan-ops",
                channel_id: 9,
                enabled: true,
                channel_name: "Dropship (.ops)",
                channel_provider: "dropship",
                channel_status: "active",
              },
            ],
          };
        }
        return { rows: [] };
      },
    };

    const snapshot = await reader.getEntitlementByMemberIdWithClient(
      fakeClient as never,
      "mem-stacked-1",
      now,
    );

    expect(queries.some((q) => q.includes("ORDER BY"))).toBe(true);
    expect(snapshot).toMatchObject({
      memberId: "mem-stacked-1",
      status: "active",
      subscriptionId: "sub-ops-older",
      planId: "plan-ops",
      planName: ".ops",
      includesDropship: true,
    });
  });
});
