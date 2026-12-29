-- Independent bounded historical scan cursors; no change to shipment, retry,
-- order or ledger tables, no backfill, compatible with old application release.
SET LOCAL lock_timeout = '1s';
CREATE TABLE oms.channel_writeback_scan_checkpoint (
  provider text PRIMARY KEY CHECK (provider IN ('shopify', 'ebay')),
  after_shipment_id integer NOT NULL CHECK (after_shipment_id >= 0),
  through_shipment_id integer NOT NULL CHECK (through_shipment_id >= after_shipment_id),
  updated_at timestamptz NOT NULL DEFAULT NOW()
);
