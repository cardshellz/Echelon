-- G05. Additional leads only. No remote state or financial outcome follows from these counts.
BEGIN READ ONLY;
SET LOCAL statement_timeout = '3s';
SET LOCAL lock_timeout = '500ms';
SET LOCAL search_path = pg_catalog;

WITH stops AS (
  -- Never cast unchecked audit text to an integer or interpolate it into a pattern.
  SELECT e.id AS stop_id, e.vendor_id, e.entity_id, i.oms_order_id
  FROM dropship.dropship_audit_events e
  LEFT JOIN dropship.dropship_order_intake i ON i.vendor_id = e.vendor_id AND i.id::text = e.entity_id
  WHERE e.event_type = 'order_accepted_stopped_by_qa_test_reset' AND e.entity_type = 'dropship_order_intake'
), stages AS (
  SELECT s.stop_id, a.intake_id, a.oms_order_id, a.warehouse_id, a.wms_order_id,
         left(encode(sha256(convert_to(a.submitted_idempotency_key, 'UTF8')), 'hex'), 32) AS debit_digest
  FROM stops s JOIN dropship.dropship_order_acceptance_stages a
    ON a.vendor_id = s.vendor_id AND a.intake_id::text = s.entity_id
), oms_links AS (
  SELECT stop_id, oms_order_id FROM stops WHERE oms_order_id IS NOT NULL
  UNION
  SELECT stop_id, oms_order_id FROM stages
  UNION
  SELECT s.stop_id, x.oms_order_id FROM stops s JOIN dropship.dropship_order_economics_snapshots x
    ON x.vendor_id = s.vendor_id AND x.intake_id::text = s.entity_id
  WHERE x.oms_order_id IS NOT NULL
), attempts AS (
  -- Compensation can clear the stage's current WMS pointer. Keep earlier attempts too.
  SELECT a.stop_id, t.wms_order_id, t.oms_order_id
  FROM stages a JOIN dropship.dropship_order_acceptance_claim_attempts t
    ON t.intake_id = a.intake_id AND t.oms_order_id = a.oms_order_id AND t.warehouse_id = a.warehouse_id
), wms_links AS (
  SELECT stop_id, wms_order_id, oms_order_id FROM attempts
  UNION
  SELECT stop_id, wms_order_id, oms_order_id FROM stages WHERE wms_order_id IS NOT NULL
  UNION
  SELECT o.stop_id, w.id, o.oms_order_id FROM oms_links o JOIN wms.orders w
    ON w.source = 'oms' AND w.oms_fulfillment_order_id = o.oms_order_id::text
), shipments AS (
  SELECT w.stop_id, p.status, p.shipped_at, p.delivered_at, p.voided_at
  FROM wms_links w JOIN wms.outbound_shipments p ON p.order_id = w.wms_order_id
), debit_candidates AS (
  -- Strict writer key grammar. A different vendor is an exception, never attributed as a payment.
  SELECT s.stop_id, l.vendor_id IS DISTINCT FROM s.vendor_id AS wrong_owner,
         a.debit_digest IS NOT NULL AND a.debit_digest <> split_part(l.idempotency_key, ':', 3) AS wrong_digest,
         l.reference_id IS DISTINCT FROM s.entity_id OR l.reference_type IS DISTINCT FROM k.reference_type
           OR l.type IS DISTINCT FROM k.entry_type AS wrong_reference,
         l.status <> 'settled' OR l.amount_cents >= 0 OR l.wallet_account_id IS NULL AS invalid_debit
  FROM stops s JOIN dropship.dropship_wallet_ledger l ON split_part(l.idempotency_key, ':', 2) = s.entity_id
    AND l.idempotency_key ~ '^order:[1-9][0-9]*:[0-9a-f]{32}(:rewards|:advance-fee)?$'
  JOIN (VALUES ('', 'order_intake', 'order_debit'),
               ('rewards', 'order_intake_rewards', 'rewards_spent'),
               ('advance-fee', 'order_intake_advance_fee', 'advance_fee'))
    AS k(suffix, reference_type, entry_type) ON k.suffix = split_part(l.idempotency_key, ':', 4)
  LEFT JOIN stages a ON a.stop_id = s.stop_id
), targets AS (
  SELECT v.id AS vendor_id, min(c.created_at) AS first_reset, max(c.created_at) AS last_reset
  FROM dropship.dropship_admin_config_commands c JOIN dropship.dropship_vendors v
    ON c.entity_type = 'dropship_vendor' AND c.entity_id = v.id::text
  WHERE c.command_type = 'vendor_lifecycle_reset_test'
  GROUP BY v.id
), listings AS (
  SELECT l.id, l.vendor_id, l.store_connection_id, t.first_reset, t.last_reset, c.last_order_sync_at,
         c.id IS NULL AS missing_store
  FROM targets t JOIN dropship.dropship_vendor_listings l USING (vendor_id)
  LEFT JOIN dropship.dropship_store_connections c ON c.vendor_id = l.vendor_id AND c.id = l.store_connection_id
  WHERE l.status = 'ended' AND l.marketplace_ended_at IS NULL
    AND (NULLIF(btrim(l.external_listing_id),'') IS NOT NULL OR NULLIF(btrim(l.external_offer_id),'') IS NOT NULL)
), sales AS (
  SELECT x.ordered_at, x.first_seen_at, l.first_reset, l.last_reset
  FROM listings l JOIN dropship.dropship_listing_marketplace_sales x
    ON x.store_connection_id = l.store_connection_id AND x.listing_id = l.id
  WHERE NOT l.missing_store
)
SELECT
  (SELECT count(*) FROM stops) AS stop_events,
  (SELECT count(*) FROM stops s WHERE s.oms_order_id IS NULL AND EXISTS (
    SELECT 1 FROM oms_links o WHERE o.stop_id = s.stop_id)) AS stops_with_alternate_oms,
  (SELECT count(*) FROM (SELECT stop_id FROM oms_links GROUP BY stop_id HAVING count(*) > 1) c) AS stops_with_conflicting_oms,
  (SELECT count(DISTINCT o.stop_id) FROM oms_links o JOIN oms.oms_orders x ON x.id = o.oms_order_id) AS stops_with_retained_oms,
  (SELECT count(*) FROM attempts) AS linked_claim_attempts,
  (SELECT count(DISTINCT stop_id) FROM wms_links) AS stops_with_wms_link,
  (SELECT count(DISTINCT l.stop_id) FROM wms_links l LEFT JOIN wms.orders w ON w.id = l.wms_order_id
    WHERE w.source IS DISTINCT FROM 'oms' OR w.oms_fulfillment_order_id IS DISTINCT FROM l.oms_order_id::text) AS stops_with_unverified_wms,
  (SELECT count(DISTINCT stop_id) FROM shipments) AS stops_with_shipment_rows,
  (SELECT count(DISTINCT stop_id) FROM shipments WHERE status::text = 'voided' OR voided_at IS NOT NULL) AS stops_with_void_evidence,
  (SELECT count(DISTINCT stop_id) FROM shipments WHERE status::text = 'shipped'
    OR shipped_at IS NOT NULL OR delivered_at IS NOT NULL) AS stops_with_dispatch_evidence,
  (SELECT count(DISTINCT stop_id) FROM debit_candidates WHERE NOT wrong_owner) AS stops_with_owned_debit_key,
  (SELECT count(DISTINCT stop_id) FROM debit_candidates WHERE wrong_owner) AS stops_with_other_owner_key,
  (SELECT count(DISTINCT stop_id) FROM debit_candidates WHERE NOT wrong_owner AND wrong_digest) AS stops_with_stage_digest_mismatch,
  (SELECT count(DISTINCT stop_id) FROM debit_candidates WHERE NOT wrong_owner AND wrong_reference) AS stops_with_debit_reference_mismatch,
  (SELECT count(DISTINCT stop_id) FROM debit_candidates WHERE NOT wrong_owner AND invalid_debit) AS stops_with_invalid_debit_state,
  (SELECT count(*) FROM listings) AS identified_ends_without_timestamp,
  (SELECT count(*) FROM listings WHERE missing_store) AS ends_without_owned_store,
  (SELECT count(*) FROM listings WHERE last_order_sync_at IS NULL OR last_order_sync_at <= last_reset) AS ends_without_later_cursor,
  (SELECT count(*) FROM listings l WHERE EXISTS (
    SELECT 1 FROM dropship.dropship_listing_end_requests r
    WHERE r.vendor_id = l.vendor_id AND r.store_connection_id = l.store_connection_id AND r.listing_id = l.id
      AND r.withdraw_requested_at IS NOT NULL AND r.withdraw_returned_at IS NULL)) AS ends_with_unanswered_withdrawal,
  (SELECT count(*) FROM sales WHERE ordered_at > first_reset) AS sale_lines_after_first_reset,
  (SELECT count(*) FROM sales WHERE ordered_at > last_reset) AS sale_lines_after_last_reset,
  (SELECT count(*) FROM sales WHERE ordered_at <= last_reset AND first_seen_at > last_reset) AS sale_lines_crossing_last_reset;
ROLLBACK;
