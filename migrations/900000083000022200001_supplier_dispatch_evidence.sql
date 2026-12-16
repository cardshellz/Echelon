-- Additive supplier-document evidence. The existing outbox owns transport.
-- No historic PO/email is assumed to have an approved copy or delivery proof.
-- Drain old SMTP workers before cutover. Unbound queued records will require
-- review before a new dispatch. Reconcile expired transport via dispatch history.
CREATE TABLE procurement.po_dispatch_documents (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  purchase_order_id integer NOT NULL REFERENCES procurement.purchase_orders(id),
  approval_event_id bigint REFERENCES procurement.po_events(id),
  actor_id varchar NOT NULL REFERENCES identity.users(id),
  recorded_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  source_revision varchar(64) NOT NULL CHECK(source_revision ~ '^[0-9a-f]{64}$'),
  document_json jsonb NOT NULL,
  html_body text NOT NULL CHECK(length(html_body)>0),
  html_hash varchar(64) NOT NULL CHECK(html_hash=encode(sha256(convert_to(html_body,'UTF8')),'hex')),
  CHECK ((document_json->>'sourceRevision'=source_revision
    AND document_json->>'purpose'='current_copy'
    AND document_json->'purchaseOrderId'=to_jsonb(purchase_order_id)) IS TRUE),
  UNIQUE (purchase_order_id,id)
);
CREATE INDEX po_dispatch_document_event_idx ON procurement.po_dispatch_documents(approval_event_id);

CREATE TABLE procurement.po_dispatch_actions (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  purchase_order_id integer NOT NULL REFERENCES procurement.purchase_orders(id),
  actor_id varchar NOT NULL REFERENCES identity.users(id),
  recorded_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  command_key varchar(200) NOT NULL CHECK(length(command_key)>=8),
  request_hash varchar(64) NOT NULL CHECK(request_hash ~ '^[0-9a-f]{64}$'),
  kind text NOT NULL CHECK(kind IN ('approve_copy','email','external','resolve_sent','resolve_failed','delivered')),
  intent text CHECK(intent IN ('initial','resend','amended')),
  document_id integer,
  email_id integer REFERENCES procurement.po_email_outbox(id),
  external_id integer,
  evidence_reference text CHECK(length(btrim(evidence_reference)) BETWEEN 1 AND 500),
  UNIQUE (purchase_order_id,id),
  UNIQUE (purchase_order_id,command_key),
  FOREIGN KEY (purchase_order_id,document_id) REFERENCES procurement.po_dispatch_documents(purchase_order_id,id),
  FOREIGN KEY (purchase_order_id,external_id) REFERENCES procurement.po_dispatch_actions(purchase_order_id,id),
  CHECK (CASE kind
    WHEN 'approve_copy' THEN document_id IS NOT NULL AND email_id IS NULL AND external_id IS NULL AND intent IS NULL AND evidence_reference IS NULL
    WHEN 'email' THEN document_id IS NOT NULL AND email_id IS NOT NULL AND external_id IS NULL AND intent IS NOT NULL AND evidence_reference IS NULL
    WHEN 'external' THEN document_id IS NOT NULL AND email_id IS NULL AND external_id IS NULL AND intent IS NOT NULL AND evidence_reference IS NOT NULL
    ELSE document_id IS NULL AND intent IS NULL AND evidence_reference IS NOT NULL AND
      ((email_id IS NOT NULL AND external_id IS NULL) OR (kind='delivered' AND email_id IS NULL AND external_id IS NOT NULL))
    END)
);
CREATE UNIQUE INDEX po_dispatch_email_once ON procurement.po_dispatch_actions(email_id) WHERE kind='email';
CREATE UNIQUE INDEX po_dispatch_resolution_once ON procurement.po_dispatch_actions(email_id) WHERE kind IN ('resolve_sent','resolve_failed');
CREATE UNIQUE INDEX po_dispatch_email_delivered_once ON procurement.po_dispatch_actions(email_id) WHERE kind='delivered';
CREATE UNIQUE INDEX po_dispatch_external_delivered_once ON procurement.po_dispatch_actions(external_id) WHERE kind='delivered';
CREATE INDEX po_dispatch_email_idx ON procurement.po_dispatch_actions(email_id);
CREATE INDEX po_dispatch_document_idx ON procurement.po_dispatch_actions(document_id);

CREATE OR REPLACE FUNCTION procurement.check_po_dispatch_action() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.email_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM procurement.po_email_outbox e WHERE e.id=NEW.email_id AND e.purchase_order_id=NEW.purchase_order_id
      AND (NEW.kind<>'email' OR (e.status='queued' AND e.created_by=NEW.actor_id AND e.idempotency_key=NEW.command_key
        AND e.document_source_revision=(SELECT source_revision FROM procurement.po_dispatch_documents WHERE id=NEW.document_id)))
  ) THEN
    RAISE EXCEPTION 'Dispatch must match the original PO email' USING ERRCODE='23514';
  END IF;
  IF NEW.external_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM procurement.po_dispatch_actions WHERE id=NEW.external_id AND kind='external'
  ) THEN
    RAISE EXCEPTION 'Confirmation must reference an external dispatch' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END; $$;
CREATE TRIGGER po_dispatch_action_check BEFORE INSERT ON procurement.po_dispatch_actions
  FOR EACH ROW EXECUTE FUNCTION procurement.check_po_dispatch_action();

-- A transport row cannot commit without reviewed intent. Deferral lets the
-- command attach its generated email id in the same transaction. This leaves
-- pre-migration rows untouched and closes the old direct queue/replay path.
CREATE OR REPLACE FUNCTION procurement.require_po_dispatch_intent() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM procurement.po_dispatch_actions
    WHERE email_id=NEW.id AND kind='email' AND purchase_order_id=NEW.purchase_order_id) THEN
    RAISE EXCEPTION 'Supplier email requires an approved dispatch' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END; $$;
CREATE CONSTRAINT TRIGGER po_dispatch_email_intent AFTER INSERT ON procurement.po_email_outbox
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION procurement.require_po_dispatch_intent();

-- Prevent a later rewrite of actor or terminal transport evidence. Preserve
-- worker lease transitions, request immutability and the original body guard.
CREATE OR REPLACE FUNCTION procurement.retain_po_dispatch_evidence() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME='po_email_outbox' AND TG_OP='UPDATE' THEN
    -- Preserve the 261 safety sweep for terminal rows with newly unsupported
    -- content. The hold can only be added once, without any other change.
    IF OLD.status='dead_letter' AND OLD.document_hold_reason IS NULL AND NEW.document_hold_reason IS NOT NULL
      AND (to_jsonb(OLD)-'document_hold_reason'-'document_held_at') = (to_jsonb(NEW)-'document_hold_reason'-'document_held_at') THEN
      RETURN NEW;
    END IF;
    IF OLD.id=NEW.id AND OLD.created_by IS NOT DISTINCT FROM NEW.created_by AND OLD.status NOT IN ('sent','dead_letter','partially_sent') THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'Supplier dispatch evidence is immutable' USING ERRCODE='23514';
END; $$;
CREATE TRIGGER po_dispatch_documents_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON procurement.po_dispatch_documents
  FOR EACH STATEMENT EXECUTE FUNCTION procurement.retain_po_dispatch_evidence();
CREATE TRIGGER po_dispatch_actions_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON procurement.po_dispatch_actions
  FOR EACH STATEMENT EXECUTE FUNCTION procurement.retain_po_dispatch_evidence();
CREATE TRIGGER po_dispatch_email_immutable BEFORE UPDATE OR DELETE ON procurement.po_email_outbox
  FOR EACH ROW EXECUTE FUNCTION procurement.retain_po_dispatch_evidence();
CREATE TRIGGER po_dispatch_email_truncate BEFORE TRUNCATE ON procurement.po_email_outbox
  FOR EACH STATEMENT EXECUTE FUNCTION procurement.retain_po_dispatch_evidence();
