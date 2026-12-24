-- Sparse WMS owner marker. No rewrite/backfill of the hot order_items table.
-- Fail instead of queuing behind long writers; old app writes remain valid.
SET LOCAL lock_timeout = '1s';
CREATE TABLE wms.current_short_pick_receipts (
  order_item_id integer PRIMARY KEY,
  command_key text NOT NULL
);

CREATE FUNCTION wms.invalidate_short_pick_receipt()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    DELETE FROM wms.current_short_pick_receipts WHERE order_item_id = OLD.id;
    RETURN OLD;
  END IF;
  -- Ordinary picker progress does not create a marker or touch this table.
  -- A line leaving short (or changing shorted custody/identity) invalidates
  -- its previous command even if the line later returns to identical values.
  DELETE FROM wms.current_short_pick_receipts WHERE order_item_id IN (OLD.id, NEW.id);
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION wms.invalidate_short_pick_receipt() FROM PUBLIC;

CREATE TRIGGER invalidate_short_pick_receipt_on_change
  AFTER UPDATE OF id, order_id, status, quantity, picked_quantity, fulfilled_quantity,
    sku, product_id, catalog_product_id, inventory_tracking, location, requires_shipping, on_hold, short_reason
  ON wms.order_items FOR EACH ROW WHEN (
    (OLD.status = 'short' OR NEW.status = 'short') AND (
      OLD.id IS DISTINCT FROM NEW.id OR OLD.order_id IS DISTINCT FROM NEW.order_id OR OLD.status IS DISTINCT FROM NEW.status
      OR OLD.quantity IS DISTINCT FROM NEW.quantity OR OLD.picked_quantity IS DISTINCT FROM NEW.picked_quantity
      OR OLD.fulfilled_quantity IS DISTINCT FROM NEW.fulfilled_quantity OR OLD.sku IS DISTINCT FROM NEW.sku
      OR OLD.product_id IS DISTINCT FROM NEW.product_id OR OLD.catalog_product_id IS DISTINCT FROM NEW.catalog_product_id
      OR OLD.inventory_tracking IS DISTINCT FROM NEW.inventory_tracking OR OLD.location IS DISTINCT FROM NEW.location
      OR OLD.requires_shipping IS DISTINCT FROM NEW.requires_shipping OR OLD.on_hold IS DISTINCT FROM NEW.on_hold
      OR OLD.short_reason IS DISTINCT FROM NEW.short_reason
    )
  ) EXECUTE FUNCTION wms.invalidate_short_pick_receipt();
CREATE TRIGGER invalidate_short_pick_receipt_on_delete
  AFTER DELETE ON wms.order_items FOR EACH ROW WHEN (OLD.status = 'short')
  EXECUTE FUNCTION wms.invalidate_short_pick_receipt();
