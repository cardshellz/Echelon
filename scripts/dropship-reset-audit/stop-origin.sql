-- G05. Run the entire file in a fresh, authorized session. One count per typed stop
-- per signal. Treat errors, timeouts and partial visibility as an incomplete check.
-- No combination of missing evidence or test markers establishes synthetic origin.
BEGIN READ ONLY;
SET LOCAL statement_timeout = '3s';
SET LOCAL lock_timeout = '500ms';
SET LOCAL search_path = pg_catalog;
SET LOCAL row_security = off;

WITH stops AS (
  -- Keep exceptions in the denominator. Never cast unchecked event IDs.
  SELECT e.id AS stop_id, e.vendor_id, e.entity_id, e.created_at AS stopped_at,
         e.store_connection_id AS audit_store, e.payload AS stop_payload,
         i.id AS intake_id, i.store_connection_id, i.platform, i.external_order_id,
         i.external_order_number, i.source_order_id, i.received_at, i.accepted_at,
         i.oms_order_id, i.status, i.cancellation_status, i.payload_hash,
         i.raw_payload, i.normalized_payload, c.id AS owned_store, c.provider_environment
  FROM dropship.dropship_audit_events e
  LEFT JOIN dropship.dropship_order_intake i ON i.id::text = e.entity_id AND i.vendor_id = e.vendor_id
  LEFT JOIN dropship.dropship_store_connections c ON c.id = i.store_connection_id
    AND c.vendor_id = i.vendor_id AND c.platform = i.platform
  WHERE e.entity_type = 'dropship_order_intake' AND e.event_type = 'order_accepted_stopped_by_qa_test_reset'
), intake_history AS (
  -- 35310a5e5: dropship-order-intake.repository.ts:145-198,417-450 and
  -- dropship-order-acceptance.repository.ts:465-482,908-940,2576-2628.
  SELECT s.stop_id, a.event_type, a.created_at, s.stopped_at,
         a.store_connection_id = s.store_connection_id AND a.payload->>'externalOrderId' = s.external_order_id
           AND a.payload->>'payloadHash' = s.payload_hash AS agrees_with_intake
  FROM stops s JOIN dropship.dropship_audit_events a ON a.vendor_id = s.vendor_id
    AND a.entity_type = 'dropship_order_intake' AND a.entity_id = s.entity_id
    AND a.event_type <> 'order_accepted_stopped_by_qa_test_reset'
), wallet_leads AS (
  -- Funding may reference a Stripe payment intent and carry intakeId only in
  -- metadata (dropship-wallet-service.ts:2025-2044). Include all statuses.
  SELECT s.stop_id, l.vendor_id IS DISTINCT FROM s.vendor_id AS wrong_owner,
         l.reference_type = 'stripe_payment_intent' AS stripe_reference
  FROM stops s JOIN dropship.dropship_wallet_ledger l
    ON l.metadata->>'intakeId' = s.entity_id
    OR (l.reference_id = s.entity_id AND l.reference_type IN
      ('order_intake','order_intake_rewards','order_intake_advance_fee',
       'order_marketplace_cancel_refund','order_marketplace_cancel_rewards'))
), wallet_events AS (
  -- The ledger may be missing. Inspect independent wallet audit payloads too.
  SELECT s.stop_id, a.vendor_id IS DISTINCT FROM s.vendor_id AS wrong_owner, a.event_type
  FROM stops s JOIN dropship.dropship_audit_events a ON a.payload->>'intakeId' = s.entity_id
    AND a.entity_type IN ('dropship_wallet_ledger','dropship_auto_reload_attempts')
)
SELECT
  count(*) AS stop_events,
  count(*) FILTER (WHERE intake_id IS NULL) AS missing_owned_intake,
  count(*) FILTER (WHERE intake_id IS NOT NULL AND owned_store IS NULL) AS store_identity_gaps,
  count(*) FILTER (WHERE provider_environment = 'production') AS production_stores,
  count(*) FILTER (WHERE provider_environment = 'sandbox') AS sandbox_stores,
  count(*) FILTER (WHERE intake_id IS NOT NULL AND audit_store = store_connection_id
    AND stop_payload->'externalOrderId' = to_jsonb(external_order_id)
    AND nullif(btrim(external_order_id),'') IS NOT NULL) AS matching_stop_identities,
  count(*) FILTER (WHERE status = 'accepted' AND cancellation_status = 'marketplace_cancel_stopped'
    AND oms_order_id IS NULL AND stop_payload @> '{"omsOrderId":null,"refund":{"cashCents":0,"rewardsCents":0,"replayed":false}}')
    AS null_oms_zero_refund_stops,
  count(*) FILTER (WHERE received_at <= accepted_at AND accepted_at <= stopped_at) AS ordered_intake_clocks,
  count(*) FILTER (WHERE received_at = accepted_at) AS equal_intake_clocks,
  -- Token matches are heuristic only. Keep the marked/no-input intersection
  -- explicit so two different stops cannot appear to be the same lead.
  count(*) FILTER (WHERE concat_ws(' ',external_order_id,external_order_number,source_order_id)
    ~* '(^|[^a-z])(test|qa|smoke|fixture)([^a-z]|$)') AS marked_references,
  count(*) FILTER (WHERE external_order_id ~* '(^|[^a-z])(test|qa|smoke|fixture)([^a-z]|$)'
    AND raw_payload IS NULL AND payload_hash IS NULL) AS marked_ids_without_raw_or_hash,
  count(*) FILTER (WHERE intake_id IS NOT NULL AND raw_payload IS NULL) AS sql_null_raw,
  count(*) FILTER (WHERE raw_payload = '{}'::jsonb) AS empty_raw_objects,
  count(*) FILTER (WHERE payload_hash ~ '^[0-9a-f]{64}$') AS sha256_shaped_hashes,
  count(*) FILTER (WHERE CASE WHEN jsonb_typeof(normalized_payload->'lines') = 'array'
    THEN jsonb_array_length(normalized_payload->'lines') BETWEEN 1 AND 500 ELSE false END) AS normalized_line_arrays,
  count(*) FILTER (WHERE jsonb_typeof(normalized_payload->'shipTo') = 'object') AS ship_to_objects,
  count(*) FILTER (WHERE (platform = 'ebay' AND raw_payload->>'orderId' = external_order_id)
    OR (platform = 'shopify' AND coalesce(nullif(raw_payload->>'admin_graphql_api_id',''),
        'gid://shopify/Order/' || (raw_payload->>'id')) = external_order_id)) AS matching_raw_ids,
  (SELECT count(DISTINCT stop_id) FROM intake_history) AS other_intake_audits,
  (SELECT count(DISTINCT stop_id) FROM intake_history WHERE event_type IN
    ('order_intake_recorded','order_intake_rejected','order_intake_payload_updated','order_intake_replayed')
    AND agrees_with_intake AND created_at <= stopped_at) AS matching_ingest_audits,
  (SELECT count(DISTINCT stop_id) FROM intake_history WHERE event_type = 'order_accepted') AS acceptance_audits,
  count(*) FILTER (WHERE owned_store IS NOT NULL AND EXISTS (
    SELECT 1 FROM dropship.dropship_listing_marketplace_sales x WHERE x.store_connection_id = s.store_connection_id
      AND x.external_order_id = s.external_order_id)) AS sales,
  count(*) FILTER (WHERE owned_store IS NOT NULL AND EXISTS (
    SELECT 1 FROM dropship.dropship_unmatched_marketplace_orders x WHERE x.store_connection_id = s.store_connection_id
      AND x.vendor_id = s.vendor_id AND x.external_order_id = s.external_order_id)) AS unmatched_orders,
  -- b89e03241: dropship-order-acceptance.repository.ts:854-862 wrote a direct
  -- inventory reference. Include voided rows. Other writers use OMS/WMS links.
  count(*) FILTER (WHERE EXISTS (SELECT 1 FROM inventory.inventory_transactions x
    WHERE x.reference_type = 'dropship_order_intake' AND x.reference_id = s.entity_id)) AS inventory_references,
  -- Intake IDs on these tables are foreign keys. An inconsistent owner is a lead,
  -- never grounds to attribute a shipment, claim, return or payment to this vendor.
  count(*) FILTER (WHERE EXISTS (SELECT 1 FROM dropship.dropship_marketplace_tracking_pushes x
    WHERE x.intake_id::text = s.entity_id)) AS tracking_pushes,
  count(*) FILTER (WHERE EXISTS (SELECT 1 FROM dropship.dropship_shipment_shipping_allocations x
    WHERE x.intake_id::text = s.entity_id)) AS shipment_allocations,
  count(*) FILTER (WHERE EXISTS (SELECT 1 FROM dropship.dropship_carrier_claims x
    WHERE x.intake_id::text = s.entity_id)) AS carrier_claims,
  count(*) FILTER (WHERE EXISTS (SELECT 1 FROM dropship.dropship_rmas x
    WHERE x.intake_id::text = s.entity_id)) AS returns,
  (SELECT count(DISTINCT stop_id) FROM wallet_leads WHERE NOT wrong_owner) AS wallet_links,
  (SELECT count(DISTINCT stop_id) FROM wallet_leads WHERE NOT wrong_owner AND stripe_reference) AS stripe_links,
  (SELECT count(DISTINCT stop_id) FROM wallet_events WHERE NOT wrong_owner) AS wallet_audits,
  (SELECT count(DISTINCT stop_id) FROM wallet_events WHERE NOT wrong_owner AND event_type IN
    ('wallet_order_debited','wallet_rewards_spent','wallet_advance_fee_charged')) AS debit_audits,
  (SELECT count(*) FROM (
    SELECT stop_id FROM wallet_leads WHERE wrong_owner
    UNION SELECT stop_id FROM wallet_events WHERE wrong_owner
  ) conflicts) AS wallet_owner_conflicts
FROM stops s;
ROLLBACK;
