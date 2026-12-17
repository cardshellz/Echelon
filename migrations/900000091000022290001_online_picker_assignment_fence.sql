-- Keep read-only orders queries running. Bound lock queueing on both hot tables.
SET LOCAL lock_timeout = '1s';
CREATE TABLE wms.order_picking_assignment_revisions (
  order_id integer PRIMARY KEY,
  revision bigint NOT NULL CHECK (revision > 0)
);

CREATE FUNCTION wms.capture_order_picking_assignment_revision()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  INSERT INTO wms.order_picking_assignment_revisions AS current_revision (order_id, revision)
  VALUES (NEW.id, 1)
  ON CONFLICT (order_id) DO UPDATE SET revision = current_revision.revision + 1;
  RETURN NEW;
END;
$$;

-- Do not ask existing narrowly granted orders writers for side-table DML.
REVOKE ALL ON FUNCTION wms.capture_order_picking_assignment_revision() FROM PUBLIC;

-- Existing installations of #2228 retain their original column and generations.
-- New installations don't alter wms.orders. CREATE TRIGGER conflicts with
-- orders writers, but not with the long read-only queries that blocked #2228.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = 'wms.orders'::regclass AND attname = 'picking_assignment_revision' AND NOT attisdropped
  ) THEN
    CREATE TRIGGER capture_order_picking_assignment_revision
      AFTER UPDATE OF assigned_picker_id, started_at, warehouse_id ON wms.orders
      FOR EACH ROW WHEN (
        NEW.assigned_picker_id IS DISTINCT FROM OLD.assigned_picker_id
        OR NEW.started_at IS DISTINCT FROM OLD.started_at
        OR NEW.warehouse_id IS DISTINCT FROM OLD.warehouse_id
      )
      EXECUTE FUNCTION wms.capture_order_picking_assignment_revision();
  ELSIF NOT EXISTS (
    SELECT 1 FROM pg_trigger WHERE tgrelid = 'wms.orders'::regclass
      AND tgname = 'rotate_picking_assignment_revision' AND tgenabled IN ('O', 'A') AND NOT tgisinternal
  ) THEN
    RAISE EXCEPTION 'Existing picker assignment column has no enabled generation trigger';
  END IF;
END;
$$;

CREATE FUNCTION wms.current_order_picking_assignment_revision(id integer)
RETURNS text LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT COALESCE(to_jsonb(o)->>'picking_assignment_revision', r.revision::text, '0')
  FROM wms.orders o LEFT JOIN wms.order_picking_assignment_revisions r ON r.order_id = o.id
  WHERE o.id = $1;
$$;

-- Acquire any orders trigger lock before the command-table lock, matching
-- the physical picker writer order. Readers on wms.orders stay compatible.
ALTER TABLE wms.picking_commands ADD COLUMN assignment_revision bigint CHECK (assignment_revision >= 0);
