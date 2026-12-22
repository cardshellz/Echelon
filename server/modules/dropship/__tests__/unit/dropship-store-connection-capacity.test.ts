import type { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";
import { PgDropshipStoreConnectionRepository } from "../../infrastructure/dropship-store-connection.repository";

vi.mock("../../../../db", () => ({ pool: {} }));
vi.mock("../../infrastructure/dropship-listing-config.repository", () => ({
  ensureDefaultListingConfigWithClient: vi.fn(),
}));

const now = new Date("2026-11-01T00:00:00.000Z");
const request: Parameters<PgDropshipStoreConnectionRepository["connectStore"]>[0] = {
  vendorId: 1, platform: "shopify", externalAccountId: "shop", providerEnvironment: "test",
  externalAccountIdentityScheme: null, externalAccountVerifiedAt: null, externalDisplayName: null,
  shopDomain: "fixture.myshopify.com", accessTokenRef: "fixture", refreshTokenRef: null,
  tokenExpiresAt: null, tokenRecords: [], config: {}, oauthIntent: "connect",
  targetStoreConnectionId: null, expectedTargetConnectionUpdatedAt: null, connectedAt: now,
};
const ebay = { id: 10, platform: "ebay" };
const shop = { id: 11, platform: "shopify", updated_at: now, status: "connected",
  external_account_id: "shop", provider_environment: "test", external_account_identity_scheme: null };
const refresh = { ...request, oauthIntent: "refresh_connection" as const,
  targetStoreConnectionId: shop.id, expectedTargetConnectionUpdatedAt: now };

function setup(limit: number, occupied: { id: number; platform: string }[], status = "active", conflict = false) {
  const statements: string[] = [];
  const query = async (sql: string) => {
    statements.push(sql);
    if (sql.includes("dropship_store_withdrawals")) return { rows: conflict ? [{}] : [] };
    if (sql.includes("FOR NO KEY UPDATE")) return { rows: [{ status, included_store_connections: limit }] };
    if (sql.includes("FOR UPDATE")) return { rows: occupied.filter(row => row.id === shop.id) };
    if (sql.includes("SELECT id, platform")) return { rows: occupied };
    if (/^(INSERT INTO|UPDATE) dropship\.dropship_store_connections\b/.test(sql)) return { rows: [shop] };
    return { rows: [] };
  };
  const pool = { connect: async () => ({ query, release: vi.fn() }) };
  return { repo: new PgDropshipStoreConnectionRepository(pool as unknown as Pool), statements };
}

describe("OAuth grant transaction", () => {
  const expected = { vendorId: 1, targetStoreConnectionId: shop.id, updatedAt: now };
  it("locks Shopify before exchanging a code and commits the authorized target in that transaction", async () => {
    const { repo, statements } = setup(1, [shop]);
    const result = await repo.withShopifyGrantLock(request.shopDomain!, async writer => {
      expect(statements.some(statement => statement.includes("dropship_shopify_oauth"))).toBe(true);
      return writer.connectStore(refresh);
    }, expected);
    expect(result.storeConnectionId).toBe(shop.id);
    expect(statements.filter(sql => sql.startsWith("BEGIN"))).toHaveLength(1);
    expect(statements.at(-1)).toBe("COMMIT");
  });

  it("prevents stale callbacks, competing owners and withdrawals from retiring a live grant", async () => {
    const exchange = vi.fn(async () => undefined);
    const stale = setup(1, [shop]);
    await expect(stale.repo.withShopifyGrantLock(request.shopDomain!, exchange, { ...expected, updatedAt: new Date(0) }))
      .rejects.toMatchObject({ code: "DROPSHIP_STORE_OAUTH_TARGET_CHANGED" });
    const busy = setup(1, [shop], "active", true);
    await expect(busy.repo.withShopifyGrantLock(request.shopDomain!, exchange, expected))
      .rejects.toMatchObject({ code: "DROPSHIP_STORE_OAUTH_TARGET_MISMATCH" });
    expect(exchange).not.toHaveBeenCalled();
    expect(busy.statements.at(-1)).toBe("ROLLBACK");
  });

  it("never writes another vendor or shop through a scoped grant writer", async () => {
    for (const changed of [{ vendorId: 2 }, { shopDomain: "other.myshopify.com" }, { targetStoreConnectionId: 15 }]) {
      const { repo, statements } = setup(1, [shop]);
      await expect(repo.withShopifyGrantLock(request.shopDomain!, writer => writer.connectStore({ ...refresh, ...changed }), expected))
        .rejects.toMatchObject({ code: "DROPSHIP_STORE_OAUTH_TARGET_MISMATCH" });
      expect(statements.some(sql => /^(INSERT|UPDATE|DELETE)/.test(sql))).toBe(false);
    }
  });

  it("reads the vendor allowance under lock before inserting a second platform", async () => {
    const { repo, statements } = setup(2, [ebay]);
    await expect(repo.connectStore(request)).resolves.toMatchObject({ storeConnectionId: shop.id });
    expect(statements[1]).toContain("pg_advisory_xact_lock");
    expect(statements[2]).toContain("FOR NO KEY UPDATE");
    expect(statements.some(sql => sql.startsWith("INSERT INTO dropship.dropship_store_connections"))).toBe(true);
    expect(statements.at(-1)).toBe("COMMIT");
  });

  it.each([1, 2])("retains the target's slot at capacity %i", async limit => {
    const { repo, statements } = setup(limit, limit === 1 ? [shop] : [ebay, shop]);
    await expect(repo.connectStore(refresh)).resolves.toMatchObject({ storeConnectionId: shop.id });
    expect(statements.some(sql => sql.startsWith("UPDATE dropship.dropship_store_connections"))).toBe(true);
    expect(statements.at(-1)).toBe("COMMIT");
  });

  it.each([
    [1, [ebay], "active", "DROPSHIP_STORE_CONNECTION_LIMIT_REACHED"],
    [2, [shop], "active", "DROPSHIP_STORE_CONNECTION_LIMIT_REACHED"],
    [2, [ebay], "lapsed", "DROPSHIP_ENTITLEMENT_REQUIRED"],
    [0, [], "active", "DROPSHIP_STORE_CONNECTION_LIMIT_INVALID"],
  ] as const)("rolls back without changing existing grants at allowance %i", async (limit, rows, status, code) => {
    const { repo, statements } = setup(limit, [...rows], status);
    await expect(repo.connectStore(request)).rejects.toMatchObject({ code });
    expect(statements.some(sql => /^(INSERT|UPDATE|DELETE)/.test(sql))).toBe(false);
    expect(statements.at(-1)).toBe("ROLLBACK");
  });
});
