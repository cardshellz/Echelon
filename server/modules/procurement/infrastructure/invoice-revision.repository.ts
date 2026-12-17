import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { vendorInvoices, vendorInvoiceLines, vendors, vendorInvoiceLineTaxes, vendorInvoicePoLinks, poLandedCosts } from "@shared/schema";
import {
  invoiceRevisionHistorySchema, type InvoiceRevisionHistory, type InvoiceRevisionPreview,
} from "@shared/procurement/invoice-revision";
import type { ShipmentRevisionCharge } from "@shared/procurement/shipment-charge-revision";
import type { PaymentCorrectionReview } from "../domain/payment-correction";
import { InvoiceRevisionError, invoiceUnitMills, type RevisionBill } from "../domain/invoice-revision";
import type { AmendmentTransaction } from "./po-quantity-amendment.repository";

export async function readRevisionBill(tx: AmendmentTransaction, invoiceId: number, lock = true): Promise<RevisionBill> {
  const invoiceQuery = tx.select().from(vendorInvoices).where(eq(vendorInvoices.id, invoiceId));
  const [invoice] = await (lock ? invoiceQuery.for("update") : invoiceQuery);
  if (!invoice) throw new InvoiceRevisionError("REVISION_BILL_MISSING", "This invoice is unavailable.", 404);
  const vendorQuery = tx.select({ name: vendors.name, active: vendors.active }).from(vendors)
    .where(eq(vendors.id, invoice.vendorId));
  const [vendor] = await (lock ? vendorQuery.for("share") : vendorQuery);
  if (!vendor) throw new InvoiceRevisionError("REVISION_VENDOR_MISSING", "Verify the billing vendor before continuing.");
  const linesQuery = tx.select().from(vendorInvoiceLines).where(eq(vendorInvoiceLines.vendorInvoiceId, invoiceId))
    .orderBy(asc(vendorInvoiceLines.lineNumber), asc(vendorInvoiceLines.id));
  const lines = await (lock ? linesQuery.for("update") : linesQuery);
  const taxQuery = tx.select({ id: vendorInvoiceLineTaxes.id }).from(vendorInvoiceLineTaxes)
    .where(inArray(vendorInvoiceLineTaxes.vendorInvoiceLineId, lines.map(line => line.id))).limit(1);
  const [tax] = await (lock ? taxQuery.for("share") : taxQuery);
  const poQuery = tx.select({ id: vendorInvoicePoLinks.id }).from(vendorInvoicePoLinks)
    .where(eq(vendorInvoicePoLinks.vendorInvoiceId, invoiceId)).limit(1);
  const [po] = await (lock ? poQuery.for("share") : poQuery);
  const directQuery = tx.select({ id: poLandedCosts.id }).from(poLandedCosts)
    .where(eq(poLandedCosts.vendorInvoiceId, invoiceId)).limit(1);
  const [direct] = await (lock ? directQuery.for("share") : directQuery);
  return { invoice, lines, vendorName: vendor.name, activeVendor: vendor.active === 1, hasTaxOrOrderSource: Boolean(tax || po || direct) };
}

/** Only the approved AP revision path may pair older forward-only claims.
 * Keep all original IDs and append new lines after the largest line number. */
export async function writeRevisedInvoiceLines(tx: AmendmentTransaction, bill: RevisionBill, charges: ShipmentRevisionCharge[],
  chargeIds: number[], actorId: string, at: Date): Promise<void> {
  if (chargeIds.length !== charges.length || new Set(chargeIds).size !== charges.length) {
    throw new InvoiceRevisionError("REVISION_CHARGE_IDS", "The shipment did not return exactly one charge per line.");
  }
  const invoiceId = bill.invoice.id;
  let lastLine = bill.lines.reduce((max, line) => Math.max(max, line.lineNumber), 0);
  for (const [index, item] of charges.entries()) {
    const values = {
      freightCostId: chargeIds[index], productName: item.costType.replaceAll("_", " "), description: item.description,
      qtyInvoiced: 1, unitCostCents: item.amountCents, unitCostMills: invoiceUnitMills(item.amountCents),
      lineTotalCents: item.amountCents, matchStatus: "matched", updatedAt: at,
    };
    if (item.invoiceLineId === null) {
      if (lastLine >= 2_147_483_647) throw new InvoiceRevisionError("REVISION_LINE_RANGE", "The invoice has no available line numbers.");
      await tx.insert(vendorInvoiceLines).values({ ...values, vendorInvoiceId: invoiceId, lineNumber: ++lastLine, createdAt: at });
    } else {
      const updated = await tx.update(vendorInvoiceLines).set(values)
        .where(and(eq(vendorInvoiceLines.vendorInvoiceId, invoiceId), eq(vendorInvoiceLines.id, item.invoiceLineId)))
        .returning({ id: vendorInvoiceLines.id });
      if (updated.length !== 1) throw new InvoiceRevisionError("REVISION_LINE_CHANGED", "Reload the original bill lines.");
    }
  }
  await tx.update(vendorInvoices).set({ approvedBy: actorId, approvedAt: at, updatedBy: actorId, updatedAt: at })
    .where(eq(vendorInvoices.id, invoiceId));
}

export async function revisionHistory(tx: AmendmentTransaction, invoiceId: number): Promise<InvoiceRevisionHistory[]> {
  const rows = await tx.execute(sql`SELECT id::text AS "revisionId",actor_id AS "actorId",approved_at AS "approvedAt",
    reason,evidence_reference AS "evidenceReference",preview,retired_payment_id AS "retiredPaymentId",
    array_remove(ARRAY[first_recorded_payment_id,second_recorded_payment_id],NULL) AS "recordedPaymentIds"
    FROM procurement.ap_invoice_revisions WHERE invoice_id=${invoiceId}
    ORDER BY procurement.ap_invoice_revisions.id DESC`);
  return rows.rows.map(row => {
    const entry = invoiceRevisionHistorySchema.parse({ ...row, approvedAt: z.coerce.date().parse(row.approvedAt).toISOString() });
    if (entry.preview.invoiceId !== invoiceId) throw new InvoiceRevisionError("REVISION_HISTORY_INVALID", "Verify the invoice correction history.");
    return entry;
  });
}

export function revisionSnapshot(bill: RevisionBill, payments: PaymentCorrectionReview,
  shipment: { costs: unknown[]; dependencies: { allocations: unknown[] }; version: string } | null) {
  const { invoice, lines } = bill;
  return {
    invoice: { id: invoice.id, vendorId: invoice.vendorId, vendorName: bill.vendorName, number: invoice.invoiceNumber,
      currency: invoice.currency, shipmentId: invoice.inboundShipmentId, status: invoice.status,
      approvedAt: invoice.approvedAt, approvedBy: invoice.approvedBy, amountCents: invoice.invoicedAmountCents,
      paidCents: invoice.paidAmountCents, creditedCents: invoice.creditedAmountCents, balanceCents: invoice.balanceCents },
    lines: lines.map(({ id, lineNumber, freightCostId, productName, description, qtyInvoiced, unitCostMills, unitCostCents, lineTotalCents }) =>
      ({ id, lineNumber, freightCostId, productName, description, qtyInvoiced, unitCostMills, unitCostCents, lineTotalCents })),
    payments: payments.before, applications: payments.applications, paymentVersion: payments.sourceVersion,
    charges: shipment?.costs ?? [], allocations: shipment?.dependencies.allocations ?? [], shipmentVersion: shipment?.version ?? null,
  };
}

export interface RevisionJournal {
  actorId: string;
  commandKey: string;
  at: Date;
  previousId: string | null;
  reason: string;
  evidenceReference: string;
  sourceVersion: string;
  preview: InvoiceRevisionPreview;
  before: ReturnType<typeof revisionSnapshot>;
  after: ReturnType<typeof revisionSnapshot>;
  retiredPaymentId: number | null;
  recordedPaymentIds: number[];
}

export async function appendRevision(tx: AmendmentTransaction, entry: RevisionJournal): Promise<string> {
  const result = await tx.execute(sql`INSERT INTO procurement.ap_invoice_revisions
    (invoice_id,previous_id,actor_id,approved_at,command_key,reason,evidence_reference,
      source_version,preview,before_state,after_state,retired_payment_id,first_recorded_payment_id,second_recorded_payment_id)
    VALUES (${entry.preview.invoiceId},${entry.previousId},${entry.actorId},${entry.at},${entry.commandKey},
      ${entry.reason},${entry.evidenceReference},${entry.sourceVersion},${JSON.stringify(entry.preview)}::jsonb,
      ${JSON.stringify(entry.before)}::jsonb,${JSON.stringify(entry.after)}::jsonb,${entry.retiredPaymentId},
      ${entry.recordedPaymentIds[0] ?? null},${entry.recordedPaymentIds[1] ?? null}) RETURNING id::text AS id`);
  // Run the signed-line guard in preview too, before its savepoint rolls back.
  await tx.execute(sql`SET CONSTRAINTS procurement.shipment_billing_owner_check, procurement.ap_signed_freight_revision IMMEDIATE`);
  return z.string().regex(/^[1-9]\d*$/).parse(result.rows[0]?.id);
}
