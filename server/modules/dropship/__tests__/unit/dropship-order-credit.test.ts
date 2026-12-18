import { describe, expect, it } from "vitest";
import { allocateOriginalShipping, planOrderReturnCredit, remainingOrderCredit, type OrderCreditEvidence } from "../../domain/order-credit";
import { planMarketplaceCancelRefund } from "../../domain/marketplace-order-cancel";

const paid = planMarketplaceCancelRefund({ orderDebitCents: -800, rewardsSpentCents: -400, advanceFeeCents: -24 });
const order: OrderCreditEvidence = {
  intakeId: 5, paid, stopped: false,
  priorGrossCents: 0, priorCashCents: 0, priorRewardsCents: 0, priorShippingCents: 0,
  economics: { wholesaleCents: 1000, shippingCents: 200, totalDebitCents: 1200 },
};
const request = { creditCents: 500, shippingCents: 0, allowRewards: true };
const conflict = { code: "DROPSHIP_RETURN_CREDIT_EXCEEDS_ORDER_DEBIT" };

describe("O01 shared order credit", () => {
  it("uses the same partial shipping basis for both workflows without losing shipping-only entitlements", () => {
    expect(allocateOriginalShipping(500, 1000, 201)).toBe(100);
    expect(allocateOriginalShipping(0, 1000, 201)).toBe(201);
    expect(allocateOriginalShipping(1000, 1000, 201)).toBe(201);
    expect(() => allocateOriginalShipping(-1, 1000, 201)).toThrow();
  });

  it("returns settled cash first, restores rewards separately and reserves the advance fee for cancellation", () => {
    const partial = { ...order, priorCashCents: 700, priorGrossCents: 700 };
    expect(planOrderReturnCredit(partial, request)).toEqual({ cashCents: 100, rewardsCents: 400 });
    expect(remainingOrderCredit(partial)).toEqual({
      cashCents: 124, orderDebitRefundCents: 100, advanceFeeRefundCents: 24, rewardsCents: 400,
    });
    expect(remainingOrderCredit({ ...partial, priorCashCents: 800, priorRewardsCents: 400, priorGrossCents: 1200 }))
      .toEqual({ cashCents: 24, orderDebitRefundCents: 0, advanceFeeRefundCents: 24, rewardsCents: 0 });
    expect(() => planOrderReturnCredit(partial, { ...request, creditCents: 501 })).toThrowError(expect.objectContaining(conflict));
    expect(() => planOrderReturnCredit(partial, { ...request, allowRewards: false })).toThrowError(expect.objectContaining(conflict));
  });

  it("prevents both excess total and repeated original shipping when principal remains", () => {
    const partial = { ...order, priorGrossCents: 250, priorCashCents: 250, priorShippingCents: 150 };
    expect(() => planOrderReturnCredit(partial, { ...request, shippingCents: 51 })).toThrowError(expect.objectContaining(conflict));
    expect(planOrderReturnCredit(partial, { ...request, shippingCents: 50 })).toEqual({ cashCents: 500, rewardsCents: 0 });
    expect(() => planOrderReturnCredit(order, { ...request, creditCents: 1201 })).toThrowError(expect.objectContaining(conflict));
  });

  it.each([
    { stopped: true },
    { economics: null },
    { economics: { totalDebitCents: 1199, wholesaleCents: 999, shippingCents: 200 } },
    { priorCashCents: 801, priorGrossCents: 801 },
    { priorRewardsCents: 401, priorGrossCents: 401 },
    { priorGrossCents: 1 },
    { paid: planMarketplaceCancelRefund({ orderDebitCents: null, advanceFeeCents: -5, rewardsSpentCents: null }) },
  ])("blocks exhausted or inconsistent payment evidence %#", (change) => {
    expect(() => planOrderReturnCredit({ ...order, ...change }, request)).toThrowError(expect.objectContaining(conflict));
  });

  it.each([-1, 0.01, Number.MAX_SAFE_INTEGER + 1, Number.NaN])("rejects malformed credit %s", creditCents => {
    expect(() => planOrderReturnCredit(order, { ...request, creditCents })).toThrow();
  });

  it("rejects unsafe aggregate cents and accepts the safe integer boundary", () => {
    const max = Number.MAX_SAFE_INTEGER;
    const paid = planMarketplaceCancelRefund({ orderDebitCents: -max, rewardsSpentCents: null, advanceFeeCents: null });
    const large = { ...order, paid, economics: { totalDebitCents: max, wholesaleCents: max, shippingCents: 0 } };
    expect(planOrderReturnCredit(large, { ...request, creditCents: max })).toEqual({ cashCents: max, rewardsCents: 0 });
    expect(() => remainingOrderCredit({ ...large, paid: { ...paid, rewardsCents: 1 } })).toThrow();
  });
});
