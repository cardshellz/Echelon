-- One order-local generation, rotated transactionally by every assignment writer.
ALTER TABLE wms.orders ADD COLUMN IF NOT EXISTS picking_assignment_revision bigint NOT NULL DEFAULT 0;

CREATE OR REPLACE FUNCTION wms.rotate_picking_assignment_revision()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  IF NEW.assigned_picker_id IS DISTINCT FROM OLD.assigned_picker_id
     OR NEW.started_at IS DISTINCT FROM OLD.started_at
     OR NEW.warehouse_id IS DISTINCT FROM OLD.warehouse_id THEN
    NEW.picking_assignment_revision := OLD.picking_assignment_revision + 1;
  ELSE
    NEW.picking_assignment_revision := OLD.picking_assignment_revision;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS rotate_picking_assignment_revision ON wms.orders;
CREATE TRIGGER rotate_picking_assignment_revision
BEFORE UPDATE ON wms.orders
FOR EACH ROW EXECUTE FUNCTION wms.rotate_picking_assignment_revision();
