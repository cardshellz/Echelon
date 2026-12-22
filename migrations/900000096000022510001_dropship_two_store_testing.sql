-- Testing includes one eBay and one Shopify store on the regular paid plan.
-- B04 owns the later monthly add-on. Do not lower an occupied limit or
-- initiate a billing change when this release is rolled back or replayed.
SET LOCAL lock_timeout = '2s';

ALTER TABLE dropship.dropship_vendors
  ALTER COLUMN included_store_connections SET DEFAULT 2;

-- Only the former standard allowance changes. Preserve higher allowances,
-- membership standing, stored grants and payment terms. Audit atomically.
WITH upgraded AS (
  UPDATE dropship.dropship_vendors
     SET included_store_connections = 2, updated_at = CURRENT_TIMESTAMP
   WHERE included_store_connections = 1
  RETURNING id, included_store_connections, updated_at
)
INSERT INTO dropship.dropship_audit_events
  (vendor_id, entity_type, entity_id, event_type, actor_type, actor_id, severity, payload, created_at)
SELECT id, 'dropship_vendor', id::text, 'vendor_store_allowance_changed',
       'system', 'migration:900000096000022510001', 'info',
       jsonb_build_object(
         'reason', 'two_store_testing',
         'before', jsonb_build_object('includedStoreConnections', 1),
         'after', jsonb_build_object('includedStoreConnections', included_store_connections)
       ), updated_at
  FROM upgraded;
