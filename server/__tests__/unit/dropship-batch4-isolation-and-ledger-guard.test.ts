import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  createOpsPortalHostBoundaryMiddleware,
  isAllowedOpsPortalApiPath,
} from "../../ops-portal-host-boundary";
import { evaluateDropshipMembershipEntitlement } from "../../modules/dropship/domain/auth";
import { DropshipStoreConnectionService } from "../../modules/dropship/application/dropship-store-connection-service";
import {
  dropshipVendorOrderListResponseSchema,
  dropshipVendorReturnDetailResponseSchema,
  dropshipVendorReturnListResponseSchema,
  dropshipVendorWalletResponseSchema,
} from "../../../shared/dropship/vendor-portal-redaction";
import { adaptWalletView } from "../../../client/src/lib/dropship-wallet-view-adapter";
import { isDropshipCostDetectionWorkerEnabled } from "../../modules/dropship/infrastructure/dropship-cost-detection-config";
import { isDropshipReturnsMaintenanceWorkerEnabled } from "../../modules/dropship/infrastructure/dropship-returns-maintenance-runner";
import { DEFAULT_SCHEDULER_LOCK_POOL_MAX } from "../../infrastructure/scheduler-lock";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..");

function walkProductionSourceFiles(dir: string): string[] {
  const results: string[] = [];
  if (!existsSync(dir)) return results;
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "dist" || entry === "__tests__") continue;
    const fullPath = join(dir, entry);
    const st = statSync(fullPath);
    if (st.isDirectory()) {
      results.push(...walkProductionSourceFiles(fullPath));
    } else if (
      /\.(ts|tsx|js|mjs)$/.test(entry)
      && !/\.(test|spec)\.(ts|tsx|js|mjs)$/.test(entry)
    ) {
      results.push(fullPath);
    }
  }
  return results;
}

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .map((line) => {
      const trimmed = line.trim();
      return trimmed.startsWith("//") ? "" : line;
    })
    .join("\n");
}

function resolveClientImport(fromFile: string, specifier: string): string | null {
  let base: string;
  if (specifier.startsWith("@/")) {
    base = join(repoRoot, "client", "src", specifier.slice(2));
  } else if (specifier.startsWith("@shared/")) {
    base = join(repoRoot, "shared", specifier.slice("@shared/".length));
  } else if (specifier.startsWith(".")) {
    base = resolve(dirname(fromFile), specifier);
  } else {
    return null;
  }

  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.js`,
    join(base, "index.ts"),
    join(base, "index.tsx"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
}

describe("Dropship Batch 4 Isolation, Sole Ledger Writer, Clock & DTO Fences", () => {
  it("enforces DropshipWalletLedgerWriter as the sole production writer to dropship_wallet_ledger (DRP-R01)", () => {
    const soleWriterRel = "server/modules/dropship/infrastructure/dropship-wallet-ledger.writer.ts";
    const roots = ["server", "scripts", "script", "shared"];
    const offendingFiles: string[] = [];

    const sqlWritePattern = /\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM|TRUNCATE(?:\s+TABLE)?)\s+(?:dropship\.)?dropship_wallet_ledger\b/i;
    const drizzleWritePattern = /\.\s*(?:insert|update|delete)\s*\(\s*dropshipWalletLedger\b/;

    for (const root of roots) {
      for (const file of walkProductionSourceFiles(join(repoRoot, root))) {
        const rel = relative(repoRoot, file).replace(/\\/g, "/");
        if (rel === soleWriterRel) continue;
        const cleaned = stripComments(readFileSync(file, "utf8"));
        if (sqlWritePattern.test(cleaned) || drizzleWritePattern.test(cleaned)) {
          offendingFiles.push(rel);
        }
      }
    }

    expect(offendingFiles).toEqual([]);
    expect(existsSync(join(repoRoot, soleWriterRel))).toBe(true);

    // Ensure no dynamic Drizzle helper in dropship passes a variable table into db/tx.insert/update/delete.
    const dynamicDrizzleWrites: string[] = [];
    const dynamicDrizzleRegex = /\b(?:db|tx|database|drizzle)\s*\.\s*(?:insert|update|delete)\s*\(\s*([A-Za-z_$][\w$]*)/g;
    for (const file of walkProductionSourceFiles(join(repoRoot, "server/modules/dropship"))) {
      const cleaned = stripComments(readFileSync(file, "utf8"));
      let match: RegExpExecArray | null;
      while ((match = dynamicDrizzleRegex.exec(cleaned)) !== null) {
        const ident = match[1]!;
        if (!ident.startsWith("dropship") && ident !== "omsOrders" && ident !== "orders") {
          dynamicDrizzleWrites.push(`${relative(repoRoot, file).replace(/\\/g, "/")}:${ident}`);
        }
      }
    }
    expect(dynamicDrizzleWrites).toEqual([]);
  });

  it("enforces zero ambient clock calls in dropship domain and clock-only defaults in application (DRP-R05)", () => {
    const ambientClockPattern = /\bnew\s+Date\s*\(\s*\)|\bDate\.now\s*\(/;
    const domainFiles = walkProductionSourceFiles(join(repoRoot, "server/modules/dropship/domain"));
    const domainViolations: string[] = [];
    for (const file of domainFiles) {
      const cleaned = stripComments(readFileSync(file, "utf8"));
      if (ambientClockPattern.test(cleaned)) {
        domainViolations.push(relative(repoRoot, file).replace(/\\/g, "/"));
      }
    }
    expect(domainViolations).toEqual([]);

    const appFiles = walkProductionSourceFiles(join(repoRoot, "server/modules/dropship/application"));
    const appViolations: string[] = [];
    for (const file of appFiles) {
      const cleaned = stripComments(readFileSync(file, "utf8"));
      const lines = cleaned.split("\n");
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (ambientClockPattern.test(line)) {
          // Permitted only inside explicit default Clock adapters: `now: () => new Date()`
          if (!/\bnow\s*:\s*\(\s*\)\s*=>\s*new\s+Date\s*\(\s*\)/.test(line)) {
            appViolations.push(`${relative(repoRoot, file).replace(/\\/g, "/")}:${i + 1}`);
          }
        }
      }
    }
    expect(appViolations).toEqual([]);

    expect(() =>
      evaluateDropshipMembershipEntitlement({
        memberId: "mem_1",
        memberEmail: "seller@example.com",
        memberStatus: "active",
        subscriptionId: "sub_1",
        subscriptionStatus: "pending_cancellation",
        billingStatus: "current",
        planId: "plan_ops",
        planName: "Pro Ops",
        planIncludesDropship: true,
        planIsActive: true,
        cycleEndsAt: new Date("2026-12-01T00:00:00.000Z"),
      }),
    ).toThrow(/DROPSHIP_ENTITLEMENT_CLOCK_REQUIRED|Deterministic reference timestamp/i);
  });

  it("isolates cardshellz.io at the Express host boundary and excludes all staff pages from ops.html (F-16)", () => {
    expect(isAllowedOpsPortalApiPath("/api/dropship/wallet")).toBe(true);
    expect(isAllowedOpsPortalApiPath("/api/dropship/auth/sso/exchange")).toBe(true);
    expect(isAllowedOpsPortalApiPath("/api/webhooks/stripe-dropship")).toBe(true);
    expect(isAllowedOpsPortalApiPath("/api/webhooks/dropship/stripe")).toBe(true);
    expect(isAllowedOpsPortalApiPath("/api/health")).toBe(true);

    expect(isAllowedOpsPortalApiPath("/api/orders")).toBe(false);
    expect(isAllowedOpsPortalApiPath("/api/oms/orders")).toBe(false);
    expect(isAllowedOpsPortalApiPath("/api/procurement/purchase-orders")).toBe(false);
    expect(isAllowedOpsPortalApiPath("/api/dropship/admin")).toBe(false);
    expect(isAllowedOpsPortalApiPath("/api/dropship/admin/returns")).toBe(false);
    expect(isAllowedOpsPortalApiPath("/api/dropship/../orders")).toBe(false);
    expect(isAllowedOpsPortalApiPath("/api/dropship/%2e%2e/orders")).toBe(false);

    const middleware = createOpsPortalHostBoundaryMiddleware();

    const invokeMiddleware = (hostname: string, originalUrl: string) => {
      let statusCode = 200;
      let body: unknown = null;
      const next = vi.fn();
      const req = { hostname, originalUrl, path: originalUrl.split("?")[0] } as any;
      const res = {
        status(code: number) {
          statusCode = code;
          return this;
        },
        json(payload: unknown) {
          body = payload;
          return this;
        },
      } as any;
      middleware(req, res, next);
      return { statusCode, body, nextCalled: next.mock.calls.length > 0 };
    };

    expect(invokeMiddleware("cardshellz.io", "/api/orders")).toEqual({
      statusCode: 404,
      body: { error: { code: "NOT_FOUND", message: "Not found." } },
      nextCalled: false,
    });
    expect(invokeMiddleware("www.cardshellz.io", "/api/dropship/admin/wallet/usdc/custody").statusCode).toBe(404);
    expect(invokeMiddleware("cardshellz.io", "/ws").statusCode).toBe(404);
    expect(invokeMiddleware("cardshellz.io", "/api/dropship/orders").nextCalled).toBe(true);
    expect(invokeMiddleware("cardshellz.io", "/wallet").nextCalled).toBe(true);
    expect(invokeMiddleware("app.cardshellz.com", "/api/orders").nextCalled).toBe(true);

    // Static import closure of client/src/ops-main.tsx must never pull in staff/WMS/OMS/procurement pages.
    const entry = join(repoRoot, "client/src/ops-main.tsx");
    expect(existsSync(entry)).toBe(true);
    expect(existsSync(join(repoRoot, "client/ops.html"))).toBe(true);

    const visited = new Set<string>();
    const queue = [entry];
    const importRegex = /(?:import|export)\s+(?:[^"']*?\s+from\s+)?["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)/g;

    while (queue.length > 0) {
      const current = queue.shift()!;
      if (visited.has(current)) continue;
      visited.add(current);
      const source = stripComments(readFileSync(current, "utf8"));
      let match: RegExpExecArray | null;
      importRegex.lastIndex = 0;
      while ((match = importRegex.exec(source)) !== null) {
        const spec = match[1] ?? match[2];
        if (!spec) continue;
        const resolved = resolveClientImport(current, spec);
        if (resolved && !visited.has(resolved)) {
          queue.push(resolved);
        }
      }
    }

    const leakedStaffPages = [...visited]
      .map((file) => relative(repoRoot, file).replace(/\\/g, "/"))
      .filter(
        (rel) =>
          rel.startsWith("client/src/pages/")
          && !rel.startsWith("client/src/pages/dropship/")
          && rel !== "client/src/pages/not-found.tsx",
      );
    expect(leakedStaffPages).toEqual([]);
  });

  it("redacts internal evidence, hashes, provider IDs, and staff identities from vendor DTOs while preserving Wallet UI compatibility (DRP-R10)", () => {
    const orderListParsed = dropshipVendorOrderListResponseSchema.parse({
      items: [
        {
          intakeId: 101,
          vendor: {
            vendorId: 7,
            memberId: "mem_1",
            businessName: "Marz Cards",
            email: "seller@example.com",
            status: "active",
            entitlementStatus: "active",
          },
          storeConnection: {
            storeConnectionId: 12,
            platform: "ebay",
            status: "connected",
            setupStatus: "ready",
            launchReady: true,
            externalDisplayName: "marzcards",
            shopDomain: null,
          },
          platform: "ebay",
          externalOrderId: "12-34567-89012",
          externalOrderNumber: "12-34567-89012",
          status: "accepted",
          paymentHoldExpiresAt: null,
          paymentHold: null,
          rejectionReason: null,
          cancellationStatus: null,
          omsOrderId: 505,
          receivedAt: new Date("2026-11-29T12:00:00.000Z"),
          acceptedAt: new Date("2026-11-29T12:01:00.000Z"),
          updatedAt: new Date("2026-11-29T12:01:00.000Z"),
          lineCount: 1,
          totalQuantity: 2,
          shipTo: { name: "Buyer", country: "US" },
          latestAuditEvent: {
            eventType: "order_accepted",
            severity: "info",
            createdAt: new Date("2026-11-29T12:01:00.000Z"),
            payload: {
              reason: "accepted",
              costEvidenceHash: "secret-cost-hash",
              rawPayload: { secret: true },
            },
          },
          rawPayload: { buyerSecret: "never-send" },
          payloadHash: "internal-hash",
        },
      ],
      total: 1,
      page: 1,
      limit: 50,
    });

    expect(orderListParsed.items[0]).not.toHaveProperty("rawPayload");
    expect(orderListParsed.items[0]).not.toHaveProperty("payloadHash");
    expect(orderListParsed.items[0]?.latestAuditEvent?.payload).toEqual({ reason: "accepted" });

    const returnDetailParsed = dropshipVendorReturnDetailResponseSchema.parse({
      rma: {
        rmaId: 44,
        rmaNumber: "RMA-2026-0044",
        vendorId: 7,
        vendorName: "Marz Cards",
        vendorEmail: "seller@example.com",
        storeConnectionId: 12,
        platform: "ebay",
        intakeId: 101,
        omsOrderId: 505,
        status: "credited",
        reasonCode: "damaged",
        faultCategory: "carrier",
        returnWindowDays: 30,
        labelSource: "marketplace",
        returnTrackingNumber: "1Z999AA10123456784",
        vendorNotes: "Box crushed",
        requestedAt: new Date("2026-11-29T13:00:00.000Z"),
        receivedAt: new Date("2026-11-29T14:00:00.000Z"),
        inspectedAt: new Date("2026-11-29T15:00:00.000Z"),
        creditedAt: new Date("2026-11-29T15:05:00.000Z"),
        updatedAt: new Date("2026-11-29T15:05:00.000Z"),
        policyVersionId: 1,
        idempotencyKey: "internal-idem-key",
        requestHash: "deadbeef".repeat(8),
        noInspectionEvidence: { internalNotes: "staff-only" },
        channelEvidence: { rawEbayReturn: true },
        itemCount: 1,
        totalQuantity: 1,
        items: [
          {
            rmaItemId: 1,
            rmaId: 44,
            productVariantId: 99,
            source: "order",
            orderLineIndex: 0,
            externalLineItemId: "line-1",
            manualDescription: null,
            exceptionReason: null,
            quantity: 1,
            status: "credited",
            requestedCreditCents: 1200,
            finalCreditCents: 1200,
            feeCents: 0,
            createdAt: new Date("2026-11-29T13:00:00.000Z"),
          },
        ],
        inspections: [
          {
            rmaInspectionId: 9,
            rmaId: 44,
            outcome: "approved",
            faultCategory: "carrier",
            notes: "Confirmed carrier crush",
            photos: [],
            creditCents: 1200,
            feeCents: 0,
            feeBreakdown: {},
            inspectedBy: "staff_user_secret_id",
            idempotencyKey: "insp-idem",
            requestHash: "abcd".repeat(16),
            createdAt: new Date("2026-11-29T15:00:00.000Z"),
          },
        ],
        walletLedger: [
          {
            ledgerEntryId: 800,
            type: "return_credit",
            status: "settled",
            amountCents: 1200,
            currency: "USD",
            availableBalanceAfterCents: 11200,
            pendingBalanceAfterCents: 0,
            rewardsBalanceAfterCents: 0,
            referenceType: "rma",
            referenceId: "44",
            idempotencyKey: "ledger-idem",
            externalTransactionId: "pi_secret_123",
            metadata: {
              autoReload: false,
              costEvidenceHash: "internal-cost-hash",
              settlementBreakdown: { secret: 1 },
            },
            createdAt: new Date("2026-11-29T15:05:00.000Z"),
            settledAt: new Date("2026-11-29T15:05:00.000Z"),
          },
        ],
      },
    });

    expect(returnDetailParsed.rma).not.toHaveProperty("idempotencyKey");
    expect(returnDetailParsed.rma).not.toHaveProperty("requestHash");
    expect(returnDetailParsed.rma).not.toHaveProperty("noInspectionEvidence");
    expect(returnDetailParsed.rma).not.toHaveProperty("channelEvidence");
    expect(returnDetailParsed.rma.inspections[0]).not.toHaveProperty("inspectedBy");
    expect(returnDetailParsed.rma.inspections[0]).not.toHaveProperty("requestHash");
    expect(returnDetailParsed.rma.walletLedger[0]).not.toHaveProperty("externalTransactionId");
    expect(returnDetailParsed.rma.walletLedger[0]).not.toHaveProperty("idempotencyKey");
    expect(returnDetailParsed.rma.walletLedger[0]?.metadata).toEqual({ autoReload: false });

    const returnListParsed = dropshipVendorReturnListResponseSchema.parse({
      items: [returnDetailParsed.rma],
      total: 1,
      page: 1,
      limit: 50,
    });
    expect(returnListParsed.items).toHaveLength(1);

    const walletParsed = dropshipVendorWalletResponseSchema.parse({
      wallet: {
        account: {
          walletAccountId: 5,
          vendorId: 7,
          availableBalanceCents: 25_000,
          pendingBalanceCents: 0,
          rewardsBalanceCents: 250,
          currency: "USD",
          status: "active",
        },
        autoReload: {
          autoReloadSettingId: 3,
          vendorId: 7,
          fundingMethodId: 11,
          enabled: true,
          minimumBalanceCents: 10_000,
          maxSingleReloadCents: 20_000,
          topUpAmountCents: 10_000,
          paymentHoldTimeoutMinutes: 1440,
          spendRewardsFirst: true,
          updatedAt: new Date("2026-11-29T12:00:00.000Z"),
        },
        fundingMethods: [
          {
            fundingMethodId: 11,
            rail: "stripe_card",
            status: "active",
            displayLabel: "Visa ending in 4242",
            isDefault: true,
            usdcWalletAddress: null,
            providerCustomerId: "cus_secret",
            providerPaymentMethodId: "pm_secret",
            createdAt: new Date("2026-11-29T10:00:00.000Z"),
            updatedAt: new Date("2026-11-29T10:00:00.000Z"),
          },
        ],
        recentLedger: [
          {
            ledgerEntryId: 801,
            type: "funding",
            status: "settled",
            amountCents: 10_000,
            currency: "USD",
            availableBalanceAfterCents: 25_000,
            pendingBalanceAfterCents: 0,
            rewardsBalanceAfterCents: 250,
            referenceType: "stripe_auto_reload",
            referenceId: "pi_secret_999",
            idempotencyKey: "secret-idem",
            externalTransactionId: "pi_secret_999",
            fundingMethodId: 11,
            metadata: {
              autoReload: true,
              trigger: "daily",
              stripeSecret: "never-leak",
            },
            createdAt: new Date("2026-11-29T11:00:00.000Z"),
            settledAt: new Date("2026-11-29T11:00:05.000Z"),
          },
        ],
        cardFundingFeeBps: 300,
        usdcBaseDepositAddress: null,
        advance: {
          policy: { feeBps: 100, capCents: 50_000, capSource: "policy" },
          sources: [],
          eligiblePendingCents: 0,
          allowanceCents: 0,
          exposureCents: 0,
          headroomCents: 0,
          reasons: ["no_bank_account"],
        },
        listingTiers: {
          pack: {
            tier: "pack",
            eligible: true,
            reason: null,
            policyMinimumCents: 10_000,
            minimumCents: 10_000,
            alreadyOn: true,
            reserveShortfallCents: 0,
            balanceShortfallCents: 0,
            upcoming: null,
          },
          case: {
            tier: "case",
            eligible: false,
            reason: "reserve_below_tier",
            policyMinimumCents: 50_000,
            minimumCents: 50_000,
            alreadyOn: false,
            reserveShortfallCents: 40_000,
            balanceShortfallCents: 25_000,
            upcoming: null,
          },
          generatedAt: "2026-11-29T12:00:00.000Z",
        },
        usdcDeposit: {
          offered: true,
          watched: true,
          chainId: 8453,
          tokenAddress: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
          minConfirmations: 10,
          settleTag: "safe",
          address: null,
        },
        rewardsNextExpiry: null,
        limits: {
          bankBalanceReadOffered: false,
          autoReloadMinTriggerCents: 10_000,
          caseTierMinimumCents: 50_000,
          autoReloadMinAmountCents: 10_000,
          manualFundingMinCents: 1_000,
          manualFundingMaxCents: 500_000,
          cardFundingMinCents: 10_000,
          defaultPaymentHoldTimeoutMinutes: 1440,
          holdExpiryWarningMinutes: 120,
          advanceFeeBps: 100,
          advanceCapCents: 50_000,
          tierChangeGraceDays: 14,
          rewardsRateBankBps: 100,
          rewardsRateUsdcBps: 100,
          rewardsRateCardBps: 0,
          rewardsExpiryDays: null,
        },
      },
    });

    expect(walletParsed.wallet.fundingMethods[0]).not.toHaveProperty("providerCustomerId");
    expect(walletParsed.wallet.fundingMethods[0]).not.toHaveProperty("providerPaymentMethodId");
    expect(walletParsed.wallet.recentLedger[0]).not.toHaveProperty("externalTransactionId");
    expect(walletParsed.wallet.recentLedger[0]).not.toHaveProperty("idempotencyKey");
    expect(walletParsed.wallet.recentLedger[0]?.metadata).toEqual({
      autoReload: true,
      trigger: "daily",
    });

    const adapted = adaptWalletView(walletParsed);
    expect(adapted.recentLedger[0]?.reason).toBe("daily_top_up");
  });

  it("rejects cross-session OAuth callback completion (DRP-R15)", async () => {
    const now = new Date("2026-11-29T16:00:00.000Z");
    const service = new DropshipStoreConnectionService({
      repository: {} as any,
      vendorProvisioning: {} as any,
      stateSigner: {
        sign: () => "signed-state",
        verify: () => ({
          version: 1,
          vendorId: 7,
          memberId: "mem_owner",
          platform: "ebay",
          shopDomain: null,
          intent: "connect",
          nonce: "nonce-1",
          issuedAt: now.toISOString(),
          expiresAt: new Date(now.getTime() + 60_000).toISOString(),
          returnTo: "/channels",
        }),
      },
      tokenCipher: {} as any,
      oauthProviders: {} as any,
      dropshipOmsWarehouses: {} as any,
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined } as any,
      clock: { now: () => now },
    });

    await expect(
      service.completeOAuthCallback({
        code: "oauth-code",
        state: "signed-state",
        expectedMemberId: "mem_attacker",
      }),
    ).rejects.toMatchObject({
      code: "DROPSHIP_STORE_OAUTH_SESSION_MISMATCH",
    });
  });

  it("enforces AbortSignal timeouts on dropship outbound fetch calls and production scheduler defaults (DRP-R16)", () => {
    const infraFiles = walkProductionSourceFiles(join(repoRoot, "server/modules/dropship/infrastructure"));
    const unguardedFetchSites: string[] = [];

    for (const file of infraFiles) {
      const cleaned = stripComments(readFileSync(file, "utf8"));
      const fetchRegex = /\bfetch\s*\(/g;
      let match: RegExpExecArray | null;
      while ((match = fetchRegex.exec(cleaned)) !== null) {
        const window = cleaned.slice(match.index, match.index + 700);
        if (!/\bsignal\s*:|\bAbortSignal\.timeout\b|\bAbortController\b/.test(window)) {
          unguardedFetchSites.push(`${relative(repoRoot, file).replace(/\\/g, "/")}@${match.index}`);
        }
      }
    }

    expect(unguardedFetchSites).toEqual([]);
    expect(DEFAULT_SCHEDULER_LOCK_POOL_MAX).toBeGreaterThanOrEqual(28);

    expect(isDropshipCostDetectionWorkerEnabled({ NODE_ENV: "production" })).toBe(true);
    expect(isDropshipReturnsMaintenanceWorkerEnabled({ NODE_ENV: "production" })).toBe(true);
    expect(isDropshipReturnsMaintenanceWorkerEnabled({ NODE_ENV: "production", DROPSHIP_RETURNS_MAINTENANCE_WORKER_ENABLED: "false" })).toBe(false);
    expect(isDropshipReturnsMaintenanceWorkerEnabled({ NODE_ENV: "development" })).toBe(false);
  });

  it("enforces solo-maintainer ratchet diff justification on protected governance manifests in PR CI (DRP-R18)", () => {
    const protectedRatchetFiles = new Set([
      "scripts/writer-ratchet/baseline.json",
      "scripts/money-read-boundaries-baseline.json",
      "scripts/ci/guard-test-manifest.mjs",
      "scripts/ci/postgres-test-manifest.ts",
      "server/__tests__/unit/dropship-ci-discovery-ratchet.test.ts",
    ]);

    function evaluateRatchetJustification(input: {
      changedFiles: string[];
      prBody: string;
    }): { allowed: boolean; touchedRatchets: string[] } {
      const touchedRatchets = input.changedFiles.filter((file) => protectedRatchetFiles.has(file));
      if (touchedRatchets.length === 0) {
        return { allowed: true, touchedRatchets: [] };
      }
      const match = /Ratchet-Justification:\s*(.+)/i.exec(input.prBody);
      const justification = match?.[1]?.trim() ?? "";
      return {
        allowed: justification.length >= 15,
        touchedRatchets,
      };
    }

    // Prohibited example: modifying a ratchet baseline without Ratchet-Justification fails.
    expect(
      evaluateRatchetJustification({
        changedFiles: ["scripts/writer-ratchet/baseline.json"],
        prBody: "Routine refactor",
      }),
    ).toEqual({
      allowed: false,
      touchedRatchets: ["scripts/writer-ratchet/baseline.json"],
    });

    // Permitted example: explicit Ratchet-Justification passes without requiring a 2nd human reviewer.
    expect(
      evaluateRatchetJustification({
        changedFiles: ["scripts/ci/postgres-test-manifest.ts"],
        prBody: "Ratchet-Justification: Registering Batch 4 PostgreSQL immutability suite.",
      }),
    ).toEqual({
      allowed: true,
      touchedRatchets: ["scripts/ci/postgres-test-manifest.ts"],
    });

    // Enforce live on GitHub pull_request CI events when GITHUB_EVENT_PATH is populated.
    if (process.env.GITHUB_EVENT_NAME === "pull_request" && process.env.GITHUB_EVENT_PATH && existsSync(process.env.GITHUB_EVENT_PATH)) {
      const eventPayload = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8")) as {
        pull_request?: { body?: string | null; base?: { sha?: string }; head?: { sha?: string } };
      };
      const prBody = eventPayload.pull_request?.body ?? "";
      const baseSha = eventPayload.pull_request?.base?.sha;
      const headSha = eventPayload.pull_request?.head?.sha;
      let changedFiles = (process.env.RATCHET_CHANGED_FILES ?? "")
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean);
      if (changedFiles.length === 0 && baseSha && headSha && /^[0-9a-f]{40}$/i.test(baseSha) && /^[0-9a-f]{40}$/i.test(headSha)) {
        const diffOut = execFileSync("git", ["diff", "--name-only", `${baseSha}...${headSha}`], {
          cwd: repoRoot,
          encoding: "utf8",
        });
        changedFiles = diffOut.split("\n").map((s) => s.trim()).filter(Boolean);
      }
      const decision = evaluateRatchetJustification({ changedFiles, prBody });
      expect(decision.allowed).toBe(true);
    }
  });
});
