-- Explicit approval is a separate fact from calculating a revision or closing
-- a shipment. Do not infer approval for any pre-existing cost or backfill it.
BEGIN;

CREATE TABLE IF NOT EXISTS procurement.valuation_approvals (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  purchase_order_id integer NOT NULL REFERENCES procurement.purchase_orders(id) ON DELETE RESTRICT,
  previous_approval_id bigint REFERENCES procurement.valuation_approvals(id) ON DELETE RESTRICT,
  source_version text NOT NULL CHECK (source_version ~ '^[0-9a-f]{64}$'),
  preview_version text NOT NULL CHECK (preview_version ~ '^[0-9a-f]{64}$'),
  charge_confirmation text NOT NULL CHECK (charge_confirmation IN ('all_confirmed', 'no_charges')),
  approver_id text NOT NULL CHECK (btrim(approver_id) <> ''),
  approved_at timestamptz NOT NULL,
  command_key text NOT NULL CHECK (btrim(command_key) <> ''),
  UNIQUE (purchase_order_id, preview_version)
);
CREATE UNIQUE INDEX IF NOT EXISTS valuation_approvals_chain_uidx
  ON procurement.valuation_approvals(purchase_order_id, COALESCE(previous_approval_id,0));
CREATE INDEX IF NOT EXISTS valuation_approvals_current_idx
  ON procurement.valuation_approvals(purchase_order_id, id DESC);

CREATE TABLE IF NOT EXISTS procurement.valuation_approval_sources (
  approval_id bigint NOT NULL REFERENCES procurement.valuation_approvals(id) ON DELETE RESTRICT,
  source_revision_id bigint NOT NULL REFERENCES procurement.cost_source_revisions(id) ON DELETE RESTRICT,
  PRIMARY KEY(approval_id, source_revision_id)
);

CREATE TABLE IF NOT EXISTS procurement.valuation_approval_impacts (
  approval_id bigint PRIMARY KEY REFERENCES procurement.valuation_approvals(id) ON DELETE RESTRICT,
  evidence jsonb NOT NULL CHECK (jsonb_typeof(evidence) = 'object')
);

-- A row guard alone cannot protect the approval chain from TRUNCATE CASCADE.
-- Both dependent tables have mandatory foreign keys to valuation_approvals.
CREATE OR REPLACE FUNCTION procurement.protect_valuation_approval_history()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM procurement.valuation_approvals) THEN
    RAISE EXCEPTION 'Cannot truncate valuation approval history' USING ERRCODE = '55000';
  END IF;
  RETURN NULL;
END;
$$;

DO $$
DECLARE relation_name text;
BEGIN
  FOREACH relation_name IN ARRAY ARRAY[
    'procurement.valuation_approvals',
    'procurement.valuation_approval_sources',
    'procurement.valuation_approval_impacts'
  ] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = relation_name::regclass AND tgname = 'cost_evidence_immutable') THEN
      EXECUTE format('CREATE TRIGGER cost_evidence_immutable BEFORE UPDATE OR DELETE ON %s FOR EACH ROW EXECUTE FUNCTION inventory.reject_cost_evidence_mutation()', relation_name);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = relation_name::regclass AND tgname = 'valuation_approval_no_truncate') THEN
      EXECUTE format('CREATE TRIGGER valuation_approval_no_truncate BEFORE TRUNCATE ON %s FOR EACH STATEMENT EXECUTE FUNCTION procurement.protect_valuation_approval_history()', relation_name);
    END IF;
  END LOOP;
END;
$$;

COMMIT;
