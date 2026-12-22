import type { db as defaultDatabase } from "../../../../db";
import { workspaceId, type WorkspaceCostRead } from "@shared/procurement/workspace";
import { authorizeWorkspaceRead, type WorkspaceIdentity } from "./authority";
import { composeOrderView } from "./order-view";
import { readWorkspaceWithCompletion } from "../order-completion";

export function createWorkspaceReader(database: Pick<typeof defaultDatabase, "transaction">) {
  return (identity: WorkspaceIdentity, id: string, includeLineCosts: WorkspaceCostRead = false) => database.transaction(async tx => {
    const authority = await authorizeWorkspaceRead(tx, identity);
    const workspace = await readWorkspaceWithCompletion(tx, Number(workspaceId.parse(id)), undefined,
      authority.actorType === "user" ? includeLineCosts : false);
    if (!workspace) return null;
    return composeOrderView(tx, workspace.snapshot, authority, false, workspace.decision, workspace.lineCosts);
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}
