import { describe, it, expect, vi } from "vitest";
// These SQL doubles cover the compensation writer only. Live permissions,
// stock lineage and review versions are exercised in PostgreSQL.
vi.mock("../../application/receipt-correction-review", () => ({
  receiptCorrectionAuthority: vi.fn(async () => ({})),
  checkReceiptCorrection: vi.fn(async () => vi.fn()),
  assertReceiptCorrectionReplay: vi.fn(async () => undefined),
}));
import {
  ReceiptReversalService,
  ReceiptReversalError,
  __testing__,
} from "../../application/receipt-reversal.service";

/**
 * Spec D, Part 1 — receipt reversal math.
 *
 * Covers:
 *   - partial reversal (qty < remaining)
 *   - full reversal (qty == remaining)
 *   - double-reverse attempt (exceeds remaining → 409)
 *   - consumed-lot block and refusal of the retired negative override
 *   - PO status re-evaluation (received → partially_received)
 *   - idempotent retry (same idempotency key → no double-apply)
 *   - dogfood case: 360 "cases" credited as 360 pieces, reversed, PO line
 *     received_qty decremented by qty × units_per_variant
 *   - pure status re-evaluation helpers
 */

// ── Harness ─────────────────────────────────────────────────────────────────

type Row = Record<string, any>;

function makeHarness(opts: {
  line?: Row;
  order?: Row;
  variant?: Row;
  poLine?: Row;
  po?: Row;
  poLines?: Row[];
  lots?: Row[];
  level?: Row | null;
  existingReversals?: Row[];
  apMatchedRows?: Row[];
  postedReceipts?: Row[];
  priorReversalTotals?: Row;
  supplierReturnHistory?: boolean;
}) {
  const line = {
    id: 1001,
    receiving_order_id: 100,
    received_qty: 360,
    units_per_variant_snapshot: 1,
    reversed_qty: 0,
    product_variant_id: 11,
    purchase_order_line_id: 5001,
    putaway_location_id: 7,
    order_status: "closed",
    order_po_id: 123,
    receipt_number: "RCV-20260807-001",
    ...opts.line,
  };
  const order = {
    id: 100,
    status: "closed",
    purchase_order_id: 123,
    ...opts.order,
  };
  const variant = {
    id: 11,
    units_per_variant: 1,
    ...opts.variant,
  };
  const poLine = {
    id: 5001,
    purchase_order_id: 123,
    order_qty: 270000,
    received_qty: 360,
    damaged_qty: 0,
    cancelled_qty: 0,
    status: "partially_received",
    ...opts.poLine,
  };
  const po = {
    id: 123,
    status: "partially_received",
    physical_status: "receiving",
    ...opts.po,
  };
  const lots = opts.lots ?? [
    { id: 9001, qty_on_hand: 360, unit_cost_mills: 375, warehouse_location_id: 7 },
  ];
  const level = opts.level === undefined
    ? { id: 301, variant_qty: 360 }
    : opts.level;
  const existingReversals = opts.existingReversals ?? [];
  const apMatchedRows = opts.apMatchedRows ?? [];
  const postedReceipts = opts.postedReceipts ?? [{ receivingLineId: line.id, receivingOrderId: line.receiving_order_id,
    purchaseOrderLineId: line.purchase_order_line_id, purchaseOrderId: poLine.purchase_order_id,
    qtyReceived: line.received_qty * (line.units_per_variant_snapshot ?? 1) }];
  const reads: string[] = [];

  // Mutation trackers
  const updates: Array<{ sqlText: string; params: any[] }> = [];
  const inserts: Array<{ sqlText: string; params: any[] }> = [];
  const state = {
    poLineReceivedQty: poLine.received_qty,
    poLineStatus: poLine.status,
    lineReversedQty: line.reversed_qty,
    lotOnHand: lots.map((l) => ({ ...l })),
    levelQty: level ? level.variant_qty : null,
    poStatus: po.status,
    poPhysicalStatus: po.physical_status,
    reversalIdSeq: 1,
    insertedReversals: [] as Row[],
    insertedTransactions: [] as Row[],
    insertedHistory: [] as Row[],
    apReopened: 0,
  };

  // The inventory module's public reversal API — mocked at the same boundary
  // the production wiring uses (writer-ratchet: procurement never touches
  // inventory.* tables). Applies the lot/level mutations to the harness state
  // so the assertions read the same way as before.
  const inventoryCore = {
    reverseReceiptInventory: vi.fn(async (params: any, _tx?: any) => {
      const totalOnHand = state.lotOnHand.reduce((s, l) => s + Math.max(0, l.qty_on_hand), 0);
      const levelQty = state.levelQty ?? 0;
      const available = Math.min(totalOnHand, levelQty || totalOnHand);
      if (!params.allowNegative && (totalOnHand < params.qty || (state.levelQty !== null && levelQty < params.qty))) {
        const err: any = new Error(
          `Insufficient on-hand to reverse ${params.qty} unit(s): only ${available} available.`,
        );
        err.code = "REVERSAL_INSUFFICIENT_ON_HAND";
        err.context = { receivingLineId: params.receivingLineId, qty: params.qty, available };
        throw err;
      }
      let remaining = params.qty;
      for (const lot of state.lotOnHand) {
        if (remaining <= 0) break;
        const dec = Math.min(remaining, params.allowNegative ? remaining : lot.qty_on_hand);
        lot.qty_on_hand -= dec;
        remaining -= dec;
      }
      if (state.levelQty !== null) state.levelQty -= params.qty;
      state.insertedTransactions.push({ params });
      return { lotUnitCostMills: state.lotOnHand[0]?.unit_cost_mills ?? null };
    }),
  };

  // Tiny SQL-router: matches on the normalized query text.
  const route = (query: any): { rows: any[] } => {
    // Drizzle SQL object: queryChunks is an array of StringChunk
    // ({value: ["..."]}) interleaved with raw parameter values.
    let text = "";
    const params: any[] = [];
    for (const chunk of query?.queryChunks ?? []) {
      if (chunk && Array.isArray(chunk.value)) {
        text += chunk.value.join("");
      } else {
        text += "?";
        params.push(chunk);
      }
    }
    const t = text.replace(/\s+/g, " ").trim();
    if (t.startsWith("SELECT")) reads.push(t);
    if (t.includes("FROM procurement.supplier_return_lines")) return { rows: [{ id: line.id, has_return: opts.supplierReturnHistory === true }] };
    if (t.includes("pg_advisory_xact_lock")) return { rows: [] };
    if (t.startsWith("SELECT receiving_order_id FROM procurement.receiving_lines")) return { rows: [{ receiving_order_id: line.receiving_order_id }] };
    if (t.includes("FROM procurement.po_receipts")) return { rows: postedReceipts };

    if (t.includes('AS "reversedBaseQty"') && t.includes("FROM procurement.receipt_reversals")) {
      const initialFactor = line.units_per_variant_snapshot ?? postedReceipts[0]?.qtyReceived / line.received_qty;
      return { rows: [opts.priorReversalTotals ?? {
        reversedQty: line.reversed_qty + state.insertedReversals.reduce((sum, row) => sum + row.qty, 0),
        reversedBaseQty: line.reversed_qty * initialFactor + state.insertedReversals.reduce((sum, row) => sum + row.base_units_reversed, 0),
        invalidRows: 0,
      }] };
    }
    if (t.includes("FROM procurement.receipt_reversals") && t.includes("idempotency_key =")) {
      const key = String(params[0]);
      const prefix = `${key}:line:`;
      return { rows: [...state.insertedReversals, ...existingReversals].filter((row) => row.idempotency_key === key || String(row.idempotency_key).startsWith(prefix)) };
    }

    // Order lock (reverseReceivingOrder).
    if (t.includes("FROM procurement.receiving_orders") && t.includes("FOR UPDATE") && !t.includes("JOIN")) {
      return { rows: [order] };
    }

    // Lines for whole-order reversal.
    if (t.includes("FROM procurement.receiving_lines") && t.includes("receiving_order_id =") && t.includes("FOR UPDATE") && !t.includes("JOIN")) {
      return {
        rows: [{
          id: line.id,
          received_qty: line.received_qty,
          reversed_qty: state.lineReversedQty,
        }],
      };
    }

    // Line + order join lock.
    if (t.includes("FROM procurement.receiving_lines rl") && t.includes("JOIN procurement.receiving_orders")) {
      return { rows: [{ ...line, reversed_qty: state.lineReversedQty }] };
    }

    // Variant lookup.
    if (t.includes("FROM catalog.product_variants") && t.includes("units_per_variant")) {
      return { rows: [variant] };
    }

    // reversed_qty increment.
    if (t.startsWith("UPDATE procurement.receiving_lines") && t.includes("reversed_qty = reversed_qty +")) {
      state.lineReversedQty += params[0];
      updates.push({ sqlText: t, params });
      return { rows: [] };
    }

    // PO line lock.
    if (t.includes("FROM procurement.purchase_order_lines") && t.includes("FOR UPDATE")) {
      return {
        rows: [{
          ...poLine,
          received_qty: state.poLineReceivedQty,
          status: state.poLineStatus,
        }],
      };
    }

    // PO line update.
    if (t.startsWith("UPDATE procurement.purchase_order_lines")) {
      state.poLineReceivedQty = params[0];
      state.poLineStatus = params[1];
      updates.push({ sqlText: t, params });
      return { rows: [] };
    }

    // AP re-open.
    if (t.startsWith("UPDATE procurement.vendor_invoice_lines")) {
      state.apReopened = apMatchedRows.length;
      updates.push({ sqlText: t, params });
      return { rows: apMatchedRows.map((r) => ({ id: r.id })) };
    }

    // Reversal insert.
    if (t.startsWith("INSERT INTO procurement.receipt_reversals")) {
      const id = state.reversalIdSeq++;
      const row = {
        id,
        receiving_order_id: params[0],
        receiving_line_id: params[1],
        qty: params[2],
        reason: params[3],
        reversal_scope: params[4],
        order_reversal_id: params[5],
        base_units_reversed: params[6],
        lot_unit_cost_mills: params[7],
        allow_negative: params[8],
        ap_reconciliation_reopened: params[9],
        idempotency_key: params[10],
        created_by: params[11],
      };
      state.insertedReversals.push(row);
      inserts.push({ sqlText: t, params });
      return { rows: [{ id }] };
    }

    // order_reversal_id group update + lot-cost/AP backfill.
    if (t.startsWith("UPDATE procurement.receipt_reversals")) {
      if (t.includes("lot_unit_cost_mills =")) {
        const row = state.insertedReversals.find((r) => r.id === params[params.length - 1]);
        if (row) {
          row.lot_unit_cost_mills = params[0];
          row.ap_reconciliation_reopened = params[1];
        }
      }
      updates.push({ sqlText: t, params });
      return { rows: [] };
    }

    // PO lock + lines for re-evaluation.
    if (t.includes("FROM procurement.purchase_orders") && t.includes("FOR UPDATE")) {
      return { rows: [{ ...po, status: state.poStatus, physical_status: state.poPhysicalStatus }] };
    }
    if (t.includes("FROM procurement.purchase_order_lines") && t.includes("purchase_order_id =")) {
      const poLines = opts.poLines ?? [{
        status: state.poLineStatus,
        line_type: "product",
      }];
      return { rows: poLines.map((l) => ({ status: l.status === "received" && l.id === poLine.id ? state.poLineStatus : l.status, line_type: l.line_type ?? "product" })) };
    }
    if (t.startsWith("UPDATE procurement.purchase_orders")) {
      state.poStatus = params[0];
      state.poPhysicalStatus = params[1];
      updates.push({ sqlText: t, params });
      return { rows: [] };
    }
    if (t.startsWith("INSERT INTO procurement.po_status_history")) {
      state.insertedHistory.push({ params });
      return { rows: [{ id: 1 }] };
    }

    throw new Error(`Unrouted SQL in test harness: ${t.slice(0, 160)}`);
  };

  const db = {
    execute: vi.fn(async (query: any) => route(query)),
    transaction: vi.fn(async (fn: any) => fn({ execute: vi.fn(async (query: any) => route(query)) })),
  } as any;

  return { db, state, reads, inventoryCore, service: new ReceiptReversalService(db, inventoryCore as any) };
}

// ── Tests ───────────────────────────────────────────────────────────────────

describe("ReceiptReversalService.reverseReceivingLine", () => {
  it.each([undefined, null, NaN, true, "1", 0, -1, 1.5, 2147483648])("rejects runtime invalid quantity %j before any DB operation", async (qty) => {
    const { service, db, inventoryCore } = makeHarness({});
    await expect(service.reverseReceivingLine({ receivingLineId: 1001, qty: qty as number, reason: "Correction", idempotencyKey: "invalid-qty" })).rejects.toMatchObject({ statusCode: 400, details: { code: "INVALID_REVERSAL_QTY" } });
    expect(db.transaction).not.toHaveBeenCalled();
    expect(db.execute).not.toHaveBeenCalled();
    expect(inventoryCore.reverseReceiptInventory).not.toHaveBeenCalled();
  });

  it.each([{ receivingLineId: 1002 }, { qty: 101 }, { reason: "Changed" }, { userId: "another-operator" }, { allowNegative: true }])("does not replay the same legacy key for changed intent %j", async (changed) => {
    const { service, state } = makeHarness({});
    const input = { receivingLineId: 1001, qty: 100, reason: "Original", idempotencyKey: "legacy-identity", userId: "operator" };
    await service.reverseReceivingLine(input);
    const before = structuredClone(state);
    await expect(service.reverseReceivingLine({ ...input, ...changed })).rejects.toMatchObject({ statusCode: 409, details: { code: "RECEIPT_REVERSAL_EVIDENCE_REVIEW_REQUIRED" } });
    expect(state).toEqual(before);
  });

  it("classifies a frozen location as a confirmed inventory rejection", async () => {
    const { service, inventoryCore } = makeHarness({});
    inventoryCore.reverseReceiptInventory.mockRejectedValue(Object.assign(new Error("Location 7 is frozen for cycle counting"), { code: "LOCATION_FROZEN" }));
    await expect(service.reverseReceivingLine({ receivingLineId: 1001, qty: 1, reason: "Correction", idempotencyKey: "frozen-location" })).rejects.toMatchObject({ statusCode: 409, details: { code: "LOCATION_FROZEN", receivingLineId: 1001 } });
  });

  it("rejects overlong reasons before compensation without truncating the journal reason", async () => {
    const { service, db } = makeHarness({});
    await expect(service.reverseReceivingLine({ receivingLineId: 1001, qty: 1, reason: "x".repeat(901), idempotencyKey: "long-reason" })).rejects.toMatchObject({ statusCode: 400, details: { code: "REVERSAL_REASON_REQUIRED" } });
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it("reverses a partial quantity and decrements PO received_qty by qty × units_per_variant", async () => {
    // Dogfood shape: PO line orderQty 270,000 pieces, UOM 750/case; receipt
    // posted 360 "cases" credited as 360 pieces (variant upv=1 — the bug).
    // Reversing 360 pieces decrements received_qty by 360 × 1.
    const { service, state } = makeHarness({});

    const result = await service.reverseReceivingLine({
      receivingLineId: 1001,
      qty: 200,
      reason: "Partial correction",
      idempotencyKey: "rev-partial-1",
    });

    expect(result.qty).toBe(200);
    expect(result.baseUnitsReversed).toBe(200);
    expect(result.idempotentReplay).toBe(false);
    expect(state.lineReversedQty).toBe(200);
    expect(state.poLineReceivedQty).toBe(160); // 360 - 200
    expect(state.poLineStatus).toBe("partially_received");
    expect(state.lotOnHand[0].qty_on_hand).toBe(160); // 360 - 200
    expect(state.levelQty).toBe(160);
    expect(state.insertedReversals).toHaveLength(1);
    expect(state.insertedTransactions).toHaveLength(1);
    // Ledger audit row goes through the inventory module's public API with
    // the negative qty and the reversal id.
    expect(state.insertedTransactions[0].params.qty).toBe(200);
    expect(state.insertedTransactions[0].params.reversalId).toBe(result.reversalId);
  });

  it("reverses the full remaining quantity", async () => {
    const { service, state } = makeHarness({});

    const result = await service.reverseReceivingLine({
      receivingLineId: 1001,
      qty: 360,
      reason: "Full correction — wrong UOM",
      idempotencyKey: "rev-full-1",
    });

    expect(result.qty).toBe(360);
    expect(state.lineReversedQty).toBe(360);
    expect(state.poLineReceivedQty).toBe(0);
    // Line back to 'open' (nothing received).
    expect(state.poLineStatus).toBe("open");
    expect(state.lotOnHand[0].qty_on_hand).toBe(0);
  });

  it("blocks a double-reverse beyond the remaining reversible qty", async () => {
    const { service, state } = makeHarness({});

    await service.reverseReceivingLine({
      receivingLineId: 1001,
      qty: 300,
      reason: "First",
      idempotencyKey: "rev-a",
    });
    expect(state.lineReversedQty).toBe(300);

    await expect(
      service.reverseReceivingLine({
        receivingLineId: 1001,
        qty: 100, // only 60 remaining
        reason: "Second — exceeds remaining",
        idempotencyKey: "rev-b",
      }),
    ).rejects.toMatchObject({
      name: "ReceiptReversalError",
      statusCode: 409,
      details: expect.objectContaining({ code: "REVERSAL_QTY_EXCEEDS_REMAINING" }),
    });
  });

  it("blocks insufficient free stock and rejects legacy negative overrides before writing", async () => {
    const blocked = makeHarness({
      lots: [{ id: 9001, qty_on_hand: 50, unit_cost_mills: 375, warehouse_location_id: 7 }],
      level: { id: 301, variant_qty: 50 },
    });

    await expect(
      blocked.service.reverseReceivingLine({
        receivingLineId: 1001,
        qty: 360,
        reason: "Already sold",
        idempotencyKey: "rev-blocked",
      }),
    ).rejects.toMatchObject({
      statusCode: 409,
      details: expect.objectContaining({ code: "REVERSAL_INSUFFICIENT_ON_HAND" }),
    });

    const override = makeHarness({
      lots: [{ id: 9001, qty_on_hand: 50, unit_cost_mills: 375, warehouse_location_id: 7 }],
      level: { id: 301, variant_qty: 50 },
    });
    await expect(override.service.reverseReceivingLine({
      receivingLineId: 1001,
      qty: 360,
      reason: "Override — write off shrink",
      idempotencyKey: "rev-override",
      allowNegative: true,
    })).rejects.toMatchObject({ statusCode: 400, details: { code: "INVALID_REVERSAL_OVERRIDE" } });
    expect(override.state.insertedReversals).toEqual([]);
  });

  it("is idempotent: a retry with the same key returns the original reversal without re-applying", async () => {
    const { service, state } = makeHarness({});

    const first = await service.reverseReceivingLine({
      receivingLineId: 1001,
      qty: 100,
      reason: "Original",
      idempotencyKey: "rev-idem",
    });
    expect(first.idempotentReplay).toBe(false);
    expect(state.lineReversedQty).toBe(100);
    expect(state.poLineReceivedQty).toBe(260);

    const replay = await service.reverseReceivingLine({
      receivingLineId: 1001,
      qty: 100,
      reason: "Original",
      idempotencyKey: "rev-idem",
    });
    expect(replay.idempotentReplay).toBe(true);
    expect(replay.reversalId).toBe(first.reversalId);
    // No double-apply.
    expect(state.lineReversedQty).toBe(100);
    expect(state.poLineReceivedQty).toBe(260);
    expect(state.insertedReversals).toHaveLength(1);
  });

  it("re-opens AP invoice matching when the PO line was invoice-matched", async () => {
    const { service, state } = makeHarness({
      apMatchedRows: [{ id: 777 }],
    });

    const result = await service.reverseReceivingLine({
      receivingLineId: 1001,
      qty: 10,
      reason: "AP re-open check",
      idempotencyKey: "rev-ap",
    });

    expect(result.apReconciliationReopened).toBe(true);
    expect(state.apReopened).toBe(1);
    expect(state.insertedReversals[0].ap_reconciliation_reopened).toBe(1);
  });

  it("uses frozen 750-piece units even when the live variant now contains 1000 pieces", async () => {
    // The rebook side of the dogfood case: variant upv=750, PO line received
    // 270,000 pieces; reversing 360 cases decrements 360 × 750 = 270,000.
    const { service, state } = makeHarness({
      line: { units_per_variant_snapshot: 750 },
      variant: { id: 11, units_per_variant: 1000 },
      poLine: {
        id: 5001,
        purchase_order_id: 123,
        order_qty: 270000,
        received_qty: 270000,
        damaged_qty: 0,
        cancelled_qty: 0,
        status: "received",
      },
      lots: [{ id: 9001, qty_on_hand: 360, unit_cost_mills: 281250, warehouse_location_id: 7 }],
    });

    const result = await service.reverseReceivingLine({
      receivingLineId: 1001,
      qty: 360,
      reason: "Rebook correction",
      idempotencyKey: "rev-dogfood",
    });

    expect(result.baseUnitsReversed).toBe(270000);
    expect(state.poLineReceivedQty).toBe(0);
    expect(state.poLineStatus).toBe("open");
  });

  it("re-evaluates the PO header from received → partially_received when a line drops below full", async () => {
    const { service, state } = makeHarness({
      po: { id: 123, status: "received", physical_status: "received" },
      poLine: {
        id: 5001,
        purchase_order_id: 123,
        order_qty: 1000,
        received_qty: 1000,
        status: "received",
      },
      line: { received_qty: 1000 },
      lots: [{ id: 9001, qty_on_hand: 1000, unit_cost_mills: 100, warehouse_location_id: 7 }],
      level: { id: 301, variant_qty: 1000 },
    });

    await service.reverseReceivingLine({
      receivingLineId: 1001,
      qty: 400,
      reason: "Partial unwind",
      idempotencyKey: "rev-po-status",
    });

    expect(state.poLineStatus).toBe("partially_received");
    expect(state.poStatus).toBe("partially_received");
    expect(state.poPhysicalStatus).toBe("receiving");
    expect(state.insertedHistory).toHaveLength(1);
  });

  it("rejects non-closed orders, missing reason, bad qty, and bad ids", async () => {
    const openOrder = makeHarness({ line: { order_status: "open" } });
    await expect(
      openOrder.service.reverseReceivingLine({
        receivingLineId: 1001, qty: 1, reason: "x", idempotencyKey: "k1",
      }),
    ).rejects.toMatchObject({ statusCode: 409, details: expect.objectContaining({ code: "RECEIPT_NOT_CLOSED" }) });

    const { service } = makeHarness({});
    await expect(
      service.reverseReceivingLine({ receivingLineId: 1001, qty: 1, reason: "  ", idempotencyKey: "k2" }),
    ).rejects.toMatchObject({ statusCode: 400, details: expect.objectContaining({ code: "REVERSAL_REASON_REQUIRED" }) });
    await expect(
      service.reverseReceivingLine({ receivingLineId: 1001, qty: 0, reason: "x", idempotencyKey: "k3" }),
    ).rejects.toMatchObject({ statusCode: 400, details: expect.objectContaining({ code: "INVALID_REVERSAL_QTY" }) });
    await expect(
      service.reverseReceivingLine({ receivingLineId: -1, qty: 1, reason: "x", idempotencyKey: "k4" }),
    ).rejects.toMatchObject({ statusCode: 400, details: expect.objectContaining({ code: "INVALID_RECEIVING_LINE_ID" }) });
    await expect(
      service.reverseReceivingLine({ receivingLineId: 1001, qty: 1, reason: "x", idempotencyKey: "" }),
    ).rejects.toMatchObject({ statusCode: 400, details: expect.objectContaining({ code: "INVALID_IDEMPOTENCY_KEY" }) });
  });
});

describe("ReceiptReversalService.reverseReceivingOrder", () => {
  it("reverses every line with remaining reversible qty under one group", async () => {
    const { service, state } = makeHarness({});

    const result = await service.reverseReceivingOrder({
      receivingOrderId: 100,
      reason: "Whole-order correction",
      idempotencyKey: "rev-order-1",
    });

    expect(result.reversals).toHaveLength(1);
    expect(result.reversals[0].qty).toBe(360);
    expect(state.lineReversedQty).toBe(360);
    expect(state.poLineReceivedQty).toBe(0);
    // Group id assigned (first line's reversal id).
    expect(state.insertedReversals[0].reversal_scope).toBe("order");
  });

  it("blocks legacy order replay without a saved complete response", async () => {
    const { service, state } = makeHarness({});

    const first = await service.reverseReceivingOrder({
      receivingOrderId: 100,
      reason: "Whole-order correction",
      idempotencyKey: "rev-order-idem",
    });
    expect(first.reversals[0].idempotentReplay).toBe(false);

    await expect(service.reverseReceivingOrder({
      receivingOrderId: 100, reason: "Whole-order correction", idempotencyKey: "rev-order-idem",
    })).rejects.toMatchObject({ statusCode: 409, details: { code: "RECEIPT_REVERSAL_EVIDENCE_REVIEW_REQUIRED" } });
    expect(state.insertedReversals).toHaveLength(1);
    expect(state.lineReversedQty).toBe(360);
  });

  it("rejects non-closed orders", async () => {
    const { service } = makeHarness({ order: { status: "open" } });
    await expect(
      service.reverseReceivingOrder({
        receivingOrderId: 100, reason: "x", idempotencyKey: "k",
      }),
    ).rejects.toMatchObject({ statusCode: 409, details: expect.objectContaining({ code: "RECEIPT_NOT_CLOSED" }) });
  });
});

describe("receipt reversal status helpers (pure)", () => {
  const { reevaluatePoLineStatusAfterReversal, reevaluatePoStatusAfterReversal } = __testing__;

  it("line: received → partially_received → open as qty unwinds", () => {
    expect(reevaluatePoLineStatusAfterReversal({
      orderQty: 1000, receivedQty: 1000, cancelledQty: 0, currentStatus: "received",
    })).toBe("received");
    expect(reevaluatePoLineStatusAfterReversal({
      orderQty: 1000, receivedQty: 600, cancelledQty: 0, currentStatus: "received",
    })).toBe("partially_received");
    expect(reevaluatePoLineStatusAfterReversal({
      orderQty: 1000, receivedQty: 0, cancelledQty: 0, currentStatus: "partially_received",
    })).toBe("open");
    // Terminal states never move.
    expect(reevaluatePoLineStatusAfterReversal({
      orderQty: 1000, receivedQty: 0, cancelledQty: 0, currentStatus: "cancelled",
    })).toBe("cancelled");
  });

  it("PO: received → partially_received when not all lines received", () => {
    expect(reevaluatePoStatusAfterReversal({
      poStatus: "received",
      physicalStatus: "received",
      lines: [{ status: "partially_received" }],
    })).toEqual({ legacyStatus: "partially_received", physicalStatus: "receiving" });

    // All still received → no change.
    expect(reevaluatePoStatusAfterReversal({
      poStatus: "received",
      physicalStatus: "received",
      lines: [{ status: "received" }],
    })).toBeNull();

    // Closed POs never move.
    expect(reevaluatePoStatusAfterReversal({
      poStatus: "closed",
      physicalStatus: "received",
      lines: [{ status: "open" }],
    })).toBeNull();

    // Non-product lines are ignored.
    expect(reevaluatePoStatusAfterReversal({
      poStatus: "received",
      physicalStatus: "received",
      lines: [{ status: "received" }, { status: "open", lineType: "discount" }],
    })).toBeNull();
  });
});

describe("Receipt reversal frozen units and source locks", () => {
  const command = { receivingLineId: 1001, qty: 2, reason: "Recorded-unit correction", idempotencyKey: "frozen-unit-test" };
  it("uses exact legacy PO posting units without reading today's variant", async () => {
    const harness = makeHarness({
      line: { units_per_variant_snapshot: null },
      variant: { units_per_variant: 1000 },
      poLine: { received_qty: 90000 },
      postedReceipts: [{ receivingLineId: 1001, receivingOrderId: 100, purchaseOrderLineId: 5001, purchaseOrderId: 123, qtyReceived: 90000 }],
    });
    expect(await harness.service.reverseReceivingLine(command)).toMatchObject({ baseUnitsReversed: 500 });
    expect(harness.state.poLineReceivedQty).toBe(89500);
    expect(harness.reads.some((query) => query.includes("FROM catalog.product_variants"))).toBe(false);
  });

  it.each([
    { line: { units_per_variant_snapshot: null }, postedReceipts: [] },
    { postedReceipts: [] },
    { postedReceipts: [{ receivingLineId: 1001, receivingOrderId: 100, purchaseOrderLineId: 5001, purchaseOrderId: 123, qtyReceived: 359 }] },
    { poLine: { received_qty: 1 } },
    { line: { reversed_qty: 1 }, priorReversalTotals: { reversedQty: 1, reversedBaseQty: 1000, invalidRows: 0 } },
    { line: { order_po_id: 999 } },
  ])("rejects incomplete or contradictory evidence before any compensation %j", async (options) => {
    const harness = makeHarness(options);
    const before = structuredClone(harness.state);
    await expect(harness.service.reverseReceivingLine(command)).rejects.toMatchObject({
      statusCode: 409, details: { code: "RECEIVING_UNIT_SNAPSHOT_REVIEW_REQUIRED" },
    });
    expect(harness.state).toEqual(before);
    expect(harness.inventoryCore.reverseReceiptInventory).not.toHaveBeenCalled();
  });

  it("takes receipt parent then PO headers and lines before the receipt line lock", async () => {
    const harness = makeHarness({});
    await harness.service.reverseReceivingLine(command);
    const parent = harness.reads.findIndex((query) => query.includes("FROM procurement.receiving_orders") && query.includes("FOR UPDATE"));
    const po = harness.reads.findIndex((query) => query.startsWith("SELECT po.id FROM procurement.purchase_orders"));
    const poLine = harness.reads.findIndex((query) => query.startsWith("SELECT pol.id FROM procurement.purchase_order_lines"));
    const receiptLine = harness.reads.findIndex((query) => query.includes("FOR UPDATE OF rl"));
    const graph = harness.reads.findIndex((query) => query.includes("pg_advisory_xact_lock"));
    expect(graph).toBeGreaterThanOrEqual(0);
    expect(parent).toBeGreaterThan(graph);
    expect(po).toBeGreaterThan(parent);
    expect(poLine).toBeGreaterThan(po);
    expect(receiptLine).toBeGreaterThan(poLine);
  });
});

describe("recorded supplier return receipt protection", () => {
  it.each(["line", "order"] as const)("rejects a new %s reversal before inventory compensation or receipt edits", async action => {
    const h = makeHarness({ supplierReturnHistory: true });
    const before = structuredClone(h.state);
    const command = action === "line"
      ? h.service.reverseReceivingLine({ receivingLineId: 1001, qty: 1, reason: "Correct receipt", idempotencyKey: "return-history-reversal" })
      : h.service.reverseReceivingOrder({ receivingOrderId: 100, reason: "Correct receipt", idempotencyKey: "return-history-reversal" });
    await expect(command).rejects.toMatchObject({ statusCode: 409, details: { code: "RECEIPT_REVERSAL_SUPPLIER_RETURN_HISTORY" } });
    expect(h.inventoryCore.reverseReceiptInventory).not.toHaveBeenCalled();
    expect(h.state).toEqual(before);
  });
});
