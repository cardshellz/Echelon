import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import type { WorkspaceException, WorkspaceOwner } from "@shared/procurement/workspace";
import type { Transaction } from "../../application/purchase-workspace-read";
import { PURCHASE_WORKSPACE_LINE_LIMIT } from "../../application/purchase-workspace-read";

export type WorkspaceReader = Pick<Transaction, "select" | "execute">;
export const databaseId = z.number().int().positive().max(2_147_483_647);
export const quantity = z.number().int().nonnegative().max(2_147_483_647);
export const label = z.string().min(1);

export interface OrderScope {
  orderId: number;
  lineIds: readonly number[];
  vendorId: number;
  currency: string;
}

/** Fetch an extra row and reject incomplete evidence. No owner can silently
 * return a partial history to another owner as a complete balance. */
export async function readEvidence<T extends z.ZodTypeAny>(
  reader: WorkspaceReader, query: SQL, schema: T, limit = PURCHASE_WORKSPACE_LINE_LIMIT,
): Promise<z.output<T>[]> {
  const result = await reader.execute(sql`${query} LIMIT ${limit + 1}`);
  return z.array(schema).max(limit).parse(result.rows);
}

export function issue(owner: WorkspaceOwner, code: string, message: string, sourceId?: number): WorkspaceException {
  return { owner, code, message, sourceId: sourceId === undefined ? null : String(sourceId) };
}

export function groupById<T>(rows: readonly T[], key: (row: T) => number): Map<number, T[]> {
  const groups = new Map<number, T[]>();
  for (const row of rows) {
    const id = key(row);
    const group = groups.get(id);
    if (group) group.push(row);
    else groups.set(id, [row]);
  }
  return groups;
}
