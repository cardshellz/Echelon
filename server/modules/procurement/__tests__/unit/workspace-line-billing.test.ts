import { describe, expect, it, vi } from "vitest";
import { workspaceSnapshotSchema } from "@shared/procurement/workspace";
import { projectWorkspaceBilling, projectWorkspaceProgress, readWorkspaceApEvidence } from "../../application/ap-completion";
import type { ApLedgerDbClient } from "../../application/ap-ledger.service";
import type { ApCompletionEvidence } from "../../domain/ap-completion-evidence";
import { matchInvoiceSettlements, type MatchSource } from "../../domain/ap-invoice-settlement";
import { readCompletionEvidence } from "../../infrastructure/ap-completion.repository";

vi.mock("../../infrastructure/ap-completion.repository", () => ({ readCompletionEvidence: vi.fn() }));

const order = { id: 21, orderQty: 100, lineTotalCents: 5000, unitCostMills: 5000 };
const item = { id: 81, qty: 100, cents: 5000 };
type Bill = {
  id: number;
  status?: "approved" | "disputed" | "voided";
  lines: Array<{ id: number; qty: number; cents: number; rate?: number; orderId?: number; lineId?: number; fee?: boolean }>;
  headerCents?: number;
};

function fixture(bills: Bill[], reviewedShares: Array<{ lineId: number; amountMills: number }> = []): ApCompletionEvidence {
  const sources: MatchSource[] = [];
  const invoices = bills.map(bill => {
    const status = bill.status ?? "approved";
    const amount = bill.lines.reduce((sum, row) => sum + BigInt(row.cents), BigInt(bill.headerCents ?? 0));
    const links = [...new Set(bill.lines.map(line => line.orderId ?? 10))].map(purchaseOrderId => ({
      purchaseOrderId, purchaseOrderVendorId: 5, purchaseOrderCurrency: "USD",
    }));
    const lines = bill.lines.map((row, index) => {
      const purchaseOrderId = row.orderId ?? 10;
      const purchaseOrderLineId = row.lineId ?? order.id;
      sources.push({
        invoiceId: bill.id, invoiceLineId: row.id, lineNumber: index + 1, invoicedQty: row.qty,
        lineCents: row.cents, invoiceUnitMills: row.rate ?? order.unitCostMills, purchaseOrderId, purchaseOrderLineId,
        orderUnitMills: order.unitCostMills, acceptedQty: 60, orderedQty: order.orderQty,
        lineType: row.fee ? "fee" : "product", linked: true, hasOrders: true, freight: false, approved: true,
        approvalOrder: null, voided: status === "voided",
      });
      return { id: row.id, purchaseOrderId, purchaseOrderLineId, freightCostId: null, lineTotalCents: row.cents };
    });
    return { id: bill.id, vendorId: 5, currency: "USD", status, invoicedAmountCents: Number(amount),
      paidAmountCents: 0, creditedAmountCents: 0, balanceCents: Number(amount), lines, links, payments: [] };
  });
  const matches = matchInvoiceSettlements(invoices, sources, { linkedWithoutLines: new Set(), reviewedShares });
  return {
    source: { purchaseOrderId: 10, vendorId: 5, currency: "USD", invoices },
    invoices: invoices.map(({ links, payments, ...invoice }) => ({
      ...invoice, match: matches.get(invoice.id)!, priceReview: null, inboundShipmentId: null, credits: [],
      claims: links.map(link => ({ invoiceId: invoice.id, sourceId: invoice.id, ownerId: link.purchaseOrderId, kind: "order" })),
    })),
    lines: [{ ...order, receivedQty: 60, lineType: "product", cancelledQty: 0, status: "open", closeShortReason: null }],
    payments: [], credits: [], departures: [], charges: [], ambiguousShipment: false, returns: [],
  };
}

async function read(input: ApCompletionEvidence) {
  vi.mocked(readCompletionEvidence).mockResolvedValueOnce([input]);
  return readWorkspaceApEvidence({} as ApLedgerDbClient, 10);
}

const quantities = { orderedPieces: 100, cancelledPieces: 0, receivedPieces: 60, openPieces: 40, assignedPieces: 0 };
const snapshot = workspaceSnapshotSchema.parse({
  version: "a".repeat(64), approvalReview: null,
  order: {
    id: "10", poNumber: "PO-10", vendorId: "5", vendorName: "Supplier", currency: "USD", createdBy: "creator",
    status: "partially_received", physicalStatus: "receiving", financialStatus: "payment_due",
    recommendationOwned: false, totalCents: 5000, lines: [{ id: "21", sku: "PART", productName: null, ...quantities }],
  },
  balances: { ...quantities, unassignedPieces: 40, pendingPutawayPieces: 0, billedCents: 5000, paidCents: 0,
    outstandingCents: 5000, creditedCents: 0, advanceCents: 0, unappliedAdvanceCents: 0 },
  sources: { receipts: [], shipments: [], invoices: [], payments: [] },
  costing: { status: "no_requests", pendingCount: 0 }, exceptions: [],
});

describe("Routine receipt timing in the order workspace", () => {
  it("classifies split active invoices together and excludes voids without relaxing AP's hold", async () => {
    const evidence = await read(fixture([
      { id: 2, lines: [{ id: 81, qty: 20, cents: 1000 }] },
      { id: 3, lines: [{ id: 82, qty: 80, cents: 4000 }] },
      { id: 4, status: "voided", lines: [{ ...item, id: 83 }] },
    ]));
    const before = structuredClone(evidence.completion);
    const view = projectWorkspaceProgress(snapshot, evidence, [order]);
    expect(view.awaitingReceipts).toBe(true);
    expect(view.billingReview).toBeNull();
    expect(view.lines.get(21)).toMatchObject({
      receiptState: "waiting", invoiceIds: ["2", "3"], billedPieces: 100, unmatchedPieces: 40, billedCents: 5000,
    });
    expect(evidence.completion).toEqual(before);
    expect(evidence.completion.state).toBe("review_required");
    expect(evidence.completion.issues.map(issue => issue.code)).toContain("AP_UNMATCHED_INVOICE");
  });
  it("retains excess billing even if each separate invoice fits the order", async () => {
    const evidence = await read(fixture([{ id: 2, lines: [item] }, { id: 3, lines: [{ ...item, id: 82 }] }]));
    const view = projectWorkspaceProgress(snapshot, evidence, [order]);
    expect(view.lines.get(21)).toMatchObject({ receiptState: "review", billedPieces: 200, unmatchedPieces: 140 });
    expect(view.awaitingReceipts).toBe(false);
    expect(view.billingReview?.code).toBe("AP_UNMATCHED_INVOICE");
  });
  it("keeps unverified amounts, missing lines and terminal orders actionable", async () => {
    const evidence = await read(fixture([{ id: 2, lines: [item] }]));
    for (const hold of [null, { heldPieces: BigInt(41), creditedPieces: BigInt(0) },
      { heldPieces: BigInt(39), creditedPieces: BigInt(0) }, { heldPieces: BigInt(40), creditedPieces: BigInt(41) }]) {
      const view = projectWorkspaceProgress(snapshot, {
        ...evidence, progress: { ...evidence.progress, holds: new Map([[21, hold]]) },
      }, [order]);
      expect(view.lines.get(21)?.receiptState).toBe("review");
      expect(view.awaitingReceipts).toBe(false);
    }
    const missing = projectWorkspaceProgress(snapshot, { ...evidence, invoiceMatches: new Map() }, [order]);
    expect(missing.lines.size).toBe(0);
    expect(missing.billingReview?.code).toBe("AP_UNMATCHED_INVOICE");
    const closed = { ...snapshot, order: { ...snapshot.order, status: "closed", physicalStatus: "short_closed" } };
    expect(projectWorkspaceProgress(closed, evidence, [order]).lines.get(21)?.receiptState).toBe("review");
  });
  it("prefers the actual review reason to an earlier open invoice or normal receipt hold", async () => {
    const price = fixture([{ id: 2, lines: [{ ...item, rate: 5100, cents: 5100 }] }]);
    const disputed = fixture([{ id: 2, status: "disputed", lines: [item] }]);
    const broken = fixture([{ id: 2, lines: [item] }]);
    broken.invoices[0] = { ...broken.invoices[0], paidAmountCents: 1, balanceCents: 4999 };
    for (const [input, code] of [
      [price, "AP_PRICE_REVIEW_REQUIRED"], [disputed, "AP_DISPUTED"], [broken, "AP_SETTLEMENT_MISMATCH"],
    ] as const) {
      const progress = projectWorkspaceProgress(snapshot, await read(input), [order]);
      expect(progress.awaitingReceipts).toBe(false);
      expect(progress.billingReview?.code).toBe(code);
    }
  });
  it("retains gross quantities when AP confirms the hold is fully covered by an approved return credit", async () => {
    const evidence = await read(fixture([{ id: 2, lines: [item] }]));
    const holds = new Map([[21, { heldPieces: BigInt(40), creditedPieces: BigInt(40) }]]);
    const completion = { ...evidence.completion, state: "open" as const,
      issues: evidence.completion.issues.filter(issue => issue.code !== "AP_UNMATCHED_INVOICE") };
    const view = projectWorkspaceProgress(snapshot, { ...evidence, completion, progress: { holds, review: null } }, [order]);
    expect(view.lines.get(21)).toMatchObject({ receiptState: "matched", billedPieces: 100, unmatchedPieces: 40 });
    expect(view.awaitingReceipts).toBe(false);
    expect(view.billingReview).toBeNull();
  });
  it("does not attribute a pending return credit to a future shipment", async () => {
    const input = fixture([{ id: 2, lines: [item] }]);
    input.returns.push({ id: 9, resolution: "credit", creditState: "partially_matched", creditIds: [] });
    const view = projectWorkspaceProgress(snapshot, await read(input), [order]);
    expect(view.awaitingReceipts).toBe(false);
    expect(view.billingReview?.code).toBe("AP_RETURN_CREDIT_PENDING");
  });
  it("keeps financial exceptions visible and separates unrelated physical reviews", async () => {
    const evidence = await read(fixture([{ id: 2, lines: [item] }]));
    for (const [owner, code, financial] of [
      ["ap", "PAYMENT_EVIDENCE_REVIEW", true], ["purchasing", "PO_OPEN_PAYMENT_FAILED", true],
      ["purchasing", "PO_ACKNOWLEDGED_MATCH_MISMATCH", true], ["purchasing", "COMMITMENT_REVIEW", false],
    ] as const) {
      const issue = { owner, code, sourceId: "10", message: "Review source" };
      const view = projectWorkspaceProgress({ ...snapshot, exceptions: [issue] }, evidence, [order]);
      expect(view.awaitingReceipts).toBe(!financial);
      expect(view.billingReview).toEqual(financial ? { code, message: issue.message } : null);
    }
  });
  it("accepts only a current system alert covering exactly the inspected quantity-only lines", async () => {
    const evidence = await read(fixture([{ id: 2, lines: [item] }]));
    const statement = { ...snapshot, exceptions: [
      { owner: "purchasing" as const, code: "PO_OPEN_MATCH_MISMATCH", sourceId: "10", message: "Match" },
    ] };
    const sourceFingerprint = "a".repeat(64);
    const payload = { sourceVersion: 1, sourceFingerprint, invoiceId: 2, invoiceNumber: "INV-2",
      mismatchedLineCount: 1, mismatchedLineIds: [81], matchStatuses: ["over_billed"] };
    const result = { id: 81, purchaseOrderLineId: 21, vendorInvoiceId: 2, matchStatus: "over_billed" };
    const current = { purchaseOrderId: 10, sourceFingerprint, invoiceNumbersById: new Map([[2, "INV-2"]]),
      invoicesWithoutMappedLines: [] as number[], results: [result] };
    const evaluate = (data: unknown, match = current) => projectWorkspaceProgress(statement, evidence, [order], {
      alerts: [{ id: "72", index: 0, payload: data }], match,
    });
    expect(evaluate(payload)).toMatchObject({
      awaitingReceipts: true, billingReview: null, awaitingExceptions: [{ id: "72", index: 0, sourceFingerprint }],
    });
    for (const invalid of [
      null, {}, { ...payload, sourceVersion: 2 }, { ...payload, sourceFingerprint: "b".repeat(64) },
      { ...payload, invoiceId: 3 }, { ...payload, invoiceNumber: "INV-9" },
      { ...payload, mismatchedLineCount: 2 }, { ...payload, unmappedInvoice: true },
      { ...payload, mismatchedLineIds: [82] }, { ...payload, matchStatuses: ["over_billed", "price_discrepancy"] },
    ]) {
      expect(evaluate(invalid)).toMatchObject({
        awaitingReceipts: false, billingReview: { code: "PO_OPEN_MATCH_MISMATCH" }, awaitingExceptions: [],
      });
    }
    for (const match of [
      { ...current, invoicesWithoutMappedLines: [2] }, { ...current, purchaseOrderId: 11 },
      { ...current, results: [{ ...result, matchStatus: "price_discrepancy" }] },
      { ...current, results: [{ ...result, purchaseOrderLineId: 22 }] },
    ]) {
      expect(evaluate(payload, match).awaitingExceptions).toEqual([]);
    }
  });
});

describe("AP evidence in the order workspace", () => {
  it("retains both held and approved amounts, disputed bills and the recorded rate distinct from the extension", async () => {
    const input = fixture([{ id: 9, status: "disputed", lines: [{ ...item, qty: 25000, cents: 1338750, rate: 5023 }] }]);
    const before = structuredClone(input);
    const evidence = await read(input);
    const line = { ...order, orderQty: 25000, lineTotalCents: 1250000 };
    expect(projectWorkspaceBilling(10, evidence, [line]).get(order.id)).toEqual({
      invoiceIds: ["9"], billedPieces: 25000, unmatchedPieces: 24940, billedCents: 1338750, unitMills: 5023, differenceCents: 88750, priceVariance: true,
    });
    expect(input).toEqual(before);
  });

  it("uses only AP-reviewed header cents, never a guessed share", async () => {
    const bills = [{ id: 2, lines: [item], headerCents: 31 }];
    expect(projectWorkspaceBilling(10, await read(fixture(bills)), [order]).size).toBe(0);
    const evidence = await read(fixture(bills, [{ lineId: item.id, amountMills: 3100 }]));
    expect(projectWorkspaceBilling(10, evidence, [order]).get(order.id)).toMatchObject({
      billedCents: 5031, differenceCents: 31, unitMills: 5000, priceVariance: true,
    });
  });

  it("counts repeated and split lines once, keeps mixed rates visible as a variance and excludes voids", async () => {
    const evidence = await read(fixture([
      { id: 11, lines: [{ id: 1, qty: 20, cents: 1000 }, { id: 2, qty: 20, cents: 1020, rate: 5100 }] },
      { id: 3, lines: [{ id: 3, qty: 60, cents: 2980 }] },
      { id: 2, status: "voided", lines: [item] },
    ]));
    expect(projectWorkspaceBilling(10, evidence, [order]).get(order.id)).toEqual({
      invoiceIds: ["3", "11"], billedPieces: 100, unmatchedPieces: 40, billedCents: 5000, unitMills: null, differenceCents: 0, priceVariance: true,
    });
  });

  it("isolates products from shared bills, commercial lines, standalone charges and orders without a bill", async () => {
    const input = fixture([{ id: 3, lines: [item, { ...item, id: 82, orderId: 12, lineId: 32 },
      { ...item, id: 83, lineId: 33, fee: true }] }]);
    const other = fixture([{ id: 4, lines: [{ ...item, id: 84 }] }]).invoices[0];
    input.invoices.push({ ...other, inboundShipmentId: 82 });
    const bills = projectWorkspaceBilling(10, await read(input), [order, { ...order, id: 32 }, { ...order, id: 33 }, { ...order, id: 34 }]);
    expect([...bills]).toEqual([[order.id, {
      invoiceIds: ["3"], billedPieces: 100, unmatchedPieces: 40, billedCents: 5000, unitMills: 5000, differenceCents: 0, priceVariance: false,
    }]]);
  });

  it("retains known merchandise when a shared invoice has no purchase-order payment split", async () => {
    const input = fixture([{ id: 3, lines: [item, { ...item, id: 82, orderId: 12, lineId: 32 }] }]);
    const partial = { status: "partially_paid", paidAmountCents: 2200, balanceCents: 7800 };
    const payment = { allocationId: 90, paymentId: 95, paymentVendorId: 5, paymentCurrency: "USD",
      paymentStatus: "completed", appliedAmountCents: 2200 };
    const invoice = { ...input.source.invoices[0], ...partial, payments: [payment] };
    input.source = { ...input.source, invoices: [invoice] };
    input.invoices[0] = { ...input.invoices[0], ...partial };
    const evidence = await read(input);
    expect(evidence.completion.workflow.evidence).toMatchObject({ invoicedAmountCents: 5000, paidAmountCents: null });
    expect(projectWorkspaceBilling(10, evidence, [order]).get(order.id)?.billedCents).toBe(5000);
  });

  it.each([
    [80, 5000, false], [80, 5023, true], [101, 5000, false],
  ] as const)("compares the rate but never the full order total for %i billed pieces at %i", async (qty, rate, priceVariance) => {
    const evidence = await read(fixture([{ id: 3, lines: [{ ...item, qty, rate, cents: 4100 }] }]));
    expect(projectWorkspaceBilling(10, evidence, [order]).get(order.id)).toMatchObject({
      billedPieces: qty, billedCents: 4100, unitMills: rate, differenceCents: null, priceVariance,
    });
  });

  it("preserves signed differences, genuinely free goods and nullable purchase terms", async () => {
    const evidence = await read(fixture([{ id: 3, lines: [{ ...item, cents: 0, rate: 0 }] }]));
    expect(projectWorkspaceBilling(10, evidence, [order]).get(order.id)).toMatchObject({
      billedPieces: 100, billedCents: 0, unitMills: 0, differenceCents: -5000, priceVariance: true,
    });
    const unknown = { ...order, lineTotalCents: null };
    expect(projectWorkspaceBilling(10, evidence, [unknown]).get(order.id)?.differenceCents).toBeNull();
  });

  it("withholds the entire affected line if any split is unverified or claimed by another owner", async () => {
    const input = fixture([{ id: 2, lines: [item] }, { id: 3, lines: [{ ...item, id: 82 }] }]);
    const evidence = await read(input);
    const invoiceMatches = new Map(evidence.invoiceMatches);
    invoiceMatches.delete(3);
    expect(projectWorkspaceBilling(10, { ...evidence, invoiceMatches }, [order]).size).toBe(0);
    input.invoices[1].claims.push({ invoiceId: 3, sourceId: 3, ownerId: 10, kind: "direct" });
    expect(projectWorkspaceBilling(10, await read(input), [order]).size).toBe(0);
  });

  it("never manufactures zero bills from missing, void, unresolved or mismatched evidence", async () => {
    const evidence = await read(fixture([{ id: 2, lines: [item] }]));
    expect(projectWorkspaceBilling(10, undefined, [order]).size).toBe(0);
    expect(projectWorkspaceBilling(10, { ...evidence, source: null }, [order]).size).toBe(0);
    expect(projectWorkspaceBilling(11, evidence, [order]).size).toBe(0);
    const voided = fixture([{ id: 3, status: "voided", lines: [item] }]);
    expect(projectWorkspaceBilling(10, await read(voided), [order]).size).toBe(0);
  });

  it("does not publish unverified line links, foreign vendor evidence or duplicate invoice identities", async () => {
    const input = fixture([{ id: 2, lines: [item] }]);
    const invoice = input.source.invoices[0];
    const evidence = await read(input);
    const match = input.invoices[0].match;
    const moved = { ...match, lines: [{ ...match.lines[0], purchaseOrderLineId: 88 }] };
    expect(projectWorkspaceBilling(10, { ...evidence, invoiceMatches: new Map([[2, moved]]) }, [order]).size).toBe(0);
    for (const invoices of [[invoice, invoice], [{ ...invoice, vendorId: 44 }]]) {
      const invalid = await read({ ...input, source: { ...input.source, invoices } });
      expect(projectWorkspaceBilling(10, invalid, [order]).size).toBe(0);
    }
  });

  it("preserves the largest exact extension and withholds a quantity outside the supported range", async () => {
    const max = Number.MAX_SAFE_INTEGER;
    const evidence = await read(fixture([{ id: 5, lines: [{ ...item, cents: max }] }]));
    expect(projectWorkspaceBilling(10, evidence, [order]).get(order.id)?.billedCents).toBe(max);
    expect(projectWorkspaceBilling(10, evidence, [{ ...order, lineTotalCents: -1 }]).get(order.id)).toMatchObject({
      differenceCents: null, priceVariance: true,
    });
    expect(projectWorkspaceBilling(10, evidence, [{ ...order, lineTotalCents: max + 1 }]).size).toBe(0);
    const overflow = fixture([{ id: 2, lines: [{ ...item, qty: max }, { ...item, id: 82, qty: 1 }] }]);
    expect(projectWorkspaceBilling(10, await read(overflow), [order]).size).toBe(0);
  });
});
