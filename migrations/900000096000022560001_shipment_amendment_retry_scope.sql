-- The previous key (topic, shipmentId) rejected a second line or append batch
-- in the same shipment, rolling back the entire coverage transaction. Keep
-- every queued row, including pending work from the previous worker version.
-- The migration runner commits the index swap as a single transaction.
CREATE UNIQUE INDEX uq_webhook_retry_pending_quantity_amend
  ON oms.webhook_retry_queue ((payload->>'shipmentId'), (payload->>'shipmentItemId'))
  WHERE status = 'pending' AND provider = 'internal'
    AND topic = 'shipping_engine_shipment_quantity_amend';

-- The append writer and dispatcher both use a sorted, unique item set.
CREATE UNIQUE INDEX uq_webhook_retry_pending_append_amend
  ON oms.webhook_retry_queue ((payload->>'shipmentId'), (payload->>'amendmentKey'))
  WHERE status = 'pending' AND provider = 'internal'
    AND topic = 'shipping_engine_shipment_amend';

-- Keep shipment-level uniqueness for every other provider and topic. Retain
-- the original index name because existing tracking writers recognize it.
CREATE UNIQUE INDEX uq_webhook_retry_pending_ordinary_shipment
  ON oms.webhook_retry_queue (topic, (payload->>'shipmentId'))
  WHERE status = 'pending' AND payload->>'shipmentId' IS NOT NULL
    AND NOT (provider = 'internal' AND topic IN (
      'shipping_engine_shipment_quantity_amend', 'shipping_engine_shipment_amend'
    ));

DROP INDEX oms.uq_webhook_retry_queue_pending_dedup;
ALTER INDEX oms.uq_webhook_retry_pending_ordinary_shipment
  RENAME TO uq_webhook_retry_queue_pending_dedup;
