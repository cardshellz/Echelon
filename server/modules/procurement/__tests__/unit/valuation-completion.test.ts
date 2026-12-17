import { describe, expect, it } from "vitest";
import type { ValuationPreview } from "@shared/procurement/valuation-approval";
import { costFingerprint } from "../../../inventory/cost-fingerprint.api";
import {
  evaluateValuationCompletion, type CurrentValuation, type ValuationHead, type ValuationScope,
} from "../../domain/valuation-completion";

function evidence() {
  const orderId = 10;
  const origins = [{ inventory_lot_id: 77, receiving_line_id: 81, reversed: false }];
  const component = { lineId: 22, shipmentLineId: null, revision: 1, basePieces: 5 };
  const sources: ValuationPreview["sources"] = [
    { ...component, component: "product", fingerprint: costFingerprint("product"), totalMills: Number.MAX_SAFE_INTEGER },
    { ...component, component: "packaging", fingerprint: costFingerprint("packaging"), totalMills: 0 },
  ];
  const sourceVersion = costFingerprint({ contract: 1, orderId, sources, charges: [], origins });
  const actorId = "approver";
  const measured: Omit<ValuationPreview, "previewVersion"> = {
    purchaseOrderId: orderId, sourceVersion, state: "ready", previous: null, charges: [], sources, inventory: [],
    impact: { lots: [], orderCosts: [], historicalCosts: [] }, returnedCosts: [],
    deltaMills: { stock: 0, costOfGoodsSold: 0, variance: 0, returns: 0 },
  };
  const previewVersion = costFingerprint({ contract: 1, actorId, measured });
  const head: ValuationHead = { id: 307, actorId, sourceVersion, previewVersion, confirmation: "no_charges",
    preview: { ...measured, previewVersion }, revisionIds: [101, 102] };
  const scope: ValuationScope = { purchaseOrderId: orderId, currency: "USD", lineCount: 1, head,
    allProductsClosedWithoutReceipt: false, hasReceiptHistory: true, pendingReceipt: false,
    hasCharges: false, hasValuedInventory: true };
  const proof: CurrentValuation = { current: true, posted: true, sources: [...sources].reverse(),
    revisionIds: [102, 101], origins };
  return { scope, proof, head, measured };
}

describe("valuation completion evidence", () => {
  it("requires an exact current source set regardless of the posting order", () => {
    const { scope, proof, head } = evidence();
    expect(evaluateValuationCompletion(scope, proof)).toEqual({ purchaseOrderId: 10, complete: true,
      notApplicable: false, approvalId: 307, sourceVersion: head.sourceVersion, reason: null });
    for (const change of [
      { current: false }, { revisionIds: [101, 101] }, { revisionIds: [101, 103] },
      { sources: [proof.sources[0], proof.sources[0]] },
      { sources: [{ ...proof.sources[0], totalMills: 1 }, proof.sources[1]] },
      { origins: [{ ...proof.origins[0], reversed: true }] },
    ]) {
      expect(evaluateValuationCompletion(scope, { ...proof, ...change })).toMatchObject({
        complete: false, notApplicable: false, reason: "VALUATION_SOURCE_CHANGED",
      });
    }
    expect(evaluateValuationCompletion(scope, { ...proof, posted: false }).reason).toBe("VALUATION_PROVISIONAL");
  });

  it("does not accept a malformed, reassigned or modified immutable approval", () => {
    const { scope, proof, head, measured } = evidence();
    for (const change of [
      { preview: null }, { actorId: " " }, { actorId: "other" }, { confirmation: "all_confirmed" },
      { preview: { ...measured, previewVersion: head.previewVersion, purchaseOrderId: 12 } },
      { preview: { ...measured, previewVersion: head.previewVersion, state: "finalized" } },
    ]) {
      expect(evaluateValuationCompletion({ ...scope, head: { ...head, ...change } }, proof)).toMatchObject({
        complete: false, notApplicable: false, reason: "VALUATION_APPROVAL_UNVERIFIED",
      });
    }
  });

  it("requires affirmative evidence that valuation has no obligation", () => {
    const { scope } = evidence();
    const short = { ...scope, head: null, hasReceiptHistory: false, hasValuedInventory: false, allProductsClosedWithoutReceipt: true };
    expect(evaluateValuationCompletion(short)).toMatchObject({ complete: true, notApplicable: true, approvalId: null });
    for (const change of [
      { lineCount: 0 }, { currency: "CAD" }, { pendingReceipt: true }, { hasCharges: true },
      { hasReceiptHistory: true }, { hasValuedInventory: true }, { allProductsClosedWithoutReceipt: false },
    ]) {
      expect(evaluateValuationCompletion({ ...short, ...change })).toMatchObject({ complete: false, notApplicable: false });
    }
  });
});
