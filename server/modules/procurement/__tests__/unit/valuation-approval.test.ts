import { describe, expect, it } from "vitest";
import { valuationApprovalInputSchema, type ValuationPreview } from "@shared/procurement/valuation-approval";
import { valuationDeltas } from "../../domain/valuation-approval";

function stock(lotId: number, beforeMills: number, afterMills: number) {
  return { lotId, lotNumber: String(lotId), onHandUnits: 1, beforeMills, afterMills };
}

function impact(): ValuationPreview["impact"] {
  return { lots: [], orderCosts: [], historicalCosts: [] };
}

describe("valuation approval", () => {
  it("separates sold, remaining, written off and returned quantities down to the smallest stored unit", () => {
    const source = { purchaseOrderLineId: 7, shipmentLineId: 8, component: "landed" as const };
    const result = valuationDeltas({
      inventory: [stock(1, 125, 127), stock(2, 102, 99)],
      impact: {
        lots: [],
        orderCosts: [{ costId: 1, orderId: 2, quantity: 1, totalMills: { before: 123, after: 120 } }],
        historicalCosts: [
          { ...source, destination: "historical_cogs", totalMills: { before: 25, after: 27 } },
          { ...source, destination: "inventory_variance", totalMills: { before: 0, after: 12 } },
        ],
      },
      returnedCosts: [{ returnId: 12, returnLineId: 5, returnAllocationId: 3, costQuantityAllocationId: 1,
        inventoryLotId: 2, quantity: 1, component: "landed", beforeMills: 100, afterMills: 93, deltaMills: -7 }],
    });
    expect(result).toEqual({ stock: -1, costOfGoodsSold: -1, variance: 12, returns: -7 });
  });

  it("preserves exact offsets even when the running total temporarily exceeds the safe range", () => {
    const max = Number.MAX_SAFE_INTEGER;
    const inventory = [stock(1, 0, max), stock(2, 0, 2), stock(3, 3, 0)];
    expect(valuationDeltas({ inventory, impact: impact(), returnedCosts: [] }).stock).toBe(max - 1);
    expect(() => valuationDeltas({ inventory: inventory.slice(0, 2), impact: impact(), returnedCosts: [] }))
      .toThrow(expect.objectContaining({ code: "COST_EVIDENCE_INVALID_INTEGER" }));
  });

  it.each([{ before: null, after: 1 }, { before: 1, after: null }])("refuses an unknown sale amount %j", totalMills => {
    const orderCosts = [{ orderId: 1, costId: 2, quantity: 3, totalMills }];
    expect(() => valuationDeltas({ inventory: [], impact: { ...impact(), orderCosts }, returnedCosts: [] }))
      .toThrow(expect.objectContaining({ code: "VALUATION_SALE_UNKNOWN" }));
  });

  const valid = { purchaseOrderId: 1, previewVersion: "a".repeat(64), chargeConfirmation: "no_charges" };
  it("requires an explicit and bounded confirmation", () => {
    expect(valuationApprovalInputSchema.parse(valid)).toEqual(valid);
    for (const invalid of [{ purchaseOrderId: 0 }, { purchaseOrderId: "1" }, { purchaseOrderId: 2_147_483_648 },
      { previewVersion: "g".repeat(64) }, { previewVersion: "0".repeat(63) }, { chargeConfirmation: true },
      { chargeConfirmation: undefined }, { approved: true }, { actorId: "other" }, { totalMills: 0 }]) {
      expect(valuationApprovalInputSchema.safeParse({ ...valid, ...invalid }).success).toBe(false);
    }
  });
});
