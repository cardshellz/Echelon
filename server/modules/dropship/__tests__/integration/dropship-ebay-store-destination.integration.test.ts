import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { migration } from "../../../../../test/dropship-stage0/database";
import { PgDropshipStoreConnectionRepository } from "../../infrastructure/dropship-store-connection.repository";

vi.mock("../../../../db", () => ({ pool: {} }));
vi.mock("../../infrastructure/dropship-listing-config.repository", () => ({
  ensureDefaultListingConfigWithClient: vi.fn(),
}));

const url = process.env.ECHELON_TEST_DATABASE_URL;
const disposable = process.env.ECHELON_TEST_DATABASE_DISPOSABLE === "true";
const schema = `ebay_destination_${process.pid}`;
const qualify = (sql: string) => sql.replaceAll("dropship.", schema + ".").replaceAll("marketplace.", schema + ".");
const connectedAt = new Date("2026-12-01T12:00:00Z");
const accessTokenRef = "fixture-ebay-destination-access";
type StoreGrant = Parameters<PgDropshipStoreConnectionRepository["connectStore"]>[0];

function grant(externalAccountId: string): StoreGrant {
  return {
    vendorId: 1, platform: "ebay", oauthIntent: "connect",
    targetStoreConnectionId: null, expectedTargetConnectionUpdatedAt: null,
    externalAccountId, externalDisplayName: "same-name", shopDomain: null,
    providerEnvironment: "production", externalAccountIdentityScheme: "provider_user_id",
    externalAccountVerifiedAt: connectedAt, connectedAt, config: {},
    accessTokenRef, refreshTokenRef: null, tokenExpiresAt: null,
    tokenRecords: [{
      tokenKind: "access", tokenRef: accessTokenRef, keyId: "fixture",
      ciphertext: "fixture", iv: "fixture", authTag: "fixture", expiresAt: null,
    }],
  };
}

describe.skipIf(!url || !disposable)("Fresh eBay authorization destination (PostgreSQL)", () => {
  let pool: pg.Pool;
  let repository: PgDropshipStoreConnectionRepository;
  let created = false;
  const query = (sql: string, values?: unknown[]) => pool.query(qualify(sql), values);

  beforeAll(async () => {
    if (!url || !disposable || [process.env.DATABASE_URL, process.env.EXTERNAL_DATABASE_URL].includes(url)) {
      throw new Error("A separate disposable database is required.");
    }
    pool = new pg.Pool({ connectionString: url, connectionTimeoutMillis: 3000, statement_timeout: 5000 });
    await pool.query(`CREATE SCHEMA ${schema}`);
    created = true;
    const foundation = "0086_dropship_v2_foundation.sql";
    await query(`
      CREATE TABLE dropship.dropship_vendors (
        id integer PRIMARY KEY, status text NOT NULL, included_store_connections integer NOT NULL
      );
      INSERT INTO dropship.dropship_vendors VALUES (1, 'active', 2), (2, 'active', 2);
      ${migration(foundation, "CREATE TABLE IF NOT EXISTS dropship.dropship_store_connections",
        "CREATE TABLE IF NOT EXISTS dropship.dropship_setup_blockers")}
      ${migration(foundation, "CREATE TABLE IF NOT EXISTS dropship.dropship_audit_events",
        "CREATE TABLE IF NOT EXISTS dropship.dropship_usdc_ledger_entries")}
      ${migration("0092_dropship_store_connection_token_vault.sql")}
      ${migration("0609_marketplace_listing_registration.sql", "ALTER TABLE dropship.dropship_store_connections",
        "CREATE TABLE marketplace.provider_accounts")}
      ${migration("900000095000022490002_dropship_store_capacity.sql")}
      CREATE TABLE marketplace.dropship_listing_scopes (store_connection_id integer PRIMARY KEY);
    `);
    // Keep real PostgreSQL transactions and row locks, changing only schema qualifiers.
    repository = new PgDropshipStoreConnectionRepository({
      async connect() {
        const client = await pool.connect();
        return {
          query: (sql: string, values?: unknown[]) => client.query(qualify(sql), values),
          release: () => client.release(),
        };
      },
    } as unknown as pg.Pool);
  });

  afterAll(async () => {
    try {
      if (created) await pool.query(`DROP SCHEMA ${schema} CASCADE`);
    } finally {
      await pool?.end();
    }
  });

  beforeEach(async () => {
    await query(`
      TRUNCATE dropship.dropship_store_connections, dropship.dropship_store_setup_checks,
        dropship.dropship_store_connection_tokens, dropship.dropship_audit_events RESTART IDENTITY;
      INSERT INTO dropship.dropship_store_connections (
        vendor_id, platform, status, external_account_id, external_display_name, provider_environment,
        external_account_identity_scheme, external_account_verified_at, updated_at
      ) VALUES
        (1, 'ebay', 'disconnected', 'original', 'old-name', 'production', 'provider_user_id', '2026-01-01', '2026-01-01'),
        (1, 'ebay', 'disconnected', 'original', 'same-name', 'sandbox', 'provider_user_id', '2026-02-01', '2026-02-01'),
        (1, 'ebay', 'disconnected', 'original', 'same-name', 'production', NULL, NULL, '2026-03-01'),
        (1, 'ebay', 'disconnected', 'unrelated', 'same-name', 'production', 'provider_user_id', '2026-04-01', '2026-04-01'),
        (2, 'ebay', 'disconnected', 'foreign', 'same-name', 'production', 'provider_user_id', '2026-05-01', '2026-05-01'),
        (1, 'shopify', 'connected', '123', 'same-name', 'production', 'provider_user_id', '2026-06-01', '2026-06-01');
    `);
  });

  async function stores() {
    return (await query("SELECT * FROM dropship.dropship_store_connections ORDER BY id")).rows;
  }

  async function expectWrites(id: number, event: string) {
    expect((await query("SELECT store_connection_id, token_ref FROM dropship.dropship_store_connection_tokens")).rows)
      .toEqual([{ store_connection_id: id, token_ref: accessTokenRef }]);
    expect((await query("SELECT vendor_id, store_connection_id, event_type FROM dropship.dropship_audit_events")).rows)
      .toEqual([{ vendor_id: 1, store_connection_id: id, event_type: event }]);
  }

  it("restores only the verified production seller despite newer matches by name or account ID", async () => {
    const before = await stores();
    const result = await repository.connectStore(grant("original"));
    expect(result).toMatchObject({
      storeConnectionId: 1, vendorId: 1, status: "connected", externalAccountId: "original",
      providerEnvironment: "production", externalDisplayName: "same-name", hasAccessToken: true,
    });
    const after = await stores();
    expect(after[0]).toMatchObject({ id: 1, access_token_ref: accessTokenRef, external_account_verified_at: connectedAt });
    expect(after.slice(1)).toEqual(before.slice(1));
    await expectWrites(1, "store_connection_reconnected");
  });

  it("inserts a new seller without replacing any prior seller with the same display name", async () => {
    const before = await stores();
    const result = await repository.connectStore(grant("brand-new"));
    expect(result).toMatchObject({ storeConnectionId: 7, vendorId: 1, externalAccountId: "brand-new", status: "connected" });
    const after = await stores();
    expect(after).toHaveLength(before.length + 1);
    expect(after.slice(0, -1)).toEqual(before);
    await expectWrites(7, "store_connection_connected");
  });

  it("never reuses another vendor's seller and rolls back the conflicting insert", async () => {
    const before = await stores();
    await expect(repository.connectStore(grant("foreign"))).rejects.toMatchObject({
      code: "23505", constraint: "dropship_store_connections_stable_account_uidx",
    });
    expect(await stores()).toEqual(before);
    expect((await query("SELECT * FROM dropship.dropship_store_connection_tokens")).rows).toEqual([]);
    expect((await query("SELECT * FROM dropship.dropship_audit_events")).rows).toEqual([]);
  });

  it("rejects a fresh grant lacking provider verification before restoring any seller", async () => {
    const before = await stores();
    await expect(repository.connectStore({ ...grant("original"), externalAccountVerifiedAt: null }))
      .rejects.toMatchObject({ code: "DROPSHIP_STORE_OAUTH_ACCOUNT_MISMATCH" });
    expect(await stores()).toEqual(before);
  });
});
