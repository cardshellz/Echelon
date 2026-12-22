-- A receipt for a verified Shopify test order only. No payload, credentials,
-- payment state or reference to an actionable intake, shipment or wallet.
SET LOCAL lock_timeout = '2s';

CREATE TABLE dropship.dropship_shopify_test_orders (
  vendor_id integer NOT NULL REFERENCES dropship.dropship_vendors(id),
  store_connection_id integer NOT NULL,
  shop_id text NOT NULL CHECK (shop_id ~ '^[1-9][0-9]{0,19}$'),
  shop_domain text NOT NULL CHECK (shop_domain ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$'),
  external_order_id text NOT NULL CHECK (external_order_id ~ '^gid://shopify/Order/[1-9][0-9]{0,19}$'),
  lines jsonb NOT NULL CHECK (jsonb_typeof(lines) = 'array' AND jsonb_array_length(lines) BETWEEN 1 AND 100),
  received_at timestamptz NOT NULL,
  FOREIGN KEY (store_connection_id, vendor_id)
    REFERENCES dropship.dropship_store_connections(id, vendor_id),
  -- Both webhook topics and subsequent installations share this identity.
  PRIMARY KEY (shop_id, external_order_id)
);

CREATE INDEX dropship_shopify_test_orders_recent_idx
  ON dropship.dropship_shopify_test_orders (vendor_id, received_at DESC, shop_id, external_order_id);
