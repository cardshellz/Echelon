import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { vi } from "vitest";

/** Supply a purchase without active receipts, holds or assignments. Delegate
 * all other reads and any unexpected writes to the existing strict fixture. */
export function withShortCloseReads<T>(execute: (sql: SQL) => Promise<T>) {
  return vi.fn(async (query: SQL) => {
    const text = new PgDialect().sqlToQuery(query).sql.replace(/\s+/g, " ").trim();
    if (text === "SAVEPOINT receiving_custody_transaction_check" || text === "RELEASE SAVEPOINT receiving_custody_transaction_check") return { rows: [] };
    if (text === "SELECT singleton FROM procurement.receiving_custody_fence WHERE singleton=true FOR SHARE") return { rows: [{ singleton: true }] };
    if (text.startsWith('SELECT ro.id AS "activeReceiptId"') || text.startsWith('SELECT q.id AS "unresolvedObservationId"')
      || text.startsWith('SELECT sl.id, s.status, sl.inbound_shipment_id AS "inboundShipmentId"')) return { rows: [] };
    if (text.startsWith("SELECT e.id FROM procurement.po_email_outbox e WHERE e.purchase_order_id=")
      || (text.startsWith("WITH lines AS ( SELECT id FROM procurement.purchase_order_lines")
        && text.includes("FROM payments a LEFT JOIN procurement.ap_payments"))) return { rows: [] };
    return execute(query);
  });
}
