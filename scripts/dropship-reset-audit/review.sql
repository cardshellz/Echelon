-- G04/G05. One aggregate row. Run as a standalone script on a fresh, restricted connection.
BEGIN READ ONLY;
SET LOCAL statement_timeout = '3s';
SET LOCAL lock_timeout = '500ms';
SET LOCAL search_path = pg_catalog;

WITH commands AS (
  SELECT c.id, c.idempotency_key, c.created_at, c.completed_at, c.actor_type, c.actor_id, v.id AS vendor_id
  FROM dropship.dropship_admin_config_commands c
  LEFT JOIN dropship.dropship_vendors v ON c.entity_type = 'dropship_vendor' AND c.entity_id = v.id::text
  WHERE c.command_type = 'vendor_lifecycle_reset_test'
), targets AS (
  -- Count retained rows once per target, even with several resets.
  SELECT vendor_id, min(created_at) AS first_reset
  FROM commands WHERE vendor_id IS NOT NULL GROUP BY vendor_id
), events AS (
  SELECT a.id, a.vendor_id, a.created_at, a.actor_id, a.actor_type, a.entity_type, a.entity_id, a.event_type, a.payload
  FROM dropship.dropship_audit_events a
  WHERE a.event_type IN ('vendor_test_account_reset', 'order_accepted_stopped_by_qa_test_reset',
                         'order_cancelled_by_qa_test_reset', 'rma_closed_by_qa_test_reset')
), matches AS (
  -- No command foreign key in these events. Retain ambiguous and missing matches as exceptions.
  SELECT c.id AS command_id, a.id AS audit_id,
         count(c.id) OVER (PARTITION BY a.id) AS commands_per_event,
         count(a.id) OVER (PARTITION BY c.id) AS events_per_command
  FROM commands c FULL JOIN (SELECT * FROM events WHERE event_type = 'vendor_test_account_reset') a
    ON a.vendor_id = c.vendor_id AND a.entity_type = 'dropship_vendor' AND a.entity_id = c.vendor_id::text
   AND a.created_at = c.created_at AND a.actor_type = c.actor_type AND a.actor_id IS NOT DISTINCT FROM c.actor_id
), stops AS (
  SELECT a.id, a.vendor_id, a.created_at, a.actor_id, i.id AS intake_id, i.cancellation_status,
         o.status AS oms_status, o.shipped_at, i.oms_order_id,
         a.payload #> '{refund,cashCents}' AS claimed_cash,
         a.payload #> '{refund,rewardsCents}' AS claimed_rewards,
         a.payload #> '{refund,replayed}' AS replayed
  FROM events a
  LEFT JOIN dropship.dropship_order_intake i ON a.entity_type = 'dropship_order_intake'
    AND i.vendor_id = a.vendor_id AND i.id::text = a.entity_id
  LEFT JOIN oms.oms_orders o ON o.id = i.oms_order_id
  WHERE a.event_type = 'order_accepted_stopped_by_qa_test_reset'
), stop_ledger AS (
  SELECT s.id, count(l.id) AS entries,
         count(DISTINCT l.reference_type) AS kinds,
         count(DISTINCT l.wallet_account_id) AS accounts, count(DISTINCT l.currency) AS currencies,
         bool_or(l.wallet_account_id IS NULL OR l.status <> 'settled'
           OR (l.amount_cents > 0) <> (l.type IN ('refund_credit','rewards_reinstated'))) AS invalid,
         coalesce(sum(l.amount_cents) FILTER (WHERE l.type IN ('order_debit','advance_fee')),0) AS cash_taken,
         coalesce(sum(l.amount_cents) FILTER (WHERE l.type = 'rewards_spent'),0) AS rewards_taken,
         coalesce(sum(l.amount_cents) FILTER (WHERE l.type = 'refund_credit'),0) AS cash_returned,
         coalesce(sum(l.amount_cents) FILTER (WHERE l.type = 'rewards_reinstated'),0) AS rewards_returned
  FROM stops s LEFT JOIN dropship.dropship_wallet_ledger l
    ON l.vendor_id = s.vendor_id AND l.reference_id = s.intake_id::text
   AND (l.reference_type, l.type) IN (('order_intake','order_debit'),('order_intake_advance_fee','advance_fee'),
       ('order_intake_rewards','rewards_spent'),('order_marketplace_cancel_refund','refund_credit'),
       ('order_marketplace_cancel_rewards','rewards_reinstated'))
  GROUP BY s.id
), ledger AS (
  SELECT l.vendor_id, l.type, l.status, l.amount_cents, l.idempotency_key, l.created_at,
         l.type = 'refund_credit' AND l.reference_type = 'wallet_closure_refund'
           AND l.external_transaction_id = 'qa-test-no-transfer-wipe' AS wipe,
         l.type = 'rewards_expired' AND l.reference_type = 'wallet_rewards_lot_expiry'
           AND l.metadata @> '{"closureForfeiture":true}' AS forfeiture
  FROM dropship.dropship_wallet_ledger l JOIN targets USING (vendor_id)
), comparisons AS (
  -- Compare numeric JSON directly. Missing keys, strings and malformed values cannot silently become zero.
  SELECT a.payload, a.payload @> jsonb_build_object(
      'cancelledUnchargedOrders', child.cancelled, 'stoppedAcceptedOrders', child.stopped,
      'closedTestRmas', child.closed, 'refundedOrderCashCents', refunds.cash,
      'refundedOrderRewardsCents', refunds.rewards, 'wipedTestWalletCashCents', wipes.cash,
      'wipedTestWalletRewardsCents', wipes.rewards,
      'preservedQaTestMode', true, 'preservedImmutableLedgers', true
    ) AS consistent
  FROM matches m JOIN commands c ON c.id = m.command_id JOIN events a ON a.id = m.audit_id
  CROSS JOIN LATERAL (
    SELECT count(*) FILTER (WHERE event_type = 'order_cancelled_by_qa_test_reset') AS cancelled,
           count(*) FILTER (WHERE event_type = 'order_accepted_stopped_by_qa_test_reset') AS stopped,
           count(*) FILTER (WHERE event_type = 'rma_closed_by_qa_test_reset') AS closed
    FROM events e WHERE e.vendor_id = c.vendor_id AND e.created_at = c.created_at
      AND e.actor_id IS NOT DISTINCT FROM c.actor_id
  ) child
  CROSS JOIN LATERAL (
    SELECT coalesce(sum(l.cash_returned),0) AS cash, coalesce(sum(l.rewards_returned),0) AS rewards
    FROM stops s JOIN stop_ledger l USING (id)
    WHERE s.vendor_id = c.vendor_id AND s.created_at = c.created_at AND s.actor_id IS NOT DISTINCT FROM c.actor_id
  ) refunds
  CROSS JOIN LATERAL (
    SELECT coalesce(-sum(amount_cents) FILTER (WHERE wipe AND
             idempotency_key = 'wallet-closure-refund:qa-reset-wallet-wipe:' || c.idempotency_key),0) AS cash,
           coalesce(-sum(amount_cents) FILTER (WHERE forfeiture),0) AS rewards
    FROM ledger WHERE vendor_id = c.vendor_id AND created_at = c.created_at AND status = 'settled'
  ) wipes
  WHERE m.commands_per_event = 1 AND m.events_per_command = 1
)
SELECT
  (SELECT count(*) FROM commands) AS reset_commands,
  (SELECT count(*) FROM commands WHERE completed_at IS NULL) AS incomplete_commands,
  (SELECT count(*) FROM commands WHERE vendor_id IS NULL) AS missing_targets,
  (SELECT count(*) FROM targets) AS distinct_targets,
  (SELECT count(*) FROM events WHERE event_type = 'vendor_test_account_reset') AS reset_events,
  (SELECT count(*) FROM matches WHERE command_id IS NULL) AS orphan_reset_events,
  (SELECT count(*) FROM comparisons) AS unique_matches,
  (SELECT count(*) FROM comparisons WHERE consistent IS NOT TRUE) AS inconsistent_or_incomplete_payloads,
  (SELECT count(*) FROM comparisons WHERE payload->'wipedTestWalletCashCents' > '0'::jsonb
      AND jsonb_typeof(payload->'wipedTestWalletCashCents') = 'number') AS reported_cash_wipes,
  (SELECT count(*) FROM comparisons WHERE payload->'wipedTestWalletRewardsCents' > '0'::jsonb
      AND jsonb_typeof(payload->'wipedTestWalletRewardsCents') = 'number') AS reported_rewards_wipes,
  (SELECT count(*) FROM events WHERE event_type = 'order_cancelled_by_qa_test_reset') AS uncharged_cancel_events,
  (SELECT count(*) FROM events WHERE event_type = 'rma_closed_by_qa_test_reset') AS rma_close_events,
  (SELECT count(*) FROM events e WHERE event_type <> 'vendor_test_account_reset' AND
     (SELECT count(*) FROM commands c WHERE c.vendor_id = e.vendor_id AND c.created_at = e.created_at
      AND c.actor_id IS NOT DISTINCT FROM e.actor_id) <> 1) AS unmatched_or_ambiguous_child_events,
  (SELECT count(*) FROM stops) AS accepted_stop_events,
  (SELECT count(*) FROM stops WHERE replayed = 'true'::jsonb) AS replayed_refunds,
  (SELECT count(*) FROM stops WHERE intake_id IS NULL OR cancellation_status IS DISTINCT FROM 'marketplace_cancel_stopped'
      OR oms_status IS DISTINCT FROM 'cancelled' OR shipped_at IS NOT NULL) AS stops_without_clean_local_state,
  (SELECT count(*) FROM stops s WHERE EXISTS (
     SELECT 1 FROM wms.orders w JOIN wms.outbound_shipments os ON os.order_id = w.id
     WHERE w.source = 'oms' AND w.oms_fulfillment_order_id = s.oms_order_id::text
       AND (os.status::text = 'shipped' OR os.shipped_at IS NOT NULL))) AS stops_with_shipment_evidence,
  (SELECT count(*) FROM stop_ledger WHERE entries = 0) AS stops_without_ledger,
  (SELECT count(*) FROM stop_ledger WHERE cash_returned > 0) AS stops_with_cash_credit,
  (SELECT count(*) FROM stop_ledger WHERE rewards_returned > 0) AS stops_with_rewards_credit,
  (SELECT count(*) FROM stop_ledger l JOIN stops s USING (id)
     WHERE entries <> kinds OR invalid OR currencies <> 1 OR accounts <> 1
        OR cash_taken + cash_returned <> 0 OR rewards_taken + rewards_returned <> 0
        OR to_jsonb(cash_returned) IS DISTINCT FROM claimed_cash
        OR to_jsonb(rewards_returned) IS DISTINCT FROM claimed_rewards) AS stops_needing_ledger_review,
  (SELECT count(*) FROM dropship.dropship_order_intake i JOIN oms.oms_orders o ON o.id = i.oms_order_id
     WHERE i.status = 'accepted' AND o.status = 'cancelled'
       AND i.cancellation_status IS DISTINCT FROM 'marketplace_cancel_stopped') AS global_unsettled_stop_candidates,
  (SELECT count(*) FROM dropship.dropship_order_intake JOIN targets USING (vendor_id)) AS target_intakes,
  (SELECT count(*) FROM dropship.dropship_order_intake JOIN targets USING (vendor_id)
     WHERE received_at > first_reset) AS intakes_after_first_reset,
  (SELECT count(*) FROM dropship.dropship_rmas JOIN targets USING (vendor_id) WHERE status <> 'closed') AS unclosed_rmas,
  (SELECT count(*) FROM dropship.dropship_store_connections JOIN targets USING (vendor_id)) AS retained_stores,
  (SELECT count(*) FROM dropship.dropship_store_connections JOIN targets USING (vendor_id)
     WHERE provider_environment IS DISTINCT FROM 'sandbox') AS production_or_unverified_stores,
  (SELECT count(*) FROM dropship.dropship_vendor_listings JOIN targets USING (vendor_id)) AS retained_listings,
  (SELECT count(*) FROM dropship.dropship_vendor_listings JOIN targets USING (vendor_id)
     WHERE external_listing_id IS NOT NULL OR external_offer_id IS NOT NULL) AS listings_with_external_identity,
  (SELECT count(*) FROM dropship.dropship_vendor_listings JOIN targets USING (vendor_id)
     WHERE status = 'ended' AND marketplace_ended_at IS NULL) AS ended_without_marketplace_timestamp,
  (SELECT count(*) FROM dropship.dropship_listing_end_requests JOIN targets USING (vendor_id)
     WHERE state IN ('pending','ending','failed')) AS unresolved_end_requests,
  (SELECT count(*) FROM dropship.dropship_listing_end_requests JOIN targets USING (vendor_id)
     WHERE state = 'superseded') AS superseded_end_requests,
  (SELECT count(*) FROM dropship.dropship_listing_marketplace_sales s
     JOIN dropship.dropship_store_connections c ON c.id = s.store_connection_id
     JOIN targets t ON t.vendor_id = c.vendor_id WHERE EXISTS (
       SELECT 1 FROM commands r WHERE r.vendor_id = t.vendor_id
         AND s.ordered_at <= r.created_at AND s.first_seen_at > r.created_at)) AS sale_lines_seen_across_reset,
  (SELECT count(*) FROM dropship.dropship_unmatched_marketplace_orders JOIN targets USING (vendor_id)
     WHERE status = 'open') AS open_unmatched_lines,
  (SELECT count(*) FROM dropship.dropship_wallet_accounts JOIN targets USING (vendor_id)
     WHERE available_balance_cents <> 0 OR pending_balance_cents <> 0 OR rewards_balance_cents <> 0) AS nonzero_wallets,
  (SELECT count(*) FROM ledger) AS target_ledger_rows,
  (SELECT count(*) FROM ledger WHERE type = 'funding') AS funding_rows,
  (SELECT count(*) FROM ledger WHERE wipe) AS cash_wipe_marker_rows,
  (SELECT count(*) FROM ledger WHERE forfeiture) AS closure_forfeiture_rows,
  (SELECT count(*) FROM dropship.dropship_audit_events JOIN targets USING (vendor_id)
     WHERE event_type = 'vendor_qa_test_mode_enabled') AS qa_enable_events,
  (SELECT count(*) FROM dropship.dropship_audit_events JOIN targets USING (vendor_id)
     WHERE event_type = 'vendor_qa_test_mode_disabled') AS qa_disable_events;
ROLLBACK;
