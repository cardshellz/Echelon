import { createHash } from "node:crypto";
import { canonicalJson } from "@shared/utils/canonical-json";
import type { SupplierDispatchEntry } from "@shared/procurement/po-dispatch";

export function dispatchFingerprint(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

interface DispatchLifecycle {
  status: string;
  physicalStatus: string;
  sent: boolean;
  supplierAcknowledged: boolean;
  sendingSkipped: boolean;
}

const legacyDispatchStatuses = new Set(["sent", "acknowledged", "partially_received", "received", "closed"]);

export function canPrepareSupplierDispatch(status: string): boolean {
  return status === "approved" || status === "placed" || legacyDispatchStatuses.has(status);
}

/** Legacy orders can predate dispatch records. A recorded skip remains
 * distinct from a send even after receiving advances the order status. */
export function hasPriorSupplierDispatch(header: DispatchLifecycle): boolean {
  return header.sent || (!header.sendingSkipped && legacyDispatchStatuses.has(header.status));
}

export interface DispatchAttempt {
  entry: SupplierDispatchEntry;
  status: string;
  held: boolean;
  providerAccepted: boolean;
  resolvedFailed: boolean;
}

/** A held snapshot can appear failed in the timeline while a transport is
 * still queued. Only a terminal failure with no acceptance evidence is safe. */
function definitivelyUnsent({ entry, status, held, providerAccepted, resolvedFailed }: DispatchAttempt): boolean {
  if (entry.channel !== "email" || status !== "dead_letter" || entry.state !== "failed"
      || held || providerAccepted || entry.sentAt !== null || entry.deliveredAt !== null) return false;
  return resolvedFailed || (entry.documentId !== null && !!entry.reason?.trim());
}

export function canSkipSupplierDispatch(header: DispatchLifecycle, attempts: readonly DispatchAttempt[]): boolean {
  return header.status === "approved" && header.physicalStatus === "draft"
    && !header.sent && !header.supplierAcknowledged && !header.sendingSkipped && attempts.every(definitivelyUnsent);
}

/** Sending stamps orderDate and updatedAt, neither change is a new commercial
 * offer. Compare every other supplier-visible field and always send the exact
 * stored approval. An existing order date remains part of the comparison. */
export function sameApprovedTerms<T extends { sourceRevision: string; sourceUpdatedAt: string; orderDate: string | null }>(
  saved: T, current: T, previouslySent: boolean,
): boolean {
  const normalized = { ...current, sourceRevision: saved.sourceRevision, sourceUpdatedAt: saved.sourceUpdatedAt,
    orderDate: previouslySent && saved.orderDate === null ? null : current.orderDate };
  return dispatchFingerprint(saved) === dispatchFingerprint(normalized);
}

export function requiredDispatchIntent(history: SupplierDispatchEntry[], documentId: number | null, previouslySent: boolean) {
  const accepted = history.find(row => row.state === "sent" || row.state === "delivered");
  if (accepted) return accepted.documentId !== null && accepted.documentId === documentId ? "resend" : "amended";
  // An old external attestation does not prove exactly which revision was sent.
  if (previouslySent) return "amended";
  return history.length ? "resend" : "initial";
}

export const uncertainProviderCodes = [
  "SMTP_OUTCOME_UNCERTAIN", "LEASE_EXHAUSTED", "LOCAL_FINALIZE_FAILED_AFTER_SMTP_ACCEPT", "PARTIAL_RECIPIENT_REJECTION",
] as const;

/** Old dead letters may retain provider acceptance without the current
 * failure code. A message id from the provider always wins over a retry. */
export function transportFailure(status: string, failure: string | null, providerId: string | null) {
  return status === "dead_letter" && providerId ? "LOCAL_FINALIZE_FAILED_AFTER_SMTP_ACCEPT" : failure;
}

export function transportState(input: {
  status: string; failure: string | null; held: boolean; resolution: string | null; delivered: boolean;
}): SupplierDispatchEntry["state"] {
  if (input.delivered) return "delivered";
  if (input.resolution === "resolve_failed") return "failed";
  if (input.resolution === "resolve_sent" || input.status === "sent") return "sent";
  if (input.status === "partially_sent" || uncertainProviderCodes.some(code => code === input.failure)) return "unknown";
  if (input.status === "processing" && input.held) return "unknown";
  if (input.held || input.status === "dead_letter") return "failed";
  return "queued";
}
