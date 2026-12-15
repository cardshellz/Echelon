import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { purchaseApprovalActorSchema, type PurchaseApprovalActor } from "../domain/purchase-approval-authority";

export interface PurchaseApprovalIdentityTransaction {
  execute(query: SQL): Promise<{ rows: unknown[] }>;
}
const resourceId = z.number().int().positive().safe();

/** A frozen display label for a financial audit; authority still comes from
 * readPurchaseApprovalActor and its transaction-held identity locks. */
export async function readPurchaseApproverName(tx: PurchaseApprovalIdentityTransaction, userId: string): Promise<string> {
  const result = await tx.execute(sql`SELECT COALESCE(NULLIF(btrim(display_name),''),username,id) AS name
    FROM identity.users WHERE id=${purchaseApprovalActorSchema.shape.userId.parse(userId)}`);
  return z.object({ name: z.string().trim().min(1) }).parse(result.rows[0]).name.slice(0, 200);
}

/** Identity owns these reads. Share locks hold current account, membership and
 * grant evidence through the purchase transaction; session role strings never
 * authorize a financial command. No password leaves this reader. */
async function readPurchasePermissionActor(tx: PurchaseApprovalIdentityTransaction, userId: string, action: "approve" | "edit", lock = true): Promise<PurchaseApprovalActor> {
  const actorId = purchaseApprovalActorSchema.shape.userId.parse(userId);
  const userResult = await tx.execute(sql`SELECT id,active FROM identity.users WHERE id=${actorId} ${lock ? sql`FOR SHARE` : sql``}`);
  const user = z.object({ id: z.string(), active: z.number().int() }).optional().parse(userResult.rows[0]);
  if (!user || user.active !== 1) return { userId: actorId, active: false, roles: [], approvalGrantIds: [], hasScopedApprovalGrant: false };
  const rolesResult = await tx.execute(sql`
    SELECT role.id,role.name,role.is_system AS "isSystem"
    FROM identity.auth_user_roles assignment
    JOIN identity.auth_roles role ON role.id=assignment.role_id
    WHERE assignment.user_id=${actorId} ORDER BY role.id,assignment.id
    ${lock ? sql`FOR SHARE OF role,assignment` : sql``}
  `);
  const grantsResult = await tx.execute(sql`
    SELECT grant_row.id,(grant_row.constraints IS NULL) AS unscoped
    FROM identity.auth_user_roles assignment
    JOIN identity.auth_role_permissions grant_row ON grant_row.role_id=assignment.role_id
    JOIN identity.auth_permissions permission ON permission.id=grant_row.permission_id
    WHERE assignment.user_id=${actorId} AND permission.resource='purchasing' AND permission.action=${action}
    ORDER BY assignment.id,grant_row.id,permission.id
    ${lock ? sql`FOR SHARE OF assignment,grant_row,permission` : sql``}
  `);
  const roleRows = z.array(z.object({ id: resourceId, name: z.string(), isSystem: z.number().int().min(0).max(1) })).parse(rolesResult.rows);
  const grants = z.array(z.object({ id: resourceId, unscoped: z.boolean() })).parse(grantsResult.rows);
  return purchaseApprovalActorSchema.parse({
    userId: user.id, active: true,
    roles: roleRows.map((role) => ({ ...role, isSystem: role.isSystem === 1 })),
    // Identity's generic constraints have no implemented scope contract. Follow
    // readWarehouseWorkActor: a restricted grant cannot become a global grant.
    // SQL NULL is distinct from a JSONB null constraint, even after pg decoding.
    approvalGrantIds: grants.filter((grant) => grant.unscoped).map((grant) => grant.id),
    hasScopedApprovalGrant: grants.some((grant) => !grant.unscoped),
  });
}

export function readPurchaseApprovalActor(tx: PurchaseApprovalIdentityTransaction, userId: string, options: { lock?: boolean } = {}): Promise<PurchaseApprovalActor> {
  return readPurchasePermissionActor(tx, userId, "approve", options.lock !== false);
}

/** Ordinary AP actions retain their established action permissions. Unlike
 * financial corrections, initial invoice approval does not require an admin role. */
export async function readPurchaseInvoiceActionActor(tx: PurchaseApprovalIdentityTransaction, userId: string, action: "approve" | "edit") {
  const actor = await readPurchasePermissionActor(tx, userId, action);
  return { userId: actor.userId, active: actor.active, roles: actor.roles,
    permissionAction: action, grantIds: actor.approvalGrantIds, hasScopedGrant: actor.hasScopedApprovalGrant };
}
