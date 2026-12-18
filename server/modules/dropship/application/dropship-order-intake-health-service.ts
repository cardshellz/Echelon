import { z } from "zod";
import type {
  DropshipOrderIntakeHealthPolicy,
  DropshipOrderIntakeHealthTransition,
  DropshipOrderIntakeMode,
} from "../domain/dropship-order-intake-health";
import { DROPSHIP_NOTIFICATION_EVENTS } from "./dropship-notification-events";
import type {
  DropshipNotificationDeliveryChannel,
  DropshipNotificationSenderInput,
  DropshipClock,
  DropshipLogger,
  DropshipNotificationSender,
} from "./dropship-ports";
import { createDropshipPlatformLogger } from "./dropship-platform-logger";
import { vendorPlatformName } from "../domain/vendor-platform-name";

const positiveIdSchema = z.number().int().positive();
const platformSchema = z.string().trim().min(1).max(30);
const failureCodeSchema = z.string().trim().min(1).max(100);
const failureMessageSchema = z.string().trim().min(1).max(2000);

export interface DropshipOrderIntakeHealthConnectionIdentity {
  vendorId: number;
  storeConnectionId: number;
  platform: string;
  externalDisplayName: string | null;
  shopDomain: string | null;
}

export interface DropshipOrderIntakeHealthRepositoryResult {
  transition: DropshipOrderIntakeHealthTransition;
  connection: DropshipOrderIntakeHealthConnectionIdentity;
}

export interface DropshipOrderIntakeHealthRepository {
  completeResolution?(input: {
    vendorId: number;
    storeConnectionId: number;
    platform: string;
    startedMs: number;
  }): Promise<void>;
  recordPollSucceeded(input: {
    vendorId: number;
    storeConnectionId: number;
    platform: string;
    mode: DropshipOrderIntakeMode;
    syncedThrough: Date;
    hadOrderConflict?: boolean;
    now: Date;
    policy: DropshipOrderIntakeHealthPolicy;
  }): Promise<DropshipOrderIntakeHealthRepositoryResult>;
  recordPollFailed(input: {
    vendorId: number;
    storeConnectionId: number;
    platform: string;
    mode: DropshipOrderIntakeMode;
    failureCode: string;
    failureMessage: string;
    now: Date;
    policy: DropshipOrderIntakeHealthPolicy;
  }): Promise<DropshipOrderIntakeHealthRepositoryResult>;
  recordStalePolls(input: {
    platform: string;
    mode: DropshipOrderIntakeMode;
    limit: number;
    now: Date;
    policy: DropshipOrderIntakeHealthPolicy;
  }): Promise<DropshipOrderIntakeHealthRepositoryResult[]>;
  restoreStoresHeldOnlyByOrderIntakeHealth(input: {
    platform: string;
    limit: number;
    now: Date;
  }): Promise<DropshipOrderIntakeHealthConnectionIdentity[]>;
}

export interface DropshipOrderIntakeHealthServiceDependencies {
  repository: DropshipOrderIntakeHealthRepository;
  notificationSender?: DropshipNotificationSender & {
    listEventsByKey?(input: { vendorId: number; idempotencyKey: string }): Promise<{
      channel: string; status: string;
    }[]>;
  };
  clock: DropshipClock;
  logger: DropshipLogger;
  policy: DropshipOrderIntakeHealthPolicy;
}

export class DropshipOrderIntakeHealthService {
  constructor(private readonly deps: DropshipOrderIntakeHealthServiceDependencies) {}

  async recordPollSucceeded(input: {
    vendorId: number;
    storeConnectionId: number;
    platform: string;
    syncedThrough: Date;
    hadOrderConflict?: boolean;
  }): Promise<DropshipOrderIntakeHealthRepositoryResult> {
    const parsed = z.object({
      vendorId: positiveIdSchema,
      storeConnectionId: positiveIdSchema,
      platform: platformSchema,
      syncedThrough: z.date(),
      hadOrderConflict: z.boolean().optional(),
    }).strict().parse(input);
    const result = await this.deps.repository.recordPollSucceeded({
      ...parsed,
      mode: "poll",
      now: this.deps.clock.now(),
      policy: this.deps.policy,
    });
    await this.notifyTransition(result);
    return result;
  }

  async recordPollFailed(input: {
    vendorId: number;
    storeConnectionId: number;
    platform: string;
    failureCode: string;
    failureMessage: string;
  }): Promise<DropshipOrderIntakeHealthRepositoryResult> {
    const parsed = z.object({
      vendorId: positiveIdSchema,
      storeConnectionId: positiveIdSchema,
      platform: platformSchema,
      failureCode: failureCodeSchema,
      failureMessage: failureMessageSchema,
    }).strict().parse(input);
    const result = await this.deps.repository.recordPollFailed({
      ...parsed,
      mode: "poll",
      now: this.deps.clock.now(),
      policy: this.deps.policy,
    });
    await this.notifyTransition(result);
    return result;
  }

  async monitorStalePolls(input: { platform: string; limit: number }): Promise<{
    storesEvaluated: number;
    storesTransitioned: number;
  }> {
    const parsed = z.object({
      platform: platformSchema,
      limit: z.number().int().positive().max(1000),
    }).strict().parse(input);
    const results = await this.deps.repository.recordStalePolls({
      ...parsed,
      mode: "poll",
      now: this.deps.clock.now(),
      policy: this.deps.policy,
    });
    for (const result of results) {
      await this.notifyTransition(result);
    }
    return {
      storesEvaluated: results.length,
      storesTransitioned: results.filter((result) => result.transition.transitioned).length,
    };
  }

  /**
   * Puts back to "ready" the stores held in "attention_required" only by their
   * order-intake health check, which no longer blocks a store. Run it before a
   * poll lists its stores, so their orders are recorded while launch-ready.
   */
  async restoreStoresHeldOnlyByOrderIntakeHealth(input: {
    platform: string;
    limit: number;
  }): Promise<DropshipOrderIntakeHealthConnectionIdentity[]> {
    const parsed = z.object({
      platform: platformSchema,
      limit: z.number().int().positive().max(1000),
    }).strict().parse(input);
    const restored = await this.deps.repository.restoreStoresHeldOnlyByOrderIntakeHealth({
      ...parsed,
      now: this.deps.clock.now(),
    });
    for (const connection of restored) {
      this.deps.logger.info({
        code: "DROPSHIP_STORE_SETUP_STATUS_RESTORED",
        message: "Dropship store is ready again: only its order-intake health check was holding it.",
        context: {
          vendorId: connection.vendorId,
          storeConnectionId: connection.storeConnectionId,
          platform: connection.platform,
          before: "attention_required",
          after: "ready",
        },
      });
    }
    return restored;
  }

  private async notifyTransition(result: DropshipOrderIntakeHealthRepositoryResult): Promise<void> {
    const sender = this.deps.notificationSender;
    const { current, previousIncident } = result.transition;
    const incident = current.incident;
    if (!sender || !incident) return;
    const context = {
      vendorId: current.vendorId, storeConnectionId: current.storeConnectionId,
      platform: current.platform, startedMs: incident.startedMs,
    };
    let completed = true;
    for (const channel of ["in_app", "email"] as const) {
      const milestone = channel === "in_app" ? "statusDue" : "emailDue";
      if (!incident[milestone]) continue;
      if (!sender.listEventsByKey && previousIncident?.startedMs === incident.startedMs && previousIncident[milestone]) {
        completed = false;
        continue;
      }
      const opening = intakeNotice(result.connection, channel, incident.startedMs, false);
      const notice = incident.reconciled
        ? intakeNotice(result.connection, channel, incident.startedMs, true)
        : opening;
      if (!await this.dispatchMilestone(sender, opening, notice, channel, context)) completed = false;
    }
    // Until the compare-and-clear commits, the next successful observation
    // can resume the exact same per-channel keys, including after a restart.
    if (incident.reconciled && completed) {
      try {
        await this.deps.repository.completeResolution?.(context);
      } catch {
        this.deps.logger.warn({
          code: "DROPSHIP_ORDER_INTAKE_RESOLUTION_RECORD_FAILED",
          message: "Order intake resolution will be checked again on the next observation.",
          context,
        });
      }
    }
  }

  private async dispatchMilestone(
    sender: NonNullable<DropshipOrderIntakeHealthServiceDependencies["notificationSender"]>,
    opening: DropshipNotificationSenderInput,
    notice: DropshipNotificationSenderInput,
    channel: DropshipNotificationDeliveryChannel,
    context: Record<string, unknown>,
  ): Promise<boolean> {
    const { vendorId, idempotencyKey } = notice;
    const lookup = sender.listEventsByKey?.bind(sender);
    const attempts = 2;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        if (idempotencyKey !== opening.idempotencyKey) {
          if (!lookup) return false;
          const openings = await lookup({ vendorId, idempotencyKey: opening.idempotencyKey });
          const prior = openings.find(row => row.channel === channel);
          // Never resolve for a channel that didn't receive the opening.
          if (!prior || prior.status === "failed") return true;
          if (prior.status !== "delivered") return false;
        }
        const existing = await lookup?.({ vendorId, idempotencyKey });
        if (existing?.length) {
          if (existing.some(row => row.status !== "delivered")) {
            this.deps.logger.error({
              code: "DROPSHIP_ORDER_INTAKE_DELIVERY_REVIEW",
              message: "Order intake notice delivery is unconfirmed. Check the provider before resending.",
              context: { ...context, channel, idempotencyKey },
            });
          }
          // A committed insert has an owner. A failed or ambiguous provider
          // handoff requires review, not another provider call.
          return true;
        }
        await sender.send(notice);
        return true;
      } catch {
        this.deps.logger.warn({
          code: "DROPSHIP_ORDER_INTAKE_HEALTH_NOTIFICATION_FAILED",
          message: "Order intake notification could not be confirmed.",
          context: { ...context, channel, idempotencyKey, attempt },
        });
      }
    }
    return false;
  }
}

function intakeNotice(
  connection: DropshipOrderIntakeHealthConnectionIdentity,
  channel: DropshipNotificationDeliveryChannel,
  startedMs: number,
  recovered: boolean,
): DropshipNotificationSenderInput {
  const { vendorId, storeConnectionId, platform } = connection;
  // Key and content exclude mutable severity, provider error details, labels
  // and poll counts. An insertion retry must hash to the same request.
  const store = `your ${vendorPlatformName(platform)} store (#${storeConnectionId})`;
  const common = {
    vendorId, channels: [channel],
    payload: { vendorId, storeConnectionId, platform, startedAt: new Date(startedMs).toISOString() },
    idempotencyKey: ["order-intake-health", storeConnectionId, startedMs, channel, recovered ? "resolved" : "delayed"].join(":"),
  };
  if (recovered) {
    return {
      ...common, critical: false, eventType: DROPSHIP_NOTIFICATION_EVENTS.ORDER_INTAKE_RECOVERED,
      title: "Orders are coming in again",
      message: `Order imports from ${store} have resumed. We checked the delayed orders.`,
    };
  }
  return {
    ...common, critical: true,
    eventType: channel === "email" ? DROPSHIP_NOTIFICATION_EVENTS.ORDER_INTAKE_STOPPED : DROPSHIP_NOTIFICATION_EVENTS.ORDER_INTAKE_DEGRADED,
    title: "Order imports are delayed",
    message: `We're having trouble reading new orders from ${store}. We'll keep trying and check for delayed orders.`,
  };
}

export const systemDropshipOrderIntakeHealthClock: DropshipClock = {
  now: () => new Date(),
};

export function makeDropshipOrderIntakeHealthLogger(): DropshipLogger {
  return createDropshipPlatformLogger("dropship.order_intake_health");
}
