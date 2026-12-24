import { describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import { describePickingCommand, readPickingDiagnostic } from "../../application/picking-diagnostic.service";
import type { PickingCommandEvidence } from "../../../wms/picking-diagnostic.api";
import type { CanonicalPickMovementEvidence } from "../../../inventory-planning/picking-diagnostic.api";
const operationId = "wms-pick:00000000-0000-4000-8000-000000000001";
const at = "2026-12-22T12:00:00.000Z";
const command: PickingCommandEvidence = { operationId, orderItemId: 11, createdAt: at,
  committedAt: null, completedAt: null, canonicalReceipt: false, attempts: 0, deadLettered: false, lastErrorRecorded: false };
const movement: CanonicalPickMovementEvidence = { operationId, movementId: "9007199254740993", type: "pick",
  quantity: "3", locationId: 4, variantId: 5, warehouseId: 6, lotId: 7, occurredAt: at };
describe("receipt-first picking diagnostics", () => {
  it("never turns absent commit evidence into proof of rollback or permission to retry", () => {
    expect(describePickingCommand(command, [], false)).toMatchObject({
      commandState: "not_committed_as_of_snapshot", stockEvidence: "not_covered", followupState: "not_started_or_unconfirmed",
    });
  });
  it("distinguishes committed stock and an unfinished follow-up", () => {
    const value = describePickingCommand({ ...command, committedAt: at, canonicalReceipt: true, attempts: 1 }, [movement], false);
    expect(value).toMatchObject({ commandState: "committed", stockEvidence: "canonical_movements", followupState: "pending", movements: [movement] });
    expect(value.movements[0].movementId).toBe("9007199254740993");
  });
  it("distinguishes a committed command without a canonical movement", () => {
    expect(describePickingCommand({ ...command, committedAt: at, canonicalReceipt: true, completedAt: at }, [], false)).toMatchObject({
      commandState: "committed", stockEvidence: "no_canonical_movement_recorded", followupState: "completed",
    });
  });
  it("never infers zero inventory when movement results are truncated", () => {
    expect(describePickingCommand({ ...command, committedAt: at, canonicalReceipt: true }, [], true).stockEvidence).toBe("incomplete");
    expect(describePickingCommand({ ...command, committedAt: at, canonicalReceipt: true }, [movement], true).stockEvidence).toBe("partial_canonical_movements");
  });
  it("reports dead-letter state independently of committed quantity", () => {
    expect(describePickingCommand({ ...command, committedAt: at, canonicalReceipt: true, deadLettered: true }, [movement], false).followupState).toBe("requires_review");
  });
  function fixturePool(error?: Error) {
    const query = vi.fn(async (sql: string) => {
      if (sql.startsWith("SELECT transaction_timestamp")) return { rows: [{ snapshot: at }] };
      if (sql.startsWith("SELECT id FROM wms.orders")) return { rows: [{ id: 7 }] };
      if (sql.includes("FROM wms.picking_commands")) return { rows: [{ ...command, committedAt: at, canonicalReceipt: true }] };
      if (sql.includes("FROM inventory.availability_claim_commands")) {
        if (error) throw error;
        return { rows: [movement] };
      }
      if (sql.includes("FROM inventory.replen_trigger_receipts")) return { rows: [{ operationId, kind: "pre-replen", taskId: null, recordedAt: at }] };
      if (sql.includes("FROM wms.picking_logs l")) return {rows:[{logId:42,operationId,orderItemId:11,variantId:5,locationId:4,
        systemQtyAtReview:20,observation:"line_shortage_not_physical_count",stockAdjustmentApplied:false,
        countRequestStatusAtReview:"queued",cycleCountId:8,countDeduplicated:false,recordedAt:at}]};
      if (sql.includes("FROM inventory.inventory_transactions t")) return { rows:[{operationId,transactionId:21,orderItemId:11,variantId:5,locationId:4,quantityDelta:2,quantityBefore:1,quantityAfter:3,quantityReceiptLinked:true,voided:false,occurredAt:at}] };
      return { rows: [] };
    });
    const release = vi.fn();
    const pool = { connect: vi.fn(async () => ({ query, release })) } as unknown as Pick<Pool, "connect">;
    return { pool, query, release };
  }
  it("runs one read-only snapshot, preserves no-task trigger and returns no raw fields", async () => {
    const { pool, query, release } = fixturePool();
    const value = await readPickingDiagnostic(pool, 7);
    expect(value?.commands[0]).toMatchObject({ stockEvidence: "canonical_movements", followupState: "pending" });
    expect(value?.replenTriggers[0]).toMatchObject({ taskId: null, operationId,kind:"pre-replen" });
    expect(value?.foundStockAdjustments).toEqual([expect.objectContaining({transactionId:21,quantityReceiptLinked:true})]);
    expect(value?.coverage.historicalUnlinkedStockAdjustments).toBe("not_covered");
    expect(value?.shortPickCountReviews).toEqual([expect.objectContaining({logId:42,operationId,systemQtyAtReview:20,
      observation:"line_shortage_not_physical_count",stockAdjustmentApplied:false,countRequestStatusAtReview:"queued",cycleCountId:8})]);
    expect(value?.coverage).toMatchObject({shortPickCountReviews:"bounded_snapshot",currentShortPickCycleCountStatus:"not_covered",historicalUnlinkedShortPickReviews:"not_covered"});
    expect(query.mock.calls[0][0]).toBe("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    expect(query.mock.calls.at(-1)?.[0]).toBe("COMMIT");
    expect(query.mock.calls.map(c => c[0]).join("\n")).not.toMatch(/request_payload|unit_cost_mills|total_cost_mills|SELECT \*/);
    expect(value?.coverage.legacyPickMovements).toBe("not_covered");
    expect(release).toHaveBeenCalledOnce();
  });
  it("failed owner read produces no false healthy response and rolls back the read", async () => {
    const { pool, query, release } = fixturePool(new Error("injected diagnostic read failure"));
    await expect(readPickingDiagnostic(pool, 7)).rejects.toThrow("injected diagnostic read failure");
    expect(query.mock.calls.at(-1)?.[0]).toBe("ROLLBACK");
    expect(release).toHaveBeenCalledOnce();
  });
});
