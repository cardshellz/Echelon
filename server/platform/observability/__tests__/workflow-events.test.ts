import { afterEach, describe, expect, it, vi } from "vitest";
import { emitWorkflowEvent } from "../workflow-events";
import { logger } from "../logger";
import { runWithContext } from "../log-context";
import { workflowEventSchema, type WorkflowEvent } from "@shared/types/workflow-observability";

const event = { version: 1, workflow: "wms.order", owner: "wms", orderId: 7, orderItemId: 9,
  operationId: "wms-pick:00000000-0000-4000-8000-000000000001",
  attemptId: "00000000-0000-4000-8000-000000000002",
  event: "wms.pick.receipt_observed", outcome: "committed" } as const satisfies WorkflowEvent;
afterEach(() => vi.restoreAllMocks());
describe("versioned workflow event contract", () => {
  it("logs the allowlisted event and strips ambient arbitrary identifiers", () => {
    const spy = vi.spyOn(logger, "info").mockImplementation(() => {});
    runWithContext({ correlationId: "synthetic-sensitive-string", omsOrderId: "synthetic-customer-data" },
      () => emitWorkflowEvent(event));
    expect(spy).toHaveBeenCalledOnce();
    const output = spy.mock.calls[0][1];
    expect(output).toMatchObject(event);
    expect(JSON.stringify(output)).not.toContain("synthetic-");
    expect(output?.correlationId).toBeUndefined();
    expect(output?.omsOrderId).toBeUndefined();
  });
  it("rejects unreviewed event fields and does not log their values", () => {
    const info = vi.spyOn(logger, "info").mockImplementation(() => {});
    const warning = vi.spyOn(logger, "warn").mockImplementation(() => {});
    emitWorkflowEvent({ ...event, payload: "synthetic-private-text" } as unknown as WorkflowEvent);
    expect(info).not.toHaveBeenCalled();
    expect(warning).toHaveBeenCalledOnce();
    expect(JSON.stringify(warning.mock.calls)).not.toContain("synthetic-private-text");
  });
  it("cannot label a replenishment decision as a committed stock move", () => {
    expect(workflowEventSchema.safeParse({ ...event, owner: "inventory", event: "inventory.replenishment.decision", reason: "SOURCE_SELECTED", targetVariantId: 1, targetLocationId: 2 }).success).toBe(false);
  });
  it("keeps a stable operation across independently identified attempts", () => {
    const retry = { ...event, attemptId: "00000000-0000-4000-8000-000000000003" };
    expect(workflowEventSchema.parse(retry).operationId).toBe(event.operationId);
    expect(retry.attemptId).not.toBe(event.attemptId);
  });
});
