import { randomUUID } from "node:crypto";
import { getContext } from "./log-context";
import { logger } from "./logger";
import { workflowEventSchema, type WorkflowEvent } from "@shared/types/workflow-observability";

/** Allowlisted build metadata of the current observer, never inferred historical version. */
export function workflowObserverBuild() {
  const commit = (value: string | undefined) => value && /^[0-9a-f]{7,64}$/i.test(value) ? value : undefined;
  const release = process.env.HEROKU_RELEASE_VERSION;
  return {
    sourceCommit: commit(process.env.SOURCE_VERSION) ?? commit(process.env.HEROKU_SLUG_COMMIT) ?? "unknown",
    releaseVersion: release && /^v[0-9]{1,12}$/.test(release) ? release : "unknown",
  };
}

// A diagnostic must never determine whether a business operation succeeds.
// Do not serialize validation errors, contexts or unknown input: they may carry secrets.
export function emitWorkflowEvent(event: WorkflowEvent): void {
  const checked = workflowEventSchema.safeParse(event);
  const correlation = getContext()?.correlationId;
  const safeCorrelation = typeof correlation === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(correlation) ? correlation : undefined;
  // The legacy logger automatically copies ambient fields; the typed sink
  // deliberately overwrites them with bounded identifiers (or omits them).
  const sanitizedContext = {
    correlationId: safeCorrelation, correlation_id: safeCorrelation,
    omsOrderId: undefined, oms_order_id: undefined,
    wmsOrderId: undefined, wms_order_id: undefined,
    shipmentId: undefined, shipment_id: undefined,
    channelEventId: undefined, channel_event_id: undefined,
    engineRef: undefined, engine_ref: undefined,
  };
  if (!checked.success) {
    logger.warn("workflow_event.rejected", sanitizedContext);
    return;
  }
  logger.info(checked.data.event, {
    ...sanitizedContext,
    ...checked.data,
    workflowId: "wms.order:" + checked.data.orderId,
    ...workflowObserverBuild(),
  });
}
export function newWorkflowAttemptId(): string {
  return randomUUID();
}
