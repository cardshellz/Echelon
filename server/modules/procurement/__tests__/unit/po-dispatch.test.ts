import { describe, expect, it } from "vitest";
import { supplierDispatchCommand, supplierDispatchKey, supplierDispatchReceipt, type SupplierDispatchEntry } from "@shared/procurement/po-dispatch";
import { canPrepareSupplierDispatch, canSkipSupplierDispatch, hasPriorSupplierDispatch, requiredDispatchIntent, sameApprovedTerms,
  transportFailure, transportState, type DispatchAttempt } from "../../domain/po-dispatch";

describe("supplier dispatch intent and provider evidence", () => {
  const saved = {
    sourceRevision: "a".repeat(64), sourceUpdatedAt: "2026-01-01", orderDate: null as string | null,
    lines: [{ id: 1, qty: 2 }], totalCents: 10_000,
  };
  const after = { ...saved, sourceRevision: "b".repeat(64), sourceUpdatedAt: "2026-01-02", orderDate: "2026-01-02" };
  const entry: SupplierDispatchEntry = {
    id: 10, channel: "email", state: "sent", actorId: "buyer", destination: "vendor@example.invalid",
    documentId: 1, sourceRevision: saved.sourceRevision, intent: "initial", requestedAt: "2026-01-01T12:00:00Z",
    sentAt: "2026-01-01T12:01:00Z", deliveredAt: null, reference: null, reason: null,
  };
  const approved = { status: "approved", physicalStatus: "draft", sent: false, supplierAcknowledged: false, sendingSkipped: false };
  const rejected: DispatchAttempt = {
    entry: { ...entry, state: "failed", sentAt: null, reason: "SMTP_DELIVERY_FAILED" },
    status: "dead_letter", held: false, providerAccepted: false, resolvedFailed: false,
  };
  it("allows skipping only an approved order that has not progressed or sent", () => {
    expect(canSkipSupplierDispatch(approved, [])).toBe(true);
    for (const change of [{ status: "draft" }, { status: "pending_approval" }, { status: "cancelled" },
      { status: "placed" }, { physicalStatus: "receiving" }, { sent: true }, { supplierAcknowledged: true }, { sendingSkipped: true }]) {
      expect(canSkipSupplierDispatch({ ...approved, ...change }, [])).toBe(false);
    }
  });
  it("allows a confirmed rejection but fails closed on held, accepted, pending or unverifiable attempts", () => {
    expect(canSkipSupplierDispatch(approved, [rejected])).toBe(true);
    const legacy = { ...rejected, entry: { ...rejected.entry, documentId: null } };
    expect(canSkipSupplierDispatch(approved, [legacy])).toBe(false);
    expect(canSkipSupplierDispatch(approved, [{ ...legacy, resolvedFailed: true }])).toBe(true);
    for (const attempt of [
      { ...rejected, entry }, { ...rejected, held: true }, { ...rejected, providerAccepted: true },
      { ...rejected, status: "queued" }, { ...rejected, status: "processing" },
      { ...rejected, entry: { ...rejected.entry, reason: null } },
      { ...rejected, entry: { ...rejected.entry, sentAt: entry.sentAt }, resolvedFailed: true },
      { ...rejected, entry: { ...rejected.entry, deliveredAt: entry.sentAt } },
      { ...rejected, status: "partially_sent", resolvedFailed: true },
    ]) expect(canSkipSupplierDispatch(approved, [rejected, attempt])).toBe(false);
    for (const state of ["queued", "unknown", "sent", "delivered"] as const) {
      expect(canSkipSupplierDispatch(approved, [{ ...rejected, entry: { ...rejected.entry, state } }])).toBe(false);
    }
  });
  it("keeps a skipped order eligible for a first reviewed send after physical progress", () => {
    for (const status of ["draft", "pending_approval", "cancelled", "unknown"]) {
      expect(canPrepareSupplierDispatch(status)).toBe(false);
      expect(hasPriorSupplierDispatch({ ...approved, status })).toBe(false);
    }
    for (const status of ["placed", "acknowledged", "partially_received", "received", "closed"]) {
      expect(canPrepareSupplierDispatch(status)).toBe(true);
      const prior = hasPriorSupplierDispatch({ ...approved, status, sendingSkipped: true });
      expect(requiredDispatchIntent([], 1, prior)).toBe("initial");
      expect(requiredDispatchIntent([entry], 1, prior)).toBe("resend");
      expect(requiredDispatchIntent([entry], 2, prior)).toBe("amended");
    }
    expect(hasPriorSupplierDispatch({ ...approved, status: "received" })).toBe(true);
    expect(hasPriorSupplierDispatch({ ...approved, sendingSkipped: true, sent: true })).toBe(true);
  });
  it("accepts explicit skip confirmation without a send destination, reference or document", () => {
    const body = { kind: "skip_sending", reviewVersion: saved.sourceRevision, confirmed: true };
    expect(supplierDispatchCommand.parse(body)).toEqual(body);
    for (const change of [{ confirmed: false }, { confirmed: undefined }, { reviewVersion: "old" }, { documentId: 1 },
      { toEmail: "vendor@example.invalid" }, { actorId: "forged" }, { intent: "initial" }, { evidenceReference: "sent" }]) {
      expect(supplierDispatchCommand.safeParse({ ...body, ...change }).success).toBe(false);
    }
    const receipt = { id: 1, purchaseOrderId: 10, commandKey: "skip-key-1", kind: "skip_sending",
      recordedAt: entry.requestedAt, emailId: null, documentId: null };
    expect(supplierDispatchReceipt.parse(receipt)).toEqual(receipt);
    expect(supplierDispatchReceipt.safeParse({ ...receipt, documentId: 12 }).success).toBe(true);
    expect(supplierDispatchReceipt.safeParse({ ...receipt, emailId: 1 }).success).toBe(false);
  });
  it("only exempts lifecycle dates first populated at dispatch", () => {
    expect(sameApprovedTerms(saved, after, false)).toBe(false);
    expect(sameApprovedTerms(saved, after, true)).toBe(true);
    expect(sameApprovedTerms(after, { ...after, orderDate: "2026-01-03" }, true)).toBe(false);
    expect(sameApprovedTerms(saved, { ...after, lines: [{ id: 1, qty: 3 }] }, true)).toBe(false);
    expect(sameApprovedTerms(saved, { ...after, totalCents: 9999 }, true)).toBe(false);
  });
  it("requires intent even for historical copies, failed attempts and amended revisions", () => {
    expect(requiredDispatchIntent([], 1, false)).toBe("initial");
    expect(requiredDispatchIntent([], 1, true)).toBe("amended");
    expect(requiredDispatchIntent([{ ...entry, state: "failed" }], 1, false)).toBe("resend");
    expect(requiredDispatchIntent([{ ...entry, state: "delivered" }], 1, true)).toBe("resend");
    expect(requiredDispatchIntent([{ ...entry, state: "failed" }, entry], 2, true)).toBe("amended");
    expect(requiredDispatchIntent([{ ...entry, documentId: null }], 1, true)).toBe("amended");
  });
  it.each([
    ["queued", null, false, "queued"], ["processing", null, false, "queued"],
    ["queued", null, true, "failed"], ["processing", null, true, "unknown"],
    ["sent", null, false, "sent"], ["partially_sent", null, false, "unknown"],
    ["dead_letter", "SMTP_OUTCOME_UNCERTAIN", false, "unknown"], ["dead_letter", "LEASE_EXHAUSTED", true, "unknown"],
    ["dead_letter", "LOCAL_FINALIZE_FAILED_AFTER_SMTP_ACCEPT", false, "unknown"], ["dead_letter", "EAUTH", false, "failed"],
  ] as const)("presents %s %s held=%s without inferring delivery", (status, failure, held, state) => {
    expect(transportState({ status, failure, held, delivered: false, resolution: null })).toBe(state);
  });
  it("keeps acceptance proof even on a historical failure without an error code", () => {
    const failure = transportFailure("dead_letter", null, "smtp-record");
    expect(failure).toBe("LOCAL_FINALIZE_FAILED_AFTER_SMTP_ACCEPT");
    const transport = { status: "dead_letter", held: false, failure, delivered: false, resolution: null };
    expect(transportState(transport)).toBe("unknown");
    expect(transportState({ ...transport, resolution: "resolve_sent" })).toBe("sent");
    expect(transportState({ ...transport, resolution: "resolve_sent", delivered: true })).toBe("delivered");
    expect(transportState({ ...transport, failure: "SMTP_OUTCOME_UNCERTAIN", resolution: "resolve_failed" })).toBe("failed");
  });
  it("validates confirmation, evidence, identity boundaries and key length", () => {
    const body = { kind: "external", intent: "initial", documentId: 2_147_483_647, reviewVersion: saved.sourceRevision,
      confirmed: true, evidenceReference: "y".repeat(500) };
    expect(supplierDispatchCommand.parse(body)).toEqual(body);
    for (const change of [{ actorId: "forged" }, { documentId: 0 }, { documentId: 2_147_483_648 }, { confirmed: false },
      { evidenceReference: "  " }, { evidenceReference: "x".repeat(501) }, { reviewVersion: "v" }]) {
      expect(supplierDispatchCommand.safeParse({ ...body, ...change }).success).toBe(false);
    }
    expect(supplierDispatchKey.safeParse("a".repeat(200)).success).toBe(true);
    expect(supplierDispatchKey.safeParse("a".repeat(201)).success).toBe(false);
    expect(supplierDispatchKey.safeParse("a\n123456").success).toBe(false);
  });
});
