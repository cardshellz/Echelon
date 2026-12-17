-- Independent aggregate diagnostics for historical payload variants and incomplete links.
BEGIN READ ONLY;
SET LOCAL statement_timeout = '3s';
SET LOCAL lock_timeout = '500ms';
SET LOCAL search_path = pg_catalog;

WITH targets AS (
  SELECT DISTINCT v.id AS vendor_id
  FROM dropship.dropship_admin_config_commands c
  JOIN dropship.dropship_vendors v ON c.entity_type = 'dropship_vendor' AND c.entity_id = v.id::text
  WHERE c.command_type = 'vendor_lifecycle_reset_test'
), summaries AS (
  SELECT payload ?& ARRAY['cancelledUnchargedOrders','stoppedAcceptedOrders','closedTestRmas',
                           'refundedOrderCashCents','refundedOrderRewardsCents'] AS has_order_keys,
         payload ?| ARRAY['wipedTestWalletCashCents','wipedTestWalletRewardsCents'] AS any_wipe_key,
         payload ?& ARRAY['wipedTestWalletCashCents','wipedTestWalletRewardsCents'] AS both_wipe_keys
  FROM dropship.dropship_audit_events WHERE event_type = 'vendor_test_account_reset'
), stops AS (
  SELECT a.vendor_id, a.entity_id, a.payload, i.id AS intake_id, i.oms_order_id, o.id AS matched_oms,
         i.cancellation_status, i.status, i.store_connection_id, i.external_order_id
  FROM dropship.dropship_audit_events a
  LEFT JOIN dropship.dropship_order_intake i ON i.vendor_id = a.vendor_id AND i.id::text = a.entity_id
  LEFT JOIN oms.oms_orders o ON o.id = i.oms_order_id
  WHERE a.event_type = 'order_accepted_stopped_by_qa_test_reset' AND a.entity_type = 'dropship_order_intake'
), evidence AS (
  SELECT s.*,
    EXISTS (SELECT 1 FROM dropship.dropship_order_acceptance_stages x
            WHERE x.vendor_id = s.vendor_id AND x.intake_id::text = s.entity_id) AS has_stage,
    EXISTS (SELECT 1 FROM dropship.dropship_order_economics_snapshots x
            WHERE x.vendor_id = s.vendor_id AND x.intake_id::text = s.entity_id) AS has_economics,
    EXISTS (SELECT 1 FROM dropship.dropship_listing_marketplace_sales x
            WHERE x.store_connection_id = s.store_connection_id AND x.external_order_id = s.external_order_id) AS has_sale,
    EXISTS (SELECT 1 FROM dropship.dropship_wallet_ledger l
            WHERE l.vendor_id = s.vendor_id AND l.reference_id = s.entity_id
              AND l.reference_type IN ('order_intake','order_intake_rewards','order_intake_advance_fee')) AS has_debit_ref,
    EXISTS (SELECT 1 FROM dropship.dropship_wallet_ledger l
            WHERE l.vendor_id = s.vendor_id AND l.reference_id = s.entity_id
              AND l.reference_type IN ('order_marketplace_cancel_refund','order_marketplace_cancel_rewards')) AS has_credit_ref,
    EXISTS (SELECT 1 FROM dropship.dropship_wallet_ledger l
            WHERE l.vendor_id = s.vendor_id AND l.idempotency_key IN
              ('order-cancel-credit:' || s.entity_id, 'order-cancel-credit:' || s.entity_id || ':rewards')) AS has_credit_key
  FROM stops s
), listings AS (
  SELECT l.id, l.status, l.store_connection_id, c.provider_environment,
         nullif(btrim(l.external_offer_id),'') AS offer,
         nullif(btrim(l.external_listing_id),'') AS listing
  FROM targets t JOIN dropship.dropship_vendor_listings l USING (vendor_id)
  LEFT JOIN dropship.dropship_store_connections c ON c.vendor_id = l.vendor_id AND c.id = l.store_connection_id
), identified AS (
  SELECT * FROM listings WHERE offer IS NOT NULL OR listing IS NOT NULL
)
SELECT
  (SELECT count(*) FROM summaries WHERE has_order_keys AND NOT any_wipe_key) AS order_keys_without_wipe_keys,
  (SELECT count(*) FROM summaries WHERE has_order_keys AND both_wipe_keys) AS full_key_sets,
  (SELECT count(*) FROM evidence WHERE intake_id IS NULL) AS missing_owned_intake,
  (SELECT count(*) FROM evidence WHERE status = 'accepted' AND cancellation_status = 'marketplace_cancel_stopped') AS accepted_stopped,
  (SELECT count(*) FROM evidence WHERE intake_id IS NOT NULL AND oms_order_id IS NULL) AS null_oms_link,
  (SELECT count(*) FROM evidence WHERE oms_order_id IS NOT NULL AND matched_oms IS NULL) AS dangling_oms_link,
  (SELECT count(*) FROM evidence WHERE payload->'omsOrderId' = 'null'::jsonb) AS explicit_null_oms_in_audit,
  (SELECT count(*) FROM evidence WHERE payload @> '{"refund":{"cashCents":0,"rewardsCents":0,"replayed":false}}') AS zero_nonreplayed_refunds,
  (SELECT count(*) FROM evidence WHERE has_stage) AS stops_with_stage,
  (SELECT count(*) FROM evidence WHERE has_economics) AS stops_with_economics,
  (SELECT count(*) FROM evidence WHERE has_sale) AS stops_with_sale,
  (SELECT count(*) FROM evidence WHERE has_debit_ref) AS stops_with_debit_reference,
  (SELECT count(*) FROM evidence WHERE has_credit_ref) AS stops_with_credit_reference,
  (SELECT count(*) FROM evidence WHERE has_credit_key) AS stops_with_credit_key,
  (SELECT count(*) FROM identified WHERE provider_environment = 'sandbox') AS sandbox_listings,
  (SELECT count(*) FROM identified WHERE provider_environment = 'production') AS production_listings,
  (SELECT count(*) FROM identified WHERE coalesce(provider_environment,'') NOT IN ('sandbox','production')) AS unclassified_listings,
  (SELECT count(*) FROM listings WHERE offer IS NOT NULL AND status = 'active') AS locally_active_offer_rows,
  (SELECT count(*) FROM listings WHERE offer IS NOT NULL AND status <> 'ended') AS locally_nonended_offer_rows,
  (SELECT count(*) FROM listings l WHERE EXISTS (
     SELECT 1 FROM dropship.dropship_listing_marketplace_sales x
     WHERE x.store_connection_id = l.store_connection_id AND x.listing_id = l.id)) AS listings_with_sales,
  (SELECT count(*) FROM identified l WHERE EXISTS (
     SELECT 1 FROM identified p WHERE p.store_connection_id = l.store_connection_id AND p.id <> l.id
       AND (p.offer = l.offer OR p.listing = l.listing) AND p.status <> 'ended')) AS rows_sharing_nonended_identity,
  (SELECT count(*) FROM dropship.dropship_listing_previous_marketplace_ids JOIN targets USING (vendor_id)) AS prior_identity_rows,
  (SELECT count(*) FROM dropship.dropship_listing_end_requests JOIN targets USING (vendor_id)
     WHERE withdraw_returned_at IS NOT NULL) AS end_requests_with_return_timestamp;
ROLLBACK;
