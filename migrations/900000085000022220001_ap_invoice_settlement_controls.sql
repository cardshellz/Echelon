-- An AP work list reads its invoice lines and the sibling invoices using
-- those same purchase lines. Both directions must remain indexed.
CREATE INDEX IF NOT EXISTS vendor_invoice_lines_bill_match_idx
  ON procurement.vendor_invoice_lines(vendor_invoice_id, purchase_order_line_id);
CREATE INDEX IF NOT EXISTS vendor_invoice_lines_order_match_idx
  ON procurement.vendor_invoice_lines(purchase_order_line_id, vendor_invoice_id)
  WHERE purchase_order_line_id IS NOT NULL;

-- A scoped approval grant cannot authorize a held-payment exception.
-- RETURNING also prevents a rerun from restoring a revoked override.
WITH installed AS (
  INSERT INTO identity.auth_permissions(resource, action, description, category)
  VALUES ('purchasing', 'override_disputed_payment', 'Pay an exact held invoice amount with a recorded reason', 'purchasing')
  ON CONFLICT(resource, action) DO NOTHING RETURNING id
)
INSERT INTO identity.auth_role_permissions(role_id, permission_id)
SELECT role.id, installed.id
FROM identity.auth_roles role
CROSS JOIN installed
WHERE role.is_system = 1 AND role.name = 'Administrator'
  AND EXISTS (
    SELECT 1 FROM identity.auth_role_permissions grant_row
    JOIN identity.auth_permissions permission ON permission.id = grant_row.permission_id
    WHERE grant_row.role_id = role.id AND grant_row.constraints IS NULL
      AND permission.resource = 'purchasing' AND permission.action = 'approve'
  )
ON CONFLICT(role_id, permission_id) DO NOTHING;

-- The exception belongs to one payment and cannot be spent a second time.
-- Keep its evidence even if the payment is later voided.
CREATE OR REPLACE FUNCTION procurement.protect_ap_dispute_override_history()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE event_name CONSTANT text := 'ap_ledger.disputed_payment_override';
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    IF EXISTS (SELECT 1 FROM public.audit_events WHERE action = event_name) THEN
      RAISE EXCEPTION 'Cannot truncate disputed payment history' USING ERRCODE = '23514';
    END IF;
    RETURN NULL;
  END IF;
  IF OLD.action = event_name OR (TG_OP = 'UPDATE' AND NEW.action = event_name) THEN
    RAISE EXCEPTION 'Disputed payment history is immutable' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'UPDATE' THEN RETURN NEW; END IF;
  RETURN OLD;
END $$;
DROP TRIGGER IF EXISTS ap_dispute_override_history_guard ON public.audit_events;
CREATE TRIGGER ap_dispute_override_history_guard BEFORE UPDATE OR DELETE ON public.audit_events
  FOR EACH ROW EXECUTE FUNCTION procurement.protect_ap_dispute_override_history();
DROP TRIGGER IF EXISTS ap_dispute_override_truncate_guard ON public.audit_events;
CREATE TRIGGER ap_dispute_override_truncate_guard BEFORE TRUNCATE ON public.audit_events
  FOR EACH STATEMENT EXECUTE FUNCTION procurement.protect_ap_dispute_override_history();
