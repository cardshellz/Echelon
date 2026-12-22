import { describe, expect, it } from "vitest";
import { draftOptions, evaluateDraftOptions } from "../../draft-options";

const saved = draftOptions({
  paymentTermsType: "net", paymentTermsDays: 45, discountCents: 262,
  shippingCostCents: 1200, taxCents: 250, referenceNumber: "Quote 301",
});

describe("reviewed draft options", () => {
  it("keeps negotiated terms and saved charges out of an unchanged request", () => {
    const result = evaluateDraftOptions({ ...saved, shippingCostCents: "12" }, saved, "FOB");
    expect(result).toEqual({ patch: {}, error: null });
  });
  it("makes explicit clears, amount changes and payment terms visible in one patch", () => {
    const changes = { referenceNumber: "  ", shipToAddress: " Dock 3 ", discountCents: "3.62",
      paymentTermsType: "prepaid", paymentTermsDays: "" };
    expect(evaluateDraftOptions({ ...saved, ...changes }, saved, "FOB")).toEqual({
      patch: { referenceNumber: null, shipToAddress: "Dock 3", discountCents: 362, paymentTermsType: "prepaid", paymentTermsDays: null },
      error: null,
    });
  });
  it.each([{ shippingCostCents: "13.00" }, { discountCents: "3.623" }, { taxCents: "-1" },
    { paymentTermsDays: "14.5" }, { paymentTermsDays: "3651" }, { paymentTermsType: "bank" }])(
    "prevents a partial save when one option is invalid", changes => {
      expect(evaluateDraftOptions({ ...saved, referenceNumber: "Quote 302", ...changes }, saved, "FOB").error).toBeTruthy();
    },
  );
});
