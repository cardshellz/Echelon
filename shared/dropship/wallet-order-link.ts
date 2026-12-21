import { z } from "zod";

// dropship_order_intake.id is a PostgreSQL integer, not a provider order ID.
const MAX_INTAKE_ID = 2_147_483_647;
const MAX_SETTLEMENT_ID = BigInt("9223372036854775807");
export const intakeIdSchema = z.number().int().positive().max(MAX_INTAKE_ID);
export const walletOrderLinkSchema = z.object({
  intakeId: intakeIdSchema,
  orderNumber: z.string().trim().min(1).max(100).nullable(),
});
export type WalletOrderLink = z.infer<typeof walletOrderLinkSchema>;

export function parseIntakeId(value: unknown): number | null {
  if (typeof value !== "string" || !/^[1-9][0-9]{0,9}$/.test(value)) return null;
  const id = Number(value);
  return id <= MAX_INTAKE_ID ? id : null;
}

// Only these postings use the intake itself as their reference. A numeric
// deposit, return, or provider reference must never become an order link.
interface PostingReference {
  type: string;
  status: string;
  referenceType?: string | null;
  referenceId?: unknown;
}

export function directWalletOrderId(entry: PostingReference): number | null {
  if (entry.status !== "settled") return null;
  const direct = (entry.type === "order_debit" && entry.referenceType === "order_intake")
    || (entry.type === "rewards_spent" && entry.referenceType === "order_intake_rewards")
    || (entry.type === "advance_fee" && entry.referenceType === "order_intake_advance_fee")
    || (entry.type === "refund_credit" && entry.referenceType === "order_marketplace_cancel_refund")
    || (entry.type === "rewards_reinstated" && entry.referenceType === "order_marketplace_cancel_rewards");
  return direct ? parseIntakeId(entry.referenceId) : null;
}

// The suffix belongs to the writer's role, not an intake. Resolve the parent
// RMA or settlement under this vendor before attaching an order to a credit.
export function returnOrderSource(entry: PostingReference): { kind: "rma" | "settlement"; id: string } | null {
  if (entry.status !== "settled" || typeof entry.referenceId !== "string") return null;
  const match = /^([1-9][0-9]{0,18}):([a-z-]+)$/.exec(entry.referenceId);
  if (!match) return null;
  const [, id, role] = match;
  if (entry.referenceType === "dropship_rma_no_inspection") {
    return entry.type === "insurance_pool_credit" && role === "no-inspection-credit" && parseIntakeId(id) !== null
      ? { kind: "rma", id } : null;
  }
  const validRole = (role === "credit" && (entry.type === "return_credit" || entry.type === "insurance_pool_credit"))
    || (role === "fee" && entry.type === "return_fee")
    || (role === "rewards" && entry.type === "rewards_reinstated");
  if (!validRole) return null;
  if (entry.referenceType === "dropship_rma" && parseIntakeId(id) !== null) return { kind: "rma", id };
  // Settlement IDs are PostgreSQL bigints. Do not round them through Number.
  if (entry.referenceType === "return_case_vendor_settlement" && role !== "rewards" && BigInt(id) <= MAX_SETTLEMENT_ID) {
    return { kind: "settlement", id };
  }
  return null;
}
