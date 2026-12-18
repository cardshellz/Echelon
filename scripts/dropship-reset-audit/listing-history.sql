-- G05. Evidence of local changes is not evidence of remote withdrawal.
-- Return counts only, preserving rows with ambiguous reset clocks or missing stores.
BEGIN READ ONLY;
SET LOCAL statement_timeout = '3s';
SET LOCAL lock_timeout = '500ms';
SET LOCAL search_path = pg_catalog;
SET LOCAL row_security = off;

WITH reset_clocks AS (
  -- The historical writer used one request clock for all of these local writes.
  -- Require one completed command and one audit on that vendor's clock.
  SELECT v.id AS vendor_id, c.created_at, count(*) AS command_count,
         count(c.completed_at) AS completed,
         bool_and(a.match_count = 1) AS same_actor, max(a.audit_count) AS audit_count
  FROM dropship.dropship_admin_config_commands c
  JOIN dropship.dropship_vendors v ON c.entity_type = 'dropship_vendor' AND c.entity_id = v.id::text
  CROSS JOIN LATERAL (
    SELECT count(*) AS audit_count, count(*) FILTER (WHERE c.actor_type = e.actor_type
           AND c.actor_id IS NOT DISTINCT FROM e.actor_id) AS match_count
    FROM dropship.dropship_audit_events e
    WHERE e.vendor_id = v.id AND e.entity_type = 'dropship_vendor' AND e.entity_id = v.id::text
      AND e.created_at = c.created_at AND e.event_type = 'vendor_test_account_reset'
  ) a
  WHERE c.command_type = 'vendor_lifecycle_reset_test'
  GROUP BY v.id, c.created_at
), targets AS (
  SELECT vendor_id, min(created_at) AS first_clock, max(created_at) AS last_clock
  FROM reset_clocks GROUP BY vendor_id
), ends AS (
  SELECT l.id, l.vendor_id, l.store_connection_id, l.created_at, l.updated_at, l.pushed_quantity,
         l.last_pushed_at, l.last_marketplace_sync_at, l.observed_marketplace_quantity_at,
         nullif(btrim(l.external_listing_id),'') AS item, t.first_clock, t.last_clock,
         c.id AS owned_store, c.provider_environment, c.status AS store_status,
         c.disconnected_at, c.disconnect_reason, c.external_account_identity_scheme,
         c.external_account_verified_at, c.last_order_sync_at,
         r.command_count IS NOT NULL AS matches_clock,
         r.command_count = 1 AND r.completed = 1 AND r.audit_count = 1 AND r.same_actor AS unique_pair
  FROM dropship.dropship_vendor_listings l JOIN targets t ON t.vendor_id = l.vendor_id
  LEFT JOIN dropship.dropship_store_connections c ON c.vendor_id = l.vendor_id
    AND c.id = l.store_connection_id AND c.platform = l.platform
  LEFT JOIN reset_clocks r ON r.vendor_id = l.vendor_id AND r.created_at = l.updated_at
  WHERE l.platform = 'ebay' AND l.status = 'ended' AND l.marketplace_ended_at IS NULL
    AND coalesce(nullif(btrim(l.external_listing_id),''), nullif(btrim(l.external_offer_id),'')) IS NOT NULL
), identities AS (
  SELECT id, item FROM ends WHERE item IS NOT NULL
  UNION
  SELECT l.id, btrim(p.external_listing_id)
  FROM ends l JOIN dropship.dropship_listing_previous_marketplace_ids p
    ON p.vendor_id = l.vendor_id AND p.store_connection_id = l.owned_store AND p.listing_id = l.id
  WHERE nullif(btrim(p.external_listing_id),'') IS NOT NULL
), store_intake AS (
  SELECT i.id, i.vendor_id, i.store_connection_id, i.received_at, i.normalized_payload, i.status, i.oms_order_id, i.external_order_id,
    EXISTS (SELECT 1 FROM dropship.dropship_audit_events a WHERE a.vendor_id = i.vendor_id
      AND a.entity_type = 'dropship_order_intake' AND a.entity_id = i.id::text
      AND a.event_type = 'order_accepted_stopped_by_qa_test_reset') AS stopped
  FROM dropship.dropship_order_intake i
  WHERE i.platform = 'ebay' AND EXISTS (SELECT 1 FROM ends l
    WHERE i.vendor_id = l.vendor_id AND i.store_connection_id = l.owned_store)
), lines AS (
  SELECT i.id AS intake_id, i.stopped, i.vendor_id, i.store_connection_id, i.received_at,
    CASE WHEN jsonb_typeof(line->'externalListingId') = 'string'
         THEN nullif(btrim(line->>'externalListingId'),'') END AS item
  FROM store_intake i
  LEFT JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(i.normalized_payload->'lines') = 'array'
    THEN i.normalized_payload->'lines' ELSE '[]'::jsonb END) line ON true
), matched AS (
  SELECT DISTINCT l.id, i.intake_id, i.stopped, i.received_at > l.updated_at AS received_later
  FROM ends l JOIN identities k ON k.id = l.id JOIN lines i
    ON i.store_connection_id = l.owned_store AND i.vendor_id = l.vendor_id AND i.item = k.item
), linked_orders AS (
  -- Count each matching order once even when it has multiple lines or historic identities.
  SELECT i.*,
    EXISTS (SELECT 1 FROM dropship.dropship_wallet_ledger w WHERE w.vendor_id = i.vendor_id
       AND w.reference_id = i.id::text AND w.reference_type IN
         ('order_intake','order_intake_rewards','order_intake_advance_fee')
       AND w.status = 'settled' AND w.amount_cents < 0) AS has_debit,
    EXISTS (SELECT 1 FROM dropship.dropship_order_acceptance_stages a
       WHERE a.intake_id = i.id AND a.vendor_id = i.vendor_id) AS has_stage,
    EXISTS (SELECT 1 FROM dropship.dropship_marketplace_tracking_pushes t
       WHERE t.intake_id = i.id) AS has_tracking,
    EXISTS (SELECT 1 FROM dropship.dropship_audit_events e
       WHERE e.vendor_id = i.vendor_id AND e.entity_id = i.id::text AND e.entity_type = 'dropship_order_intake'
         AND e.event_type = 'order_cancelled_by_qa_test_reset') AS reset_cancel,
    EXISTS (SELECT 1 FROM dropship.dropship_rmas r
       WHERE r.vendor_id = i.vendor_id AND r.intake_id = i.id) AS has_return
  FROM store_intake i WHERE EXISTS (SELECT 1 FROM matched m WHERE m.intake_id = i.id)
), dispositions AS (
  -- The order principal is paid with cash and/or rewards. The advance fee has a separate entry.
  -- Require one matching stage and snapshot. Include all principal rows so duplicates cannot hide.
  SELECT i.id,
    (count(*) = 1 AND bool_and(a.state = 'finalized' AND a.finalized_at IS NOT NULL
      AND a.total_debit_cents > 0 AND a.total_debit_cents = e.total_debit_cents
      AND a.currency = e.currency AND d.debited = e.total_debit_cents AND d.valid
      AND d.cash_rows <= 1 AND d.reward_rows <= 1)) AS principal_matches,
    bool_or(d.has_fee) AS advance_fee,
    bool_or(d.has_credit) AS cancel_credit,
    bool_or(EXISTS (SELECT 1 FROM wms.orders w JOIN wms.outbound_shipments p ON p.order_id = w.id
      WHERE w.id = a.wms_order_id AND w.source = 'oms' AND w.oms_fulfillment_order_id = i.oms_order_id::text
        AND p.voided_at IS NULL AND (p.shipped_at IS NOT NULL OR p.delivered_at IS NOT NULL))) AS dispatch_clock,
    bool_or(EXISTS (SELECT 1 FROM dropship.dropship_marketplace_tracking_pushes t
      WHERE t.vendor_id = i.vendor_id AND t.store_connection_id = i.store_connection_id AND t.platform = 'ebay'
        AND t.intake_id = i.id AND t.oms_order_id = i.oms_order_id AND t.external_order_id = i.external_order_id
        AND t.status = 'succeeded' AND t.completed_at IS NOT NULL)) AS tracking_completed
  FROM linked_orders i
  JOIN dropship.dropship_order_acceptance_stages a ON a.intake_id = i.id AND a.vendor_id = i.vendor_id
    AND a.store_connection_id = i.store_connection_id AND a.oms_order_id = i.oms_order_id
  JOIN dropship.dropship_order_economics_snapshots e ON e.intake_id = i.id AND e.vendor_id = i.vendor_id
    AND e.store_connection_id = i.store_connection_id AND e.oms_order_id = i.oms_order_id
  CROSS JOIN LATERAL (
    SELECT -sum(w.amount_cents) FILTER (WHERE w.reference_type IN ('order_intake','order_intake_rewards')) AS debited,
      count(*) FILTER (WHERE w.reference_type = 'order_intake') AS cash_rows,
      count(*) FILTER (WHERE w.reference_type = 'order_intake_rewards') AS reward_rows,
      bool_and((w.wallet_account_id = a.wallet_account_id AND w.currency = a.currency AND w.amount_cents < 0
        AND w.status = 'settled' AND (w.reference_type,w.type) IN
          (('order_intake','order_debit'), ('order_intake_rewards','rewards_spent'))) IS TRUE)
        FILTER (WHERE w.reference_type IN ('order_intake','order_intake_rewards')) AS valid,
      bool_or(w.reference_type = 'order_intake_advance_fee') AS has_fee,
      bool_or(w.reference_type IN ('order_marketplace_cancel_refund','order_marketplace_cancel_rewards')) AS has_credit
    FROM dropship.dropship_wallet_ledger w WHERE w.vendor_id = i.vendor_id AND w.reference_id = i.id::text
  ) d
  GROUP BY i.id
)
SELECT
  count(*) AS local_ends,
  count(*) FILTER (WHERE item IS NULL) AS without_item,
  count(*) FILTER (WHERE owned_store IS NULL) AS without_owned_store,
  count(DISTINCT owned_store) AS stores,
  count(DISTINCT owned_store) FILTER (WHERE provider_environment = 'production') AS production_stores,
  count(DISTINCT owned_store) FILTER (WHERE external_account_identity_scheme = 'provider_user_id'
    AND external_account_verified_at IS NOT NULL) AS stores_with_verified_identity,
  count(DISTINCT owned_store) FILTER (WHERE store_status = 'disconnected') AS disconnected_stores,
  count(DISTINCT owned_store) FILTER (WHERE EXISTS (SELECT 1 FROM dropship.dropship_store_connection_tokens t
    WHERE t.store_connection_id = l.owned_store)) AS stores_with_token_rows,
  count(*) FILTER (WHERE created_at > first_clock) AS created_after_first_reset,
  count(*) FILTER (WHERE created_at > last_clock) AS created_after_last_reset,
  count(*) FILTER (WHERE matches_clock) AS updated_on_reset_clock,
  count(*) FILTER (WHERE unique_pair) AS updated_on_unique_pair,
  count(DISTINCT (vendor_id, updated_at)) FILTER (WHERE unique_pair) AS distinct_matched_clocks,
  count(*) FILTER (WHERE unique_pair AND pushed_quantity = 0 AND disconnected_at = updated_at
    AND store_status = 'disconnected' AND starts_with(disconnect_reason, 'Internal test reset: ')) AS local_reset_signature,
  count(*) FILTER (WHERE unique_pair AND pushed_quantity = 0 AND disconnected_at > updated_at
    AND disconnected_at = last_clock AND store_status = 'disconnected'
    AND starts_with(disconnect_reason, 'Internal test reset: ')) AS disconnected_on_later_reset_clock,
  count(*) FILTER (WHERE last_pushed_at > updated_at OR last_marketplace_sync_at > updated_at
    OR observed_marketplace_quantity_at > updated_at) AS later_listing_observations,
  count(*) FILTER (WHERE last_order_sync_at > updated_at) AS stores_synced_later_by_listing,
  count(*) FILTER (WHERE EXISTS (SELECT 1 FROM dropship.dropship_listing_end_requests r
    WHERE r.vendor_id = l.vendor_id AND r.store_connection_id = l.owned_store AND r.listing_id = l.id
      AND r.withdraw_returned_at IS NOT NULL)) AS withdrawal_response_rows_by_listing,
  count(*) FILTER (WHERE EXISTS (SELECT 1 FROM dropship.dropship_unmatched_marketplace_orders u
    WHERE u.vendor_id = l.vendor_id AND u.store_connection_id = l.owned_store AND
      (u.candidate_listing_id = l.id OR EXISTS (SELECT 1 FROM identities k
        WHERE k.id = l.id AND k.item = btrim(u.external_listing_id))))) AS unmatched_order_leads,
  count(*) FILTER (WHERE EXISTS (SELECT 1 FROM dropship.dropship_listing_marketplace_sales x
    WHERE x.store_connection_id = l.owned_store AND x.listing_id = l.id)) AS recorded_sales_by_listing,
  (SELECT count(*) FROM store_intake) AS store_intakes,
  (SELECT count(*) FROM store_intake i WHERE EXISTS (SELECT 1 FROM ends l
    WHERE i.vendor_id = l.vendor_id AND i.store_connection_id = l.owned_store
      AND i.received_at > l.updated_at)) AS store_intakes_after_any_end_update,
  (SELECT count(DISTINCT intake_id) FROM lines WHERE item IS NULL) AS intakes_with_incomplete_items,
  (SELECT count(DISTINCT intake_id) FROM lines WHERE stopped AND item IS NULL) AS stopped_with_incomplete_items,
  (SELECT count(*) FROM linked_orders) AS matched_intakes,
  (SELECT count(*) FROM linked_orders WHERE status = 'accepted') AS matched_accepted,
  (SELECT count(*) FROM linked_orders WHERE status = 'cancelled') AS matched_cancelled,
  (SELECT count(*) FROM linked_orders WHERE status = 'rejected') AS matched_rejected,
  (SELECT count(*) FROM linked_orders WHERE reset_cancel) AS matched_reset_cancellation,
  (SELECT count(*) FROM linked_orders WHERE has_stage) AS matched_acceptance_stage,
  (SELECT count(*) FROM linked_orders WHERE has_debit) AS matched_settled_debit,
  (SELECT count(*) FROM dispositions WHERE principal_matches) AS matched_principal_reconciled,
  (SELECT count(*) FROM dispositions WHERE advance_fee) AS matched_advance_fee_reference,
  (SELECT count(*) FROM dispositions WHERE cancel_credit) AS matched_cancellation_credit_reference,
  (SELECT count(*) FROM dispositions WHERE dispatch_clock) AS matched_dispatch_clock,
  (SELECT count(*) FROM dispositions WHERE tracking_completed) AS matched_tracking_completed,
  (SELECT count(*) FROM linked_orders WHERE has_return) AS matched_return,
  (SELECT count(*) FROM linked_orders WHERE has_tracking) AS matched_tracking,
  (SELECT count(*) FROM linked_orders WHERE oms_order_id IS NOT NULL) AS matched_oms_link,
  (SELECT count(DISTINCT intake_id) FROM matched WHERE received_later) AS matched_later_intakes,
  (SELECT count(DISTINCT intake_id) FROM matched WHERE stopped) AS matched_stopped_intakes
FROM ends l;
ROLLBACK;
