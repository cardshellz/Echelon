import { randomUUID } from "node:crypto";
import { getContext } from "./log-context";
import { logger } from "./logger";
import { workflowEventSchema, type WorkflowEvent } from "@shared/types/workflow-observability";

import { workflowObserverBuild } from "./observer-build";
export { workflowObserverBuild } from "./observer-build";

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
  // Structured identity fields must agree; a well-formed but unrelated ID is
  // not trustworthy correlation evidence. No rejected field is serialized.
  const data = checked.data;
  const mismatchedReceipt = data.workflow === "procurement.receiving" &&
    !data.operationId.endsWith(`:${data.receivingOrderId}`);
  const mismatchedShipment = data.owner === "oms" && "shipmentId" in data &&
    data.operationId !== `shipstation-push:${data.shipmentId}`;
  if (mismatchedReceipt || mismatchedShipment) {
    logger.warn("workflow_event.rejected", sanitizedContext);
    return;
  }
  logger.info(checked.data.event, {
    ...sanitizedContext,
    ...checked.data,
    workflowId: checked.data.workflow === "wms.order"
      ? "wms.order:" + checked.data.orderId
      : "procurement.receiving:" + checked.data.receivingOrderId,
    ...workflowObserverBuild(),
  });
}
export function newWorkflowAttemptId(): string {
  return randomUUID();
}
