import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import * as schema from "@shared/schema";
import { validatePostgresTestEnvironment } from "../../../../../scripts/ci/postgres-tests";
import { authorizeCompletion } from "../../application/completion-checkpoint";
import { createWorkspaceAuthority } from "../../application/workspace/authority";
import { approvedTerms, configuration, delegation } from "../workspace-authority.fixture";
import { fixtureForeignKeys, fixtureTable } from "./shipment-line-fixture";

const url = process.env.ECHELON_TEST_DATABASE_URL;
const integration = url && process.env.ECHELON_TEST_DATABASE_DISPOSABLE === "true" ? describe : describe.skip;
const tables = [schema.users, schema.authRoles, schema.authPermissions, schema.authUserRoles, schema.authRolePermissions];

integration.sequential("workspace current grant and delegation evidence", () => {
  const policy = createWorkspaceAuthority(configuration());
  const actor = policy.workspaceIdentity(delegation.actorId);
  const human = policy.workspaceIdentity(delegation.principalId);
  let owned = false;
  let pool: pg.Pool;
  let database: ReturnType<typeof drizzle>;

  beforeAll(async () => {
    validatePostgresTestEnvironment(process.env);
    pool = new pg.Pool({ connectionString: url, ssl: false, max: 3, statement_timeout: 10_000 });
    await pool.query("CREATE SCHEMA identity");
    owned = true;
    for (const table of tables) await pool.query(fixtureTable(table));
    for (const statement of fixtureForeignKeys(tables)) await pool.query(statement);
    database = drizzle(pool);
  });

  afterAll(async () => {
    try {
      if (owned) await pool.query("DROP SCHEMA identity CASCADE");
    } finally {
      await pool?.end();
    }
  });

  beforeEach(async () => {
    if (!owned) throw new Error("Missing identity fixture");
    await pool.query(`
      TRUNCATE identity.auth_role_permissions, identity.auth_user_roles, identity.auth_permissions,
        identity.auth_roles, identity.users RESTART IDENTITY;
      INSERT INTO identity.users(id, username, password, role, active) VALUES
        ('owner','example-owner','unused','admin',1), ('agent:buy','example-buyer','unused','admin',1);
      INSERT INTO identity.auth_roles(id, name, is_system) VALUES (1,'Human',0),(2,'Agent',0);
      INSERT INTO identity.auth_user_roles(user_id, role_id) VALUES ('owner',1),('agent:buy',2);
      INSERT INTO identity.auth_permissions(id, resource, action, category) VALUES
        (1,'purchasing','view','test'),(2,'purchasing','approve','test'),(3,'inventory','receive','test'),
        (4,'purchasing','edit','test'),(5,'purchasing','create','test'),(6,'inventory','adjust','test'),
        (7,'users','reset_password','test');
      INSERT INTO identity.auth_role_permissions(role_id, permission_id)
        SELECT r.id, p.id FROM identity.auth_roles r CROSS JOIN identity.auth_permissions p;
    `);
  });

  it.each([true, false])("denies agent closure even with full underlying grants (automatic %s)", async automatic => {
    const authorize = (id: string) => database.transaction(tx => authorizeCompletion(tx, id, automatic));
    await expect(authorize("owner")).resolves.toBe("owner");
    await expect(authorize("agent:buy")).rejects.toMatchObject({
      statusCode: 403, details: { code: "PO_COMPLETION_AUTHORITY" },
    });
  });

  it("uses the transaction clock and enables a human to self-approve by default", async () => {
    const staff = createWorkspaceAuthority(undefined);
    const owner = staff.workspaceIdentity("owner");
    const authority = await database.transaction(tx => staff.authorizeWorkspaceApproval(tx, owner, {
      totalCents: Number.MAX_SAFE_INTEGER, createdBy: "owner",
    }));
    expect(authority).toMatchObject({ actorType: "user", principalId: "owner", canApprove: true, approvedLimitCents: null });
    expect(authority.permissions).toEqual([
      "purchasing:view", "purchasing:approve", "purchasing:edit", "purchasing:create", "inventory:receive", "inventory:adjust",
    ]);
    expect(new Date(authority.effectiveAt).toISOString()).toBe(authority.effectiveAt);
  });

  it("preserves the version across a read-only preview and locked approval and limits even the broadest agent role", async () => {
    const read = await database.transaction(async tx => {
      const preview = await policy.authorizeWorkspaceRead(tx, actor, approvedTerms);
      expect(preview.permissions).toEqual(["purchasing:view", "purchasing:approve"]);
      expect(Object.isFrozen(preview.permissions)).toBe(true);
      expect(policy.canApproveWorkspaceOrder(preview, approvedTerms)).toBe(true);
      expect(policy.canApproveWorkspaceOrder(preview, { ...approvedTerms, totalCents: 5001 })).toBe(false);
      const grant = await policy.authorizeWorkspaceApproval(tx, actor, approvedTerms, { lock: false });
      expect(grant).toEqual(preview);
      return preview;
    }, { isolationLevel: "repeatable read", accessMode: "read only" });
    const later = new Date("2026-06-01T12:00:00Z");
    const approval = await database.transaction(tx => policy.authorizeWorkspaceApproval(tx, actor, {
      ...approvedTerms, effectiveAt: later, expectedPolicyVersion: read.policyVersion,
    }));
    expect(approval).toEqual({ ...read, effectiveAt: later.toISOString() });
    await expect(database.transaction(tx => policy.authorizeWorkspaceApproval(tx, actor, { ...approvedTerms, totalCents: 5001 })))
      .rejects.toMatchObject({ code: "WORKSPACE_APPROVAL_LIMIT" });
  });

  it.each([1, 2])("checks scoped grants and revocation of either account's role %i", async role => {
    await pool.query("UPDATE identity.auth_role_permissions SET constraints='null'::jsonb WHERE role_id=$1 AND permission_id=2", [role]);
    const read = await policy.authorizeWorkspaceRead(database, actor, approvedTerms);
    expect(read.permissions).toEqual(["purchasing:view"]);
    await expect(database.transaction(tx => policy.authorizeWorkspaceApproval(tx, actor, approvedTerms)))
      .rejects.toMatchObject({ statusCode: 403 });
    await pool.query("DELETE FROM identity.auth_user_roles WHERE role_id=$1", [role]);
    await expect(policy.authorizeWorkspaceRead(database, actor, approvedTerms)).rejects.toMatchObject({ statusCode: 403 });
  });

  it.each([actor.actorId, human.actorId])("revoking %s after preview blocks execution and recovery", async account => {
    const view = await policy.authorizeWorkspaceRead(database, actor, approvedTerms);
    await pool.query("UPDATE identity.users SET active=0 WHERE id=$1", [account]);
    await expect(database.transaction(tx => policy.authorizeWorkspaceApproval(tx, actor, {
      ...approvedTerms, expectedPolicyVersion: view.policyVersion,
    }))).rejects.toMatchObject({ statusCode: 403 });
    await expect(policy.authorizeWorkspaceRead(database, actor, approvedTerms)).rejects.toMatchObject({ statusCode: 403 });
  });

  it("invalidates an old policy after a live grant change and rejects delegation substitution", async () => {
    const view = await policy.authorizeWorkspaceRead(database, actor, approvedTerms);
    await pool.query("DELETE FROM identity.auth_role_permissions WHERE role_id=1 AND permission_id=2");
    await expect(database.transaction(tx => policy.authorizeWorkspaceApproval(tx, actor, {
      ...approvedTerms, expectedPolicyVersion: view.policyVersion,
    }))).rejects.toMatchObject({ statusCode: 412 });
    const next = createWorkspaceAuthority(configuration({ version: 2 }));
    await expect(next.authorizeWorkspaceRead(database, actor, approvedTerms)).rejects.toMatchObject({ statusCode: 412 });
    for (const change of [{ principalId: "owner2" }, { actorType: "user" as const }, { delegationId: "substitution" }]) {
      await expect(policy.authorizeWorkspaceRead(database, { ...actor, ...change }, approvedTerms)).rejects.toMatchObject({ statusCode: 403 });
    }
  });

  it("blocks an owner and its delegations from approving one another's orders at the independent threshold", async () => {
    const independent = createWorkspaceAuthority(configuration({ independentApprovalFromCents: 0 }));
    for (const [operator, creator] of [["owner", "agent:buy"], ["agent:buy", "owner"], ["agent:buy", "agent:buy"]]) {
      const identity = independent.workspaceIdentity(operator);
      await expect(database.transaction(tx => independent.authorizeWorkspaceApproval(tx, identity, {
        ...approvedTerms, createdBy: creator, totalCents: 0,
      }))).rejects.toMatchObject({ code: "WORKSPACE_INDEPENDENT_APPROVER_REQUIRED" });
    }
  });

  it("requires a separately delegated approval and enforces the exact expiry boundary", async () => {
    const viewer = createWorkspaceAuthority(configuration({ agents: [{ ...delegation, scopes: ["purchasing:view"] }] }));
    const reader = viewer.workspaceIdentity(actor.actorId);
    expect((await viewer.authorizeWorkspaceRead(database, reader, approvedTerms)).canApprove).toBe(false);
    await expect(database.transaction(tx => viewer.authorizeWorkspaceApproval(tx, reader, approvedTerms)))
      .rejects.toMatchObject({ statusCode: 403 });
    for (const effectiveAt of [new Date("2025-12-31T23:59:59.999Z"), new Date(delegation.expiresAt)]) {
      await expect(policy.authorizeWorkspaceRead(database, actor, { effectiveAt }))
        .rejects.toMatchObject({ code: "WORKSPACE_DELEGATION_INACTIVE" });
    }
  });

  it("holds operator and principal grant evidence until commit, then observes revocation", async () => {
    await database.transaction(async tx => {
      await policy.authorizeWorkspaceApproval(tx, actor, approvedTerms);
      for (const role of [1, 2]) {
        await expect(pool.query(
          "SELECT id FROM identity.auth_role_permissions WHERE role_id=$1 AND permission_id=2 FOR UPDATE NOWAIT", [role],
        )).rejects.toMatchObject({ code: "55P03" });
      }
    });
    const changed = await pool.query("DELETE FROM identity.auth_role_permissions WHERE permission_id=2");
    expect(changed.rowCount).toBe(2);
    await expect(database.transaction(tx => policy.authorizeWorkspaceApproval(tx, actor, approvedTerms)))
      .rejects.toMatchObject({ statusCode: 403 });
  });
});
