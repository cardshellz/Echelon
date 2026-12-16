import { describe, expect, it } from "vitest";
import { chargeIdentityConflicts } from "../../domain/charge-identity";
import { defaultChargeMethod, shipmentDefaultAllocation } from "@shared/procurement/charge-allocation-policy";

describe("carrier bill identity within one scope", () => {
  const bill = { costType: "freight", vendorId: 1, reference: "INV 42", amountCents: 750 };
  it("recognizes a re-keyed bill and a revised estimate with the same reference", () => {
    expect(chargeIdentityConflicts(bill, { ...bill, reference: " inv  42 ", amountCents: 751 })).toBe(true);
    expect(chargeIdentityConflicts(bill, { ...bill, reference: null, vendorId: null })).toBe(true);
    expect(chargeIdentityConflicts({ ...bill, reference: null }, { ...bill, reference: " " })).toBe(true);
  });
  it("permits distinct bills of the same amount", () => {
    for (const change of [{ reference: "INV 43" }, { vendorId: 2 }, { costType: "duty" }]) {
      expect(chargeIdentityConflicts(bill, { ...bill, ...change })).toBe(false);
    }
  });
});

describe("charge defaults", () => {
  it.each([
    ["freight", "sea_fcl", "by_volume"], ["freight", "air", "by_chargeable_weight"],
    ["insurance", "sea_lcl", "by_value"], ["port_handling", "air", "by_quantity"],
    ["duty", "air", "by_value"], ["tax", "sea_fcl", "by_value"],
  ])("allocates %s for %s by its own basis", (type, mode, expected) => {
    expect(defaultChargeMethod(type, shipmentDefaultAllocation(mode))).toBe(expected);
  });
  it("avoids guessing a transport mode for a direct bill", () => {
    expect(defaultChargeMethod("freight", null)).toBe("by_value");
  });
});
