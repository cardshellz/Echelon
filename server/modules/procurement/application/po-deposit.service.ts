import { db } from "../../../db";
import { applyPoDepositRequestSchema, recordPoDepositRequestSchema } from "@shared/procurement/po-deposit";
import type { FinancialCommandDescriptor } from "../../../platform/commands/transactional-command.service";
import type { ApLedgerDbClient } from "./ap-ledger.service";
import { apPaymentCommands } from "./ap-payment-commands";
import { PoDepositError, readPoDeposits } from "./po-advance";

export { PoDepositError };

function requireActor(actorId: string, descriptor: FinancialCommandDescriptor) {
  if (!actorId || actorId !== descriptor.actorId) {
    throw new PoDepositError("Authenticated user is required.", 403, "PO_DEPOSIT_AUTH_REQUIRED");
  }
}

export function createPoDepositService(
  database: ApLedgerDbClient = db,
  paymentCommands: Pick<typeof apPaymentCommands, "recordPayment" | "applyPayment"> = apPaymentCommands,
) {
  return {
    getPoDeposits: (purchaseOrderId: number) => readPoDeposits(database, purchaseOrderId),

    async recordPoDeposit(purchaseOrderId: number, rawInput: unknown, actorId: string, descriptor: FinancialCommandDescriptor) {
      requireActor(actorId, descriptor);
      const request = recordPoDepositRequestSchema.parse(rawInput);
      const commandResult = await paymentCommands.recordPayment({ advance: { purchaseOrderId, request } }, descriptor);
      return { commandResult };
    },

    async applyPoDepositToInvoices(
      purchaseOrderId: number,
      apPaymentId: number,
      rawInput: unknown,
      actorId: string,
      descriptor: FinancialCommandDescriptor,
    ) {
      requireActor(actorId, descriptor);
      const application = applyPoDepositRequestSchema.parse(rawInput);
      const commandResult = await paymentCommands.applyPayment(apPaymentId,
        { application, depositPurchaseOrderId: purchaseOrderId }, descriptor);
      return { commandResult };
    },
  };
}
