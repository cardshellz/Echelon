-- Keep the original AP document, its payment lineage and every signed
-- review. No existing bill, application or shipment is changed on release.
BEGIN;
CREATE TABLE IF NOT EXISTS procurement.ap_invoice_revisions (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  invoice_id integer NOT NULL REFERENCES procurement.vendor_invoices(id) ON DELETE RESTRICT,
  previous_id bigint,
  actor_id text NOT NULL CHECK (length(btrim(actor_id)) BETWEEN 1 AND 100),
  approved_at timestamptz NOT NULL,
  write_xid xid8 NOT NULL DEFAULT pg_current_xact_id(),
  command_key text NOT NULL CHECK (length(command_key) BETWEEN 8 AND 200),
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 500),
  evidence_reference text NOT NULL CHECK (length(btrim(evidence_reference)) BETWEEN 1 AND 200),
  source_version text NOT NULL CHECK (source_version ~ '^[0-9a-f]{64}$'),
  preview jsonb NOT NULL CHECK (jsonb_typeof(preview) = 'object' AND
    preview ?& ARRAY['invoiceId','previewVersion','before','after','changes','impact'] AND
    (preview->>'invoiceId' = invoice_id::text) IS TRUE AND
    (preview->>'previewVersion' ~ '^[0-9a-f]{64}$') IS TRUE),
  before_state jsonb NOT NULL CHECK (jsonb_typeof(before_state) = 'object' AND
    before_state ?& ARRAY['invoice','lines','charges','payments','applications']),
  after_state jsonb NOT NULL CHECK (jsonb_typeof(after_state) = 'object' AND
    after_state ?& ARRAY['invoice','lines','charges','payments','applications']),
  retired_payment_id integer UNIQUE REFERENCES procurement.ap_payments(id) ON DELETE RESTRICT,
  first_recorded_payment_id integer REFERENCES procurement.ap_payments(id) ON DELETE RESTRICT,
  second_recorded_payment_id integer REFERENCES procurement.ap_payments(id) ON DELETE RESTRICT,
  CHECK (first_recorded_payment_id IS NOT NULL OR (retired_payment_id IS NULL AND second_recorded_payment_id IS NULL)),
  CHECK (first_recorded_payment_id <> second_recorded_payment_id AND retired_payment_id <> first_recorded_payment_id
    AND retired_payment_id <> second_recorded_payment_id),
  UNIQUE (invoice_id, actor_id, command_key),
  UNIQUE (invoice_id, id),
  FOREIGN KEY (invoice_id, previous_id) REFERENCES procurement.ap_invoice_revisions(invoice_id, id) ON DELETE RESTRICT,
  CHECK (previous_id IS NULL OR previous_id < id)
);
CREATE UNIQUE INDEX IF NOT EXISTS ap_invoice_revision_successor_uidx
  ON procurement.ap_invoice_revisions (invoice_id, COALESCE(previous_id,0));


-- Durable intent for the PO financial-alert owner. This is not a second AP
-- command: a worker evaluates current evidence and acknowledges the queue.
CREATE TABLE IF NOT EXISTS procurement.ap_invoice_revision_alert_refresh (
  revision_id bigint NOT NULL REFERENCES procurement.ap_invoice_revisions(id) ON DELETE RESTRICT,
  purchase_order_id integer NOT NULL CHECK (purchase_order_id > 0),
  available_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (revision_id, purchase_order_id)
);
CREATE INDEX IF NOT EXISTS ap_invoice_revision_alert_refresh_due_idx
  ON procurement.ap_invoice_revision_alert_refresh (available_at, revision_id, purchase_order_id);

CREATE OR REPLACE FUNCTION procurement.protect_ap_invoice_revisions()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  RAISE EXCEPTION 'Invoice revisions are immutable' USING ERRCODE = '23514';
END;
$$;
DROP TRIGGER IF EXISTS ap_invoice_revision_immutable ON procurement.ap_invoice_revisions;
CREATE TRIGGER ap_invoice_revision_immutable BEFORE UPDATE OR DELETE OR TRUNCATE
  ON procurement.ap_invoice_revisions FOR EACH STATEMENT
  EXECUTE FUNCTION procurement.protect_ap_invoice_revisions();
-- Preserve 0620 for ordinary lines. A negative unit is permitted only for
-- one exact, explicitly billed shipment reduction. The deferred check below
-- requires its matching review in this transaction, even on a direct insert.
CREATE OR REPLACE FUNCTION procurement.require_vendor_invoice_unit_cost_mills()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF NEW.unit_cost_mills < 0 AND NEW.qty_invoiced = 1
    AND NEW.freight_cost_id IS NOT NULL AND NEW.purchase_order_line_id IS NULL
    AND NEW.product_variant_id IS NULL AND NEW.cost_component_evidence IS NULL
    AND NEW.unit_cost_cents = NEW.line_total_cents
    AND NEW.unit_cost_mills = NEW.unit_cost_cents::numeric * 100 THEN
    RETURN NEW;
  END IF;
  IF NEW.unit_cost_mills IS NULL OR NEW.unit_cost_mills < 0 THEN
    RAISE EXCEPTION 'vendor_invoice_lines.unit_cost_mills is required and must be non-negative'
      USING ERRCODE = '23514';
  END IF;
  IF NEW.unit_cost_cents < 0 OR NEW.unit_cost_cents::numeric <>
    floor((NEW.unit_cost_mills::numeric + 50) / 100) THEN
    RAISE EXCEPTION 'vendor invoice unit-cost cents and mills disagree'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION procurement.require_signed_freight_revision()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM procurement.ap_invoice_revisions r
    JOIN procurement.vendor_invoices i ON i.id=r.invoice_id
    JOIN procurement.inbound_freight_costs c ON c.vendor_invoice_id=i.id
      AND c.inbound_shipment_id=i.inbound_shipment_id AND c.vendor_id=i.vendor_id
    JOIN procurement.vendor_invoice_lines l ON l.vendor_invoice_id=i.id AND l.freight_cost_id=c.id
    WHERE r.invoice_id=NEW.vendor_invoice_id AND r.write_xid=pg_current_xact_id()
      AND i.approved_by=r.actor_id AND i.approved_at IS NOT NULL AND i.status IN ('approved','partially_paid','paid')
      AND i.currency='USD' AND c.currency='USD' AND c.tax_type_id IS NULL AND c.cost_type NOT IN ('tax','duty')
      AND i.invoiced_amount_cents>0 AND i.invoiced_amount_cents=(
        SELECT sum(s.line_total_cents) FROM procurement.vendor_invoice_lines s WHERE s.vendor_invoice_id=i.id)
      AND l.id=NEW.id AND c.id=NEW.freight_cost_id AND c.actual_cents=l.line_total_cents
      AND l.qty_invoiced=1 AND l.purchase_order_line_id IS NULL AND l.product_variant_id IS NULL
      AND l.cost_component_evidence IS NULL AND l.unit_cost_mills=l.line_total_cents::numeric*100
      AND l.unit_cost_cents=l.line_total_cents AND l.line_total_cents=NEW.line_total_cents
      AND NOT EXISTS (SELECT 1 FROM procurement.vendor_invoice_lines alt WHERE alt.freight_cost_id=c.id AND alt.id<>l.id)
      AND r.after_state->'lines' @> jsonb_build_array(jsonb_build_object(
        'id',l.id,'freightCostId',c.id,'lineTotalCents',l.line_total_cents))
  ) THEN
    RAISE EXCEPTION 'Signed shipment line requires an approved invoice revision' USING ERRCODE='23514';
  END IF;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS ap_signed_freight_revision ON procurement.vendor_invoice_lines;
CREATE CONSTRAINT TRIGGER ap_signed_freight_revision
  AFTER INSERT OR UPDATE OF vendor_invoice_id, freight_cost_id, purchase_order_line_id, product_variant_id,
    qty_invoiced, unit_cost_mills, unit_cost_cents, line_total_cents, cost_component_evidence
  ON procurement.vendor_invoice_lines DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (NEW.unit_cost_mills < 0 OR NEW.unit_cost_cents < 0 OR NEW.line_total_cents < 0)
  EXECUTE FUNCTION procurement.require_signed_freight_revision();
COMMIT;
