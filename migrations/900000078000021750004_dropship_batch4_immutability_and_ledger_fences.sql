-- dropship_batch4_immutability_and_ledger_fences
-- Enforces append-only / state-locked financial and audit tables and ON DELETE RESTRICT
-- on financial parent references (DRP-R13).

-- 1. Replace ON DELETE CASCADE / SET NULL on core financial & RMA history FKs with ON DELETE RESTRICT.
ALTER TABLE dropship.dropship_wallet_accounts
  DROP CONSTRAINT IF EXISTS dropship_wallet_accounts_vendor_id_fkey;
ALTER TABLE dropship.dropship_wallet_accounts
  ADD CONSTRAINT dropship_wallet_accounts_vendor_id_fkey
  FOREIGN KEY (vendor_id) REFERENCES dropship.dropship_vendors(id) ON DELETE RESTRICT;

ALTER TABLE dropship.dropship_wallet_ledger
  DROP CONSTRAINT IF EXISTS dropship_wallet_ledger_wallet_account_id_fkey,
  DROP CONSTRAINT IF EXISTS dropship_wallet_ledger_vendor_id_fkey;
ALTER TABLE dropship.dropship_wallet_ledger
  ADD CONSTRAINT dropship_wallet_ledger_wallet_account_id_fkey
    FOREIGN KEY (wallet_account_id) REFERENCES dropship.dropship_wallet_accounts(id) ON DELETE RESTRICT,
  ADD CONSTRAINT dropship_wallet_ledger_vendor_id_fkey
    FOREIGN KEY (vendor_id) REFERENCES dropship.dropship_vendors(id) ON DELETE RESTRICT;

ALTER TABLE dropship.dropship_usdc_ledger_entries
  DROP CONSTRAINT IF EXISTS dropship_usdc_ledger_entries_vendor_id_fkey;
ALTER TABLE dropship.dropship_usdc_ledger_entries
  ADD CONSTRAINT dropship_usdc_ledger_entries_vendor_id_fkey
  FOREIGN KEY (vendor_id) REFERENCES dropship.dropship_vendors(id) ON DELETE RESTRICT;

ALTER TABLE dropship.dropship_rmas
  DROP CONSTRAINT IF EXISTS dropship_rmas_vendor_id_fkey;
ALTER TABLE dropship.dropship_rmas
  ADD CONSTRAINT dropship_rmas_vendor_id_fkey
  FOREIGN KEY (vendor_id) REFERENCES dropship.dropship_vendors(id) ON DELETE RESTRICT;

ALTER TABLE dropship.dropship_rma_inspections
  DROP CONSTRAINT IF EXISTS dropship_rma_inspections_rma_id_fkey;
ALTER TABLE dropship.dropship_rma_inspections
  ADD CONSTRAINT dropship_rma_inspections_rma_id_fkey
  FOREIGN KEY (rma_id) REFERENCES dropship.dropship_rmas(id) ON DELETE RESTRICT;

ALTER TABLE dropship.dropship_audit_events
  DROP CONSTRAINT IF EXISTS dropship_audit_events_vendor_id_fkey;
ALTER TABLE dropship.dropship_audit_events
  ADD CONSTRAINT dropship_audit_events_vendor_id_fkey
  FOREIGN KEY (vendor_id) REFERENCES dropship.dropship_vendors(id) ON DELETE RESTRICT;

-- 2. Wallet ledger immutability guard (AFTER trigger so CHECK constraints fire first with 23514).
CREATE OR REPLACE FUNCTION dropship.dropship_wallet_ledger_immutability_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'dropship_wallet_ledger is append-only; DELETE is forbidden (id=%).', OLD.id
      USING ERRCODE = '55000';
  END IF;

  IF TG_OP = 'UPDATE' THEN
    -- Allow FK SET NULL on funding_method_id only if the funding method row itself no longer exists.
    IF OLD.funding_method_id IS NOT NULL
       AND NEW.funding_method_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM dropship.dropship_funding_methods WHERE id = OLD.funding_method_id)
       AND NEW.id IS NOT DISTINCT FROM OLD.id
       AND NEW.wallet_account_id IS NOT DISTINCT FROM OLD.wallet_account_id
       AND NEW.vendor_id IS NOT DISTINCT FROM OLD.vendor_id
       AND NEW.type IS NOT DISTINCT FROM OLD.type
       AND NEW.status IS NOT DISTINCT FROM OLD.status
       AND NEW.amount_cents IS NOT DISTINCT FROM OLD.amount_cents
       AND NEW.currency IS NOT DISTINCT FROM OLD.currency
       AND NEW.reference_type IS NOT DISTINCT FROM OLD.reference_type
       AND NEW.reference_id IS NOT DISTINCT FROM OLD.reference_id
       AND NEW.idempotency_key IS NOT DISTINCT FROM OLD.idempotency_key
       AND NEW.created_at IS NOT DISTINCT FROM OLD.created_at THEN
      RETURN NEW;
    END IF;

    -- Only pending funding rows may transition once to settled or failed, without altering identity/amount.
    IF OLD.type = 'funding'
       AND OLD.status = 'pending'
       AND NEW.status IN ('settled', 'failed')
       AND NEW.id IS NOT DISTINCT FROM OLD.id
       AND NEW.wallet_account_id IS NOT DISTINCT FROM OLD.wallet_account_id
       AND NEW.vendor_id IS NOT DISTINCT FROM OLD.vendor_id
       AND NEW.type IS NOT DISTINCT FROM OLD.type
       AND NEW.amount_cents IS NOT DISTINCT FROM OLD.amount_cents
       AND NEW.currency IS NOT DISTINCT FROM OLD.currency
       AND NEW.reference_type IS NOT DISTINCT FROM OLD.reference_type
       AND NEW.reference_id IS NOT DISTINCT FROM OLD.reference_id
       AND NEW.idempotency_key IS NOT DISTINCT FROM OLD.idempotency_key
       AND NEW.created_at IS NOT DISTINCT FROM OLD.created_at THEN
      RETURN NEW;
    END IF;

    RAISE EXCEPTION 'dropship_wallet_ledger row (id=%, status=%) is immutable.', OLD.id, OLD.status
      USING ERRCODE = '55000';
  END IF;

  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS dropship_wallet_ledger_immutability_trg ON dropship.dropship_wallet_ledger;
CREATE TRIGGER dropship_wallet_ledger_immutability_trg
  AFTER UPDATE OR DELETE ON dropship.dropship_wallet_ledger
  FOR EACH ROW
  EXECUTE FUNCTION dropship.dropship_wallet_ledger_immutability_guard();

-- 3. USDC ledger immutability guard (pending observations may advance confirmations / settle / void once; settled/voided rows are immutable).
CREATE OR REPLACE FUNCTION dropship.dropship_usdc_ledger_immutability_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'dropship_usdc_ledger_entries is append-only; DELETE is forbidden (id=%).', OLD.id
      USING ERRCODE = '55000';
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF OLD.status = 'pending'
       AND NEW.status IN ('pending', 'settled', 'voided')
       AND NEW.id IS NOT DISTINCT FROM OLD.id
       AND NEW.vendor_id IS NOT DISTINCT FROM OLD.vendor_id
       AND NEW.chain_id IS NOT DISTINCT FROM OLD.chain_id
       AND NEW.transaction_hash IS NOT DISTINCT FROM OLD.transaction_hash
       AND NEW.log_index IS NOT DISTINCT FROM OLD.log_index
       AND NEW.amount_atomic_units IS NOT DISTINCT FROM OLD.amount_atomic_units
       AND NEW.observed_at IS NOT DISTINCT FROM OLD.observed_at THEN
      RETURN NEW;
    END IF;

    RAISE EXCEPTION 'dropship_usdc_ledger_entries row (id=%, status=%) is immutable.', OLD.id, OLD.status
      USING ERRCODE = '55000';
  END IF;

  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS dropship_usdc_ledger_immutability_trg ON dropship.dropship_usdc_ledger_entries;
CREATE TRIGGER dropship_usdc_ledger_immutability_trg
  AFTER UPDATE OR DELETE ON dropship.dropship_usdc_ledger_entries
  FOR EACH ROW
  EXECUTE FUNCTION dropship.dropship_usdc_ledger_immutability_guard();

-- 4. Pure append-only guard for dropship_audit_events (allowing only RI SET NULL on store_connection_id if the store row was deleted),
--    dropship_insurance_pool_ledger, and dropship_rma_inspections.
CREATE OR REPLACE FUNCTION dropship.dropship_audit_events_immutability_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'dropship_audit_events is append-only; DELETE is forbidden (id=%).', OLD.id
      USING ERRCODE = '55000';
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF OLD.store_connection_id IS NOT NULL
       AND NEW.store_connection_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM dropship.dropship_store_connections WHERE id = OLD.store_connection_id)
       AND NEW.id IS NOT DISTINCT FROM OLD.id
       AND NEW.vendor_id IS NOT DISTINCT FROM OLD.vendor_id
       AND NEW.entity_type IS NOT DISTINCT FROM OLD.entity_type
       AND NEW.entity_id IS NOT DISTINCT FROM OLD.entity_id
       AND NEW.event_type IS NOT DISTINCT FROM OLD.event_type
       AND NEW.actor_type IS NOT DISTINCT FROM OLD.actor_type
       AND NEW.actor_id IS NOT DISTINCT FROM OLD.actor_id
       AND NEW.severity IS NOT DISTINCT FROM OLD.severity
       AND NEW.payload IS NOT DISTINCT FROM OLD.payload
       AND NEW.created_at IS NOT DISTINCT FROM OLD.created_at THEN
      RETURN NEW;
    END IF;

    RAISE EXCEPTION 'dropship_audit_events is append-only; UPDATE is forbidden (id=%).', OLD.id
      USING ERRCODE = '55000';
  END IF;

  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS dropship_audit_events_immutability_trg ON dropship.dropship_audit_events;
CREATE TRIGGER dropship_audit_events_immutability_trg
  AFTER UPDATE OR DELETE ON dropship.dropship_audit_events
  FOR EACH ROW
  EXECUTE FUNCTION dropship.dropship_audit_events_immutability_guard();

CREATE OR REPLACE FUNCTION dropship.dropship_strict_append_only_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION '%.% is append-only; % is forbidden (id=%).', TG_TABLE_SCHEMA, TG_TABLE_NAME, TG_OP, OLD.id
    USING ERRCODE = '55000';
END;
$$;

DROP TRIGGER IF EXISTS dropship_insurance_pool_ledger_immutability_trg ON dropship.dropship_insurance_pool_ledger;
CREATE TRIGGER dropship_insurance_pool_ledger_immutability_trg
  AFTER UPDATE OR DELETE ON dropship.dropship_insurance_pool_ledger
  FOR EACH ROW
  EXECUTE FUNCTION dropship.dropship_strict_append_only_guard();

DROP TRIGGER IF EXISTS dropship_rma_inspections_immutability_trg ON dropship.dropship_rma_inspections;
CREATE TRIGGER dropship_rma_inspections_immutability_trg
  AFTER UPDATE OR DELETE ON dropship.dropship_rma_inspections
  FOR EACH ROW
  EXECUTE FUNCTION dropship.dropship_strict_append_only_guard();
