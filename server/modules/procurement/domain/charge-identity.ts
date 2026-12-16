export type ChargeIdentity = Readonly<{
  costType: string;
  vendorId?: number | null;
  reference?: string | null;
  amountCents: number | null;
}>;

export function normalizedChargeReference(value: string | null | undefined): string | null {
  return value?.normalize("NFKC").trim().replace(/\s+/gu, " ").toUpperCase() || null;
}

/** Compare only within the same economic scope. Two legitimate equal bills
 * can be distinguished by supplier or by distinct document/line references.
 * A changed estimate is an edit of the original bill, never a second bill. */
export function chargeIdentityConflicts(a: ChargeIdentity, b: ChargeIdentity): boolean {
  if (a.costType !== b.costType || (a.vendorId != null && b.vendorId != null && a.vendorId !== b.vendorId)) return false;
  const left = normalizedChargeReference(a.reference);
  const right = normalizedChargeReference(b.reference);
  if (left !== null && right !== null) return left === right;
  return a.amountCents !== null && a.amountCents === b.amountCents;
}
