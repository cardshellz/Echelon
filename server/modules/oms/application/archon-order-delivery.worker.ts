import { missionControlConnection } from "./mc-push";
import { randomUUID } from "node:crypto";
import { pool } from "../../../db";
import { logger } from "../../../platform/observability/logger";
import {
  archonDeliveryFailureLogFields,
  archonHttpRejection,
  createArchonOrderDelivery,
  describeArchonDeliveryCause,
} from "./archon-order-delivery";
/** Existing Echelon-to-Archon configuration; no new provider setup. */
export function startArchonOrderDelivery() {
  const { url, secret } = missionControlConnection();
  if (!url || !secret) {
    logger.error("oms.archon_delivery.start", {
      error_code: "ARCHON_DELIVERY_CONFIG_MISSING",
      outcome: "not_started",
    });
    return;
  }
  const target = new URL("/api/orders/ingest", url);
  if (target.protocol !== "https:" || target.username || target.password)
    throw new Error("ARCHON_DELIVERY_URL_INVALID");
  let busy = false;
  const tick = createArchonOrderDelivery({
    pool,
    clock: () => new Date(),
    leaseId: randomUUID,
    // outcome is "retry_scheduled" (with next_attempt_at) or "requires_review"
    // (the row is parked until the order changes or is replayed).
    log: (code, orderId, failure) =>
      logger.error(
        "oms.archon_delivery",
        archonDeliveryFailureLogFields(code, orderId, failure),
      ),
    send: async (payload) => {
      const response = await fetch(target, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-webhook-secret": secret,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(15000),
      });
      const body = await response.json().catch(() => null);
      const rejected = (code: string) => archonHttpRejection(code, response.status);
      if (response.status === 400)
        throw rejected(
          body?.code === "INVALID_COMMERCE_SNAPSHOT"
            ? "ARCHON_SNAPSHOT_INVALID"
            : "ARCHON_RECEIVER_UPGRADE_REQUIRED",
        );
      if (response.status === 409) throw rejected("ARCHON_IDENTITY_CONFLICT");
      if (!response.ok) throw rejected("ARCHON_HTTP_REJECTED");
      if (body?.status !== "ok" || body?.snapshotAccepted !== true)
        throw rejected("ARCHON_SNAPSHOT_NOT_ACKNOWLEDGED");
    },
  });
  const run = async () => {
    if (busy) return;
    busy = true;
    try {
      await tick();
    } catch (error) {
      const cause = describeArchonDeliveryCause(error);
      logger.error("oms.archon_delivery.tick", {
        error_code: "ARCHON_OUTBOX_UNAVAILABLE",
        outcome: "retry_next_tick",
        cause_name: cause.name,
        ...(cause.code ? { cause_code: cause.code } : {}),
        cause_message: cause.message,
      });
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(() => void run(), 30000);
  timer.unref();
  void run();
  return () => clearInterval(timer);
}
