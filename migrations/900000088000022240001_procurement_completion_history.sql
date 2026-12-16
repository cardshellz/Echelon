-- A checkpoint records the decision observed at a single consistent snapshot.
-- Future changes append a successor. A historical decision never authorizes
-- a payment, a valuation or a fresh close. No legacy status is backfilled.
BEGIN;

CREATE TABLE IF NOT EXISTS procurement.po_completion_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  purchase_order_id integer NOT NULL REFERENCES procurement.purchase_orders(id) ON DELETE RESTRICT,
  previous_id bigint,
  source_version text NOT NULL CHECK (source_version ~ '^[0-9a-f]{64}$'),
  state text NOT NULL CHECK (state IN ('open', 'review_required', 'closed', 'cancelled')),
  physical text NOT NULL CHECK (physical IN ('open','review_required','complete','not_applicable')),
  financial text NOT NULL CHECK (financial IN ('open','review_required','complete','not_applicable')),
  costing text NOT NULL CHECK (costing IN ('open','review_required','complete','not_applicable')),
  valuation_approval_id bigint REFERENCES procurement.valuation_approvals(id) ON DELETE RESTRICT,
  evidence jsonb NOT NULL CHECK (jsonb_typeof(evidence) = 'object' AND
    evidence ?& ARRAY['workspaceVersion','settlementVersion','valuationVersion','approvalId','issueCodes']),
  actor_id text NOT NULL CHECK (btrim(actor_id) <> ''),
  trigger_kind text NOT NULL CHECK (trigger_kind IN ('automatic','requested','amendment')),
  observed_at timestamptz NOT NULL,
  UNIQUE (purchase_order_id, id),
  FOREIGN KEY (purchase_order_id, previous_id)
    REFERENCES procurement.po_completion_events(purchase_order_id, id) ON DELETE RESTRICT,
  CHECK (previous_id IS NULL OR previous_id < id),
  CHECK (state <> 'closed' OR (
    physical = 'complete' AND financial = 'complete' AND
    (costing = 'not_applicable' OR (costing = 'complete' AND valuation_approval_id IS NOT NULL)) AND
    (evidence->>'settlementVersion' ~ '^[0-9a-f]{64}$') IS TRUE AND
    (evidence->>'workspaceVersion' ~ '^[0-9a-f]{64}$') IS TRUE AND
    evidence->'issueCodes' = '[]'::jsonb
  ))
);
CREATE UNIQUE INDEX IF NOT EXISTS po_completion_successor_uidx
  ON procurement.po_completion_events (purchase_order_id, COALESCE(previous_id,0));

CREATE OR REPLACE FUNCTION procurement.guard_po_completion_event()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'PO completion history is immutable' USING ERRCODE = '23514';
  END IF;
  IF NEW.valuation_approval_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM procurement.valuation_approvals a
    WHERE a.id = NEW.valuation_approval_id AND a.purchase_order_id = NEW.purchase_order_id
      AND a.source_version = NEW.evidence->>'valuationVersion'
      AND a.id::text = NEW.evidence->>'approvalId'
  ) THEN
    RAISE EXCEPTION 'PO completion has inconsistent valuation evidence' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS guard_po_completion_event ON procurement.po_completion_events;
CREATE TRIGGER guard_po_completion_event BEFORE INSERT OR UPDATE OR DELETE ON procurement.po_completion_events
FOR EACH ROW EXECUTE FUNCTION procurement.guard_po_completion_event();
DROP TRIGGER IF EXISTS guard_po_completion_truncate ON procurement.po_completion_events;
CREATE TRIGGER guard_po_completion_truncate BEFORE TRUNCATE ON procurement.po_completion_events
FOR EACH STATEMENT EXECUTE FUNCTION procurement.guard_po_completion_event();
COMMIT;
