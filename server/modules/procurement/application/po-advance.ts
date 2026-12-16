import { readIntegerCents } from "@shared/money-read";
import { paymentCalendarDateToUtc } from "@shared/procurement/ap-payment-contract";
import {
  canRecordPoAdvance,
  canPayPoBill,
  computeDepositAmountFromPercent,
  poDepositsResponseSchema,
  recordPoDepositRequestSchema,
  type PoDepositItem,
  type PoDepositsResponse,
  type RecordPoDepositRequest,
} from "@shared/procurement/po-deposit";
import {
  findPoDepositByPaymentId,
  listPoDepositsWithBalances,
  readLinkedInvoiceIdsForPo,
  readPoDepositHeader,
} from "../infrastructure/po-deposit.repository";
import type { ApLedgerDbClient, RecordApPaymentInput } from "./ap-ledger.service";
import { advanceCapacity } from "../domain/ap-invoice-advance";
import { readPoFinancialEvidenceSourcesWithClient } from "../infrastructure/po-financial-evidence.repository";
import { readInvoiceSettlementInTransaction } from "./ap-invoice-settlement";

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

export type PoAdvance = { purchaseOrderId: number; request: RecordPoDepositRequest };

async function lockAdvanceOrder(tx: ApLedgerDbClient, purchaseOrderId: number, action: "record" | "apply") {
  const header = await readPoDepositHeader(tx, purchaseOrderId, true);
  if (!header) throw new PoDepositError("Purchase order not found.", 404, "PO_DEPOSIT_PO_NOT_FOUND");
  const eligible = action === "record"
    ? canRecordPoAdvance(header.status, header.physicalStatus)
    : canPayPoBill(header.status);
  if (!eligible) {
    throw new PoDepositError("This order is not eligible for advances. Review its approval and status.", 409,
      "PO_DEPOSIT_PO_NOT_APPROVED", { purchaseOrderId, status: header.status });
  }
  if (header.currency !== "USD") {
    throw new PoDepositError("PO advances require USD purchase orders.", 422,
      "PO_DEPOSIT_CURRENCY_UNSUPPORTED", { purchaseOrderId, currency: header.currency });
  }
  return header;
}

/** Resolve vendor and document identity only after taking the same locks as the AP write. */
export async function preparePoAdvance(tx: ApLedgerDbClient, advance: PoAdvance, actorId: string): Promise<RecordApPaymentInput> {
  const input = recordPoDepositRequestSchema.parse(advance.request);
  const header = await lockAdvanceOrder(tx, advance.purchaseOrderId, "record");
  // Check inside the command, after replay recovery. Older receipts without
  // supplier/reference fields remain recoverable but cannot create new cash.
  if (input.expectedVendorId === undefined) {
    throw new PoDepositError("Confirm the supplier before recording this advance.", 400, "PO_DEPOSIT_VENDOR_REQUIRED");
  }
  if (header.vendorId !== input.expectedVendorId) {
    throw new PoDepositError("The PO supplier changed. Reload the order before recording an advance.", 409,
      "PO_DEPOSIT_VENDOR_CHANGED");
  }
  if (!input.referenceNumber) {
    throw new PoDepositError("Enter the payment or check reference for this advance.", 400, "PO_DEPOSIT_REFERENCE_REQUIRED");
  }
  // Never replace confirmed cash with a recalculated amount. Only percentage
  // claims depend on the order total. Manual amounts record the actual wire.
  if (input.depositPercent != null) {
    const expectedAmountCents = computeDepositAmountFromPercent(header.totalCents, input.depositPercent);
    if (input.amountCents !== expectedAmountCents) {
      throw new PoDepositError(
        "The advance amount does not match the selected percentage of the current order. Review the total and choose the percentage again.",
        409, "PO_DEPOSIT_AMOUNT_CHANGED",
        { purchaseOrderId: header.id, depositPercent: input.depositPercent, expectedAmountCents },
      );
    }
  }
  const prefix = input.depositPercent == null ? "" : input.depositPercent + "% ";
  return {
    vendorId: header.vendorId,
    paymentDate: paymentCalendarDateToUtc(input.paymentDate),
    paymentCalendarDate: input.paymentDate,
    paymentMethod: input.paymentMethod,
    referenceNumber: input.referenceNumber,
    bankAccountLabel: input.bankAccountLabel || undefined,
    totalAmountCents: input.amountCents,
    currency: header.currency,
    notes: input.notes || prefix + "PO deposit for " + header.poNumber,
    allocations: [],
    createdBy: actorId,
  };
}

/** Generic AP applications and PO applications share the same guard. */
export async function assertAdvanceApplication(
  tx: ApLedgerDbClient,
  payment: { id: number; vendorId: number; currency: string },
  invoiceIds: readonly number[],
  requestedPoId?: number,
) {
  const link = await findPoDepositByPaymentId(tx, payment.id);
  if (requestedPoId !== undefined && link?.purchaseOrderId !== requestedPoId) {
    throw new PoDepositError("Payment is not linked to this purchase order.", 404, "PO_DEPOSIT_NOT_FOUND");
  }
  if (!link) return;
  const header = await lockAdvanceOrder(tx, link.purchaseOrderId, "apply");
  if (header.vendorId !== payment.vendorId || header.currency !== payment.currency) {
    throw new PoDepositError("Advance and purchase order vendor or currency differ. Review the payment.", 409,
      "PO_DEPOSIT_IDENTITY_MISMATCH");
  }
  const linked = await readLinkedInvoiceIdsForPo(tx, header.id, invoiceIds);
  const unlinked = invoiceIds.find(id => !linked.has(id));
  if (unlinked !== undefined) {
    throw new PoDepositError("Select an approved bill linked to this purchase order.", 409,
      "PO_DEPOSIT_INVOICE_NOT_LINKED", { purchaseOrderId: header.id, vendorInvoiceId: unlinked });
  }
  return header;
}

/** Even a generic AP application must respect the deposit's original PO.
 * The caller owns the graph and existing payment locks. */
export async function assertAdvanceShares(
  tx: ApLedgerDbClient,
  purchaseOrderId: number,
  allocations: readonly { vendorInvoiceId: number; appliedAmountCents: number }[],
): Promise<void> {
  const sources = await readPoFinancialEvidenceSourcesWithClient(tx, [purchaseOrderId]);
  const source = sources.get(purchaseOrderId);
  for (const allocation of allocations) {
    const settlement = await readInvoiceSettlementInTransaction(tx, allocation.vendorInvoiceId);
    const maximum = source && advanceCapacity(source, allocation.vendorInvoiceId, settlement);
    if (maximum == null || allocation.appliedAmountCents > maximum) {
      throw new PoDepositError("This advance exceeds the verified payable share of its purchase order.", 409,
        "PO_DEPOSIT_SHARE_EXCEEDED", { purchaseOrderId, invoiceId: allocation.vendorInvoiceId, maximumCents: maximum ?? null });
    }
  }
}

export async function readPoDeposits(database: ApLedgerDbClient, purchaseOrderId: number): Promise<PoDepositsResponse> {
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

  const deposits: PoDepositItem[] = rows.map(({ deposit, payment, balance }) => {
    const totalAmountCents = readIntegerCents(
      payment.totalAmountCents,
      "ap_payments.total_amount_cents",
      true,
    );
    // Historical drafts could change supplier after an advance. Keep the cash
    // visible for investigation without attributing it to a different vendor.
    const matchesOrder = header.vendorId === payment.vendorId && header.currency === payment.currency;
    if (matchesOrder && balance.state !== "voided" && payment.status !== "voided") {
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
      balanceState: matchesOrder ? balance.state : "review_required",
      appliedAmountCents: matchesOrder ? balance.appliedAmountCents : null,
      unappliedAmountCents: matchesOrder ? balance.unappliedAmountCents : null,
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
