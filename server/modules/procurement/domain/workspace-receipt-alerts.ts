import { z } from "zod";
import { workspaceVersion, type WorkspaceLineBilling, type WorkspaceSnapshot } from "@shared/procurement/workspace";

export type MatchAlert = { id: string; index: number; payload: unknown };
export interface InspectedAlerts {
  alerts: readonly MatchAlert[];
  match: {
    purchaseOrderId: number;
    sourceFingerprint: string;
    invoiceNumbersById: ReadonlyMap<number, string>;
    invoicesWithoutMappedLines: readonly number[];
    results: readonly {
      id: number; purchaseOrderLineId: number | null; vendorInvoiceId: number; matchStatus: string;
    }[];
  };
}

const id = z.number().int().safe().positive();
const receiptAlert = z.object({
  sourceVersion: z.literal(1),
  sourceFingerprint: workspaceVersion,
  invoiceId: id,
  invoiceNumber: z.string().min(1),
  matchStatuses: z.tuple([z.literal("over_billed")]),
  mismatchedLineCount: id,
  mismatchedLineIds: z.array(id).min(1),
  unmappedInvoice: z.literal(false).optional(),
  revisionNumber: z.number().int().safe().nonnegative().optional(),
  quantityCorrectionInvoiceLineId: id.optional(),
}).strict();

/** Run Match stores "over_billed" for any billed quantity above accepted,
 * including a normal pre-delivery bill. Only classify an alert as waiting
 * when the current owner inspection proves its exact source and every
 * flagged line is independently covered by a verified open commitment. */
export function waitingReceiptAlerts(
  snapshot: WorkspaceSnapshot,
  lines: ReadonlyMap<number, WorkspaceLineBilling>,
  { match, alerts }: InspectedAlerts,
) {
  if (match.purchaseOrderId !== Number(snapshot.order.id) || match.invoicesWithoutMappedLines.length) return [];
  const mismatches = new Map<number, Set<number>>();
  for (const line of match.results) {
    if (line.matchStatus === "matched") continue;
    const billing = line.purchaseOrderLineId === null ? undefined : lines.get(line.purchaseOrderLineId);
    if (line.matchStatus !== "over_billed" || billing?.receiptState !== "waiting" || billing.priceVariance
      || !billing.invoiceIds.includes(String(line.vendorInvoiceId))) return [];
    const ids = mismatches.get(line.vendorInvoiceId) ?? new Set<number>();
    ids.add(line.id);
    mismatches.set(line.vendorInvoiceId, ids);
  }
  return alerts.flatMap(alert => {
    const row = snapshot.exceptions[alert.index];
    if (row?.owner !== "purchasing" || row.sourceId !== snapshot.order.id ||
        !["PO_OPEN_MATCH_MISMATCH", "PO_ACKNOWLEDGED_MATCH_MISMATCH"].includes(row.code)) return [];
    const parsed = receiptAlert.safeParse(alert.payload);
    if (!parsed.success || parsed.data.sourceFingerprint !== match.sourceFingerprint) return [];
    const { invoiceId, invoiceNumber, mismatchedLineCount, mismatchedLineIds } = parsed.data;
    if (match.invoiceNumbersById.get(invoiceId) !== invoiceNumber) return [];
    const ids = mismatches.get(invoiceId);
    if (!ids || mismatchedLineCount !== ids.size || mismatchedLineIds.length !== ids.size ||
        new Set(mismatchedLineIds).size !== ids.size || !mismatchedLineIds.every(id => ids.has(id))) return [];
    return [{ id: alert.id, index: alert.index, sourceFingerprint: match.sourceFingerprint }];
  });
}
