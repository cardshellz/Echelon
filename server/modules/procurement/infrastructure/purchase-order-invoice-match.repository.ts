import { asc, eq, inArray } from "drizzle-orm";
import { purchaseOrderLines, vendorInvoicePoLinks, vendorInvoiceLines, vendorInvoices } from "@shared/schema";
import { poFinancialEvidenceIdSchema } from "@shared/procurement/po-financial-evidence";
import type { ApLedgerDbClient } from "../application/ap-ledger.service";
import {
  computePurchaseOrderInvoiceMatchSourceFingerprint,
  evaluatePurchaseOrderInvoiceMatches,
} from "../application/purchase-order-invoice-match";

type MatchReader = Pick<ApLedgerDbClient, "select">;
type PersistedInvoiceMatchResult = ReturnType<typeof evaluatePurchaseOrderInvoiceMatches>[number];

export type PurchaseOrderInvoiceMatchTransactionResult = {
  purchaseOrderId: number;
  purchaseOrderLineIds: number[];
  activeInvoiceIds: number[];
  invoiceNumbersById: Map<number, string>;
  sourceFingerprint: string;
  results: PersistedInvoiceMatchResult[];
  invoicesWithoutMappedLines: number[];
};

/** Read-only close inspection and the AP writer use identical matching inputs.
 * Only the writer requests row locks. This module has no application pool. */
export function inspectPurchaseOrderInvoiceMatches(purchaseOrderId: number, client: MatchReader) {
  return loadPurchaseOrderInvoiceMatches(purchaseOrderId, client, false);
}

export async function loadPurchaseOrderInvoiceMatches(
  purchaseOrderId: number, client: MatchReader, lock: boolean,
): Promise<PurchaseOrderInvoiceMatchTransactionResult> {
  const normalizedPoId = poFinancialEvidenceIdSchema.parse(purchaseOrderId);
  const lineQuery = client
    .select()
    .from(purchaseOrderLines)
    .where(eq(purchaseOrderLines.purchaseOrderId, normalizedPoId))
    .orderBy(asc(purchaseOrderLines.id));
  const poLines = await (lock ? lineQuery.for("update") : lineQuery);
  const links = await client
    .select({ vendorInvoiceId: vendorInvoicePoLinks.vendorInvoiceId })
    .from(vendorInvoicePoLinks)
    .where(eq(vendorInvoicePoLinks.purchaseOrderId, normalizedPoId))
    .orderBy(asc(vendorInvoicePoLinks.vendorInvoiceId));
  const linkedInvoiceIds = [...new Set(links.map(link => link.vendorInvoiceId))].sort((a, b) => a - b);

  if (linkedInvoiceIds.length === 0) {
    return {
      purchaseOrderId: normalizedPoId,
      purchaseOrderLineIds: poLines.map((line) => Number(line.id)),
      activeInvoiceIds: [],
      invoiceNumbersById: new Map(),
      sourceFingerprint: computePurchaseOrderInvoiceMatchSourceFingerprint({
        purchaseOrderId: normalizedPoId,
        purchaseOrderLines: poLines,
        activeInvoices: [],
        invoiceLines: [],
      }),
      results: [],
      invoicesWithoutMappedLines: [],
    };
  }

  const invoiceRows = await client
    .select({
      id: vendorInvoices.id,
      invoiceNumber: vendorInvoices.invoiceNumber,
      status: vendorInvoices.status,
    })
    .from(vendorInvoices)
    .where(inArray(vendorInvoices.id, linkedInvoiceIds));
  const activeInvoices = invoiceRows
    .filter((invoice) => invoice.status !== "voided")
    .sort((left, right) => left.id - right.id);
  const activeInvoiceIds = activeInvoices.map((invoice) => invoice.id);
  const invoiceNumbersById = new Map(
    activeInvoices.map((invoice) => [invoice.id, invoice.invoiceNumber]),
  );
  if (activeInvoiceIds.length === 0) {
    return {
      purchaseOrderId: normalizedPoId,
      purchaseOrderLineIds: poLines.map((line) => Number(line.id)),
      activeInvoiceIds,
      invoiceNumbersById,
      sourceFingerprint: computePurchaseOrderInvoiceMatchSourceFingerprint({
        purchaseOrderId: normalizedPoId,
        purchaseOrderLines: poLines,
        activeInvoices,
        invoiceLines: [],
      }),
      results: [],
      invoicesWithoutMappedLines: [],
    };
  }

  const invoiceQuery = client
    .select()
    .from(vendorInvoiceLines)
    .where(inArray(vendorInvoiceLines.vendorInvoiceId, activeInvoiceIds))
    .orderBy(asc(vendorInvoiceLines.vendorInvoiceId), asc(vendorInvoiceLines.id));
  const allLinkedInvoiceLines = await (lock ? invoiceQuery.for("update") : invoiceQuery);
  const poLineIds = new Set(poLines.map((line) => Number(line.id)));
  const scopedInvoiceLines = allLinkedInvoiceLines.filter((line) =>
    line.purchaseOrderLineId == null || poLineIds.has(Number(line.purchaseOrderLineId)),
  );
  const mappedInvoiceIds = new Set(scopedInvoiceLines.map((line) => Number(line.vendorInvoiceId)));
  const invoicesWithoutMappedLines = activeInvoiceIds.filter((id) => !mappedInvoiceIds.has(id));
  const results = evaluatePurchaseOrderInvoiceMatches({
    purchaseOrderLines: poLines,
    invoiceLines: scopedInvoiceLines,
  });
  const sourceFingerprint = computePurchaseOrderInvoiceMatchSourceFingerprint({
    purchaseOrderId: normalizedPoId,
    purchaseOrderLines: poLines,
    activeInvoices,
    invoiceLines: scopedInvoiceLines,
  });

  return {
    purchaseOrderId: normalizedPoId,
    purchaseOrderLineIds: poLines.map((line) => Number(line.id)),
    activeInvoiceIds,
    invoiceNumbersById,
    sourceFingerprint,
    results,
    invoicesWithoutMappedLines,
  };
}
