-- Warehouse configuration is explicit; never infer a feeder or backfill existing
-- locations. Serialize location edits and new/reassigned replen work on the
-- destination row so a stale pre-edit planner cannot admit the wrong source.
-- Bounded lock acquisition, no table rewrite/backfill.
SET LOCAL lock_timeout = '1s';

CREATE FUNCTION warehouse.guard_designated_replenishment_feeder()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  feeder warehouse.warehouse_locations%ROWTYPE;
  changed_parent boolean;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.parent_location_id IS NOT NULL OR EXISTS (SELECT 1 FROM warehouse.warehouse_locations child WHERE child.parent_location_id = OLD.id) THEN
      RAISE EXCEPTION 'Clear the designated replenishment feeder relationship before deleting this location.'
        USING ERRCODE = '23514', CONSTRAINT = 'warehouse_replen_feeder_in_use';
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'INSERT' THEN
    changed_parent := NEW.parent_location_id IS NOT NULL;
  ELSE
    changed_parent := NEW.parent_location_id IS DISTINCT FROM OLD.parent_location_id;
    IF (NEW.id, NEW.warehouse_id, NEW.location_type, NEW.is_active, NEW.is_pickable)
      IS DISTINCT FROM (OLD.id, OLD.warehouse_id, OLD.location_type, OLD.is_active, OLD.is_pickable)
      AND EXISTS (SELECT 1 FROM warehouse.warehouse_locations child WHERE child.parent_location_id = OLD.id)
      AND (NEW.id IS DISTINCT FROM OLD.id OR NEW.warehouse_id IS DISTINCT FROM OLD.warehouse_id OR NEW.location_type IS DISTINCT FROM 'reserve'
        OR NEW.is_active IS DISTINCT FROM 1 OR NEW.is_pickable IS DISTINCT FROM 0) THEN
      RAISE EXCEPTION 'Clear this reserve bin as a designated feeder before making it inactive, pickable, or moving it to another warehouse.'
        USING ERRCODE = '23514', CONSTRAINT = 'warehouse_replen_feeder_in_use';
    END IF;
    -- Unrelated metadata (including independent cycle-count freeze changes)
    -- does not revalidate/clear the link or touch replenishment work.
    IF NOT changed_parent AND (NEW.id, NEW.warehouse_id, NEW.location_type, NEW.is_active, NEW.is_pickable)
      IS NOT DISTINCT FROM (OLD.id, OLD.warehouse_id, OLD.location_type, OLD.is_active, OLD.is_pickable) THEN
      RETURN NEW;
    END IF;

    IF changed_parent THEN
      IF OLD.cycle_count_freeze_id IS NOT NULL THEN
        RAISE EXCEPTION 'This pick bin is frozen for cycle count. Resolve that count before changing its feeder.'
          USING ERRCODE = '23514', CONSTRAINT = 'warehouse_replen_feeder_frozen';
      END IF;
      -- The owner locks the destination FOR UPDATE before checking these
      -- rows. The task trigger below takes FOR SHARE before admission.
      IF EXISTS (SELECT 1 FROM inventory.replen_tasks task
          WHERE task.to_location_id = OLD.id AND task.status IN ('pending','assigned','in_progress','blocked')) THEN
        RAISE EXCEPTION 'Resolve the existing replenishment tasks for this pick bin before changing its feeder.'
          USING ERRCODE = '23514', CONSTRAINT = 'warehouse_replen_feeder_active_work';
      END IF;
      IF EXISTS (SELECT 1 FROM inventory.availability_claim_operations op
          WHERE op.output_location_id = OLD.id
            AND op.status IN ('pending','ready','executing','failed')
            AND op.executed_executions + op.released_executions < op.planned_executions) THEN
        RAISE EXCEPTION 'This pick bin has an outstanding inventory transformation claim. Finish that work before changing its feeder.'
          USING ERRCODE = '23514', CONSTRAINT = 'warehouse_replen_feeder_active_claim';
      END IF;
    END IF;
  END IF;

  IF NEW.parent_location_id IS NULL THEN
    RETURN NEW;
  END IF;
  IF NEW.id = NEW.parent_location_id OR NEW.warehouse_id IS NULL OR NEW.location_type IS DISTINCT FROM 'pick'
    OR NEW.is_active IS DISTINCT FROM 1 OR NEW.is_pickable IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'Only an active pick bin can have a designated replenishment feeder; it cannot feed itself.'
      USING ERRCODE = '23514', CONSTRAINT = 'warehouse_replen_feeder_invalid_destination';
  END IF;

  SELECT * INTO feeder FROM warehouse.warehouse_locations WHERE id = NEW.parent_location_id FOR SHARE;
  IF NOT FOUND OR feeder.warehouse_id IS DISTINCT FROM NEW.warehouse_id
    OR feeder.location_type IS DISTINCT FROM 'reserve' OR feeder.is_active IS DISTINCT FROM 1
    OR feeder.is_pickable IS DISTINCT FROM 0 OR feeder.parent_location_id IS NOT NULL THEN
    RAISE EXCEPTION 'The designated feeder must be an active non-pickable reserve bin in the same warehouse.'
      USING ERRCODE = '23514', CONSTRAINT = 'warehouse_replen_feeder_invalid_source';
  END IF;
  IF changed_parent AND (NEW.cycle_count_freeze_id IS NOT NULL OR feeder.cycle_count_freeze_id IS NOT NULL) THEN
    RAISE EXCEPTION 'A location in this feeder pairing is frozen for cycle count.'
      USING ERRCODE = '23514', CONSTRAINT = 'warehouse_replen_feeder_frozen';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER guard_designated_replenishment_feeder
  BEFORE INSERT OR UPDATE OF id, parent_location_id, warehouse_id, location_type, is_active, is_pickable OR DELETE
  ON warehouse.warehouse_locations
  FOR EACH ROW EXECUTE FUNCTION warehouse.guard_designated_replenishment_feeder();

CREATE FUNCTION inventory.guard_replenishment_task_designated_feeder()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  feeder_id integer;
BEGIN
  -- Pallet-drop flows use independently authorized pallet sources. A blocked
  -- zero-quantity discrepancy records evidence but cannot transfer inventory.
  IF NEW.replen_method = 'pallet_drop' OR NEW.qty_source_units <= 0
      OR NEW.status NOT IN ('pending','assigned','in_progress','blocked') THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND (NEW.from_location_id, NEW.to_location_id, NEW.replen_method, NEW.qty_source_units)
      IS NOT DISTINCT FROM (OLD.from_location_id, OLD.to_location_id, OLD.replen_method, OLD.qty_source_units)
      AND NEW.status IS NOT DISTINCT FROM OLD.status
      AND OLD.status IN ('pending','assigned','in_progress','blocked') THEN
    RETURN NEW;
  END IF;

  SELECT parent_location_id INTO feeder_id
    FROM warehouse.warehouse_locations WHERE id = NEW.to_location_id FOR SHARE;
  IF feeder_id IS NOT NULL AND NEW.from_location_id IS DISTINCT FROM feeder_id THEN
    RAISE EXCEPTION 'The replenishment source does not match the designated reserve bin. Refresh the plan.'
      USING ERRCODE = '23514', CONSTRAINT = 'inventory_replen_task_designated_feeder_mismatch';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER guard_replenishment_task_designated_feeder
  BEFORE INSERT OR UPDATE OF from_location_id, to_location_id, replen_method, qty_source_units, status
  ON inventory.replen_tasks FOR EACH ROW
  EXECUTE FUNCTION inventory.guard_replenishment_task_designated_feeder();