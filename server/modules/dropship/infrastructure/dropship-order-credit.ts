import { readIntegerCents, sumCents } from "@shared/money-read";
import type { DropshipWalletTransaction } from "../application/return-wallet-settlement.port";
import {
  MARKETPLACE_CANCEL_REFUND_REFERENCE_TYPES,
  MARKETPLACE_CANCEL_STATUSES,
  planMarketplaceCancelRefund,
} from "../domain/marketplace-order-cancel";
import {
  creditConflict,
  planOrderReturnCredit,
  type OrderCreditEvidence,
  type ReturnCreditRequest,
  type ReturnCreditSplit,
} from "../domain/order-credit";

interface OrderIdentity {
  vendorId: number;
  intakeId: number | null;
  omsOrderId: number | null;
}

type LedgerRow = {
  id: number;
  wallet_account_id: number;
  vendor_id: number;
  type: string;
  status: string;
  currency: string;
  amount_cents: string;
  reference_type: string;
  idempotency_key: string | null;
};

export function assertReturnAllowed(intakeId: number, cancellationStatus: string | null): void {
  if (cancellationStatus === MARKETPLACE_CANCEL_STATUSES.stopped) {
    throw creditConflict(intakeId, "The marketplace order was already stopped.");
  }
}

/**
 * All four writers lock the same intake BEFORE reading the ledger. Keep the
 * subsequent reads separate so READ COMMITTED observes a winner's commit
 * even when this transaction waited on its intake lock.
 */
export async function lockOrderCredit(
  tx: DropshipWalletTransaction,
  order: OrderIdentity,
  excludeSettlementId: number | null = null,
) {
  const locked = await tx.query<{ id: number; vendor_id: number; oms_order_id: string | null; cancellation_status: string | null }>(
    `SELECT id, vendor_id, oms_order_id, cancellation_status FROM dropship.dropship_order_intake
     WHERE id = $1 OR ($1::int IS NULL AND oms_order_id = $2)
     ORDER BY id FOR UPDATE`, [order.intakeId, order.omsOrderId],
  );
  const intake = locked.rows[0];
  if (!intake || locked.rows.length !== 1 || intake.vendor_id !== order.vendorId ||
      (order.omsOrderId !== null && String(order.omsOrderId) !== String(intake.oms_order_id))) {
    throw creditConflict(order.intakeId, "Order identity is missing, ambiguous or inconsistent.");
  }
  const intakeId = intake.id;
  const omsOrderId = intake.oms_order_id;
  const payments = await tx.query<LedgerRow>(
    `SELECT id, wallet_account_id, vendor_id, type, status, currency, amount_cents, reference_type, idempotency_key
     FROM dropship.dropship_wallet_ledger
     WHERE reference_id = $1 AND reference_type IN
       ('order_intake','order_intake_rewards','order_intake_advance_fee',$2,$3)`,
    [String(intakeId), MARKETPLACE_CANCEL_REFUND_REFERENCE_TYPES.cash, MARKETPLACE_CANCEL_REFUND_REFERENCE_TYPES.rewards],
  );
  const byType = new Map<string, LedgerRow>();
  const expectedTypes = new Map([
    ["order_intake", "order_debit"], ["order_intake_rewards", "rewards_spent"],
    ["order_intake_advance_fee", "advance_fee"],
    [MARKETPLACE_CANCEL_REFUND_REFERENCE_TYPES.cash, "refund_credit"],
    [MARKETPLACE_CANCEL_REFUND_REFERENCE_TYPES.rewards, "rewards_reinstated"],
  ]);
  const accountId = payments.rows[0]?.wallet_account_id;
  const currency = payments.rows[0]?.currency;
  for (const row of payments.rows) {
    if (!accountId || row.wallet_account_id !== accountId || row.currency !== currency ||
        row.vendor_id !== order.vendorId || row.status !== "settled" ||
        expectedTypes.get(row.reference_type) !== row.type || byType.has(row.type)) {
      throw creditConflict(intakeId, "Order ledger evidence is inconsistent.", { ledgerEntryId: row.id });
    }
    byType.set(row.type, row);
  }
  const debit = (type: string): number | null => {
    const row = byType.get(type);
    return row ? readIntegerCents(row.amount_cents, type, true) : null;
  };
  const paid = planMarketplaceCancelRefund({
    orderDebitCents: debit("order_debit"), rewardsSpentCents: debit("rewards_spent"), advanceFeeCents: debit("advance_fee"),
  });
  const snapshots = await tx.query<{
    vendor_id: number; currency: string; total_debit_cents: string; wholesale_subtotal_cents: string; shipping_cents: string;
  }>(
    `SELECT vendor_id, currency, total_debit_cents, wholesale_subtotal_cents, shipping_cents
     FROM dropship.dropship_order_economics_snapshots WHERE intake_id = $1`, [intakeId],
  );
  const snapshot = snapshots.rows[0];
  if (snapshots.rows.length > 1 || (snapshot && (snapshot.vendor_id !== order.vendorId || snapshot.currency !== currency))) {
    throw creditConflict(intakeId, "Order economics and wallet identity disagree.");
  }

  // Join to each writer's unique reference, including legacy rows without
  // metadata.intakeId. Compare gross approvals to cash + points, never net fees.
  const history = await tx.query<{
    gross: string | null; shipping: string | null; cash: string | null; rewards: string | null;
  }>(
    `WITH rmas AS (
       SELECT id FROM dropship.dropship_rmas
       WHERE intake_id = $1 OR (intake_id IS NULL AND oms_order_id = $2 AND vendor_id = $3)
     ), credits AS (
       SELECT i.credit_cents AS gross, i.fee_breakdown->>'originalShippingCreditCents' AS shipping,
              c.amount_cents AS cash, p.amount_cents AS rewards
       FROM rmas r
       LEFT JOIN dropship.dropship_rma_inspections i ON i.rma_id = r.id AND i.outcome = 'approved'
       LEFT JOIN dropship.dropship_wallet_ledger c
         ON c.reference_type = 'dropship_rma' AND c.reference_id = r.id::text || ':credit'
         AND c.status = 'settled' AND c.vendor_id = $3 AND c.currency = $4 AND c.wallet_account_id = $5
         AND c.type IN ('return_credit','insurance_pool_credit')
       LEFT JOIN dropship.dropship_wallet_ledger p
         ON p.reference_type = 'dropship_rma' AND p.reference_id = r.id::text || ':rewards'
         AND p.status = 'settled' AND p.vendor_id = $3 AND p.currency = $4 AND p.wallet_account_id = $5
         AND p.type = 'rewards_reinstated'
       UNION ALL
       -- Before shipping was persisted, getPoolCreditBasis added all original shipping.
       SELECT n.amount_cents, COALESCE(n.metadata->>'originalShippingCreditCents', $7::text),
              n.amount_cents, NULL FROM rmas r
       JOIN dropship.dropship_wallet_ledger n
         ON n.reference_type = 'dropship_rma_no_inspection' AND n.reference_id = r.id::text || ':no-inspection-credit'
         AND n.status = 'settled' AND n.vendor_id = $3 AND n.currency = $4 AND n.wallet_account_id = $5
         AND n.type = 'insurance_pool_credit'
       UNION ALL
       SELECT s.gross_credit_cents, to_jsonb(s)->>'original_shipping_credit_cents', c.amount_cents, NULL
       FROM returns.return_case_vendor_settlements s
       JOIN returns.return_cases rc ON rc.id = s.return_case_id
       LEFT JOIN dropship.dropship_wallet_ledger c
         ON c.reference_type = 'return_case_vendor_settlement' AND c.reference_id = s.id::text || ':credit'
         AND c.status = 'settled' AND c.vendor_id = $3 AND c.currency = $4 AND c.wallet_account_id = $5
         AND c.type IN ('return_credit','insurance_pool_credit')
       WHERE rc.oms_order_id = $2 AND s.id IS DISTINCT FROM $6
     ) SELECT gross, shipping, cash, rewards FROM credits`,
    [intakeId, omsOrderId, order.vendorId, currency, accountId, excludeSettlementId, snapshot?.shipping_cents],
  );
  const totals = { gross: 0, shipping: 0, cash: 0, rewards: 0 };
  for (const row of history.rows) {
    const gross = readIntegerCents(row.gross ?? 0, "gross credit");
    const shipping = readIntegerCents(row.shipping ?? 0, "shipping credit");
    const cash = readIntegerCents(row.cash ?? 0, "cash credit");
    const rewards = readIntegerCents(row.rewards ?? 0, "rewards credit");
    if (shipping > gross || gross !== sumCents([cash, rewards])) {
      throw creditConflict(intakeId, "Return approval and ledger do not reconcile.");
    }
    totals.gross = sumCents([totals.gross, gross]);
    totals.shipping = sumCents([totals.shipping, shipping]);
    totals.cash = sumCents([totals.cash, cash]);
    totals.rewards = sumCents([totals.rewards, rewards]);
  }
  const evidence: OrderCreditEvidence = {
    intakeId, paid,
    stopped: intake.cancellation_status === MARKETPLACE_CANCEL_STATUSES.stopped ||
      byType.has("refund_credit") || byType.has("rewards_reinstated"),
    priorCashCents: totals.cash, priorRewardsCents: totals.rewards,
    priorShippingCents: totals.shipping, priorGrossCents: totals.gross,
    economics: snapshot ? {
      totalDebitCents: readIntegerCents(snapshot.total_debit_cents, "order debit"),
      wholesaleCents: readIntegerCents(snapshot.wholesale_subtotal_cents, "wholesale"),
      shippingCents: readIntegerCents(snapshot.shipping_cents, "shipping"),
    } : null,
  };
  return { evidence, byType, currency, accountId };
}

export async function planLockedReturnCredit(
  tx: DropshipWalletTransaction,
  input: OrderIdentity & ReturnCreditRequest & { currency: string; excludeSettlementId?: number },
): Promise<ReturnCreditSplit> {
  const { evidence, byType, currency } = await lockOrderCredit(tx, input, input.excludeSettlementId);
  if (input.currency !== currency) throw creditConflict(evidence.intakeId, "Return currency does not match the order.");
  const split = planOrderReturnCredit(evidence, input);
  return { ...split, rewardsSpentLedgerEntryId: byType.get("rewards_spent")?.id ?? null };
}
