-- The historical workflow only recorded dispatches for supplier credit.
-- Each replacement is proved by immutable dispatched lines in base pieces.
ALTER TABLE procurement.supplier_return_lines ADD COLUMN IF NOT EXISTS resolution text NOT NULL DEFAULT 'credit';
ALTER TABLE procurement.supplier_return_lines DROP CONSTRAINT IF EXISTS supplier_return_resolution;
ALTER TABLE procurement.supplier_return_lines ADD CONSTRAINT supplier_return_resolution CHECK(resolution IN ('credit','replacement'));
CREATE INDEX IF NOT EXISTS supplier_return_replacement_source_idx ON procurement.supplier_return_lines(receiving_line_id) WHERE resolution='replacement';
ALTER TABLE procurement.receiving_lines ADD COLUMN IF NOT EXISTS replacement_pieces integer NOT NULL DEFAULT 0;
ALTER TABLE procurement.receiving_lines DROP CONSTRAINT IF EXISTS receiving_line_replacement_balance;
ALTER TABLE procurement.receiving_lines ADD CONSTRAINT receiving_line_replacement_balance CHECK (
  replacement_pieces=0 OR (replacement_pieces>0 AND units_per_variant_snapshot IS NOT NULL
    AND replacement_pieces <= (received_qty::bigint-reversed_qty)*units_per_variant_snapshot));

CREATE OR REPLACE FUNCTION procurement.check_dispatched_replacement() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE source_id integer;
BEGIN
  IF TG_TABLE_NAME='receiving_lines' THEN source_id:=NEW.id;
  ELSE source_id:=NEW.receiving_line_id; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM procurement.receiving_lines l WHERE l.id=source_id
    AND l.replacement_pieces=(SELECT COALESCE(sum(r.base_pieces),0) FROM procurement.supplier_return_lines r
      WHERE r.receiving_line_id=l.id AND r.resolution='replacement')
    AND NOT EXISTS (SELECT 1 FROM procurement.supplier_return_lines r WHERE r.receiving_line_id=l.id AND r.resolution='replacement'
      AND (r.receiving_order_id IS DISTINCT FROM l.receiving_order_id
        OR r.purchase_order_line_id IS DISTINCT FROM l.purchase_order_line_id
        OR (r.source_snapshot#>>'{sourceProof,origin,inboundShipmentLineId}')::int IS DISTINCT FROM l.inbound_shipment_line_id))
  ) THEN RAISE EXCEPTION 'Replacement quantity differs from dispatched return evidence' USING ERRCODE='23514'; END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS supplier_return_replacement_proof ON procurement.supplier_return_lines;
CREATE CONSTRAINT TRIGGER supplier_return_replacement_proof AFTER INSERT ON procurement.supplier_return_lines
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.resolution='replacement')
  EXECUTE FUNCTION procurement.check_dispatched_replacement();
DROP TRIGGER IF EXISTS receiving_line_replacement_proof ON procurement.receiving_lines;
CREATE CONSTRAINT TRIGGER receiving_line_replacement_proof AFTER INSERT OR UPDATE ON procurement.receiving_lines
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.replacement_pieces<>0)
  EXECUTE FUNCTION procurement.check_dispatched_replacement();
CREATE OR REPLACE FUNCTION procurement.protect_dispatched_replacement() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.replacement_pieces < OLD.replacement_pieces THEN
    RAISE EXCEPTION 'Dispatched replacement history cannot be reduced' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS receiving_replacement_monotonic ON procurement.receiving_lines;
CREATE TRIGGER receiving_replacement_monotonic BEFORE UPDATE OF replacement_pieces ON procurement.receiving_lines
  FOR EACH ROW EXECUTE FUNCTION procurement.protect_dispatched_replacement();
CREATE OR REPLACE FUNCTION procurement.guard_replacement_credit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM procurement.supplier_return_lines WHERE id=NEW.supplier_return_line_id AND resolution='replacement') THEN
    RAISE EXCEPTION 'Replacement goods cannot receive a supplier credit' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS supplier_credit_no_replacement ON procurement.supplier_return_credit_entitlements;
CREATE TRIGGER supplier_credit_no_replacement BEFORE INSERT ON procurement.supplier_return_credit_entitlements
  FOR EACH ROW EXECUTE FUNCTION procurement.guard_replacement_credit();

-- Initial grants apply only to definitions first introduced by this migration.
-- Rerunning it cannot restore an administrator's revoked correction access.
WITH installed_receipt_permissions AS (
  INSERT INTO identity.auth_permissions(resource,action,description,category) VALUES
    ('purchasing','correct_receipts','Correct a posted receipt with inventory and purchasing evidence','purchasing'),
    ('purchasing','review_consumed_receipts','Confirm a correction after stock has been sold or consumed','purchasing')
  ON CONFLICT(resource,action) DO NOTHING
  RETURNING id
)
-- Never grant a power to a similarly named custom role or upgrade scoped grants.
INSERT INTO identity.auth_role_permissions(role_id,permission_id)
SELECT role.id,permission.id FROM identity.auth_roles role CROSS JOIN installed_receipt_permissions permission
WHERE role.name='Administrator' AND role.is_system=1
  AND 2=(SELECT count(DISTINCT (p.resource,p.action)) FROM identity.auth_role_permissions g
    JOIN identity.auth_permissions p ON p.id=g.permission_id WHERE g.role_id=role.id AND g.constraints IS NULL
    AND (p.resource,p.action) IN (('purchasing','approve'),('inventory','adjust')))
ON CONFLICT(role_id,permission_id) DO NOTHING;

CREATE OR REPLACE FUNCTION procurement.protect_receipt_correction_history()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE actions CONSTANT text[]:=ARRAY['procurement.receiving.receipt_corrected','procurement.purchasing.replacement_dispatched'];
BEGIN
  IF TG_OP='TRUNCATE' THEN
    IF EXISTS(SELECT 1 FROM public.audit_events WHERE action=ANY(actions)) THEN
      RAISE EXCEPTION 'Cannot truncate correction history' USING ERRCODE='23514';
    END IF;
    RETURN NULL;
  END IF;
  IF OLD.action=ANY(actions) OR (TG_OP='UPDATE' AND NEW.action=ANY(actions)) THEN
    RAISE EXCEPTION 'Correction history is immutable' USING ERRCODE='23514';
  END IF;
  IF TG_OP='UPDATE' THEN RETURN NEW; END IF;
  RETURN OLD;
END $$;
DROP TRIGGER IF EXISTS receipt_correction_history_guard ON public.audit_events;
CREATE TRIGGER receipt_correction_history_guard BEFORE UPDATE OR DELETE ON public.audit_events
  FOR EACH ROW EXECUTE FUNCTION procurement.protect_receipt_correction_history();
DROP TRIGGER IF EXISTS receipt_correction_truncate_guard ON public.audit_events;
CREATE TRIGGER receipt_correction_truncate_guard BEFORE TRUNCATE ON public.audit_events
  FOR EACH STATEMENT EXECUTE FUNCTION procurement.protect_receipt_correction_history();
