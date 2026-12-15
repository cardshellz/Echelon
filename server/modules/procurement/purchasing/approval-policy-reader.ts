import { and, desc, eq, lte } from "drizzle-orm";
import { poApprovalTiers } from "@shared/schema";
import type { Transaction } from "../application/purchase-workspace-read";
import { assertUniqueHighestApprovalTier, PurchaseApprovalAuthorityError } from "../domain/purchase-order-approval.policy";
import { PurchasingError } from "./purchasing.types";

/** Only a repeatable-read preview can opt out of the command's policy locks. */
export async function readMatchingApprovalTier(tx: Pick<Transaction, "select">, totalCents: number, lock = true) {
  const query = tx.select().from(poApprovalTiers)
    .where(and(lte(poApprovalTiers.thresholdCents, totalCents), eq(poApprovalTiers.active, 1)))
    .orderBy(desc(poApprovalTiers.thresholdCents), poApprovalTiers.id)
    .limit(2);
  const rows = await (lock ? query.for("share") : query);
  try {
    assertUniqueHighestApprovalTier(rows);
  } catch (error) {
    if (error instanceof PurchaseApprovalAuthorityError) throw new PurchasingError(error.message, error.statusCode, error.details);
    throw error;
  }
  return rows[0] ?? null;
}
