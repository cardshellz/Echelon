import { describe, expect, it } from "vitest";
import { linePieceCosts, packagingChange } from "../../line-costs";

const sleeveLine = {
  productCents: 62500, packagingCents: 500, totalCents: 63000, taxCents: 0, discountCents: 0,
};

describe("PO cost per piece", () => {
  it("splits the packaging total across ordered pieces, preserving small charges", () => {
    expect(linePieceCosts(sleeveLine, 125000)).toEqual([
      { label: "Product", value: "$0.0050" },
      { label: "Packaging", value: "$0.000040" },
      { label: "Total", value: "$0.005040" },
    ]);
    const oneCent = { ...sleeveLine, packagingCents: 1, totalCents: 62501 };
    expect(linePieceCosts(oneCent, 125000).map(cost => cost.value))
      .toEqual(["$0.0050", "$0.00000008", "$0.00500008"]);
    expect(linePieceCosts(oneCent, 2_147_483_647)[1].value).toBe("<$0.00000001");
  });

  it("uses exact cents for the total even when the displayed components round down", () => {
    const thirds = { ...sleeveLine, productCents: 1, packagingCents: 1, totalCents: 2 };
    expect(linePieceCosts(thirds, 3).map(cost => cost.value))
      .toEqual(["$0.00333333", "$0.00333333", "$0.00666667"]);
  });

  it("accounts for retained discounts and taxes and shows zero packaging", () => {
    expect(linePieceCosts({ ...sleeveLine, packagingCents: 0, discountCents: 200, taxCents: 50, totalCents: 62350 }, 100))
      .toEqual([
        { label: "Product", value: "$6.2500" }, { label: "Packaging", value: "$0.0000" },
        { label: "Discount", value: "-$0.0200" }, { label: "Tax", value: "$0.0050" },
        { label: "Total", value: "$6.2350" },
      ]);
  });

  it.each([0, -1, 1.5, NaN, Infinity])("does not calculate a rate for quantity %s", pieces => {
    expect(linePieceCosts(sleeveLine, pieces)).toEqual([]);
  });

  it("does not display invalid amounts", () => {
    expect(linePieceCosts({ ...sleeveLine, productCents: Infinity }, 100)).toEqual([]);
  });
});

describe("PO packaging total entry", () => {
  it.each([["", 0], ["0", 0], ["1.", 100], [".05", 5], ["5.09", 509]] as const)("accepts %s as a total", (input, cents) => {
    expect(packagingChange(input)).toEqual({ packagingCostCents: cents, packagingError: undefined });
  });

  it.each(["-5", ".", "1.005", "1e4", "1,2", "999999999999999999.99"])("blocks %s without silently changing its value", input => {
    expect(packagingChange(input)).toEqual({ packagingError: expect.any(String) });
  });
});
