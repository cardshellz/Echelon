/** One versioned launch policy for the three reviewed variance actions.
 * No quantity or price tolerance is enabled. A later policy must also
 * invalidate every pending review before it can authorize a different result. */
export const procurementVariancePolicy = Object.freeze({
  version: 1,
  tolerance: "disabled",
  excessReceipt: "explicit_confirmation",
  shortClose: "reason",
  invoicePrice: "explicit_confirmation",
} as const);

export function confirmedVariance(kind: "excessReceipt" | "shortClose" | "invoicePrice", evidence: unknown): boolean {
  switch (procurementVariancePolicy[kind]) {
    case "explicit_confirmation": return evidence === true;
    case "reason": return typeof evidence === "string" && evidence.trim().length > 0;
  }
}
