-- Exclusive output limits are versioned with the reviewed conversion graph.
ALTER TABLE inventory.transformation_model_versions
  ADD COLUMN exclusive_package_outputs jsonb,
  ADD CONSTRAINT transformation_exclusive_outputs_array CHECK (
    exclusive_package_outputs IS NULL OR
    (jsonb_typeof(exclusive_package_outputs) = 'array' AND jsonb_array_length(exclusive_package_outputs) <= 100)
  );

CREATE FUNCTION inventory.guard_exclusive_package_output_definition() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.exclusive_package_outputs IS DISTINCT FROM OLD.exclusive_package_outputs THEN
      RAISE EXCEPTION 'Exclusive package output limits require a new model version' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER transformation_exclusive_outputs_immutable
  BEFORE UPDATE ON inventory.transformation_model_versions
  FOR EACH ROW EXECUTE FUNCTION inventory.guard_exclusive_package_output_definition();

CREATE FUNCTION inventory.validate_sealed_exclusive_package_outputs() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  model inventory.transformation_model_versions%ROWTYPE;
BEGIN
  SELECT * INTO model FROM inventory.transformation_model_versions WHERE id = NEW.id;
  IF NOT FOUND OR model.lifecycle_status <> 'sealed'
    OR COALESCE(jsonb_array_length(model.exclusive_package_outputs), 0) = 0 THEN
    RETURN NULL;
  END IF;
  IF model.inventory_behavior IS DISTINCT FROM 'package_hierarchy' OR EXISTS (
    SELECT 1
    FROM jsonb_to_recordset(model.exclusive_package_outputs) AS l("sourceVariantId" int, "destinationVariantId" int)
    LEFT JOIN catalog.product_variants s ON s.id = l."sourceVariantId" AND s.product_id = model.product_id AND s.is_active
    LEFT JOIN catalog.product_variants d ON d.id = l."destinationVariantId" AND d.product_id = model.product_id AND d.is_active
    WHERE s.id IS NULL OR d.id IS NULL OR s.id = d.id
  ) OR EXISTS (
    SELECT 1 FROM jsonb_to_recordset(model.exclusive_package_outputs) AS l("sourceVariantId" int)
    GROUP BY l."sourceVariantId" HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'Invalid exclusive package output limits' USING ERRCODE = '23514';
  END IF;

  IF EXISTS (
    WITH RECURSIVE limits AS (
      SELECT l."sourceVariantId" AS source_id, l."destinationVariantId" AS only_id
      FROM jsonb_to_recordset(model.exclusive_package_outputs) AS l("sourceVariantId" int, "destinationVariantId" int)
    ), routes(source_id, to_id) AS (
      SELECT source_id, source_id FROM limits
      UNION
      SELECT r.source_id, p.destination_variant_id
      FROM routes r
      JOIN inventory.transformation_model_paths p ON p.source_variant_id = r.to_id
      WHERE p.model_id = model.id AND p.authority_state = 'allowed'
    )
    SELECT 1 FROM routes r JOIN limits l ON l.source_id = r.source_id
    WHERE r.to_id <> l.source_id AND r.to_id <> l.only_id
  ) THEN
    RAISE EXCEPTION 'Approved conversion routes violate an exclusive package output' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END
$$;

CREATE CONSTRAINT TRIGGER transformation_sealed_exclusive_outputs
  AFTER INSERT OR UPDATE ON inventory.transformation_model_versions
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  EXECUTE FUNCTION inventory.validate_sealed_exclusive_package_outputs();
