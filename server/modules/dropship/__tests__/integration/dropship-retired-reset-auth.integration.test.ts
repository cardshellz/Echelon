import { once } from "node:events";
import bcrypt from "bcrypt";
import connectPgSimple from "connect-pg-simple";
import express from "express";
import session from "express-session";
import { expect, it, vi } from "vitest";
import { releasePool } from "../../../../../test/dropship-stage0/database";
import { pool } from "../../../../db";
import { identityAdministrationFixtureSql } from "../../../identity/__tests__/fixtures/identity-administration.fixture";
import { registerAuthRoutes } from "../../../identity/routes.api";
import { createStaffSessionGate } from "../../../identity/staff-session.api";
import { restrictProcurementAgents } from "../../../procurement/agent-access.api";
import { DropshipAdminVendorLifecycleService } from "../../application/dropship-admin-vendor-lifecycle-service";
import { PgDropshipAdminVendorLifecycleRepository } from "../../infrastructure/dropship-admin-vendor-lifecycle.repository";
import { registerDropshipAdminVendorLifecycleRoutes } from "../../interfaces/http/dropship-admin-vendor-lifecycle.routes";

// Replace only the environment-backed database connection. The login transaction,
// session store, credential gate, grants and step-up all read real fixture rows.
vi.mock("../../../../db", async () => {
  if (!("stage0Guard" in globalThis)) return { db: {}, pool: {} };
  const { releasePool } = await import("../../../../../test/dropship-stage0/database");
  const { drizzle } = await import("drizzle-orm/node-postgres");
  const pool = releasePool("stage0_identity");
  return { db: drizzle(pool), pool };
});

const staff = "stage0-operator";
const password = "synthetic staff login";
const key = "stage0-retired-reset";
const now = "2026-12-17T12:00:00Z";

async function seedStaff(): Promise<void> {
  await pool.query(identityAdministrationFixtureSql);
  const hash = await bcrypt.hash(password, "$2b$04$abcdefghijklmnopqrstuu");
  await pool.query("INSERT INTO identity.users(id, username, password) VALUES ($1::varchar, $1::text, $2)", [staff, hash]);
  await pool.query(`
    INSERT INTO identity.staff_credentials(user_id) SELECT id FROM identity.users;
    INSERT INTO identity.auth_roles(name) VALUES ('Synthetic operations');
    INSERT INTO identity.auth_user_roles(user_id, role_id)
      SELECT u.id, r.id FROM identity.users u CROSS JOIN identity.auth_roles r;
    INSERT INTO identity.auth_permissions(resource, action, category) VALUES
      ('dropship', 'manage_operations', 'dropship'), ('dropship', 'manage_finance', 'dropship');
    INSERT INTO identity.auth_role_permissions(role_id, permission_id)
      SELECT r.id, p.id FROM identity.auth_roles r CROSS JOIN identity.auth_permissions p
      WHERE p.resource = 'dropship' AND p.action = 'manage_operations';
    CREATE SCHEMA dropship;
    CREATE TABLE dropship.dropship_admin_config_commands (
      idempotency_key text PRIMARY KEY, command_type text, entity_type text,
      entity_id text, request_hash text, completed_at timestamptz
    );
  `);
}

async function login(base: string): Promise<string> {
  const response = await fetch(base + "/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: staff, password }),
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ user: { id: staff } });
  const cookie = response.headers.get("set-cookie")?.split(";")[0];
  if (!cookie) throw new Error("Staff login did not issue a session cookie");
  const saved = await pool.query(`
    SELECT s.sess->'user'->>'id' AS actor, s.sess->>'staffCredentialVersion' = c.credential_version::text AS current
    FROM identity.session s JOIN identity.staff_credentials c ON c.user_id = s.sess->'user'->>'id'
  `);
  expect(saved.rows).toEqual([{ actor: staff, current: true }]);
  return cookie;
}

async function expectRefusal(base: string, cookie: string, proof: string, status: number, code: string): Promise<void> {
  const response = await fetch(base + "/api/dropship/admin/vendors/1/reset-test", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(cookie ? { Cookie: cookie } : {}),
      ...(proof ? { "X-Dropship-Admin-Password": proof } : {}),
    },
    body: JSON.stringify({
      confirmation: "RESET", reason: "Synthetic retired action", idempotencyKey: key,
      cancelOpenTestOrdersAndRmas: true, wipeTestWalletBalance: true,
    }),
  });
  expect(response.status).toBe(status);
  expect(await response.json()).toMatchObject({ error: { code } });
}

it.runIf("stage0Guard" in globalThis)("rejects a retired reset through PostgreSQL staff login, live grants and revocation", async () => {
  // Separate connection to the same fixture so only lifecycle SQL is observed.
  const lifecycle = releasePool("stage0_identity");
  const query = vi.spyOn(lifecycle, "query");
  const refund = vi.fn(async () => { throw new Error("Transfers are forbidden"); });
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const service = new DropshipAdminVendorLifecycleService({
    repository: new PgDropshipAdminVendorLifecycleRepository(lifecycle, { refundStripePaymentIntent: refund }),
    clock: { now: () => new Date(now) }, logger,
  });
  const PgSession = connectPgSimple(session);
  const store = new PgSession({
    pool, schemaName: "identity", tableName: "session", createTableIfMissing: true, pruneSessionInterval: false,
  });
  try {
    await seedStaff();
    const app = express();
    app.use(express.json());
    app.use(session({ store, secret: "isolated-stage0-synthetic-session-only", resave: false, saveUninitialized: false }));
    app.use(createStaffSessionGate());
    app.use(restrictProcurementAgents);
    registerAuthRoutes(app);
    registerDropshipAdminVendorLifecycleRoutes(app, service, { nowMs: () => Date.parse(now) });
    const server = app.listen(0, "127.0.0.1");
    try {
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing loopback listener");
      const base = `http://127.0.0.1:${address.port}`;
      await expectRefusal(base, "", password, 401, "DROPSHIP_AUTH_REQUIRED");
      const cookie = await login(base);
      await expectRefusal(base, cookie, password, 403, "DROPSHIP_FINANCE_AUTHORITY_REQUIRED");
      await pool.query(`
        INSERT INTO identity.auth_role_permissions(role_id, permission_id)
          SELECT r.id, p.id FROM identity.auth_roles r CROSS JOIN identity.auth_permissions p
          WHERE p.resource = 'dropship' AND p.action = 'manage_finance'
      `);
      await expectRefusal(base, cookie, "", 401, "DROPSHIP_FINANCE_STEP_UP_REQUIRED");
      await expectRefusal(base, cookie, "wrong proof", 403, "DROPSHIP_FINANCE_STEP_UP_INVALID");
      expect(query).not.toHaveBeenCalled();
      await expectRefusal(base, cookie, password, 409, "DROPSHIP_VENDOR_TEST_RESET_DISABLED");
      expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({
        code: "DROPSHIP_VENDOR_TEST_RESET_DISABLED", context: { actorId: staff, vendorId: 1 },
      }));
      // Invalidate only the stored credential generation. The password and grants
      // remain valid, so only a current-session check can reject this old cookie.
      await pool.query("UPDATE identity.staff_credentials SET credential_version = gen_random_uuid() WHERE user_id = $1", [staff]);
      await expectRefusal(base, cookie, password, 401, "DROPSHIP_AUTH_REQUIRED");
      expect(query.mock.calls).toEqual([[
        expect.stringMatching(/^SELECT\s+command_type, entity_type, entity_id, request_hash, completed_at\s+FROM dropship\.dropship_admin_config_commands WHERE idempotency_key = \$1$/),
        [key],
      ]]);
      expect((await pool.query("SELECT * FROM dropship.dropship_admin_config_commands")).rows).toEqual([]);
      expect(refund).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  } finally {
    query.mockRestore();
    await store.close();
    await Promise.all([lifecycle.end(), pool.end()]);
  }
});
