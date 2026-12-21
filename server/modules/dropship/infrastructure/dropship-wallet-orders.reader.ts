import type { PoolClient } from "pg";
import {
  directWalletOrderId,
  returnOrderSource,
  walletOrderLinkSchema,
  type WalletOrderLink,
} from "../../../../shared/dropship/wallet-order-link";
import type { DropshipWalletLedgerRecord } from "../application/dropship-wallet-service";
import { DropshipError } from "../domain/errors";

interface Lookup {
  entry: number;
  kind: "intake" | "rma" | "settlement";
  id: string;
}

/** One bounded lookup for the current activity page. Never join by amount,
 * marketplace number, or shipment. Preserve every original ledger row even
 * when the older return data has no unambiguous link. */
export async function linkVendorLedgerOrders(
  client: Pick<PoolClient, "query">,
  vendorId: number,
  entries: readonly DropshipWalletLedgerRecord[],
): Promise<DropshipWalletLedgerRecord[]> {
  const lookups: Lookup[] = [];
  for (const entry of entries) {
    if (entry.vendorId !== vendorId) {
      throw new DropshipError("DROPSHIP_WALLET_VENDOR_MISMATCH", "Wallet activity belongs to a different vendor.",
        { vendorId, ledgerEntryId: entry.ledgerEntryId });
    }
    const intakeId = directWalletOrderId(entry);
    if (intakeId !== null) {
      lookups.push({ entry: entry.ledgerEntryId, kind: "intake", id: String(intakeId) });
    } else {
      const source = returnOrderSource(entry);
      if (source) lookups.push({ entry: entry.ledgerEntryId, ...source });
    }
  }
  const links = new Map<number, WalletOrderLink | null>();
  if (lookups.length) {
    const { rows } = await client.query<{ entry: number; intake_id: number; order_number: string | null }>(
      `WITH refs AS (
         SELECT * FROM jsonb_to_recordset($2::jsonb) AS x(entry int, kind text, id bigint)
       ), targets AS (
         SELECT entry, id AS intake_id, NULL::bigint AS oms_order_id FROM refs WHERE kind = 'intake'
         UNION ALL
         SELECT x.entry, r.intake_id, r.oms_order_id
         FROM refs x JOIN dropship.dropship_rmas r ON r.id = x.id AND r.vendor_id = $1
         WHERE x.kind = 'rma'
         UNION ALL
         SELECT x.entry, NULL, c.oms_order_id
         FROM refs x JOIN returns.return_case_vendor_settlements s ON s.id = x.id AND s.vendor_id = $1
         JOIN returns.return_cases c ON c.id = s.return_case_id
           AND c.vendor_id = $1 AND c.business_context = 'dropship'
         WHERE x.kind = 'settlement'
       )
       SELECT t.entry, i.id AS intake_id, i.external_order_number AS order_number
       FROM targets t JOIN dropship.dropship_order_intake i ON i.id = t.intake_id
       WHERE i.vendor_id = $1 AND (t.oms_order_id IS NULL OR i.oms_order_id = t.oms_order_id)
       UNION ALL
       SELECT t.entry, i.id, i.external_order_number
       FROM targets t JOIN dropship.dropship_order_intake i ON i.oms_order_id = t.oms_order_id
       WHERE t.intake_id IS NULL AND i.vendor_id = $1`,
      [vendorId, JSON.stringify(lookups)],
    );
    for (const row of rows) {
      // More than one intake for the same OMS order is not proof of identity.
      links.set(row.entry, links.has(row.entry) ? null : walletOrderLinkSchema.parse({
        intakeId: row.intake_id,
        orderNumber: row.order_number?.trim() || null,
      }));
    }
  }
  return entries.map(entry => ({ ...entry, orderLink: links.get(entry.ledgerEntryId) ?? null }));
}
