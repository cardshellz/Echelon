-- Forward only. Preserve the meaning of all historical return evidence.
-- returned_qty remains the projection of all goods leaving custody without a
-- receipt. The append-only disposition distinguishes returns and destruction.
ALTER TABLE procurement.receiving_quarantine_dispositions
  DROP CONSTRAINT receiving_quarantine_dispositions_kind_check,
  DROP CONSTRAINT receiving_quarantine_disposition_acceptance,
  ADD CONSTRAINT receiving_quarantine_dispositions_kind_check CHECK (kind IN (
    'prepare_acceptance','cancel_acceptance','receive','return','unexpected_return',
    'return_replacement','return_credit','scrap_credit','scrap_loss'
  )),
  ADD CONSTRAINT receiving_quarantine_disposition_acceptance CHECK (
    CASE WHEN kind IN ('prepare_acceptance','cancel_acceptance','receive')
      THEN acceptance_id IS NOT NULL
      ELSE acceptance_id IS NULL AND evidence_reference IS NOT NULL END
  ),
  ADD CONSTRAINT receiving_quarantine_disposition_closure CHECK ((
    CASE WHEN kind IN ('return_credit','scrap_credit','scrap_loss') THEN
      jsonb_typeof(request_evidence->'settlement')='object'
      AND request_evidence#>>'{settlement,currency}'='USD'
      AND jsonb_typeof(request_evidence#>'{settlement,unitCostMills}')='number'
      AND request_evidence#>>'{settlement,unitCostMills}' ~ '^(0|[1-9][0-9]*)$'
      AND (request_evidence#>>'{settlement,unitCostMills}')::numeric <= 9007199254740991
      AND CASE WHEN kind='scrap_loss' THEN
        jsonb_typeof(request_evidence#>'{settlement,lossCents}')='number'
        AND request_evidence#>>'{settlement,lossCents}' ~ '^(0|[1-9][0-9]*)$'
        AND (request_evidence#>>'{settlement,lossCents}')::numeric <= 9007199254740991
        ELSE request_evidence#>'{settlement,lossCents}'='null'::jsonb END
      ELSE NOT (request_evidence ? 'settlement') END
  ) IS TRUE);

-- Preserve all previous deferred checks, extending the departure projection
-- and binding new purchase decisions to the observation's frozen identity.
CREATE OR REPLACE FUNCTION procurement.check_receiving_quarantine_observation(p_observation_id integer) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  observation procurement.receiving_quarantine_observations%ROWTYPE;
  receipt procurement.receiving_orders%ROWTYPE;
  source_line procurement.receiving_lines%ROWTYPE;
  totals record;
  acceptance_totals record;
  acceptance record;
  prepared_count bigint;
  terminal_count bigint;
  terminal_kind text;
BEGIN
  SELECT * INTO STRICT observation FROM procurement.receiving_quarantine_observations WHERE id=p_observation_id;
  SELECT * INTO STRICT receipt FROM procurement.receiving_orders WHERE id=observation.receiving_order_id;
  IF receipt.warehouse_id IS DISTINCT FROM observation.warehouse_id
    OR NOT EXISTS (SELECT 1 FROM warehouse.warehouse_locations location
      WHERE location.id=observation.holding_location_id AND location.warehouse_id=observation.warehouse_id
        AND location.location_type IS DISTINCT FROM '3pl_virtual') THEN
    RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Receiving quarantine warehouse and physical location evidence disagree';
  END IF;
  IF observation.receiving_line_id IS NOT NULL THEN
    SELECT * INTO STRICT source_line FROM procurement.receiving_lines WHERE id=observation.receiving_line_id;
    IF source_line.receiving_order_id IS DISTINCT FROM observation.receiving_order_id
      OR source_line.product_id IS DISTINCT FROM observation.product_id
      OR source_line.product_variant_id IS DISTINCT FROM observation.product_variant_id
      OR source_line.units_per_variant_snapshot IS DISTINCT FROM observation.units_per_variant_snapshot
      OR source_line.purchase_order_line_id IS DISTINCT FROM observation.purchase_order_line_id
      OR source_line.inbound_shipment_line_id IS DISTINCT FROM observation.inbound_shipment_line_id
      OR NOT EXISTS (SELECT 1 FROM catalog.product_variants variant
        WHERE variant.id=observation.product_variant_id AND variant.product_id=observation.product_id) THEN
      RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Receiving quarantine source line identity disagrees with its immutable observation';
    END IF;
  END IF;
  -- The typed evidence must settle precisely the immutable source pack, never
  -- a guessed variant or a different PO. The Purchasing owner values the line.
  IF EXISTS (
    SELECT 1 FROM procurement.receiving_quarantine_dispositions d
      LEFT JOIN procurement.purchase_order_lines pol ON pol.id=observation.purchase_order_line_id
    WHERE d.observation_id=p_observation_id AND (
      (d.kind IN ('return_replacement','return_credit','scrap_credit','scrap_loss')
        AND (pol.id IS NULL OR observation.condition='unexpected'
          OR pol.product_id IS DISTINCT FROM observation.product_id))
      OR (d.kind='unexpected_return' AND pol.id IS NOT NULL AND observation.condition<>'unexpected')
      OR (d.kind IN ('return_credit','scrap_credit','scrap_loss') AND (
        d.request_evidence#>'{settlement,purchaseOrderId}' IS DISTINCT FROM to_jsonb(pol.purchase_order_id)
        OR d.request_evidence#>'{settlement,closedPieces}' IS DISTINCT FROM
          to_jsonb(observation.units_per_variant_snapshot::bigint * d.observation_qty::bigint)
      ))
    )
  ) THEN
    RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Quarantine disposition must preserve exact purchase, product and piece evidence';
  END IF;
  SELECT count(*) AS versions,coalesce(max(version_after),0) AS last_version,
    coalesce(sum(observation_qty::bigint) FILTER (WHERE kind='prepare_acceptance'),0) AS prepared,
    coalesce(sum(observation_qty::bigint) FILTER (WHERE kind='cancel_acceptance'),0) AS cancelled,
    coalesce(sum(observation_qty::bigint) FILTER (WHERE kind='receive'),0) AS received,
    coalesce(sum(observation_qty::bigint) FILTER (WHERE acceptance_id IS NULL),0) AS returned
    INTO totals FROM procurement.receiving_quarantine_dispositions WHERE observation_id=p_observation_id;
  IF totals.versions<>observation.version OR totals.last_version<>observation.version
    OR totals.prepared-totals.cancelled-totals.received<>observation.awaiting_receipt_qty
    OR totals.received<>observation.received_qty OR totals.returned<>observation.returned_qty THEN
    RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Receiving quarantine counters or version lack complete immutable disposition evidence';
  END IF;
  SELECT coalesce(sum(observation_qty::bigint) FILTER (WHERE status='awaiting_receipt'),0) AS awaiting,
    coalesce(sum(observation_qty::bigint) FILTER (WHERE status='received'),0) AS received
    INTO acceptance_totals FROM procurement.receiving_quarantine_acceptances WHERE observation_id=p_observation_id;
  IF acceptance_totals.awaiting<>observation.awaiting_receipt_qty OR acceptance_totals.received<>observation.received_qty THEN
    RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Receiving quarantine pending custody disagrees with its acceptance records';
  END IF;
  FOR acceptance IN SELECT a.*,line.receiving_order_id AS line_receipt_id,line.product_id AS line_product_id,line.product_variant_id AS line_variant_id,
      line.units_per_variant_snapshot AS line_units,line.received_qty AS line_received,line.expected_qty AS line_expected,
      line.damaged_qty AS line_damaged,line.putaway_complete AS line_putaway,line.putaway_location_id AS line_location_id,
      target.status AS target_status,target.warehouse_id AS target_warehouse_id,variant.product_id AS target_product_id
    FROM procurement.receiving_quarantine_acceptances a
    JOIN procurement.receiving_lines line ON line.id=a.receiving_line_id
    JOIN procurement.receiving_orders target ON target.id=a.receiving_order_id
    JOIN catalog.product_variants variant ON variant.id=a.product_variant_id
    WHERE a.observation_id=p_observation_id
  LOOP
    IF acceptance.line_receipt_id<>acceptance.receiving_order_id
      OR acceptance.target_warehouse_id IS DISTINCT FROM observation.warehouse_id
      OR acceptance.line_product_id IS DISTINCT FROM acceptance.product_id
      OR acceptance.line_variant_id IS DISTINCT FROM acceptance.product_variant_id
      OR acceptance.line_units IS DISTINCT FROM acceptance.units_per_variant_snapshot
      OR acceptance.line_damaged<>0
      OR (observation.product_id IS NOT NULL AND observation.product_id<>acceptance.target_product_id)
      OR (observation.units_per_variant_snapshot IS NOT NULL AND
        observation.units_per_variant_snapshot::bigint * acceptance.observation_qty::bigint
          <> acceptance.units_per_variant_snapshot::bigint * acceptance.accepted_variant_qty::bigint) THEN
      RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Receiving quarantine acceptance source or exact unit conversion disagrees';
    END IF;
    SELECT count(*) INTO prepared_count FROM procurement.receiving_quarantine_dispositions
      WHERE acceptance_id=acceptance.id AND kind='prepare_acceptance' AND observation_id=p_observation_id
        AND observation_qty=acceptance.observation_qty;
    SELECT count(*),max(kind) INTO terminal_count,terminal_kind FROM procurement.receiving_quarantine_dispositions
      WHERE acceptance_id=acceptance.id AND kind IN ('receive','cancel_acceptance')
        AND observation_id=p_observation_id AND observation_qty=acceptance.observation_qty;
    IF prepared_count<>1 OR (acceptance.status='awaiting_receipt' AND terminal_count<>0)
      OR (acceptance.status='received' AND (terminal_count<>1 OR terminal_kind<>'receive'))
      OR (acceptance.status='cancelled' AND (terminal_count<>1 OR terminal_kind<>'cancel_acceptance')) THEN
      RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Receiving quarantine acceptance lacks its matching immutable disposition';
    END IF;
    IF acceptance.status='cancelled' THEN
      IF acceptance.line_received<>0 OR acceptance.line_expected<>0 OR acceptance.line_putaway<>0 THEN
        RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Cancelled quarantine acceptance must retain an unposted zero-count source line';
      END IF;
    ELSE
      IF acceptance.line_received<>acceptance.accepted_variant_qty OR acceptance.line_expected<>acceptance.accepted_variant_qty THEN
        RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Quarantine acceptance counts cannot be changed outside its custody owner';
      END IF;
      IF acceptance.status='awaiting_receipt' AND (acceptance.target_status IN ('closed','cancelled') OR acceptance.line_putaway<>0) THEN
        RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Prepared quarantine acceptance must remain unposted until atomic receipt completion';
      END IF;
      IF acceptance.status='received' THEN
        IF acceptance.target_status<>'closed' OR acceptance.line_putaway<>1
          OR NOT EXISTS (SELECT 1 FROM inventory.inventory_transactions posted
            WHERE posted.receiving_order_id=acceptance.receiving_order_id AND posted.receiving_line_id=acceptance.receiving_line_id
              AND posted.transaction_type='receipt' AND posted.voided_at IS NULL
              AND posted.product_variant_id=acceptance.product_variant_id AND posted.to_location_id=acceptance.line_location_id
              AND posted.variant_qty_delta=acceptance.accepted_variant_qty) THEN
          RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Released quarantine custody requires the exact committed physical receipt';
        END IF;
      END IF;
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM procurement.receiving_quarantine_dispositions d
    JOIN procurement.receiving_quarantine_acceptances a ON a.id=d.acceptance_id
    WHERE d.observation_id=p_observation_id AND (a.observation_id<>d.observation_id OR a.observation_qty<>d.observation_qty)) THEN
    RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Receiving quarantine disposition refers to another custody observation';
  END IF;
END $$;

-- The command result supports recovery. Retain the reviewed counts and the
-- disposition decisions independently of any command retention policy.
CREATE FUNCTION procurement.protect_receiving_posting_audit()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  protected_actions CONSTANT text[] := ARRAY[
    'procurement.receiving.posted',
    'procurement.receiving.excess_confirmed',
    'procurement.receiving.quarantine_recount',
    'procurement.receiving.quarantine_acceptance_prepared',
    'procurement.receiving.quarantine_acceptance_cancelled',
    'procurement.receiving.quarantine_receipt_cancelled',
    'procurement.purchasing.quarantine_closure'
  ];
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    IF EXISTS (SELECT 1 FROM public.audit_events WHERE action = ANY(protected_actions)) THEN
      RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Cannot truncate receiving posting evidence';
    END IF;
    RETURN NULL;
  END IF;
  IF OLD.action = ANY(protected_actions) THEN
    RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Receiving posting evidence is immutable';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.action = ANY(protected_actions) THEN
      RAISE EXCEPTION USING ERRCODE='23514', MESSAGE='Cannot reclassify a historical event as a receiving posting';
    END IF;
    RETURN NEW;
  END IF;
  RETURN OLD;
END $$;

CREATE TRIGGER receiving_posting_audit_immutable_rows
  BEFORE UPDATE OR DELETE ON public.audit_events
  FOR EACH ROW EXECUTE FUNCTION procurement.protect_receiving_posting_audit();
CREATE TRIGGER receiving_posting_audit_immutable_truncate
  BEFORE TRUNCATE ON public.audit_events
  FOR EACH STATEMENT EXECUTE FUNCTION procurement.protect_receiving_posting_audit();
