import { db } from "../../../db";
import { readIntegerCents } from "@shared/money-read";
import {
  paymentCalendarDateSchema,
  paymentCalendarDateToUtc,
} from "@shared/procurement/ap-payment-contract";
import {
  applyPoDepositRequestSchema,
  poDepositsResponseSchema,
  recordPoDepositRequestSchema,
  type PoDepositItem,
  type PoDepositsResponse,
} from "@shared/procurement/po-deposit";
import type {
  FinancialCommandDescriptor,
  FinancialCommandResult,
} from "../../../platform/commands/transactional-command.service";
import { apPaymentCommands } from "./ap-payment-commands";
import {
  findPoDepositByPaymentId,
  listPoDepositsWithBalances,
  readLinkedInvoiceIdsForPo,
  readPoDepositHeader,
  upsertPoDepositLink,
} from "../infrastructure/po-deposit.repository";

export class PoDepositError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly code: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "PoDepositError";
  }
}

export interface PoDepositCommandOutcome {
  commandResult: FinancialCommandResult;
  summary?: PoDepositsResponse;
}

export function createPoDepositService(
  database: any = db,
  paymentCommands: Pick<typeof apPaymentCommands, "recordPayment" | "applyPayment"> = apPaymentCommands,
) {
  async function getPoDeposits(purchaseOrderId: number): Promise<PoDepositsResponse> {
    const header = await readPoDepositHeader(database, purchaseOrderId);
    if (!header) {
      throw new PoDepositError("Purchase order not found.", 404, "PO_DEPOSIT_PO_NOT_FOUND", {
        purchaseOrderId,
      });
    }

    const rows = await listPoDepositsWithBalances(database, purchaseOrderId);

    let totalDepositBig = BigInt(0);
    let appliedDepositBig = BigInt(0);
    let unappliedDepositBig = BigInt(0);

    const deposits: PoDepositItem[] = rows.map(({ deposit, payment, balance }: any) => {
      const totalAmountCents = readIntegerCents(
        payment.totalAmountCents,
        "ap_payments.total_amount_cents",
        true,
      );
      if (balance.state !== "voided" && payment.status !== "voided") {
        totalDepositBig += BigInt(totalAmountCents);
        if (balance.appliedAmountCents != null) {
          appliedDepositBig += BigInt(balance.appliedAmountCents);
        }
        if (balance.unappliedAmountCents != null) {
          unappliedDepositBig += BigInt(balance.unappliedAmountCents);
        }
      }

      const paymentDateIso =
        payment.paymentDate instanceof Date
          ? payment.paymentDate.toISOString()
          : String(payment.paymentDate);
      const createdAtIso =
        deposit.createdAt instanceof Date
          ? deposit.createdAt.toISOString()
          : String(deposit.createdAt);

      return {
        id: Number(deposit.id),
        purchaseOrderId: Number(deposit.purchaseOrderId),
        apPaymentId: Number(payment.id),
        paymentNumber: String(payment.paymentNumber),
        vendorId: Number(payment.vendorId),
        currency: String(payment.currency ?? "USD"),
        paymentDate: paymentDateIso,
        paymentCalendarDate: payment.paymentCalendarDate ?? null,
        paymentMethod: String(payment.paymentMethod),
        referenceNumber: payment.referenceNumber ?? null,
        bankAccountLabel: payment.bankAccountLabel ?? null,
        status: String(payment.status),
        totalAmountCents,
        depositPercent: deposit.depositPercent != null ? Number(deposit.depositPercent) : null,
        notes: deposit.notes ?? payment.notes ?? null,
        createdBy: deposit.createdBy ?? payment.createdBy ?? null,
        createdAt: createdAtIso,
        balanceState: balance.state,
        appliedAmountCents: balance.appliedAmountCents,
        unappliedAmountCents: balance.unappliedAmountCents,
        balanceVersion: balance.version,
      };
    });

    return poDepositsResponseSchema.parse({
      purchaseOrderId: header.id,
      currency: header.currency,
      poTotalCents: Math.max(0, readIntegerCents(header.totalCents, "purchase_orders.total_cents", true)),
      totalDepositCents: readIntegerCents(totalDepositBig, "po_deposits.total_deposit_cents", true),
      appliedDepositCents: readIntegerCents(appliedDepositBig, "po_deposits.applied_deposit_cents", true),
      unappliedDepositCents: readIntegerCents(unappliedDepositBig, "po_deposits.unapplied_deposit_cents", true),
      deposits,
    });
  }

  async function recordPoDeposit(
    purchaseOrderId: number,
    rawInput: unknown,
    actorId: string,
    descriptor: FinancialCommandDescriptor,
  ): Promise<PoDepositCommandOutcome> {
    if (!actorId) {
      throw new PoDepositError("Authenticated user is required.", 403, "PO_DEPOSIT_AUTH_REQUIRED");
    }
    const input = recordPoDepositRequestSchema.parse(rawInput);
    const calendarDate = paymentCalendarDateSchema.parse(input.paymentDate);

    const header = await readPoDepositHeader(database, purchaseOrderId);
    if (!header) {
      throw new PoDepositError("Purchase order not found.", 404, "PO_DEPOSIT_PO_NOT_FOUND", {
        purchaseOrderId,
      });
    }
    if (header.status === "cancelled") {
      throw new PoDepositError(
        "Cannot record a deposit on a cancelled purchase order.",
        409,
        "PO_DEPOSIT_PO_CANCELLED",
        { purchaseOrderId },
      );
    }
    if (header.currency !== "USD") {
      throw new PoDepositError(
        "PO deposits require USD purchase orders.",
        422,
        "PO_DEPOSIT_CURRENCY_UNSUPPORTED",
        { purchaseOrderId, currency: header.currency },
      );
    }

    const defaultNote =
      input.depositPercent != null
        ? `${input.depositPercent}% PO deposit for ${header.poNumber}`
        : `PO deposit for ${header.poNumber}`;
    const resolvedNotes = input.notes && input.notes.length > 0 ? input.notes : defaultNote;

    const commandResult = await paymentCommands.recordPayment(
      {
        payment: {
          vendorId: header.vendorId,
          paymentDate: paymentCalendarDateToUtc(calendarDate),
          paymentCalendarDate: calendarDate,
          paymentMethod: input.paymentMethod,
          referenceNumber:
            input.referenceNumber && input.referenceNumber.length > 0 ? input.referenceNumber : undefined,
          bankAccountLabel:
            input.bankAccountLabel && input.bankAccountLabel.length > 0 ? input.bankAccountLabel : undefined,
          totalAmountCents: input.amountCents,
          currency: "USD",
          notes: resolvedNotes,
          allocations: [],
          createdBy: actorId,
        },
      },
      descriptor,
    );

    if (commandResult.terminalState !== "succeeded") {
      return { commandResult };
    }

    const apPaymentId = Number((commandResult.body as { id?: unknown })?.id);
    if (!Number.isSafeInteger(apPaymentId) || apPaymentId <= 0) {
      throw new PoDepositError(
        "Recorded AP payment did not return a valid payment id.",
        500,
        "PO_DEPOSIT_PAYMENT_ID_INVALID",
      );
    }

    await upsertPoDepositLink(database, {
      purchaseOrderId: header.id,
      apPaymentId,
      depositPercent: input.depositPercent ?? null,
      notes: resolvedNotes,
      createdBy: actorId,
    });

    const summary = await getPoDeposits(header.id);
    return { commandResult, summary };
  }

  async function applyPoDepositToInvoices(
    purchaseOrderId: number,
    apPaymentId: number,
    rawInput: unknown,
    actorId: string,
    descriptor: FinancialCommandDescriptor,
  ): Promise<PoDepositCommandOutcome> {
    if (!actorId) {
      throw new PoDepositError("Authenticated user is required.", 403, "PO_DEPOSIT_AUTH_REQUIRED");
    }
    const input = applyPoDepositRequestSchema.parse(rawInput);

    const header = await readPoDepositHeader(database, purchaseOrderId);
    if (!header) {
      throw new PoDepositError("Purchase order not found.", 404, "PO_DEPOSIT_PO_NOT_FOUND", {
        purchaseOrderId,
      });
    }

    const depositLink = await findPoDepositByPaymentId(database, purchaseOrderId, apPaymentId);
    if (!depositLink) {
      throw new PoDepositError(
        "Deposit payment is not linked to this purchase order.",
        404,
        "PO_DEPOSIT_NOT_FOUND",
        { purchaseOrderId, apPaymentId },
      );
    }

    const requestedInvoiceIds = input.allocations.map((row) => row.vendorInvoiceId);
    const linkedIds = await readLinkedInvoiceIdsForPo(database, purchaseOrderId, requestedInvoiceIds);
    const unlinkedId = requestedInvoiceIds.find((invId) => !linkedIds.has(invId));
    if (unlinkedId !== undefined) {
      throw new PoDepositError(
        `Vendor bill #${unlinkedId} is not linked to this purchase order.`,
        409,
        "PO_DEPOSIT_INVOICE_NOT_LINKED",
        { purchaseOrderId, vendorInvoiceId: unlinkedId },
      );
    }

    const commandResult = await paymentCommands.applyPayment(
      apPaymentId,
      {
        application: {
          expectedVersion: input.expectedVersion,
          allocations: input.allocations,
          reason: input.reason,
        },
        userId: actorId,
      },
      descriptor,
    );

    if (commandResult.terminalState !== "succeeded") {
      return { commandResult };
    }

    const summary = await getPoDeposits(purchaseOrderId);
    return { commandResult, summary };
  }

  return {
    getPoDeposits,
    recordPoDeposit,
    applyPoDepositToInvoices,
  };
}
