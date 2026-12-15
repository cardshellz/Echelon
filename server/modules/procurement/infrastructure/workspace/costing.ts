import { sql } from "drizzle-orm";
import { z } from "zod";
import { receiptCostAttemptStateSchema, receiptCostRequestResultSchema } from "@shared/procurement/receipt-cost-queue";
import type { WorkspaceSnapshot } from "@shared/procurement/workspace";
import type { ReceiptCostScope } from "./receiving-balances";
import { databaseId, issue, readEvidence, type OrderScope, type WorkspaceReader } from "./read";

const ledgerId = z.string().regex(/^[1-9]\d{0,18}$/);
const request = z.object({
  id: ledgerId, receiptId: databaseId, purchaseOrderLineId: databaseId, attemptId: ledgerId.nullable(),
  state: receiptCostAttemptStateSchema.nullable(), summary: z.unknown(),
});

function requestKey(row: ReceiptCostScope): string {
  return `${row.receiptId}:${row.purchaseOrderLineId}`;
}

/** The intent is per (receipt, purchase line), not per counted pack. Latest
 * immutable attempts are queue history, never proof of current valuation. */
export async function readCosting(reader: WorkspaceReader, scope: OrderScope, expected: readonly ReceiptCostScope[] | null) {
  const evidence = await readEvidence(reader, sql`
    SELECT r.id::text AS id, r.receiving_order_id AS "receiptId", r.purchase_order_line_id AS "purchaseOrderLineId",
      a.id::text AS "attemptId", a.state, a.result->'summary' AS summary
    FROM procurement.receipt_cost_requests r
    LEFT JOIN LATERAL (
      SELECT id, state, result FROM procurement.receipt_cost_attempts
      WHERE request_id = r.id ORDER BY id DESC LIMIT 1
    ) a ON true
    WHERE r.purchase_order_line_id = ANY(${sql.param(scope.lineIds)}::int[])
    ORDER BY r.id`, request);
  const missing = new Set(expected?.map(requestKey));
  let incomplete = !expected;
  let pending = 0;
  let failed = false;
  for (const row of evidence) {
    if (!missing.delete(requestKey(row))) incomplete = true;
    if (!row.attemptId) {
      pending++;
      continue;
    }
    const summary = receiptCostRequestResultSchema.safeParse(row.summary);
    if (!summary.success || String(summary.data.requestId) !== row.id || summary.data.state !== row.state
        || !summary.data.attemptRecorded || summary.data.purchaseOrderLineId !== row.purchaseOrderLineId) incomplete = true;
    if (row.state !== "applied") {
      pending++;
      failed = true;
    }
  }
  incomplete ||= missing.size !== 0;
  const costing: WorkspaceSnapshot["costing"] = {
    status: incomplete || failed ? "review_required" : pending ? "pending" : evidence.length ? "attempted" : "no_requests",
    pendingCount: incomplete ? null : pending,
  };
  const exceptions = costing.status === "review_required"
    ? [issue("costing", "RECEIPT_COST_REVIEW", "Review missing or unsuccessful receipt cost requests.", scope.orderId)] : [];
  return { costing, exceptions, evidence };
}
