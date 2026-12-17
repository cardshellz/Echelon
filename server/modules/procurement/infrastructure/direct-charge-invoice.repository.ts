import { sql } from "drizzle-orm";
import { z } from "zod";
import { poStatusEnum } from "@shared/schema";
import {
  directChargeInvoiceIdSchema as id, directChargeInvoiceOptionsSchema, type DirectChargeInvoiceSearch,
} from "@shared/procurement/direct-charge-invoice";
import { costFingerprint } from "../../inventory/cost-evidence-values.api";
import { insertAuditEventSql } from "../../../infrastructure/transactional-audit";
import { canonicalJson } from "@shared/utils/canonical-json";
import type { ApLedgerDbClient } from "../application/ap-ledger.service";
import { DirectChargeInvoiceError, isStandaloneSettlement, type ChargeBill } from "../domain/direct-charge-invoice";
import { readCompletionInvoices, readCompletionPayments } from "./ap-completion-settlement.repository";
import {
  linkedFreightShipments, readPoLandedCostRecords, readPoProductLinesForLandedCosts,
} from "./po-landed-cost.repository";

const header = z.object({
  id, status: z.enum(poStatusEnum), currency: z.string(), poNumber: z.string().min(1), version: z.string().min(1),
});
const candidate = z.object({
  id, invoiceNumber: z.string().min(1), vendorName: z.string().min(1), version: z.string().min(1),
});
const OPTION_LIMIT = 50;

export async function readDirectChargeOrder(tx: ApLedgerDbClient, orderId: number, lock: boolean) {
  const result = await tx.execute(sql`
    SELECT po.id, po.status, po.currency, po.po_number AS "poNumber", to_jsonb(po)::text AS version
    FROM procurement.purchase_orders po WHERE po.id=${orderId} ${lock ? sql`FOR UPDATE` : sql``}`);
  const order = header.optional().parse(result.rows[0]);
  if (!order || order.currency !== "USD" || ["draft", "pending_approval", "cancelled"].includes(order.status)) {
    throw new DirectChargeInvoiceError("DIRECT_CHARGE_ORDER_UNAVAILABLE", "Choose an approved USD purchase order.");
  }
  const charges = await readPoLandedCostRecords(tx, orderId);
  if (!lock) return { order, charges };
  const products = await readPoProductLinesForLandedCosts(tx, orderId);
  const shipments = await linkedFreightShipments(tx, orderId);
  if (!products.length) throw new DirectChargeInvoiceError("DIRECT_CHARGE_ORDER_EMPTY", "Review this order's product lines.");
  return { order: { ...order, version: costFingerprint({ order, products, shipments }) }, charges };
}

/** Candidate predicates bound the search. Re-check current AP ownership,
 * balances, advance claims and all competing allocations in the same snapshot. */
export async function readDirectChargeBills(tx: ApLedgerDbClient, search: DirectChargeInvoiceSearch, invoiceId?: number) {
  const result = await tx.execute(sql`
    SELECT i.id, i.invoice_number AS "invoiceNumber", v.name AS "vendorName",
      jsonb_build_object('header', to_jsonb(i), 'lines', (
        SELECT jsonb_agg(to_jsonb(l) ORDER BY l.id) FROM procurement.vendor_invoice_lines l
        WHERE l.vendor_invoice_id=i.id
      ))::text AS version
    FROM procurement.vendor_invoices i JOIN procurement.vendors v ON v.id=i.vendor_id
    WHERE i.status IN ('approved','partially_paid','paid') AND i.currency='USD'
      AND i.approved_at IS NOT NULL AND NULLIF(btrim(i.approved_by),'') IS NOT NULL
      AND i.invoiced_amount_cents BETWEEN 1 AND ${Number.MAX_SAFE_INTEGER}
      AND i.paid_amount_cents BETWEEN 0 AND i.invoiced_amount_cents
      AND i.credited_amount_cents BETWEEN 0 AND i.invoiced_amount_cents
      AND i.balance_cents BETWEEN 0 AND i.invoiced_amount_cents
      AND i.inbound_shipment_id IS NULL AND i.replaces_invoice_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM procurement.vendor_invoices r WHERE r.replaces_invoice_id=i.id)
      AND NOT EXISTS (SELECT 1 FROM procurement.vendor_invoice_po_links p WHERE p.vendor_invoice_id=i.id)
      AND NOT EXISTS (SELECT 1 FROM procurement.inbound_freight_costs f WHERE f.vendor_invoice_id=i.id)
      AND NOT EXISTS (SELECT 1 FROM procurement.po_landed_costs c WHERE c.vendor_invoice_id=i.id)
      AND NOT EXISTS (SELECT 1 FROM procurement.vendor_invoice_lines l WHERE l.vendor_invoice_id=i.id AND (
        l.purchase_order_line_id IS NOT NULL OR l.freight_cost_id IS NOT NULL OR l.product_variant_id IS NOT NULL
        OR NULLIF(btrim(l.sku),'') IS NOT NULL OR l.qty_invoiced <= 0 OR l.line_total_cents <= 0
        OR l.line_total_cents > i.invoiced_amount_cents))
      ${invoiceId ? sql`AND i.id=${invoiceId}` : sql``}
      ${search.vendorId ? sql`AND i.vendor_id=${search.vendorId}` : sql``}
      ${search.search ? sql`AND (strpos(lower(i.invoice_number), lower(${search.search})) > 0
        OR strpos(lower(v.name), lower(${search.search})) > 0)` : sql``}
    ORDER BY i.id DESC LIMIT ${OPTION_LIMIT + 1} ${invoiceId ? sql`FOR UPDATE OF i` : sql``}`);
  const rows = candidate.array().parse(result.rows);
  const ids = rows.map(row => row.id);
  if (!ids.length) return { bills: [], hasMore: false };
  const invoices = new Map((await readCompletionInvoices(tx, ids, [])).map(invoice => [invoice.id, invoice]));
  const payments = await readCompletionPayments(tx, [], ids);
  const bills: ChargeBill[] = [];
  for (const row of rows) {
    const document = invoices.get(row.id);
    const applied = payments.filter(payment => payment.applications.some(entry => entry.invoiceId === row.id));
    if (!document || !isStandaloneSettlement(document, applied)) continue;
    const option = directChargeInvoiceOptionsSchema.shape.invoices.element.safeParse({
      invoiceId: row.id, invoiceNumber: row.invoiceNumber, vendorId: document.vendorId, vendorName: row.vendorName,
      amountCents: document.invoicedAmountCents, status: document.status,
    });
    if (option.success) bills.push({ option: option.data, document, payments: applied, version: costFingerprint(row.version) });
  }
  return { bills: bills.slice(0, OPTION_LIMIT), hasMore: rows.length > OPTION_LIMIT };
}

export async function auditDirectInvoiceLink(tx: ApLedgerDbClient, input: {
  orderId: number; invoiceId: number; actor: string; at: Date; reason: string;
  commandKey: string; previewVersion: string; before: readonly unknown[]; after: readonly unknown[];
}) {
  await insertAuditEventSql(tx, {
    timestamp: input.at, actor: input.actor, action: "procurement.direct_charge_invoice.linked",
    target: `purchase_order:${input.orderId}`,
    changesJson: canonicalJson({ before: input.before, after: input.after }),
    contextJson: canonicalJson({ invoiceId: input.invoiceId, reason: input.reason,
      commandKey: input.commandKey, previewVersion: input.previewVersion }),
  });
}
