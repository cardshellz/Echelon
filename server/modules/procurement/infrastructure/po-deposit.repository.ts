import type { ApLedgerDbClient } from "../application/ap-ledger.service";
import { z } from "zod";
import { and, desc, eq, inArray, sql, type SQL } from "drizzle-orm";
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
  physicalStatus: string | null;
  currency: string;
  totalCents: number;
}

export async function readPoDepositHeader(
  dbClient: ApLedgerDbClient,
  purchaseOrderId: number,
  lock = false,
): Promise<PoDepositHeaderRow | null> {
  const query = dbClient
    .select({
      id: purchaseOrders.id,
      poNumber: purchaseOrders.poNumber,
      vendorId: purchaseOrders.vendorId,
      status: purchaseOrders.status,
      physicalStatus: purchaseOrders.physicalStatus,
      currency: purchaseOrders.currency,
      totalCents: purchaseOrders.totalCents,
    })
    .from(purchaseOrders)
    .where(eq(purchaseOrders.id, purchaseOrderId));

  const [row] = await (lock ? query.for("update") : query);
  if (!row) return null;
  return {
    id: Number(row.id),
    poNumber: String(row.poNumber),
    vendorId: Number(row.vendorId),
    status: String(row.status),
    physicalStatus: row.physicalStatus,
    currency: row.currency ?? "",
    totalCents: readIntegerCents(row.totalCents ?? 0, "purchase_orders.total_cents", true),
  };
}

export async function listPoDepositsWithBalances(
  dbClient: ApLedgerDbClient,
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
    joined.map((row) => row.payment),
  );

  return joined.map((row) => ({
    deposit: row.deposit,
    payment: row.payment,
    balance: balances.get(Number(row.payment.id))!,
  }));
}

export async function insertPoDepositLink(
  dbClient: ApLedgerDbClient,
  input: {
    purchaseOrderId: number;
    apPaymentId: number;
    depositPercent: number | null;
    notes: string | null;
    createdBy: string;
    createdAt: Date;
  },
) {
  // A second attempt must recover the command receipt, never edit the first link.
  const [saved] = await dbClient.insert(poDeposits).values(input).returning();
  if (!saved || saved.apPaymentId !== input.apPaymentId || saved.purchaseOrderId !== input.purchaseOrderId) {
    throw new Error("The inserted advance did not retain its purchase order and payment.");
  }
  return saved;
}

export async function findPoDepositByPaymentId(dbClient: ApLedgerDbClient, apPaymentId: number) {
  const [row] = await dbClient.select().from(poDeposits).where(eq(poDeposits.apPaymentId, apPaymentId)).for("update");
  return row ?? null;
}

const orderForPayment = z.object({
  id: z.number().int().positive(),
  status: z.string(),
  physicalStatus: z.string(),
}).strict();

/** Preserve retained line provenance when the invoice header link is missing. */
function invoiceOrderSources(invoiceIds: SQL) {
  return sql`
    SELECT vendor_invoice_id, purchase_order_id FROM procurement.vendor_invoice_po_links
    WHERE vendor_invoice_id IN (${invoiceIds})
    UNION
    SELECT invoice_line.vendor_invoice_id, line.purchase_order_id
    FROM procurement.vendor_invoice_lines invoice_line
    JOIN procurement.purchase_order_lines line ON line.id = invoice_line.purchase_order_line_id
    WHERE invoice_line.vendor_invoice_id IN (${invoiceIds})
  `;
}

export async function lockPaymentSourceOrders(tx: ApLedgerDbClient, invoiceIds: number[]) {
  const sources = invoiceOrderSources(sql`SELECT unnest(${sql.param(invoiceIds)}::integer[])`);
  const result = await tx.execute(sql`
    WITH sources AS (${sources})
    SELECT po.id, po.status, po.physical_status AS "physicalStatus"
    FROM procurement.purchase_orders po
    WHERE po.id IN (SELECT purchase_order_id FROM sources)
    ORDER BY po.id FOR UPDATE OF po
  `);
  return z.array(orderForPayment).parse(result.rows);
}

const overlappingPayment = z.object({
  payment_id: z.number().int().positive(),
  payment_number: z.string(),
  invoice_number: z.string().nullable(),
  po_number: z.string().nullable(),
}).strict();

export type PaymentSourceScope = {
  vendorId: number;
  totalAmountCents: number;
  invoiceIds: number[];
  advancePoId?: number;
  excludePaymentId?: number;
};

/** The AP graph lock serializes record and apply. Resolve only the incoming
 * bills and active allocations for possible matches, never an entire PO history. */
export async function findOverlappingPayment(
  tx: ApLedgerDbClient,
  input: PaymentSourceScope,
  reference: string,
) {
  const sources = invoiceOrderSources(sql`SELECT id FROM targets UNION SELECT invoice_id FROM billed`);
  const result = await tx.execute(sql`
    WITH targets AS (
      SELECT unnest(${sql.param(input.invoiceIds)}::integer[]) AS id
    ), candidates AS (
      SELECT id, payment_number
      FROM procurement.ap_payments
      WHERE vendor_id = ${input.vendorId} AND status = 'completed'
        AND total_amount_cents = ${input.totalAmountCents}
        AND id IS DISTINCT FROM ${input.excludePaymentId ?? null}::integer
        AND LOWER(REGEXP_REPLACE(reference_number, '^[[:space:]]+|[[:space:]]+$', '', 'g')) = LOWER(${reference})
    ), billed AS (
      SELECT p.id AS payment_id, vi.id AS invoice_id, vi.invoice_number
      FROM candidates p
      JOIN procurement.ap_payment_allocations a ON a.ap_payment_id = p.id
      JOIN procurement.vendor_invoices vi ON vi.id = a.vendor_invoice_id AND vi.status <> 'voided'
    ), sources AS (
      ${sources}
    ), target_pos AS (
      SELECT purchase_order_id FROM sources WHERE vendor_invoice_id IN (SELECT id FROM targets)
      UNION SELECT ${input.advancePoId ?? null}::integer
    ), payment_matches AS (
      SELECT d.ap_payment_id AS payment_id, d.purchase_order_id, NULL::text AS invoice_number
      FROM candidates p JOIN procurement.po_deposits d ON d.ap_payment_id = p.id
      WHERE d.purchase_order_id IN (SELECT purchase_order_id FROM target_pos)
      UNION ALL
      SELECT b.payment_id, s.purchase_order_id, b.invoice_number
      FROM billed b LEFT JOIN sources s ON s.vendor_invoice_id = b.invoice_id
      WHERE b.invoice_id IN (SELECT id FROM targets)
         OR s.purchase_order_id IN (SELECT purchase_order_id FROM target_pos)
    )
    SELECT p.id AS payment_id, p.payment_number, o.invoice_number, po.po_number
    FROM payment_matches o JOIN candidates p ON p.id = o.payment_id
    LEFT JOIN procurement.purchase_orders po ON po.id = o.purchase_order_id
    ORDER BY p.id, o.purchase_order_id, o.invoice_number NULLS FIRST
    LIMIT 1
  `);
  return z.array(overlappingPayment).max(1).parse(result.rows)[0];
}

export async function readLinkedInvoiceIdsForPo(
  dbClient: ApLedgerDbClient,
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
    ).for("share");
  return new Set(rows.map((r) => Number(r.vendorInvoiceId)));
}
