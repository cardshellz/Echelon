-- Relational ledger for multi-order pooled package-conversion shares.
-- Replaces unindexed JSON-only pooledOperations tracking so donor operation
-- releases, supersessions, executions, and partial follower picks maintain
-- exact, indexed supply ownership and transitive cascade invariants.

CREATE TABLE inventory.availability_claim_pooled_shares (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  follower_claim_id bigint NOT NULL REFERENCES inventory.availability_claims(id) ON DELETE RESTRICT,
  follower_claim_line_id bigint NOT NULL,
  line_key varchar(200) NOT NULL,
  donor_claim_id bigint NOT NULL REFERENCES inventory.availability_claims(id) ON DELETE RESTRICT,
  donor_operation_key varchar(300) NOT NULL,
  warehouse_id integer NOT NULL REFERENCES warehouse.warehouses(id) ON DELETE RESTRICT,
  operation_type varchar(30) NOT NULL,
  authority_id integer NOT NULL,
  source_variant_id integer NOT NULL REFERENCES catalog.product_variants(id) ON DELETE RESTRICT,
  destination_variant_id integer NOT NULL REFERENCES catalog.product_variants(id) ON DELETE RESTRICT,
  output_location_id integer REFERENCES warehouse.warehouse_locations(id) ON DELETE RESTRICT,
  shared_output_qty bigint NOT NULL,
  materialized_qty bigint NOT NULL DEFAULT 0,
  released_qty bigint NOT NULL DEFAULT 0,
  status varchar(30) NOT NULL DEFAULT 'active',
  promoted_operation_key varchar(300),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT availability_claim_pooled_shares_follower_line_fk
    FOREIGN KEY (follower_claim_line_id, follower_claim_id)
    REFERENCES inventory.availability_claim_lines(id, claim_id) ON DELETE RESTRICT,
  CONSTRAINT availability_claim_pooled_shares_donor_op_fk
    FOREIGN KEY (donor_claim_id, donor_operation_key)
    REFERENCES inventory.availability_claim_operations(claim_id, operation_key) ON DELETE RESTRICT,
  CONSTRAINT availability_claim_pooled_shares_promoted_op_fk
    FOREIGN KEY (follower_claim_id, promoted_operation_key)
    REFERENCES inventory.availability_claim_operations(claim_id, operation_key)
    DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT availability_claim_pooled_shares_identity_uq
    UNIQUE (follower_claim_id, follower_claim_line_id, donor_claim_id, donor_operation_key),
  CONSTRAINT availability_claim_pooled_shares_no_self_pool_chk
    CHECK (follower_claim_id <> donor_claim_id),
  CONSTRAINT availability_claim_pooled_shares_type_chk
    CHECK (operation_type IN ('break_pack', 'assemble_pack', 'directed_conversion')),
  CONSTRAINT availability_claim_pooled_shares_status_chk
    CHECK (status IN ('active', 'materialized', 'promoted', 'released')),
  CONSTRAINT availability_claim_pooled_shares_authority_chk
    CHECK (authority_id > 0),
  CONSTRAINT availability_claim_pooled_shares_quantity_chk CHECK (
    shared_output_qty > 0
    AND materialized_qty >= 0
    AND released_qty >= 0
    AND materialized_qty + released_qty <= shared_output_qty
    AND (
      (status = 'active' AND materialized_qty + released_qty < shared_output_qty AND promoted_operation_key IS NULL)
      OR (status = 'materialized' AND materialized_qty + released_qty = shared_output_qty AND materialized_qty > 0 AND promoted_operation_key IS NULL)
      OR (status = 'promoted' AND materialized_qty + released_qty = shared_output_qty AND materialized_qty > 0 AND promoted_operation_key IS NOT NULL)
      OR (status = 'released' AND materialized_qty + released_qty = shared_output_qty AND released_qty > 0)
    )
  )
);

CREATE INDEX availability_claim_pooled_shares_donor_active_idx
  ON inventory.availability_claim_pooled_shares (donor_claim_id, donor_operation_key, follower_claim_id)
  WHERE status = 'active';

CREATE INDEX availability_claim_pooled_shares_follower_active_idx
  ON inventory.availability_claim_pooled_shares (follower_claim_id, follower_claim_line_id)
  WHERE status = 'active';

DO $$
BEGIN
  IF to_regprocedure('inventory.pin_cutover_writer_admission()') IS NOT NULL
     AND NOT EXISTS (
       SELECT 1
       FROM pg_trigger
       WHERE tgrelid = 'inventory.availability_claim_pooled_shares'::regclass
         AND tgname = 'aa_cutover_writer_admission'
     ) THEN
    CREATE TRIGGER aa_cutover_writer_admission
      BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE
      ON inventory.availability_claim_pooled_shares
      FOR EACH STATEMENT
      EXECUTE FUNCTION inventory.pin_cutover_writer_admission();
  END IF;
END
$$;

WITH raw_pooled AS (
  SELECT
    fc.id AS follower_claim_id,
    fc.status AS follower_claim_status,
    fl.id AS follower_claim_line_id,
    fl.line_key,
    fl.planned_qty,
    fl.released_target_qty,
    dco.claim_id AS donor_claim_id,
    dco.operation_key AS donor_operation_key,
    (elem->>'warehouseId')::integer AS warehouse_id,
    elem->>'operationType' AS operation_type,
    (elem->>'authorityId')::integer AS authority_id,
    (elem->>'sourceVariantId')::integer AS source_variant_id,
    (elem->>'destinationVariantId')::integer AS destination_variant_id,
    CASE
      WHEN elem->>'outputLocationId' IS NULL THEN NULL
      ELSE (elem->>'outputLocationId')::integer
    END AS output_location_id,
    SUM((elem->>'committedOutputQty')::bigint)::bigint AS shared_output_qty,
    fc.created_at,
    fc.updated_at
  FROM inventory.availability_claims AS fc
  CROSS JOIN LATERAL jsonb_array_elements(
    CASE
      WHEN jsonb_typeof(fc.plan_payload->'pooledOperations') = 'array'
      THEN fc.plan_payload->'pooledOperations'
      ELSE '[]'::jsonb
    END
  ) AS pooled(elem)
  JOIN inventory.availability_claim_lines AS fl
    ON fl.claim_id = fc.id
   AND fl.line_key = (elem->>'lineKey')
  JOIN inventory.availability_claim_operations AS dco
    ON dco.claim_id = (elem->>'donorClaimId')::bigint
   AND dco.operation_key = (elem->>'donorOperationKey')
  WHERE fc.id <> dco.claim_id
    AND (elem->>'committedOutputQty')::bigint > 0
  GROUP BY
    fc.id,
    fc.status,
    fl.id,
    fl.line_key,
    fl.planned_qty,
    fl.released_target_qty,
    dco.claim_id,
    dco.operation_key,
    (elem->>'warehouseId')::integer,
    elem->>'operationType',
    (elem->>'authorityId')::integer,
    (elem->>'sourceVariantId')::integer,
    (elem->>'destinationVariantId')::integer,
    CASE
      WHEN elem->>'outputLocationId' IS NULL THEN NULL
      ELSE (elem->>'outputLocationId')::integer
    END,
    fc.created_at,
    fc.updated_at
),
line_self_backing AS (
  SELECT
    rp.follower_claim_id,
    rp.follower_claim_line_id,
    COALESCE((
      SELECT SUM(GREATEST(cr.claimed_qty - cr.released_qty, 0))
      FROM inventory.availability_claim_resources AS cr
      WHERE cr.claim_id = rp.follower_claim_id
        AND cr.claim_line_id = rp.follower_claim_line_id
        AND cr.consumer_operation_key IS NULL
        AND cr.producer_operation_key IS NULL
    ), 0)::bigint
    + COALESCE((
      SELECT SUM(COALESCE(co.committed_output_qty, 0))
      FROM inventory.availability_claim_operations AS co
      WHERE co.claim_id = rp.follower_claim_id
        AND co.claim_line_id = rp.follower_claim_line_id
        AND co.parent_operation_key IS NULL
        AND co.status NOT IN ('released', 'failed')
    ), 0)::bigint AS self_backed_qty
  FROM (SELECT DISTINCT follower_claim_id, follower_claim_line_id FROM raw_pooled) AS rp
),
allocated_shares AS (
  SELECT
    rp.*,
    GREATEST(rp.planned_qty - rp.released_target_qty - COALESCE(lsb.self_backed_qty, 0), 0)::bigint AS remaining_unbacked_line_qty,
    COALESCE(
      SUM(rp.shared_output_qty) OVER (
        PARTITION BY rp.follower_claim_id, rp.follower_claim_line_id
        ORDER BY rp.donor_claim_id ASC, rp.donor_operation_key ASC
        ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
      ),
      0
    )::bigint AS prior_shared_qty
  FROM raw_pooled AS rp
  LEFT JOIN line_self_backing AS lsb
    ON lsb.follower_claim_id = rp.follower_claim_id
   AND lsb.follower_claim_line_id = rp.follower_claim_line_id
),
computed_shares AS (
  SELECT
    follower_claim_id,
    follower_claim_line_id,
    line_key,
    donor_claim_id,
    donor_operation_key,
    warehouse_id,
    operation_type,
    authority_id,
    source_variant_id,
    destination_variant_id,
    output_location_id,
    shared_output_qty,
    CASE
      WHEN follower_claim_status = 'active' THEN
        shared_output_qty - LEAST(shared_output_qty, GREATEST(remaining_unbacked_line_qty - prior_shared_qty, 0))
      ELSE 0::bigint
    END AS materialized_qty,
    CASE
      WHEN follower_claim_status = 'active' THEN 0::bigint
      ELSE shared_output_qty
    END AS released_qty,
    CASE
      WHEN follower_claim_status <> 'active' THEN 'released'
      WHEN LEAST(shared_output_qty, GREATEST(remaining_unbacked_line_qty - prior_shared_qty, 0)) = 0 THEN 'materialized'
      ELSE 'active'
    END AS status,
    created_at,
    updated_at
  FROM allocated_shares
)
INSERT INTO inventory.availability_claim_pooled_shares (
  follower_claim_id,
  follower_claim_line_id,
  line_key,
  donor_claim_id,
  donor_operation_key,
  warehouse_id,
  operation_type,
  authority_id,
  source_variant_id,
  destination_variant_id,
  output_location_id,
  shared_output_qty,
  materialized_qty,
  released_qty,
  status,
  created_at,
  updated_at
)
SELECT
  follower_claim_id,
  follower_claim_line_id,
  line_key,
  donor_claim_id,
  donor_operation_key,
  warehouse_id,
  operation_type,
  authority_id,
  source_variant_id,
  destination_variant_id,
  output_location_id,
  shared_output_qty,
  materialized_qty,
  released_qty,
  status,
  created_at,
  updated_at
FROM computed_shares
ON CONFLICT (follower_claim_id, follower_claim_line_id, donor_claim_id, donor_operation_key) DO NOTHING;

COMMENT ON TABLE inventory.availability_claim_pooled_shares IS
  'First-class relational tracking of multi-order pooled package-conversion shares between follower claim lines and donor claim operations.';
