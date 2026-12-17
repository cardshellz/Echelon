import { describe, expect, it, vi } from "vitest";
import { projectWorkspaceBilling, readWorkspaceApEvidence } from "../../application/ap-completion";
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
