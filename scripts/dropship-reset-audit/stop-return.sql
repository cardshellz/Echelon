-- G05. Execute once on a fresh authorized session. Incomplete visibility, errors
-- or timeouts invalidate the result. Counts after the first four are per owned
-- (stop event, RMA) pair, including missing or conflicting store links as leads.
-- Equal clocks, test tokens and missing local rows cannot establish provenance.
BEGIN READ ONLY;
SET LOCAL statement_timeout = '3s';
SET LOCAL lock_timeout = '500ms';
SET LOCAL search_path = pg_catalog;
SET LOCAL row_security = off;

WITH stops AS (
  SELECT a.id AS stop_id, a.vendor_id, a.entity_id, a.created_at AS stopped_at,
         a.actor_id, a.actor_type, i.id AS intake_id, i.store_connection_id,
         i.external_order_id, i.external_order_number, i.source_order_id,
         i.received_at, i.accepted_at, i.oms_order_id AS intake_oms, i.payload_hash
  FROM dropship.dropship_audit_events a
  LEFT JOIN dropship.dropship_order_intake i ON i.id::text = a.entity_id AND i.vendor_id = a.vendor_id
  WHERE a.entity_type = 'dropship_order_intake' AND a.event_type = 'order_accepted_stopped_by_qa_test_reset'
), links AS (
  -- The RMA intake FK does not enforce vendor or store agreement.
  SELECT s.*, r.vendor_id AS return_vendor, r.store_connection_id AS return_store, r.id AS rma_id,
         r.rma_number, r.oms_order_id AS return_oms, r.requested_at, r.updated_at, r.status,
         r.received_at AS return_received, r.inspected_at, r.credited_at, r.no_inspection_evidence,
         r.idempotency_key, r.request_hash, r.channel_return_id, r.channel_evidence, r.label_source,
         r.return_tracking_number, r.return_carrier, r.return_expected_delivery_at
  FROM stops s JOIN dropship.dropship_rmas r ON r.intake_id::text = s.entity_id
), owned AS (
  SELECT * FROM links WHERE intake_id IS NOT NULL AND vendor_id = return_vendor
), history AS (
  SELECT p.stop_id, p.rma_id, e.event_type, e.payload, e.created_at, e.actor_type, e.actor_id
  FROM owned p JOIN dropship.dropship_audit_events e ON e.entity_type = 'dropship_rma'
    AND e.entity_id = p.rma_id::text AND e.vendor_id = p.vendor_id
), changes AS (
  -- dropship-return.repository.ts:542-577 writes received_at on a status
  -- change. A matching audit corroborates a local update, not physical receipt.
  -- Compare the audit key and row ID directly. No reconstruction of notes,
  -- full request hash, or actor identity from an external service.
  SELECT p.stop_id, p.rma_id, u.created_at, u.actor_type, u.previous_status, u.status,
         (SELECT count(*) FROM history h
          WHERE h.stop_id = p.stop_id AND h.rma_id = p.rma_id AND h.event_type = 'rma_status_updated'
            AND h.actor_type = u.actor_type AND h.actor_id IS NOT DISTINCT FROM u.actor_id
            AND h.created_at = u.created_at AND h.payload->'statusUpdateId' = to_jsonb(u.id)
            AND h.payload->'previousStatus' = to_jsonb(u.previous_status)
            AND h.payload->'status' = to_jsonb(u.status)
            AND h.payload->'idempotencyKey' = to_jsonb(u.idempotency_key)
            AND nullif(btrim(u.idempotency_key),'') IS NOT NULL) AS matching_audits
  FROM owned p JOIN dropship.dropship_rma_status_updates u ON u.rma_id = p.rma_id AND u.vendor_id = p.vendor_id
), status_evidence AS (
  SELECT p.stop_id, p.rma_id,
    bool_or(u.created_at < p.stopped_at) AS before_stop,
    bool_or(u.created_at > p.stopped_at) AS after_stop,
    bool_or(u.matching_audits = 1 AND u.created_at < p.stopped_at) AS keyed_before,
    bool_or(u.matching_audits = 1 AND u.created_at > p.stopped_at) AS keyed_after,
    bool_or(u.created_at <> p.stopped_at AND u.matching_audits <> 1) AS unverified_update,
    bool_or(u.status = 'received' AND u.created_at = p.return_received) AS received_update,
    bool_or(u.status = 'received' AND u.created_at = p.return_received AND u.matching_audits = 1
      AND u.actor_type = 'admin' AND u.previous_status = 'in_transit' AND u.created_at < p.stopped_at) AS admin_receipt,
    bool_or(u.status = 'received' AND u.created_at = p.return_received AND u.matching_audits = 1
      AND u.actor_type = 'system' AND u.created_at < p.stopped_at) AS system_receipt,
    bool_or(u.status = 'in_transit' AND u.created_at < p.stopped_at AND u.matching_audits = 1) AS keyed_in_transit
  FROM owned p JOIN changes u USING (stop_id,rma_id)
  GROUP BY p.stop_id, p.rma_id
), reset AS (
  -- 35310a5e5 dropship-return.repository.ts:2912-2987. Check the complete
  -- step key and its SHA256. Never infer a unique link from a truncated prefix.
  SELECT p.stop_id, p.rma_id, count(*) AS candidates,
         bool_and(c.completed_at = p.stopped_at AND c.completed_at IS NOT NULL
           AND char_length('qa-reset-rma-close:' || c.idempotency_key || ':' || p.rma_id) <= 200
           AND octet_length(c.idempotency_key) = char_length(c.idempotency_key)
           AND EXISTS (
             SELECT 1 FROM dropship.dropship_rma_status_updates u JOIN history h
               ON h.stop_id = p.stop_id AND h.rma_id = u.rma_id AND h.event_type = 'rma_closed_by_qa_test_reset'
              AND h.created_at = u.created_at AND h.actor_type = u.actor_type AND h.actor_id IS NOT DISTINCT FROM u.actor_id
              AND h.payload->>'previousStatus' = u.previous_status AND h.payload->>'status' = u.status
             WHERE u.rma_id = p.rma_id AND u.vendor_id = p.vendor_id AND u.created_at = p.stopped_at
               AND u.status = 'closed' AND u.previous_status IN ('requested','in_transit','received','inspecting')
               AND u.actor_type = 'admin' AND u.actor_id IS NOT DISTINCT FROM p.actor_id
               AND u.idempotency_key = 'qa-reset-rma-close:' || c.idempotency_key || ':' || p.rma_id
               AND u.request_hash = encode(sha256(convert_to(u.idempotency_key,'UTF8')),'hex')
           )) AS matched_closure
  FROM owned p JOIN dropship.dropship_admin_config_commands c
    ON c.command_type = 'vendor_lifecycle_reset_test' AND c.entity_type = 'dropship_vendor'
   AND c.entity_id = p.vendor_id::text AND c.actor_type = 'admin' AND c.actor_type = p.actor_type
   AND c.actor_id IS NOT DISTINCT FROM p.actor_id AND c.created_at = p.stopped_at
  GROUP BY p.stop_id, p.rma_id
), wallet AS (
  -- All states. Include metadata-only leads alongside the posted reference
  -- formats in dropship-return.repository.ts:1389,1475,1525 and
  -- dropship-no-inspection-review.repository.ts:233.
  SELECT p.stop_id, p.rma_id, l.vendor_id IS DISTINCT FROM p.vendor_id AS owner_conflict
  FROM owned p JOIN dropship.dropship_wallet_ledger l ON l.metadata->>'rmaId' = p.rma_id::text
    OR (l.reference_type = 'dropship_rma' AND l.reference_id IN
        (p.rma_id || ':credit', p.rma_id || ':fee', p.rma_id || ':rewards'))
    OR (l.reference_type = 'dropship_rma_no_inspection' AND l.reference_id = p.rma_id || ':no-inspection-credit')
)
SELECT
  (SELECT count(*) FROM stops) AS stop_events,
  (SELECT count(*) FROM links) AS linked_pairs,
  (SELECT count(*) FROM links WHERE intake_id IS NULL OR vendor_id IS DISTINCT FROM return_vendor) AS unverified_pairs,
  count(*) AS owned_pairs,
  count(*) FILTER (WHERE return_store = store_connection_id) AS same_store,
  count(*) FILTER (WHERE return_store IS NULL) AS missing_return_store,
  count(*) FILTER (WHERE received_at = accepted_at AND accepted_at = requested_at) AS same_intake_accept_request_clock,
  count(*) FILTER (WHERE received_at <= accepted_at AND accepted_at <= requested_at
    AND requested_at <= stopped_at) AS ordered_clocks,
  count(*) FILTER (WHERE stopped_at = updated_at AND status = 'closed') AS closed_at_stop_clock,
  count(*) FILTER (WHERE external_order_id ~* '(^|[^a-z])(test|qa|smoke|fixture)([^a-z]|$)') AS marked_order_id,
  count(*) FILTER (WHERE external_order_number ~* '(^|[^a-z])(test|qa|smoke|fixture)([^a-z]|$)') AS marked_order_number,
  count(*) FILTER (WHERE source_order_id ~* '(^|[^a-z])(test|qa|smoke|fixture)([^a-z]|$)') AS marked_source_id,
  count(*) FILTER (WHERE rma_number ~* '(^|[^a-z])(test|qa|smoke|fixture)([^a-z]|$)') AS marked_rma_number,
  count(*) FILTER (WHERE channel_return_id ~* '(^|[^a-z])(test|qa|smoke|fixture)([^a-z]|$)') AS marked_channel_case,
  count(*) FILTER (WHERE payload_hash IS NULL) AS absent_intake_hash,
  count(*) FILTER (WHERE rma_number ~ '^RMA-[0-9]{8,}$') AS sequence_shaped_number,
  count(*) FILTER (WHERE idempotency_key IS NOT NULL AND request_hash ~ '^[0-9a-f]{64}$') AS keyed_return,
  -- buildRmaNumber and buildReturnIntakeIdempotencyKey in dropship-return-intake-service.ts:283-299.
  count(*) FILTER (WHERE return_store = store_connection_id AND nullif(btrim(channel_return_id),'') IS NOT NULL
    AND idempotency_key = 'dropship:return-intake:' || return_store || ':' || channel_return_id
    AND rma_number = 'RMA-CH-' || return_store || '-' ||
      upper(left(encode(sha256(convert_to(return_store || ':' || channel_return_id,'UTF8')),'hex'),16))) AS channel_key_pair,
  count(*) FILTER (WHERE nullif(btrim(channel_return_id),'') IS NOT NULL) AS channel_cases,
  count(*) FILTER (WHERE channel_evidence IS NOT NULL) AS stored_channel_evidence,
  count(*) FILTER (WHERE nullif(btrim(label_source),'') IS NOT NULL) AS label_sources,
  count(*) FILTER (WHERE jsonb_typeof(channel_evidence->'labelCostCents') = 'number') AS label_cost_fields,
  count(*) FILTER (WHERE nullif(btrim(return_tracking_number),'') IS NOT NULL) AS tracking_numbers,
  count(*) FILTER (WHERE nullif(btrim(return_carrier),'') IS NOT NULL OR return_expected_delivery_at IS NOT NULL) AS shipping_details,
  count(*) FILTER (WHERE return_received IS NOT NULL) AS received_clocks,
  count(*) FILTER (WHERE inspected_at IS NOT NULL) AS inspected_clocks,
  count(*) FILTER (WHERE credited_at IS NOT NULL) AS credited_clocks,
  count(*) FILTER (WHERE return_received = requested_at) AS received_at_request_clock,
  count(*) FILTER (WHERE return_received > stopped_at) AS received_after_stop,
  count(*) FILTER (WHERE no_inspection_evidence IS NOT NULL) AS no_inspection_records,
  count(*) FILTER (WHERE EXISTS (SELECT 1 FROM dropship.dropship_rma_items i WHERE i.rma_id = p.rma_id)) AS with_items,
  count(*) FILTER (WHERE EXISTS (SELECT 1 FROM dropship.dropship_rma_items i
    WHERE i.rma_id = p.rma_id AND i.created_at = p.requested_at)) AS same_clock_items,
  count(*) FILTER (WHERE EXISTS (SELECT 1 FROM dropship.dropship_rma_items i
    WHERE i.rma_id = p.rma_id AND i.source = 'manual_exception')) AS manual_item_exceptions,
  count(*) FILTER (WHERE EXISTS (SELECT 1 FROM dropship.dropship_rma_inspections i WHERE i.rma_id = p.rma_id)) AS inspections,
  count(*) FILTER (WHERE EXISTS (SELECT 1 FROM dropship.dropship_carrier_claims x WHERE x.rma_id = p.rma_id)) AS claims,
  count(*) FILTER (WHERE EXISTS (SELECT 1 FROM dropship.dropship_insurance_pool_ledger x WHERE x.rma_id = p.rma_id)) AS pool_entries,
  count(*) FILTER (WHERE EXISTS (SELECT 1 FROM wallet w WHERE w.stop_id = p.stop_id AND w.rma_id = p.rma_id
    AND NOT w.owner_conflict)) AS wallet_entries,
  count(*) FILTER (WHERE EXISTS (SELECT 1 FROM wallet w WHERE w.stop_id = p.stop_id AND w.rma_id = p.rma_id
    AND w.owner_conflict)) AS wallet_owner_conflicts,
  count(*) FILTER (WHERE intake_oms IS NOT NULL) AS intake_oms_links,
  count(*) FILTER (WHERE return_oms IS NOT NULL) AS return_oms_links,
  count(*) FILTER (WHERE return_oms <> intake_oms) AS conflicting_oms,
  count(*) FILTER (WHERE EXISTS (SELECT 1 FROM oms.oms_orders o WHERE o.id IN (p.intake_oms,p.return_oms))) AS retained_oms,
  count(*) FILTER (WHERE EXISTS (SELECT 1 FROM dropship.dropship_audit_events a
    WHERE a.entity_type = 'dropship_order_intake' AND a.entity_id = p.entity_id
      AND a.vendor_id = p.vendor_id AND a.event_type = 'order_accepted')) AS acceptance_audits,
  count(*) FILTER (WHERE EXISTS (SELECT 1 FROM returns.return_cases c JOIN returns.return_case_vendor_settlements v
    ON v.return_case_id = c.id WHERE c.oms_order_id IN (p.intake_oms,p.return_oms))) AS oms_settlement_leads,
  count(*) FILTER (WHERE EXISTS (SELECT 1 FROM history h WHERE h.stop_id = p.stop_id AND h.rma_id = p.rma_id
    AND h.event_type = 'rma_created')) AS creation_audits,
  count(*) FILTER (WHERE EXISTS (SELECT 1 FROM history h WHERE h.stop_id = p.stop_id AND h.rma_id = p.rma_id
    AND h.event_type = 'rma_created_from_channel_return')) AS channel_creation_audits,
  count(*) FILTER (WHERE EXISTS (SELECT 1 FROM history h WHERE h.stop_id = p.stop_id AND h.rma_id = p.rma_id
    AND h.event_type IN ('rma_created','rma_created_from_channel_return') AND h.created_at = p.requested_at
    AND h.payload->>'rmaNumber' = p.rma_number AND h.payload->>'idempotencyKey' = p.idempotency_key)) AS matching_creation_keys,
  count(*) FILTER (WHERE EXISTS (SELECT 1 FROM history h WHERE h.stop_id = p.stop_id AND h.rma_id = p.rma_id
    AND h.event_type = 'rma_closed_by_qa_test_reset')) AS reset_closure_audits,
  count(*) FILTER (WHERE EXISTS (SELECT 1 FROM history h WHERE h.stop_id = p.stop_id AND h.rma_id = p.rma_id
    AND h.event_type <> 'rma_closed_by_qa_test_reset')) AS other_rma_audits,
  count(*) FILTER (WHERE b.before_stop) AS updates_before_stop,
  count(*) FILTER (WHERE b.after_stop) AS updates_after_stop,
  count(*) FILTER (WHERE b.keyed_before) AS keyed_updates_before_stop,
  count(*) FILTER (WHERE b.keyed_after) AS keyed_updates_after_stop,
  count(*) FILTER (WHERE b.unverified_update) AS updates_without_unique_status_audit,
  count(*) FILTER (WHERE b.received_update) AS received_update_at_clock,
  count(*) FILTER (WHERE b.admin_receipt) AS keyed_admin_received_before_stop,
  count(*) FILTER (WHERE b.system_receipt) AS keyed_system_received_before_stop,
  count(*) FILTER (WHERE b.keyed_in_transit) AS keyed_in_transit_before_stop,
  count(*) FILTER (WHERE x.candidates > 1) AS ambiguous_reset_commands,
  count(*) FILTER (WHERE x.candidates = 1 AND x.matched_closure) AS matching_reset_closures
FROM owned p LEFT JOIN reset x USING (stop_id,rma_id)
LEFT JOIN status_evidence b USING (stop_id,rma_id);
ROLLBACK;
