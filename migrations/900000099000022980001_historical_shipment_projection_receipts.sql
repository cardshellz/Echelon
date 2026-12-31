-- Durable one-header/one-package reviewed historical projection receipt.
-- No source data backfill, provider work, or automatic repair.
CREATE TABLE wms.historical_shipment_projection_receipts (
  shipment_id integer PRIMARY KEY CHECK (shipment_id > 0),
  physical_shipment_id bigint NOT NULL UNIQUE CHECK (physical_shipment_id > 0),
  label_id bigint NOT NULL UNIQUE CHECK (label_id > 0),
  carrier_command_id bigint NOT NULL UNIQUE CHECK (carrier_command_id > 0),
  review_hash varchar(64) NOT NULL CHECK (review_hash ~ '^[a-f0-9]{64}$'),
  evidence jsonb NOT NULL CHECK (jsonb_typeof(evidence) = 'object'),
  committed_at timestamptz NOT NULL
);
COMMENT ON TABLE wms.historical_shipment_projection_receipts IS
  'Exact reviewed WMS compatibility header projection only; immutable package/carrier evidence, not an inventory or provider dispatch receipt.';
