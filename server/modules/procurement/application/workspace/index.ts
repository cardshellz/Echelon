import type { db as defaultDatabase } from "../../../../db";
import { workspaceId } from "@shared/procurement/workspace";
import { authorizeWorkspaceRead, type WorkspaceIdentity } from "./authority";
import { composeOrderView } from "./order-view";
import { readWorkspaceSnapshot } from "./snapshot";

export function createWorkspaceReader(database: Pick<typeof defaultDatabase, "transaction">) {
  return (identity: WorkspaceIdentity, id: string) => database.transaction(async tx => {
    const authority = await authorizeWorkspaceRead(tx, identity);
    const snapshot = await readWorkspaceSnapshot(tx, Number(workspaceId.parse(id)));
    if (!snapshot) return null;
    return composeOrderView(tx, snapshot, authority, false);
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}
