import { attributedPoFinancialEvidence, headerSettlementTargets } from "../domain/po-reviewed-financial-evidence";
import { readInvoiceSettlements } from "./ap-invoice-settlement.repository";
import { readPoFinancialEvidenceSourcesWithClient, type PoFinancialEvidenceReadClient } from "./po-financial-evidence.repository";

/** Display and alert projection only. Invoice and payment commands continue
 * to read original documents and verify their own locked settlement authority. */
export async function readReviewedPoFinancialEvidenceSourcesWithClient(
  tx: PoFinancialEvidenceReadClient, orderIds: readonly number[],
) {
  const sources = await readPoFinancialEvidenceSourcesWithClient(tx, orderIds);
  const targets = headerSettlementTargets(sources.values());
  if (!targets.length) return sources;
  const matches = await readInvoiceSettlements(tx, targets);
  return new Map([...sources].map(([id, source]) => [id, attributedPoFinancialEvidence(source, matches)]));
}
