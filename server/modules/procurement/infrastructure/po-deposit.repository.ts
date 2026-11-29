import { and, desc, eq, inArray } from "drizzle-orm";
import { readIntegerCents } from "@shared/money-read";
import {
  apPayments,
  poDeposits,
  purchaseOrders,
  vendorInvoicePoLinks,
} from "@shared/schema";
import { readPaymentBalances } from "./ap-payment-balance.repository";

export interface PoDepositHeaderRow {
  id: number;
  poNumber: string;
  vendorId: number;
  status: string;
  currency: string;
  totalCents: number;
}

export async function readPoDepositHeader(
  dbClient: any,
  purchaseOrderId: number,
): Promise<PoDepositHeaderRow | null> {
  const [row] = await dbClient
    .select({
      id: purchaseOrders.id,
      poNumber: purchaseOrders.poNumber,
      vendorId: purchaseOrders.vendorId,
      status: purchaseOrders.status,
      currency: purchaseOrders.currency,
      totalCents: purchaseOrders.totalCents,
    })
    .from(purchaseOrders)
    .where(eq(purchaseOrders.id, purchaseOrderId));

  if (!row) return null;
  return {
    id: Number(row.id),
    poNumber: String(row.poNumber),
    vendorId: Number(row.vendorId),
    status: String(row.status),
    currency: String(row.currency ?? "USD"),
    totalCents: readIntegerCents(row.totalCents ?? 0, "purchase_orders.total_cents", true),
  };
}

export async function listPoDepositsWithBalances(
  dbClient: any,
  purchaseOrderId: number,
) {
  const joined = await dbClient
    .select({
      deposit: poDeposits,
      payment: apPayments,
    })
    .from(poDeposits)
    .innerJoin(apPayments, eq(apPayments.id, poDeposits.apPaymentId))
    .where(eq(poDeposits.purchaseOrderId, purchaseOrderId))
    .orderBy(desc(apPayments.paymentDate), desc(poDeposits.id));

  if (joined.length === 0) return [];

  const balances = await readPaymentBalances(
    dbClient,
    joined.map((row: any) => row.payment),
  );

  return joined.map((row: any) => ({
    deposit: row.deposit,
    payment: row.payment,
    balance: balances.get(Number(row.payment.id))!,
  }));
}

export async function upsertPoDepositLink(
  dbClient: any,
  input: {
    purchaseOrderId: number;
    apPaymentId: number;
    depositPercent: number | null;
    notes: string | null;
    createdBy: string | null;
  },
) {
  const [saved] = await dbClient
    .insert(poDeposits)
    .values({
      purchaseOrderId: input.purchaseOrderId,
      apPaymentId: input.apPaymentId,
      depositPercent: input.depositPercent,
      notes: input.notes,
      createdBy: input.createdBy,
    })
    .onConflictDoUpdate({
      target: poDeposits.apPaymentId,
      set: {
        depositPercent: input.depositPercent,
        notes: input.notes,
      },
    })
    .returning();

  return saved;
}

export async function findPoDepositByPaymentId(
  dbClient: any,
  purchaseOrderId: number,
  apPaymentId: number,
) {
  const [row] = await dbClient
    .select()
    .from(poDeposits)
    .where(
      and(
        eq(poDeposits.purchaseOrderId, purchaseOrderId),
        eq(poDeposits.apPaymentId, apPaymentId),
      ),
    );
  return row ?? null;
}

export async function readLinkedInvoiceIdsForPo(
  dbClient: any,
  purchaseOrderId: number,
  vendorInvoiceIds: readonly number[],
): Promise<Set<number>> {
  if (vendorInvoiceIds.length === 0) return new Set();
  const rows = await dbClient
    .select({ vendorInvoiceId: vendorInvoicePoLinks.vendorInvoiceId })
    .from(vendorInvoicePoLinks)
    .where(
      and(
        eq(vendorInvoicePoLinks.purchaseOrderId, purchaseOrderId),
        inArray(vendorInvoicePoLinks.vendorInvoiceId, [...vendorInvoiceIds]),
      ),
    );
  return new Set(rows.map((r: any) => Number(r.vendorInvoiceId)));
}
