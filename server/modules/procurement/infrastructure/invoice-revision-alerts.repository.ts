import { sql } from "drizzle-orm";
import type { AmendmentTransaction } from "./po-quantity-amendment.repository";

export async function enqueueInvoiceRevisionAlerts(tx: AmendmentTransaction, revisionId: string, poIds: Set<number>) {
  if (!poIds.size) return;
  await tx.execute(sql`
    INSERT INTO procurement.ap_invoice_revision_alert_refresh (revision_id, purchase_order_id)
    SELECT ${revisionId}, unnest(${sql.param([...poIds].sort((a, b) => a - b))}::integer[])
  `);
}

type AlertRefreshKey = { revision_id: string; purchase_order_id: number };
type QueryClient = Pick<AmendmentTransaction, "execute">;

export async function listDueInvoiceRevisionAlerts(client: QueryClient) {
  return (await client.execute<AlertRefreshKey>(sql`
    SELECT revision_id, purchase_order_id FROM procurement.ap_invoice_revision_alert_refresh
    WHERE available_at <= CURRENT_TIMESTAMP ORDER BY available_at, revision_id, purchase_order_id LIMIT 25
  `)).rows;
}

const whereKey = (key: AlertRefreshKey) => sql`revision_id = ${key.revision_id} AND purchase_order_id = ${key.purchase_order_id}`;
const whereDue = (key: AlertRefreshKey) => sql`${whereKey(key)} AND available_at <= CURRENT_TIMESTAMP`;

export async function lockDueInvoiceRevisionAlert(tx: AmendmentTransaction, key: AlertRefreshKey) {
  const result = await tx.execute(sql`
    SELECT 1 FROM procurement.ap_invoice_revision_alert_refresh WHERE ${whereDue(key)} FOR UPDATE SKIP LOCKED
  `);
  return result.rows.length > 0;
}

export function completeInvoiceRevisionAlert(tx: AmendmentTransaction, key: AlertRefreshKey) {
  return tx.execute(sql`DELETE FROM procurement.ap_invoice_revision_alert_refresh WHERE ${whereKey(key)}`);
}

export function deferInvoiceRevisionAlert(client: QueryClient, key: AlertRefreshKey) {
  return client.execute(sql`
    UPDATE procurement.ap_invoice_revision_alert_refresh
    SET available_at = CURRENT_TIMESTAMP + interval '1 minute' WHERE ${whereDue(key)}
  `);
}
