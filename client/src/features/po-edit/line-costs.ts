import { formatLandedCostPerPiece } from "@shared/procurement/po-line-landed-cost";
import { evaluateDollarInput } from "@/lib/exact-money-input";

type PackagingChange =
  | { packagingCostCents: number; packagingError: undefined }
  | { packagingError: string };

// Blank clears the optional charge. Reject excess precision before the
// general dollar parser can truncate it, including on pasted amounts.
export function packagingChange(input: string): PackagingChange {
  if (!/^\d*(?:\.\d{0,2})?$/.test(input)) {
    return { packagingError: "Enter a packaging total with up to two decimal places." };
  }
  const parsed = evaluateDollarInput(input);
  return parsed.valid
    ? { packagingCostCents: parsed.cents, packagingError: undefined }
    : { packagingError: parsed.message };
}

interface LineAmounts {
  productCents: number;
  packagingCents: number;
  discountCents: number;
  taxCents: number;
  totalCents: number;
}

// An average is a display value only. Preserve small charges on large orders
// and never recompute the total from rounded component rates.
export function formatPoEditorUnitCost(cents: number, pieces: number, currency = "USD"): string {
  const amount = formatLandedCostPerPiece(cents, pieces, currency, 5);
  if (amount === null) return "—";
  // A cent has 1,000 display increments of $0.00001. Flag any nonzero
  // amount below half an increment instead of presenting it as free.
  if (cents !== 0 && BigInt(Math.abs(cents)) * BigInt(2000) < BigInt(pieces)) {
    return (cents < 0 ? ">" : "<") + amount.replace(/0\.00000$/, "0.00001");
  }
  return amount;
}

export function linePieceCosts(amounts: LineAmounts, pieces: number) {
  if (!Number.isSafeInteger(pieces) || pieces <= 0 || !Object.values(amounts).every(Number.isSafeInteger)) return [];
  const items = [
    { label: "Product", cents: amounts.productCents },
    { label: "Packaging", cents: amounts.packagingCents },
  ];
  if (amounts.discountCents) items.push({ label: "Discount", cents: -amounts.discountCents });
  if (amounts.taxCents) items.push({ label: "Tax", cents: amounts.taxCents });
  items.push({ label: "Total", cents: amounts.totalCents });
  return items.map(({ label, cents }) => ({ label, value: formatPoEditorUnitCost(cents, pieces) }));
}
