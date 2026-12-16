import { z } from "zod";
import { valuationApprovalInputSchema, valuationPreviewSchema } from "@shared/procurement/valuation-approval";
import { createPersistentFinancialIntentStore } from "@/lib/persistent-financial-intent";

const schema = z.object({
  version: z.literal(1), userId: z.string().min(1), key: z.string().uuid(),
  body: z.object({ request: valuationApprovalInputSchema, preview: valuationPreviewSchema }).strict(),
}).strict();

export type ValuationIntent = z.infer<typeof schema>;

export function createValuationIntentStore(userId: string, orderId: number, storage: () => Pick<Storage, "getItem" | "setItem" | "removeItem">) {
  return createPersistentFinancialIntentStore<ValuationIntent["body"], ValuationIntent>({
    userId, storage, storageKey: `procurement:valuation:${userId}:${orderId}`,
    parse(raw) {
      const value = schema.parse(raw);
      const { request, preview } = value.body;
      if (preview.state !== "ready" || preview.purchaseOrderId !== orderId || request.purchaseOrderId !== orderId ||
        request.previewVersion !== preview.previewVersion || (request.chargeConfirmation === "no_charges") !== !preview.charges.length)
        throw new Error("This approval belongs to another cost review.");
      return value;
    },
    messages: {
      read: "Browser recovery is unavailable. Reopen the cost review.",
      corrupt: "The saved approval could not be verified. Check the order before trying again.",
      unresolved: "Confirm the previous approval before starting a new one.",
      save: "Browser recovery could not be saved. No approval was sent.",
      clear: "Reopen this review to verify the saved approval.",
    },
  });
}
