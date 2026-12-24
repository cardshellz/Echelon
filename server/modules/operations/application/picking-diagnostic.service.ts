import { workflowObserverBuild } from "../../../platform/observability/workflow-events";
import type { Pool, PoolClient } from "pg";
import { positiveWorkflowId } from "@shared/types/workflow-observability";
import { readPickingCommandEvidence, readShortPickReviewEvidence, type PickingCommandEvidence } from "../../wms/picking-diagnostic.api";
import { readCanonicalPickingMovementEvidence, type CanonicalPickMovementEvidence } from "../../inventory-planning/picking-diagnostic.api";
import { readReplenishmentPickingEvidence, readFoundStockPickingEvidence } from "../../inventory/picking-diagnostic.api";

export function describePickingCommand(
  command: PickingCommandEvidence, movements: readonly CanonicalPickMovementEvidence[], truncated: boolean,
) {
  const matching = movements.filter(m => m.operationId === command.operationId);
  return {
    ...command,
    // Uncommitted is a positive observation only at this snapshot; it is not
    // cancellation, permission to replay with a new key, or proof of rollback.
    commandState: command.committedAt ? "committed" : "not_committed_as_of_snapshot",
    stockEvidence: matching.length ? (truncated ? "partial_canonical_movements" : "canonical_movements")
      : truncated ? "incomplete"
      : command.canonicalReceipt ? "no_canonical_movement_recorded" : "not_covered",
    movements: matching,
    followupState: command.completedAt ? "completed" : !command.committedAt ? "not_started_or_unconfirmed"
      : command.deadLettered ? "requires_review" : "pending",
  } as const;
}

/** A single, bounded, read-only snapshot; each data owner supplies its own
 * allowlisted projection. No new store, mutation, retry or business decision. */
export async function readPickingDiagnostic(pool: Pick<Pool, "connect">, orderId: number) {
  positiveWorkflowId.parse(orderId);
  const client: PoolClient = await pool.connect();
  let discard = false;
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await client.query("SET LOCAL statement_timeout = '2000ms'");
    const { rows: timestamp } = await client.query("SELECT transaction_timestamp() AS snapshot");
    const commands = await readPickingCommandEvidence(client, orderId);
    if (!commands) {
      await client.query("COMMIT");
      return null;
    }
    const canonical = await readCanonicalPickingMovementEvidence(client, orderId, commands.commands.map(c => c.operationId));
    const replen = await readReplenishmentPickingEvidence(client, orderId, commands.commands.map(c => c.operationId));
    const foundStock=await readFoundStockPickingEvidence(client,orderId,commands.commands.map(c=>c.operationId));
    const shortReviews=await readShortPickReviewEvidence(client,orderId,commands.commands.map(c=>c.operationId));
    const result = {
      schemaVersion: 1,
      observerBuild: workflowObserverBuild(),
      workflow: "wms.order",
      orderId,
      observedAt: new Date(timestamp[0].snapshot).toISOString(),
      coverage: {
        commandHistory: commands.truncated ? "partial" : "bounded_snapshot",
        canonicalMovements: canonical.truncated ? "partial" : "bounded_snapshot",
        replenishmentTransferCredits: replen.truncated ? "partial" : "bounded_snapshot",
        foundStockAdjustments: foundStock.truncated || commands.truncated ? "partial" : "bounded_snapshot",
        shortPickCountReviews: shortReviews.truncated || commands.truncated ? "partial" : "bounded_snapshot",
        historicalUnlinkedShortPickReviews: "not_covered",
        currentShortPickCycleCountStatus: "not_covered",
        historicalUnlinkedStockAdjustments: "not_covered",
        // Explicit coverage exclusions. No movement rows or task credits do
        // not prove zero stock movement on other or historical writer paths.
        legacyPickMovements: "not_covered",
        replenishmentWithoutTransferCredits: "not_covered",
      },
      commands: commands.commands.map(c => describePickingCommand(c, canonical.movements, canonical.truncated)),
      foundStockAdjustments: foundStock.adjustments,
      shortPickCountReviews: shortReviews.reviews,
      replenTriggers: replen.triggers, // null task ID is a persisted no-task decision, not necessarily no demand.
      replenishment: replen.tasks.map(task => ({
        ...task,
        transferCredits: replen.credits.filter(c => c.taskId === task.taskId),
      })),
    } as const;
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch { discard = true; }
    throw error;
  } finally {
    client.release(discard);
  }
}
