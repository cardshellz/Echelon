-- A placed order can progress without claiming an email, a supplier
-- acknowledgment, or an externally sent document. Existing rows are unchanged.
ALTER TABLE procurement.purchase_orders
  DROP CONSTRAINT IF EXISTS po_physical_status_chk,
  ADD CONSTRAINT po_physical_status_chk CHECK (physical_status IN (
    'draft', 'placed', 'sent', 'acknowledged', 'shipped', 'in_transit',
    'arrived', 'receiving', 'received', 'cancelled', 'short_closed'
  ));

-- Keep the original evidence rules for every transport and resolution.
-- A skip may reference the internally approved copy but never delivery proof.
ALTER TABLE procurement.po_dispatch_actions
  DROP CONSTRAINT po_dispatch_actions_kind_check,
  DROP CONSTRAINT po_dispatch_actions_check,
  ADD CONSTRAINT po_dispatch_actions_kind_check CHECK (
    kind IN ('approve_copy','skip_sending','email','external','resolve_sent','resolve_failed','delivered')
  ),
  ADD CONSTRAINT po_dispatch_actions_check CHECK (CASE kind
    WHEN 'skip_sending' THEN email_id IS NULL AND external_id IS NULL AND intent IS NULL AND evidence_reference IS NULL
    WHEN 'approve_copy' THEN document_id IS NOT NULL AND email_id IS NULL AND external_id IS NULL AND intent IS NULL AND evidence_reference IS NULL
    WHEN 'email' THEN document_id IS NOT NULL AND email_id IS NOT NULL AND external_id IS NULL AND intent IS NOT NULL AND evidence_reference IS NULL
    WHEN 'external' THEN document_id IS NOT NULL AND email_id IS NULL AND external_id IS NULL AND intent IS NOT NULL AND evidence_reference IS NOT NULL
    ELSE document_id IS NULL AND intent IS NULL AND evidence_reference IS NOT NULL AND
      ((email_id IS NOT NULL AND external_id IS NULL) OR (kind='delivered' AND email_id IS NULL AND external_id IS NOT NULL))
    END);

CREATE UNIQUE INDEX po_dispatch_skip_once ON procurement.po_dispatch_actions(purchase_order_id)
  WHERE kind = 'skip_sending';
