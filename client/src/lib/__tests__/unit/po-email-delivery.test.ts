import { describe, expect, it } from "vitest";
import { parsePoEmailCommandResult, parsePoEmailDeliveries, poEmailDeliveryPresentation } from "../../po-email-delivery";

describe("PO email command and history boundary", () => {
  const delivery = {
    id: 7, purchaseOrderId: 42, status: "queued", toEmail: "supplier@example.invalid",
    createdAt: "2026-09-01T12:00:00.000Z",
  };
  it("accepts a matching delivery only for the requested action", () => {
    expect(parsePoEmailCommandResult({ ok: true, delivery }, 42)).toMatchObject(delivery);
    expect(parsePoEmailCommandResult({ ok: true, delivery: { ...delivery, replayOfId: 2 } }, 42, 2)).toMatchObject(delivery);
    expect(parsePoEmailDeliveries({ deliveries: [delivery] }, 42).deliveries[0]).toMatchObject(delivery);
  });
  it.each([{ purchaseOrderId: 41 }, { status: "delivered" }, { id: 0 }, { createdAt: "bad" }])("rejects mismatched or malformed deliveries %j", patch => {
    const invalid = { ...delivery, ...patch };
    expect(() => parsePoEmailCommandResult({ ok: true, delivery: invalid }, 42)).toThrow("could not be verified");
    expect(() => parsePoEmailDeliveries({ deliveries: [invalid] }, 42)).toThrow("could not be verified");
  });
  it("rejects an error envelope or the wrong replay source", () => {
    expect(() => parsePoEmailCommandResult({ ok: false, delivery }, 42)).toThrow("could not be verified");
    expect(() => parsePoEmailCommandResult({ ok: true, delivery }, 42, 2)).toThrow("could not be verified");
  });
  it.each(["PO_EMAIL_REVIEW_REQUIRED", "LEASE_EXHAUSTED"])("disables replay after %s", lastErrorCode => {
    expect(poEmailDeliveryPresentation({ status: "dead_letter", lastErrorCode })).toMatchObject({
      canReplay: false, needsAttention: true,
    });
  });
});

describe("PO email transport and document hold presentation", () => {
  it.each(["queued", "processing", "dead_letter"] as const)("does not describe held %s as queued or sending", (status) => {
    expect(poEmailDeliveryPresentation({ status, documentHoldReason: "LEGACY_DOCUMENT_UNVERIFIED" })).toMatchObject({
      label: "Held for document review", needsAttention: true, canReplay: false,
    });
  });
  it("preserves actual provider acceptance after an in-flight held attempt finishes", () => {
    const result = poEmailDeliveryPresentation({ status: "sent", documentHoldReason: "LEGACY_DOCUMENT_UNVERIFIED" });
    expect(result.label).toBe("Accepted by email provider");
    expect(result.description).toContain("Recipient delivery is not confirmed");
    expect(result.canReplay).toBe(false);
  });
  it("allows replay only for an unheld failed snapshot", () => {
    expect(poEmailDeliveryPresentation({ status: "dead_letter" }).canReplay).toBe(true);
    expect(poEmailDeliveryPresentation({ status: "partially_sent" }).canReplay).toBe(false);
    expect(poEmailDeliveryPresentation({ status: "sent" }).label).not.toBe("Delivered");
  });
  it("disables replay when provider acceptance was already recorded before local finalize failed (PWF-01)", () => {
    const result = poEmailDeliveryPresentation({
      status: "dead_letter",
      providerMessageId: "<provider-id@example.com>",
      lastErrorCode: "LOCAL_FINALIZE_FAILED_AFTER_SMTP_ACCEPT",
    });
    expect(result.needsAttention).toBe(true);
    expect(result.canReplay).toBe(false);
    expect(result.description).toContain("prevent duplicate purchase orders");
  });
  it("blocks replay when the provider outcome is uncertain", () => {
    const result = poEmailDeliveryPresentation({
      status: "dead_letter",
      lastErrorCode: "SMTP_OUTCOME_UNCERTAIN",
    });
    expect(result.label).toBe("Provider outcome uncertain");
    expect(result.needsAttention).toBe(true);
    expect(result.canReplay).toBe(false);
    expect(result.description).toContain("Replay is disabled");
  });
});
