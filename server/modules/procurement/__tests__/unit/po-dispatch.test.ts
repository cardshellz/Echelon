import { describe, expect, it } from "vitest";
import { supplierDispatchCommand, supplierDispatchKey, type SupplierDispatchEntry } from "@shared/procurement/po-dispatch";
import { requiredDispatchIntent, sameApprovedTerms, transportFailure, transportState } from "../../domain/po-dispatch";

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
