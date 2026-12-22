import { createHash } from "node:crypto";
import { canonicalJson } from "@shared/utils/canonical-json";
import { workspaceId, workspaceVersion, type OrderCompletion, type WorkspaceCostRead, type WorkspaceSnapshot } from "@shared/procurement/workspace";
import { deriveOrderCompletion } from "../domain/order-completion";
import type { Transaction } from "./purchase-workspace-read";
import { readCloseMatch, type CloseMatch } from "./order-close-match";
import { readApCompletion, type ApCompletion } from "./ap-completion";
import { readValuationCompletion } from "./valuation-completion";
import { readWorkspaceSettlement } from "./workspace/snapshot";

export interface VerifiedOrderCompletion {
  purchaseOrderId: number;
  completion: OrderCompletion;
  version: string;
  evidence: {
    workspaceVersion: string;
    matchVersion: string | null;
    settlementVersion: string | null;
    valuationVersion: string | null;
    approvalId: number | null;
    issueCodes: string[];
  };
}

/** Read the order and decision together so the displayed balances and the gate
 * use the same AP owner assessment. Never accept settlement data from a caller. */
export async function readWorkspaceWithCompletion(tx: Transaction, id: number, inspected?: CloseMatch, includeLineCosts: WorkspaceCostRead = false) {
  const workspace = await readWorkspaceSettlement(tx, id, includeLineCosts);
  if (!workspace) return null;
  const { snapshot, ap } = workspace;
  const decision = await completeSnapshot(tx, snapshot, inspected, ap);
  return { snapshot, decision, lineCosts: workspace.lineCosts };
}

/** The caller supplies a single consistent snapshot. No approval, correction,
 * ledger post or status write is permitted while composing this decision. */
export async function readOrderCompletion(tx: Transaction, snapshot: WorkspaceSnapshot, inspected?: CloseMatch): Promise<VerifiedOrderCompletion> {
  return completeSnapshot(tx, snapshot, inspected);
}

async function completeSnapshot(
  tx: Transaction, snapshot: WorkspaceSnapshot, inspected?: CloseMatch, settlement?: ApCompletion,
): Promise<VerifiedOrderCompletion> {
  const id = Number(workspaceId.parse(snapshot.order.id));
  const active = !["draft", "pending_approval", "cancelled"].includes(snapshot.order.status);
  const ap = active ? settlement ?? (await readApCompletion(tx, [id])).get(id) : undefined;
  const valuation = active ? (await readValuationCompletion(tx, [id])).get(id) : undefined;
  if ((ap && ap.purchaseOrderId !== id) || (valuation && valuation.purchaseOrderId !== id)) {
    throw new Error("Completion evidence has a different purchase order.");
  }
  const match = inspected ?? (active && ["received", "short_closed"].includes(snapshot.order.physicalStatus)
    ? await readCloseMatch(tx, id) : undefined);
  const mismatch = match?.kind === "blocked";
  const completion = deriveOrderCompletion({ snapshot, ap, valuation, mismatch });
  const evidence = {
    matchVersion: match?.kind === "verified" ? match.sourceFingerprint : null,
    workspaceVersion: snapshot.version,
    settlementVersion: ap ? workspaceVersion.parse(ap.version) : null,
    valuationVersion: valuation?.sourceVersion ?? null,
    approvalId: valuation?.approvalId ?? null,
    issueCodes: [...new Set([
      ...(mismatch ? ["PO_CLOSE_3WAY_MATCH_BLOCKED"] : []),
      ...snapshot.exceptions.map(item => item.code),
      ...ap?.issues.map(item => item.code) ?? [],
      ...(valuation?.reason ? [valuation.reason] : []),
    ])].sort(),
  };
  const version = createHash("sha256").update(canonicalJson({ contract: 1, id, completion, evidence })).digest("hex");
  return { purchaseOrderId: id, completion, version, evidence };
}
