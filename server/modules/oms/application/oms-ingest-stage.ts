/** Finite, payload-free operation locations for the order ingestion boundary.
 * Observers receive only an operation name, never an order, line or exception. */
export const OMS_INGEST_STAGES = [
  "ingest_country", "ingest_customer_validate",
  "ingest_order_transaction", "ingest_order_insert",
  "ingest_customer_lock", "ingest_customer_backfill", "ingest_customer_audit",
  "ingest_order_lookup", "ingest_edit_guard", "ingest_ship_by", "ingest_ship_by_audit",
  "ingest_lines_transaction", "ingest_lines_lock",
  "ingest_line_authority", "ingest_line_identity", "ingest_line_write",
  "ingest_line_identity_audit", "ingest_line_authority_audit", "ingest_created_audit",
] as const;

export type OmsIngestStage = (typeof OMS_INGEST_STAGES)[number];
