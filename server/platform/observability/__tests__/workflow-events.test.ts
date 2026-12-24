import { afterEach, describe, expect, it, vi } from "vitest";
import { emitWorkflowEvent } from "../workflow-events";
import { resolveObserverBuild, compareObserverRevisions } from "../observer-build";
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
  it("keeps shipment provider responses distinct from committed local evidence and rejects private payload fields", () => {
    const shipment = {version:1,workflow:"wms.order",owner:"oms",orderId:7,shipmentId:11,
      operationId:"shipstation-push:11",attemptId:event.attemptId,
      event:"oms.shipment.provider_response_observed",outcome:"observed",providerOrderId:123} as const;
    expect(workflowEventSchema.safeParse(shipment).success).toBe(true);
    expect(workflowEventSchema.safeParse({...shipment,outcome:"committed"}).success).toBe(false);
    expect(workflowEventSchema.safeParse({...shipment,providerPayload:{shippingAddress:"private"}}).success).toBe(false);
    expect(workflowEventSchema.safeParse({...shipment,event:"oms.shipment.local_linkage_committed",
      outcome:"committed",linkageKind:"queued"}).success).toBe(true);
  });
  it("identifies physical receipt evidence separately from the observed cost queue without leaking money or actor", () => {
    const sink=vi.spyOn(logger,"info").mockImplementation(()=>{});
    const base={version:1,workflow:"procurement.receiving",owner:"procurement",receivingOrderId:51,
      operationId:"receiving-cost:51",attemptId:event.attemptId,event:"procurement.receiving.cost_queue_observed",
      outcome:"observed",state:"retry_required",requestCount:1,requestsWithRecordedAttempt:1} as const;
    emitWorkflowEvent(base);
    expect(sink).toHaveBeenCalledWith("procurement.receiving.cost_queue_observed",expect.objectContaining({workflowId:"procurement.receiving:51",state:"retry_required"}));
    expect(workflowEventSchema.safeParse({...base,outcome:"committed"}).success).toBe(false);
    expect(workflowEventSchema.safeParse({...base,actorId:"private",unitCost:1234}).success).toBe(false);
    expect(workflowEventSchema.safeParse({...base,operationId:"receiving-close:51"}).success).toBe(false);
    const rejected=vi.spyOn(logger,"warn").mockImplementation(()=>{});
    emitWorkflowEvent({...base,operationId:"receiving-cost:52"});
    expect(sink).toHaveBeenCalledOnce();
    expect(rejected).toHaveBeenCalledWith("workflow_event.rejected",expect.anything());
    expect(JSON.stringify(rejected.mock.calls)).not.toContain("receiving-cost:52");
  });
  it("keeps a stable operation across independently identified attempts", () => {
    const retry = { ...event, attemptId: "00000000-0000-4000-8000-000000000003" };
    expect(workflowEventSchema.parse(retry).operationId).toBe(event.operationId);
    expect(retry.attemptId).not.toBe(event.attemptId);
  });
});

describe("observer source provenance", () => {
  const sha = "abcdef1234567890abcdef1234567890abcdef12";
  it("recognizes current Heroku metadata independently from release identity", () => {
    expect(resolveObserverBuild({HEROKU_BUILD_COMMIT: sha, HEROKU_RELEASE_VERSION: "v3710"})).toMatchObject({sourceCommit:sha, sourceCommitProvenance:"heroku_build_commit", releaseVersion:"v3710", packagedRuntimeComparison:"unknown"});
    expect(resolveObserverBuild({HEROKU_SLUG_COMMIT: sha})).toMatchObject({sourceCommit:sha,sourceCommitProvenance:"heroku_slug_commit",releaseVersion:"unknown"});
  });
  it("records packaged provenance even without optional Heroku metadata", () => {
    expect(resolveObserverBuild({}, sha)).toMatchObject({sourceCommit:sha, sourceCommitProvenance:"packaged_build", runtimeReportedCommit:"unknown", packagedRuntimeComparison:"unknown"});
    expect(resolveObserverBuild({HEROKU_BUILD_COMMIT:sha.toUpperCase()}, sha).packagedRuntimeComparison).toBe("matched");
    expect(resolveObserverBuild({HEROKU_BUILD_COMMIT:sha.slice(0,7)},sha).packagedRuntimeComparison).toBe("abbreviated_match");
  });
  it("does not select a misleading revision when metadata conflicts or is untrusted", () => {
    expect(resolveObserverBuild({HEROKU_BUILD_COMMIT:sha, SOURCE_VERSION:"1111111"}, sha)).toMatchObject({sourceCommit:"unknown",sourceCommitProvenance:"conflict",packagedRuntimeComparison:"mismatch"});
    expect(resolveObserverBuild({HEROKU_BUILD_COMMIT:"private value", HEROKU_RELEASE_VERSION:"secret"})).toMatchObject({sourceCommit:"unknown",sourceCommitProvenance:"unknown",releaseVersion:"unknown"});
    expect(compareObserverRevisions(sha,"0000000")).toBe("mismatch");
    expect(compareObserverRevisions(sha,"unknown")).toBe("unknown");
  });
});
