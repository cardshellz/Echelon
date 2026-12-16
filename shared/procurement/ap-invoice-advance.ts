import { z } from "zod";

const id = z.number().int().positive().max(2_147_483_647);
const cents = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

const invoiceAdvanceChoiceSchema = z.object({
  paymentId: id,
  paymentNumber: z.string().min(1),
  purchaseOrderId: id,
  poNumber: z.string().min(1),
  balanceVersion: z.string().regex(/^[a-f0-9]{64}$/),
  availableCents: cents.positive(),
  appliedCents: cents,
}).strict();

export const invoiceAdvancePlanSchema = z.object({
  choice: z.enum(["apply", "skip"]),
  choices: z.array(invoiceAdvanceChoiceSchema),
  unavailableReason: z.string().min(1).optional(),
  appliedCents: cents,
  remainingCents: cents,
  invoiceBalanceCents: cents,
}).strict().superRefine((plan, context) => {
  const ids = new Set(plan.choices.map(row => row.paymentId));
  const applied = plan.choices.reduce((sum, row) => sum + BigInt(row.appliedCents), BigInt(0));
  if (ids.size !== plan.choices.length || applied !== BigInt(plan.appliedCents)
    || (plan.unavailableReason ? plan.choice !== "skip" : !plan.choices.length)
    || plan.choices.some(row => row.appliedCents > row.availableCents)
    || (plan.choice === "apply") !== (plan.appliedCents > 0)
    || plan.remainingCents > plan.invoiceBalanceCents) {
    context.addIssue({ code: "custom", message: "The advance applications do not reconcile to the approval." });
  }
});

export type InvoiceAdvancePlan = z.infer<typeof invoiceAdvancePlanSchema>;
