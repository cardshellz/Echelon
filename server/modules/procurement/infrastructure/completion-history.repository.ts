import { sql } from "drizzle-orm";
import { z } from "zod";
import { workspaceVersion } from "@shared/procurement/workspace";
import type { VerifiedOrderCompletion } from "../application/order-completion";
import type { Transaction } from "../application/purchase-workspace-read";

const checkpoint = z.object({
  id: z.string().regex(/^[1-9][0-9]*$/),
  source_version: workspaceVersion,
});
const observation = z.object({
  actorId: z.string().trim().min(1).max(100),
  kind: z.enum(["requested", "automatic", "amendment"]),
  purchaseOrderId: z.number().int().positive().max(2147483647),
  at: z.date(),
}).strict();

export type CompletionObservation = z.infer<typeof observation>;

/** The caller locks the PO before reading any evidence. The chain index
 * provides a second guard against forks. Retrying an unchanged observation
 * returns its existing ID. A -> B -> A is three observations, not two. */
export async function recordCompletionCheckpoint(
  tx: Transaction, input: CompletionObservation, decision: VerifiedOrderCompletion,
): Promise<string> {
  const { purchaseOrderId, actorId, kind, at } = observation.parse(input);
  if (purchaseOrderId !== decision.purchaseOrderId) throw new Error("Completion order identity mismatch");
  const head = await tx.execute(sql`
    SELECT id::text, source_version FROM procurement.po_completion_events
    WHERE purchase_order_id = ${purchaseOrderId} ORDER BY po_completion_events.id DESC LIMIT 1
  `);
  const previous = checkpoint.optional().parse(head.rows[0]);
  const version = workspaceVersion.parse(decision.version);
  if (previous?.source_version === version) return previous.id;
  const { completion, evidence } = decision;
  const result = await tx.execute(sql`
    INSERT INTO procurement.po_completion_events
      (purchase_order_id, previous_id, source_version, state, physical, financial, costing,
       valuation_approval_id, evidence, actor_id, trigger_kind, observed_at)
    VALUES (${purchaseOrderId}, ${previous?.id ?? null}, ${version}, ${completion.state},
      ${completion.physical.state}, ${completion.financial.state}, ${completion.costing.state},
      ${evidence.approvalId}, ${JSON.stringify(evidence)}::jsonb, ${actorId}, ${kind}, ${at.toISOString()})
    RETURNING id::text, source_version
  `);
  return checkpoint.parse(result.rows[0]).id;
}
