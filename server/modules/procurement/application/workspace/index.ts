import type { db as defaultDatabase } from "../../../../db";
import { workspaceId } from "@shared/procurement/workspace";
import { authorizeWorkspaceRead, type WorkspaceIdentity } from "./authority";
import { composeOrderView } from "./order-view";
import { readWorkspaceWithCompletion } from "../order-completion";

export function createWorkspaceReader(database: Pick<typeof defaultDatabase, "transaction">) {
  return (identity: WorkspaceIdentity, id: string) => database.transaction(async tx => {
    const authority = await authorizeWorkspaceRead(tx, identity);
    const workspace = await readWorkspaceWithCompletion(tx, Number(workspaceId.parse(id)));
    if (!workspace) return null;
    return composeOrderView(tx, workspace.snapshot, authority, false, workspace.decision);
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}
