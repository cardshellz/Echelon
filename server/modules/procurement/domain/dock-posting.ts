import type { DockReview } from "@shared/procurement/dock-posting";
import { custodyQuantities, type ReceivingCustodyBalance } from "./receiving-quarantine";
import { ReceivingEntryError } from "./receiving-entry";

type Hold = ReceivingCustodyBalance & {
  id: number; acceptedHere: number; unitsPerVariant: number | null; unitLabel: string | null;
};

export function remainingHolds(holds: readonly Hold[]) {
  let heldPieces = 0;
  const unconvertedHolds: DockReview["unconvertedHolds"] = [];
  for (const hold of holds) {
    const { physicalHeldQty } = custodyQuantities(hold);
    if (hold.acceptedHere > hold.awaitingReceiptQty || hold.acceptedHere < 0) {
      throw new ReceivingEntryError("RECEIVING_HOLD_INVALID", "Review the allocation of held goods before posting.", 409);
    }
    const quantity = physicalHeldQty - hold.acceptedHere;
    if (quantity === 0) continue;
    if (hold.unitsPerVariant === null) {
      unconvertedHolds.push({ observationId: hold.id, quantity, unitLabel: hold.unitLabel });
    } else {
      heldPieces += quantity * hold.unitsPerVariant;
      if (!Number.isSafeInteger(heldPieces)) throw new RangeError("Held quantity exceeds supported precision");
    }
  }
  return { heldPieces, unconvertedHolds };
}

export function assertDockConfirmation(review: DockReview, version: string, allowOverReceipt: boolean): void {
  if (review.reviewVersion !== version) {
    throw new ReceivingEntryError("RECEIVING_REVIEW_CHANGED", "This delivery changed. Review the current counts and destinations.", 412);
  }
  if ((review.overLines.length > 0) !== allowOverReceipt) {
    throw new ReceivingEntryError("RECEIVING_CONFIRMATION_REQUIRED", "Confirm only the extra pieces shown in the current review.", 409);
  }
}
