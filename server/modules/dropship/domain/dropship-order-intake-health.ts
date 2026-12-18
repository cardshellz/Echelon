import { z } from "zod";

export const DROPSHIP_ORDER_INTAKE_HEALTH_STATUSES = [
  "healthy",
  "warning",
  "degraded",
  "stopped",
] as const;

export type DropshipOrderIntakeHealthStatus =
  typeof DROPSHIP_ORDER_INTAKE_HEALTH_STATUSES[number];

export const DROPSHIP_ORDER_INTAKE_MODES = ["poll", "webhook"] as const;
export type DropshipOrderIntakeMode = typeof DROPSHIP_ORDER_INTAKE_MODES[number];

// A transport success is not evidence that missed orders and funding agree.
// Keep the vendor incident independent of the health severity and retry count.
export const intakeIncidentSchema = z.object({
  startedMs: z.number().int().nonnegative().safe(),
  lastCheckMs: z.number().int().nonnegative().safe().nullable(),
  successfulChecks: z.number().int().min(0).max(2),
  statusDue: z.boolean(),
  emailDue: z.boolean(),
  reconciled: z.boolean(),
  unresolvedConflict: z.boolean().optional(),
}).strict();
export type IntakeIncident = z.infer<typeof intakeIncidentSchema>;
export const DEFAULT_VENDOR_STATUS_MINUTES = 10;
export const DEFAULT_VENDOR_EMAIL_MINUTES = 30;
const MINUTE_MS = 60_000;

export interface DropshipOrderIntakeHealthRecord {
  incident?: IntakeIncident | null;
  vendorId: number;
  storeConnectionId: number;
  platform: string;
  mode: DropshipOrderIntakeMode;
  status: DropshipOrderIntakeHealthStatus;
  consecutiveFailures: number;
  lastAttemptAt: Date | null;
  lastSuccessAt: Date | null;
  lastFailureAt: Date | null;
  lastFailureCode: string | null;
  lastFailureMessage: string | null;
  statusChangedAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

export interface DropshipOrderIntakeHealthPolicy {
  degradedAfterFailures: number;
  stoppedAfterFailures: number;
  degradedAfterMs: number;
  stoppedAfterMs: number;
  vendorStatusAfterMs?: number;
  vendorEmailAfterMs?: number;
}

export interface DropshipOrderIntakeHealthTransition {
  previousIncident?: IntakeIncident | null;
  previousStatus: DropshipOrderIntakeHealthStatus | null;
  current: DropshipOrderIntakeHealthRecord;
  transitioned: boolean;
  reason: "poll_succeeded" | "poll_failed" | "poll_stale";
}

export function deriveDropshipOrderIntakePollSucceeded(input: {
  current: DropshipOrderIntakeHealthRecord | null;
  vendorId: number;
  storeConnectionId: number;
  platform: string;
  mode: DropshipOrderIntakeMode;
  now: Date;
  syncedThrough?: Date;
  backlogReconciled?: boolean;
  hadOrderConflict?: boolean;
}): DropshipOrderIntakeHealthTransition {
  const previousStatus = input.current?.status ?? null;
  const createdAt = input.current?.createdAt ?? input.now;
  const current: DropshipOrderIntakeHealthRecord = {
    vendorId: input.vendorId,
    storeConnectionId: input.storeConnectionId,
    platform: input.platform,
    mode: input.mode,
    incident: successfulCheck(input.current?.incident, input.syncedThrough, input.backlogReconciled, input.hadOrderConflict),
    status: "healthy",
    consecutiveFailures: 0,
    lastAttemptAt: input.now,
    lastSuccessAt: input.now,
    lastFailureAt: null,
    lastFailureCode: null,
    lastFailureMessage: null,
    statusChangedAt: previousStatus === "healthy"
      ? input.current!.statusChangedAt
      : input.now,
    createdAt,
    updatedAt: input.now,
  };
  return {
    previousStatus,
    previousIncident: input.current?.incident,
    current,
    transitioned: previousStatus !== "healthy",
    reason: "poll_succeeded",
  };
}

export function deriveDropshipOrderIntakePollFailed(input: {
  current: DropshipOrderIntakeHealthRecord | null;
  vendorId: number;
  storeConnectionId: number;
  platform: string;
  mode: DropshipOrderIntakeMode;
  failureCode: string;
  failureMessage: string;
  now: Date;
  policy: DropshipOrderIntakeHealthPolicy;
}): DropshipOrderIntakeHealthTransition {
  assertPolicy(input.policy);
  const previousStatus = input.current?.status ?? null;
  const consecutiveFailures = (input.current?.consecutiveFailures ?? 0) + 1;
  const status = retainMoreSevereStatus(
    failureStatus(consecutiveFailures, input.policy),
    previousStatus,
  );
  const current: DropshipOrderIntakeHealthRecord = {
    vendorId: input.vendorId,
    storeConnectionId: input.storeConnectionId,
    platform: input.platform,
    mode: input.mode,
    status,
    incident: interrupted(input.current?.incident, input.now, input.now, input.policy),
    consecutiveFailures,
    lastAttemptAt: input.now,
    lastSuccessAt: input.current?.lastSuccessAt ?? null,
    lastFailureAt: input.now,
    lastFailureCode: input.failureCode,
    lastFailureMessage: input.failureMessage,
    statusChangedAt: previousStatus === status
      ? input.current!.statusChangedAt
      : input.now,
    createdAt: input.current?.createdAt ?? input.now,
    updatedAt: input.now,
  };
  return {
    previousStatus,
    previousIncident: input.current?.incident,
    current,
    transitioned: previousStatus !== status,
    reason: "poll_failed",
  };
}

export function deriveDropshipOrderIntakePollStale(input: {
  current: DropshipOrderIntakeHealthRecord | null;
  vendorId: number;
  storeConnectionId: number;
  platform: string;
  mode: DropshipOrderIntakeMode;
  observedSince: Date;
  now: Date;
  policy: DropshipOrderIntakeHealthPolicy;
}): DropshipOrderIntakeHealthTransition | null {
  assertPolicy(input.policy);
  const heartbeatAt = input.current?.lastAttemptAt ?? input.observedSince;
  const elapsedMs = Math.max(0, input.now.getTime() - heartbeatAt.getTime());
  const thresholdStatus = elapsedMs >= input.policy.stoppedAfterMs
    ? "stopped"
    : elapsedMs >= input.policy.degradedAfterMs
      ? "degraded"
      : null;
  if (!thresholdStatus) return null;
  const status = retainMoreSevereStatus(thresholdStatus, input.current?.status ?? null);
  const transitioned = input.current?.status !== status;
  if (!transitioned && !input.current?.incident) return null;

  const failureCode = "DROPSHIP_ORDER_INTAKE_STALE";
  const failureMessage = `No order-intake heartbeat has been recorded for ${Math.floor(elapsedMs / 60_000)} minutes.`;
  return {
    previousStatus: input.current?.status ?? null,
    transitioned,
    previousIncident: input.current?.incident,
    reason: "poll_stale",
    current: {
      vendorId: input.vendorId,
      storeConnectionId: input.storeConnectionId,
      platform: input.platform,
      mode: input.mode,
      status,
      incident: interrupted(input.current?.incident, heartbeatAt, input.now, input.policy),
      consecutiveFailures: input.current?.consecutiveFailures ?? 0,
      lastAttemptAt: input.current?.lastAttemptAt ?? null,
      lastSuccessAt: input.current?.lastSuccessAt ?? null,
      lastFailureAt: input.now,
      lastFailureCode: failureCode,
      lastFailureMessage: failureMessage,
      statusChangedAt: transitioned ? input.now : input.current!.statusChangedAt,
      createdAt: input.current?.createdAt ?? input.now,
      updatedAt: input.now,
    },
  };
}

function interrupted(
  previous: IntakeIncident | null | undefined,
  observedSince: Date,
  now: Date,
  policy: DropshipOrderIntakeHealthPolicy,
): IntakeIncident {
  const ongoing = previous?.reconciled ? null : previous;
  const startedMs = ongoing?.startedMs ?? observedSince.getTime();
  const elapsed = now.getTime() - startedMs;
  const statusAfter = policy.vendorStatusAfterMs ?? DEFAULT_VENDOR_STATUS_MINUTES * MINUTE_MS;
  const emailAfter = policy.vendorEmailAfterMs ?? DEFAULT_VENDOR_EMAIL_MINUTES * MINUTE_MS;
  if (!Number.isSafeInteger(statusAfter) || statusAfter <= 0 || !Number.isSafeInteger(emailAfter) || emailAfter <= statusAfter) {
    throw new Error("Invalid vendor order intake notice thresholds.");
  }
  return {
    startedMs,
    // An older concurrent pass completing late must not count after a failure.
    lastCheckMs: Math.max(ongoing?.lastCheckMs ?? startedMs, now.getTime()),
    successfulChecks: 0, reconciled: false,
    unresolvedConflict: ongoing?.unresolvedConflict === true,
    statusDue: ongoing?.statusDue === true || elapsed >= statusAfter,
    emailDue: ongoing?.emailDue === true || elapsed >= emailAfter,
  };
}

function successfulCheck(
  previous: IntakeIncident | null | undefined, syncedThrough: Date | undefined, reconciled: boolean | undefined,
  hadOrderConflict: boolean | undefined,
): IntakeIncident | null {
  if (!previous) return null;
  // A committed resolution awaiting insertion may be retried only if a
  // fresh observation still verifies the backlog. Do not revive it later.
  if (previous.reconciled) return reconciled === true && !hadOrderConflict ? previous : null;
  if (hadOrderConflict) {
    return { ...previous, successfulChecks: 0, unresolvedConflict: true };
  }
  if (!syncedThrough || syncedThrough.getTime() <= (previous.lastCheckMs ?? previous.startedMs)) return previous;
  const successfulChecks = Math.min(2, previous.successfulChecks + 1);
  return {
    ...previous, successfulChecks, lastCheckMs: syncedThrough.getTime(),
    reconciled: successfulChecks === 2 && reconciled === true && !previous.unresolvedConflict,
  };
}

function failureStatus(
  consecutiveFailures: number,
  policy: DropshipOrderIntakeHealthPolicy,
): DropshipOrderIntakeHealthStatus {
  if (consecutiveFailures >= policy.stoppedAfterFailures) return "stopped";
  if (consecutiveFailures >= policy.degradedAfterFailures) return "degraded";
  return "warning";
}

function retainMoreSevereStatus(
  candidate: DropshipOrderIntakeHealthStatus,
  current: DropshipOrderIntakeHealthStatus | null,
): DropshipOrderIntakeHealthStatus {
  if (!current) return candidate;
  const rank: Record<DropshipOrderIntakeHealthStatus, number> = {
    healthy: 0,
    warning: 1,
    degraded: 2,
    stopped: 3,
  };
  return rank[current] > rank[candidate] ? current : candidate;
}

function assertPolicy(policy: DropshipOrderIntakeHealthPolicy): void {
  if (
    !Number.isInteger(policy.degradedAfterFailures)
    || policy.degradedAfterFailures <= 0
    || !Number.isInteger(policy.stoppedAfterFailures)
    || policy.stoppedAfterFailures <= policy.degradedAfterFailures
    || !Number.isInteger(policy.degradedAfterMs)
    || policy.degradedAfterMs <= 0
    || !Number.isInteger(policy.stoppedAfterMs)
    || policy.stoppedAfterMs <= policy.degradedAfterMs
  ) {
    throw new Error("Invalid dropship order-intake health policy.");
  }
}
