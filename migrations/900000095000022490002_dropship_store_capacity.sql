-- Existing allowances stay unchanged. One active account per platform, with
-- total occupancy bounded by the vendor's included store count.
SET LOCAL lock_timeout = '2s';

CREATE UNIQUE INDEX dropship_store_conn_active_vendor_platform_idx
  ON dropship.dropship_store_connections (vendor_id, platform)
  WHERE status IN ('connected','needs_reauth','refresh_failed','grace_period','paused');

CREATE FUNCTION dropship.check_store_capacity() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  owner_id integer;
  capacity integer;
BEGIN
  IF TG_TABLE_NAME = 'dropship_vendors' THEN
    owner_id := NEW.id;
    capacity := NEW.included_store_connections;
  ELSE
    -- A transition between occupied statuses does not acquire another slot.
    IF TG_OP = 'UPDATE' AND OLD.vendor_id = NEW.vendor_id AND OLD.status <> 'disconnected' THEN
      RETURN NEW;
    END IF;
    owner_id := NEW.vendor_id;
    -- Serialize acquisitions against each other and against allowance changes.
    -- A new row version also forces stale REPEATABLE READ writers to retry.
    UPDATE dropship.dropship_vendors
    SET included_store_connections = included_store_connections
    WHERE id = owner_id
    RETURNING included_store_connections INTO STRICT capacity;
  END IF;

  IF (SELECT count(*) FROM dropship.dropship_store_connections
      WHERE vendor_id = owner_id AND status <> 'disconnected') > capacity THEN
    RAISE EXCEPTION 'Dropship vendor % exceeds its store allowance', owner_id
      USING ERRCODE = '23514', CONSTRAINT = 'dropship_store_capacity_chk';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER dropship_store_capacity_acquire
AFTER INSERT OR UPDATE OF vendor_id, status ON dropship.dropship_store_connections
FOR EACH ROW WHEN (NEW.status <> 'disconnected')
EXECUTE FUNCTION dropship.check_store_capacity();

CREATE TRIGGER dropship_store_capacity_reduce
AFTER UPDATE OF included_store_connections ON dropship.dropship_vendors
FOR EACH ROW WHEN (NEW.included_store_connections < OLD.included_store_connections)
EXECUTE FUNCTION dropship.check_store_capacity();

DROP INDEX dropship.dropship_store_conn_active_vendor_idx;
