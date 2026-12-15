-- Additive. Historical audit rows are not authoritative transfer allocations.
-- Do not infer credit, write historical stock or alter existing completed lines.
-- Depends on 0719_warehouse_operation_owners.sql. Existing manual transfers
-- need no claim and older callers can continue to omit this nullable column.
ALTER TABLE inventory.transfer_followups ADD COLUMN IF NOT EXISTS putaway_claimed_until timestamptz;

-- A worker from before this release sends every transfer through manual
-- replenishment credit. Fail that transaction closed during a rolling deploy.
CREATE OR REPLACE FUNCTION inventory.guard_directed_putaway_credit()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM inventory.inventory_transactions
      WHERE id = NEW.transfer_id AND reference_type = 'receiving_putaway') THEN
    RAISE EXCEPTION 'Directed putaway cannot also earn manual replenishment credit' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS guard_directed_putaway_credit ON inventory.replen_transfer_credits;
CREATE TRIGGER guard_directed_putaway_credit BEFORE INSERT OR UPDATE ON inventory.replen_transfer_credits
  FOR EACH ROW EXECUTE FUNCTION inventory.guard_directed_putaway_credit();

CREATE TABLE IF NOT EXISTS procurement.putaway_movement_allocations (
  transfer_id integer PRIMARY KEY REFERENCES inventory.inventory_transactions(id),
  audit_id bigint NOT NULL UNIQUE REFERENCES public.audit_events(id),
  receiving_line_id integer NOT NULL REFERENCES procurement.receiving_lines(id),
  command_key text NOT NULL UNIQUE,
  task_version text NOT NULL,
  request_hash text NOT NULL,
  variant_quantity integer NOT NULL,
  actor text NOT NULL,
  occurred_at timestamptz NOT NULL,
  result jsonb NOT NULL,
  CONSTRAINT putaway_positive_quantity CHECK (variant_quantity > 0),
  CONSTRAINT putaway_valid_actor CHECK (btrim(actor) <> ''),
  CONSTRAINT putaway_valid_command_key CHECK (command_key ~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{7,199}$'),
  CONSTRAINT putaway_valid_versions CHECK (task_version ~ '^[a-f0-9]{64}$' AND request_hash ~ '^[a-f0-9]{64}$')
);
CREATE UNIQUE INDEX IF NOT EXISTS putaway_movement_line_version
  ON procurement.putaway_movement_allocations(receiving_line_id, task_version);

CREATE OR REPLACE FUNCTION procurement.guard_putaway_allocation()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'Putaway allocations are immutable' USING ERRCODE = '23514';
  END IF;
  -- The referenced movement, original receipt lot, line and audit must agree.
  -- A different transfer (even for the same SKU and quantity) is not credit.
  IF NOT EXISTS (
    SELECT 1 FROM inventory.inventory_transactions t
    JOIN procurement.receiving_lines l ON l.id = NEW.receiving_line_id
    JOIN inventory.inventory_transactions r ON r.receiving_line_id = l.id
      AND r.transaction_type = 'receipt' AND r.voided_at IS NULL
      AND r.to_location_id = l.putaway_location_id AND r.product_variant_id = l.product_variant_id
      AND r.inventory_lot_id = t.inventory_lot_id
    JOIN public.audit_events e ON e.id = NEW.audit_id
      AND e.actor = NEW.actor AND e.action = 'procurement.receiving.putaway_moved'
      AND e.target = ('receiving-line:' || l.id::text)
      AND e.context->>'commandKey' = NEW.command_key
      AND e.changes->>'transferReceiptId' = t.id::text
      AND e.changes->>'movedQty' = NEW.variant_quantity::text
    WHERE t.id = NEW.transfer_id AND t.transaction_type = 'transfer' AND t.voided_at IS NULL
      AND t.reference_type = 'receiving_putaway' AND t.reference_id = NEW.request_hash
      AND t.user_id = NEW.actor AND t.variant_qty_delta = NEW.variant_quantity
      AND t.product_variant_id = l.product_variant_id AND t.units_per_variant_snapshot = l.units_per_variant_snapshot
      AND t.from_location_id = l.putaway_location_id AND t.to_location_id <> t.from_location_id
      AND l.putaway_complete = 0
      AND NEW.result @> jsonb_build_object('transferReceiptId', t.id, 'commandKey', NEW.command_key,
        'taskVersion', NEW.task_version, 'receivingLineId', l.id, 'receivingOrderId', l.receiving_order_id,
        'fromLocationId', t.from_location_id, 'toLocationId', t.to_location_id, 'movedQty', NEW.variant_quantity)
  ) THEN
    RAISE EXCEPTION 'Putaway allocation lacks matching movement evidence' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS guard_putaway_allocation ON procurement.putaway_movement_allocations;
CREATE TRIGGER guard_putaway_allocation BEFORE INSERT OR UPDATE OR DELETE ON procurement.putaway_movement_allocations
  FOR EACH ROW EXECUTE FUNCTION procurement.guard_putaway_allocation();
DROP TRIGGER IF EXISTS guard_putaway_truncate ON procurement.putaway_movement_allocations;
CREATE TRIGGER guard_putaway_truncate BEFORE TRUNCATE ON procurement.putaway_movement_allocations
  FOR EACH STATEMENT EXECUTE FUNCTION procurement.guard_putaway_allocation();

-- Reversal completions have no new transfer, so no allocation FK protects
-- their evidence. Keep both kinds of completion and legacy holds immutable.
CREATE OR REPLACE FUNCTION procurement.guard_putaway_audit()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  protected_actions CONSTANT text[] := ARRAY[
    'procurement.receiving.putaway_moved',
    'procurement.receiving.putaway_resolved_by_reversal'
  ];
BEGIN
  IF OLD.action = ANY(protected_actions)
    OR (TG_OP = 'UPDATE' AND NEW.action = ANY(protected_actions)) THEN
    RAISE EXCEPTION 'Putaway audit records are immutable' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS guard_putaway_audit ON public.audit_events;
CREATE TRIGGER guard_putaway_audit BEFORE UPDATE OR DELETE ON public.audit_events
  FOR EACH ROW EXECUTE FUNCTION procurement.guard_putaway_audit();
