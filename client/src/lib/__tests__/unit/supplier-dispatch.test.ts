import { describe, expect, it, vi } from "vitest";
import { canReviewSkip, executeDispatch } from "../../supplier-dispatch-command";
import { physicalTrackStages } from "../../../pages/purchase-order-detail/po-detail-types-and-helpers";
import { orderListFilters } from "../../procurement-order-list";
import { searchDeliveries } from "../../delivery-source";
import { parseSupplierSaveResult, parseSupplierDispatchResult, parseSupplierPreparationResult, supplierDispatchReviewedVersion } from "../../supplier-dispatch";

describe("placing an approved order without sending", () => {
  it("preserves placement after receiving without inventing a send or acknowledgment", () => {
    const received = physicalTrackStages("received", true);
    expect(received).toContain("placed");
    expect(received).not.toContain("sent");
    expect(received).not.toContain("acknowledged");
    expect(physicalTrackStages("received", true, null, "2026-11-01")).toContain("acknowledged");
    expect(physicalTrackStages("sent", false)).not.toContain("placed");
    expect(physicalTrackStages("sent", false)).toContain("sent");
    expect(orderListFilters("physical=placed").physical).toBe("placed");
  });

  it("offers review only with no earlier placement or unresolved delivery", () => {
    const history = { purchaseOrderId: 17, entries: [] };
    expect(canReviewSkip(history)).toBe(true);
    expect(canReviewSkip({ ...history, sendingSkipped: true })).toBe(false);
    const attempt = { id: 2, state: "failed", intent: "initial", channel: "email", documentId: 1, sourceRevision: null,
      actorId: "test", destination: "supplier@example.invalid", requestedAt: "2026-10-01T00:00:00.000Z",
      reference: null, reason: "Failed", sentAt: null, deliveredAt: null } as const;
    expect(canReviewSkip({ ...history, entries: [attempt] })).toBe(true);
    for (const state of ["sent", "delivered", "queued", "unknown"] as const) {
      expect(canReviewSkip({ ...history, entries: [{ ...attempt, state }] })).toBe(false);
    }
    expect(canReviewSkip({ ...history, entries: [{ ...attempt, sentAt: attempt.requestedAt }] })).toBe(false);
  });

  it("includes placed orders in the dock search", async () => {
    const request = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({
      total: 1, purchaseOrders: [{ id: 17, poNumber: "PO-17", status: "placed" }],
    }));
    try {
      const result = await searchDeliveries("po", "PO-17", 0, new AbortController().signal);
      const url = new URL(String(request.mock.calls[0][0]), "https://example.invalid");
      expect(url.searchParams.get("status")?.split(",")).toContain("placed");
      expect(result.items[0].id).toBe(17);
    } finally {
      request.mockRestore();
    }
  });

  it("rejects a skip receipt that asserts an email, another order or another command", async () => {
    const receipt = { id: 1, purchaseOrderId: 17, kind: "skip_sending", commandKey: "skip-order-17",
      documentId: null, emailId: null, recordedAt: "2026-12-01T00:00:00Z" };
    const request = vi.spyOn(globalThis, "fetch");
    try {
      for (const invalid of [{ emailId: 1 }, { purchaseOrderId: 8 }, { commandKey: "other-key" }, { kind: "external" }]) {
        request.mockResolvedValueOnce(Response.json({ receipt: { ...receipt, ...invalid }, replayed: false }));
        await expect(executeDispatch({ poId: 17, key: receipt.commandKey,
          command: { kind: "skip_sending", confirmed: true, reviewVersion: "a".repeat(64) } })).rejects.toThrow(/could not be verified/);
      }
    } finally {
      request.mockRestore();
    }
  });
});

describe("supplier dispatch response evidence", () => {
  const sent = { id: 17, status: "sent", physicalStatus: "sent", sentToVendorAt: "2026-10-18T12:00:00.000Z" };
  it("accepts the expected PO only with recorded sent state and timestamp", () => {
    expect(parseSupplierDispatchResult(sent, 17)).toBe("recorded");
  });
  it.each([{ ...sent, id: 18 }, { ...sent, physicalStatus: "draft" }, { ...sent, sentToVendorAt: null }, { ...sent, sentToVendorAt: "invalid" }, { success: true }, null])("rejects unsupported sent evidence %j", (body) => {
    expect(() => parseSupplierDispatchResult(body, 17)).toThrow(/could not be verified/);
  });
  it("distinguishes renewed approval from recorded dispatch", () => {
    expect(parseSupplierDispatchResult({ id: 17, status: "pending_approval", physicalStatus: "draft" }, 17)).toBe("approval_required");
    expect(() => parseSupplierDispatchResult({ id: 18, status: "pending_approval", physicalStatus: "draft" }, 17)).toThrow();
  });
  it("requires a valid displayed version and preserves its instant", () => {
    expect(supplierDispatchReviewedVersion("2026-10-18T08:00:00-04:00")).toBe("2026-10-18T12:00:00.000Z");
    for (const invalid of [undefined, null, "", "yesterday", 123]) expect(() => supplierDispatchReviewedVersion(invalid)).toThrow(/version is unavailable/);
  });
});

describe("supplier preparation evidence", () => {
  const approved = { id: 17, poNumber: "PO-17", status: "approved", physicalStatus: "draft" };
  it("accepts approved or pending preparation without any sent claim", () => {
    expect(parseSupplierPreparationResult(approved, 17).status).toBe("approved");
    expect(parseSupplierPreparationResult({ ...approved, status: "pending_approval" }).status).toBe("pending_approval");
  });
  it.each([{ ...approved, id: 99 }, { ...approved, status: "sent" }, { ...approved, physicalStatus: "sent" }, { success: true }, null])("rejects unverified preparation %j", (body) => {
    expect(() => parseSupplierPreparationResult(body, 17)).toThrow(/could not be verified/);
  });
});

describe("supplier creation and preparation evidence", () => {
  const draft = { id: 17, poNumber: "PO-17", status: "draft", physicalStatus: "draft" };
  const approved = { ...draft, status: "approved" };
  it("validates a saved draft without claiming preparation", () => {
    expect(parseSupplierSaveResult({ po: draft }, false)).toEqual({ po: draft, preparationError: null });
  });
  it.each(["approved", "pending_approval"])("validates prepared %s without dispatch", (status) => {
    expect(parseSupplierSaveResult({ po: { ...approved, status }, status, pending_approval: status === "pending_approval", dispatch_recorded: false }, true))
      .toEqual({ po: { ...approved, status }, preparationError: null });
  });
  it("preserves the verified saved PO when its preparation fails", () => {
    expect(parseSupplierSaveResult({ po: draft, status: "draft", dispatch_recorded: false, sendError: "Quote needs review" }, true))
      .toEqual({ po: draft, preparationError: "Quote needs review" });
  });
  it.each([
    null, { success: true }, { po: { ...approved, id: "17" }, dispatch_recorded: false },
    { po: approved }, { po: approved, dispatch_recorded: true },
    { po: draft, dispatch_recorded: false },
    { po: approved, status: "draft", dispatch_recorded: false },
    { po: approved, pending_approval: true, dispatch_recorded: false },
    { po: approved, sendError: {}, dispatch_recorded: false },
    { po: { ...approved, physicalStatus: "sent" }, dispatch_recorded: false },
  ])("rejects incomplete or contradictory preparation %j", (body) => {
    expect(() => parseSupplierSaveResult(body, true)).toThrow(/could not be verified/);
  });
  it("rejects a saved response from a different purchase", () => {
    expect(() => parseSupplierSaveResult({ po: draft }, false, 99)).toThrow();
    expect(parseSupplierSaveResult({ po: draft }, false, 17).po.id).toBe(17);
  });
  it("rejects preparation or errors unexpectedly returned for draft creation", () => {
    expect(() => parseSupplierSaveResult({ po: approved }, false)).toThrow();
    expect(() => parseSupplierSaveResult({ po: draft, sendError: "Unexpected preparation" }, false)).toThrow();
  });
});
