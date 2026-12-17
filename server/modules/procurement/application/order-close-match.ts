import { and, eq } from "drizzle-orm";
import { poExceptions as poExceptionsTable } from "@shared/schema";
import type { ApLedgerDbClient } from "./ap-ledger.service";
import { inspectPurchaseOrderInvoiceMatches } from "../infrastructure/purchase-order-invoice-match.repository";

const ACCEPTABLE_PO_MATCH_VARIANCE_STATUSES = new Set([
  "price_discrepancy",
  "qty_discrepancy",
  "over_billed",
]);

/** Legacy variance decisions are valid only against the exact match source.
 * Read the AP owner's result without refreshing invoices or applying costs. */
export async function readCloseMatch(tx: ApLedgerDbClient, id: number) {
  const match = await inspectPurchaseOrderInvoiceMatches(id, tx);
  const varianceInvoiceIds = [...new Set(
    match.results
      .filter((line) => ACCEPTABLE_PO_MATCH_VARIANCE_STATUSES.has(line.matchStatus))
      .map((line) => Number(line.vendorInvoiceId)),
  )].sort((left, right) => left - right);
  const acceptedVarianceInvoiceIds = new Set<number>();
  if (varianceInvoiceIds.length > 0) {
    const resolvedExceptions = await tx
      .select({ payload: poExceptionsTable.payload })
      .from(poExceptionsTable)
      .where(
        and(
          eq(poExceptionsTable.poId, id),
          eq(poExceptionsTable.kind, "match_mismatch"),
          eq(poExceptionsTable.status, "resolved"),
        ),
      );
    for (const exception of resolvedExceptions) {
      const payload = exception.payload as Record<string, unknown> | null;
      const resolvedInvoiceId = Number(payload?.invoiceId);
      if (
        Number.isSafeInteger(resolvedInvoiceId) &&
        varianceInvoiceIds.includes(resolvedInvoiceId) &&
        payload?.sourceVersion === 1 &&
        payload?.sourceFingerprint === match.sourceFingerprint
      ) {
        acceptedVarianceInvoiceIds.add(resolvedInvoiceId);
      }
    }
  }
  const unresolvedLines = match.results.filter((line) =>
    line.matchStatus !== "matched" &&
    !(
      ACCEPTABLE_PO_MATCH_VARIANCE_STATUSES.has(line.matchStatus) &&
      acceptedVarianceInvoiceIds.has(Number(line.vendorInvoiceId))
    ),
  );
  if (unresolvedLines.length > 0 || match.invoicesWithoutMappedLines.length > 0) {
    const blockedInvoiceIds = [...new Set([
      ...unresolvedLines.map((line) => Number(line.vendorInvoiceId)),
      ...match.invoicesWithoutMappedLines,
    ])].sort((left, right) => left - right);
    const statusCounts = unresolvedLines.reduce<Record<string, number>>((counts, line) => {
      counts[line.matchStatus] = (counts[line.matchStatus] ?? 0) + 1;
      return counts;
    }, {});
    if (match.invoicesWithoutMappedLines.length > 0) {
      statusCounts.unmapped_invoice = match.invoicesWithoutMappedLines.length;
    }
    return {
      kind: "blocked" as const,
      blockedInvoiceIds,
      invoiceLabels: blockedInvoiceIds.map(
        (invoiceId) => match.invoiceNumbersById.get(invoiceId) ?? `#${invoiceId}`,
      ),
      lineIds: unresolvedLines.map((line) => Number(line.id)),
      statusCounts,
      unresolvedLineCount: unresolvedLines.length,
      unmappedInvoiceCount: match.invoicesWithoutMappedLines.length,
    };
  }

  return {
    kind: "verified" as const,
    acceptedInvoiceIds: [...acceptedVarianceInvoiceIds].sort((left, right) => left - right),
    sourceFingerprint: match.sourceFingerprint,
  };
}

export type CloseMatch = Awaited<ReturnType<typeof readCloseMatch>>;
