-- Dropship Batch 1 Financial Fences (DRP-R06, DRP-R08):
-- 1. Single-flight per-vendor off-session Stripe auto-reload attempt ledger.
-- 2. Durable Stripe webhook inbox (persist before HTTP 2xx ACK).
-- 3. Non-blank replay-key requirement on dropship_wallet_ledger (every row must
--    be anchored by dropship_wallet_idem_idx and/or dropship_wallet_ref_idx).
-- 4. Case-normalized transaction_hash and cross-null log_index collision fence
--    on dropship_usdc_ledger_entries so manual confirmation and chain watcher
--    observations can never double-credit the same on-chain transaction.

CREATE TABLE IF NOT EXISTS dropship.dropship_auto_reload_attempts (
  id bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  vendor_id integer NOT NULL REFERENCES dropship.dropship_vendors(id) ON DELETE RESTRICT,
  funding_method_id integer NOT NULL REFERENCES dropship.dropship_funding_methods(id) ON DELETE RESTRICT,
  rail varchar(30) NOT NULL,
  reason varchar(40) NOT NULL,
  credit_amount_cents bigint NOT NULL,
  card_fee_cents bigint NOT NULL DEFAULT 0,
  charged_amount_cents bigint NOT NULL,
  currency varchar(3) NOT NULL DEFAULT 'USD',
  status varchar(24) NOT NULL,
  stripe_idempotency_key varchar(160) NOT NULL,
  provider_payment_intent_id varchar(120),
  wallet_ledger_id integer REFERENCES dropship.dropship_wallet_ledger(id) ON DELETE RESTRICT,
  failure_code varchar(120),
  failure_message text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT dropship_auto_reload_attempt_rail_chk
    CHECK (rail IN ('stripe_card', 'stripe_ach')),
  CONSTRAINT dropship_auto_reload_attempt_status_chk
    CHECK (status IN ('in_flight', 'processing', 'succeeded', 'failed')),
  CONSTRAINT dropship_auto_reload_attempt_amounts_chk
    CHECK (
      credit_amount_cents > 0
      AND card_fee_cents >= 0
      AND charged_amount_cents = credit_amount_cents + card_fee_cents
    ),
  CONSTRAINT dropship_auto_reload_attempt_key_chk
    CHECK (btrim(stripe_idempotency_key) <> '')
);

CREATE UNIQUE INDEX IF NOT EXISTS dropship_auto_reload_attempt_key_uidx
  ON dropship.dropship_auto_reload_attempts (stripe_idempotency_key);

-- At most one active off-session Stripe PaymentIntent creation per vendor at any instant.
CREATE UNIQUE INDEX IF NOT EXISTS dropship_auto_reload_one_inflight_uidx
  ON dropship.dropship_auto_reload_attempts (vendor_id)
  WHERE status = 'in_flight';

CREATE INDEX IF NOT EXISTS dropship_auto_reload_attempt_vendor_created_idx
  ON dropship.dropship_auto_reload_attempts (vendor_id, created_at DESC);

CREATE TABLE IF NOT EXISTS dropship.dropship_stripe_webhook_inbox (
  id bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  provider_event_id varchar(120) NOT NULL,
  event_type varchar(120) NOT NULL,
  action_kind varchar(80) NOT NULL,
  payload jsonb NOT NULL,
  status varchar(24) NOT NULL DEFAULT 'received',
  attempts integer NOT NULL DEFAULT 0,
  last_error_code varchar(120),
  last_error_message text,
  received_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT dropship_stripe_webhook_inbox_event_id_chk
    CHECK (btrim(provider_event_id) <> ''),
  CONSTRAINT dropship_stripe_webhook_inbox_status_chk
    CHECK (status IN ('received', 'processing', 'processed', 'failed', 'requires_review')),
  CONSTRAINT dropship_stripe_webhook_inbox_attempts_chk
    CHECK (attempts >= 0)
);

CREATE UNIQUE INDEX IF NOT EXISTS dropship_stripe_webhook_inbox_event_uidx
  ON dropship.dropship_stripe_webhook_inbox (provider_event_id);

CREATE INDEX IF NOT EXISTS dropship_stripe_webhook_inbox_pending_idx
  ON dropship.dropship_stripe_webhook_inbox (status, received_at)
  WHERE status IN ('received', 'failed', 'requires_review');

-- Backfill deterministic idempotency keys onto any unanchored historical wallet ledger rows.
UPDATE dropship.dropship_wallet_ledger
SET idempotency_key = 'legacy-wallet-ledger:' || id::text
WHERE (idempotency_key IS NULL OR btrim(idempotency_key) = '')
  AND (reference_type IS NULL OR btrim(reference_type) = '' OR reference_id IS NULL OR btrim(reference_id) = '');

ALTER TABLE dropship.dropship_wallet_ledger
  DROP CONSTRAINT IF EXISTS dropship_wallet_ledger_replay_anchor_chk;
ALTER TABLE dropship.dropship_wallet_ledger
  ADD CONSTRAINT dropship_wallet_ledger_replay_anchor_chk
  CHECK (
    (idempotency_key IS NOT NULL AND btrim(idempotency_key) <> '')
    OR (
      reference_type IS NOT NULL AND btrim(reference_type) <> ''
      AND reference_id IS NOT NULL AND btrim(reference_id) <> ''
    )
  );

-- Normalize USDC transaction hashes to lowercase and block mixed NULL vs indexed
-- log_index entries on the same (chain_id, transaction_hash), closing the manual
-- credit vs. chain-watcher double-credit gap.
UPDATE dropship.dropship_usdc_ledger_entries
SET transaction_hash = lower(transaction_hash)
WHERE transaction_hash <> lower(transaction_hash);

ALTER TABLE dropship.dropship_usdc_ledger_entries
  DROP CONSTRAINT IF EXISTS dropship_usdc_tx_hash_lowercase_chk;
ALTER TABLE dropship.dropship_usdc_ledger_entries
  ADD CONSTRAINT dropship_usdc_tx_hash_lowercase_chk
  CHECK (transaction_hash = lower(transaction_hash) AND btrim(transaction_hash) <> '');

CREATE OR REPLACE FUNCTION dropship.prevent_usdc_tx_log_index_collision()
RETURNS trigger AS $$
BEGIN
  NEW.transaction_hash := lower(btrim(NEW.transaction_hash));
  PERFORM pg_advisory_xact_lock(
    1146312001,
    hashtext(NEW.chain_id::text || ':' || NEW.transaction_hash)
  );

  IF NEW.log_index IS NULL THEN
    IF EXISTS (
      SELECT 1
      FROM dropship.dropship_usdc_ledger_entries e
      WHERE e.chain_id = NEW.chain_id
        AND e.transaction_hash = NEW.transaction_hash
        AND e.log_index IS NOT NULL
        AND (TG_OP = 'INSERT' OR e.id <> NEW.id)
    ) THEN
      RAISE EXCEPTION 'USDC transfer (% on chain %) already has log-indexed observations; log_index is required',
        NEW.transaction_hash, NEW.chain_id
        USING ERRCODE = '23505';
    END IF;
  ELSE
    IF EXISTS (
      SELECT 1
      FROM dropship.dropship_usdc_ledger_entries e
      WHERE e.chain_id = NEW.chain_id
        AND e.transaction_hash = NEW.transaction_hash
        AND e.log_index IS NULL
        AND (TG_OP = 'INSERT' OR e.id <> NEW.id)
    ) THEN
      RAISE EXCEPTION 'USDC transfer (% on chain %) was already credited without a log_index; duplicate observation blocked',
        NEW.transaction_hash, NEW.chain_id
        USING ERRCODE = '23505';
    END IF;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_dropship_usdc_tx_log_collision
  ON dropship.dropship_usdc_ledger_entries;
CREATE TRIGGER trg_dropship_usdc_tx_log_collision
  BEFORE INSERT OR UPDATE ON dropship.dropship_usdc_ledger_entries
  FOR EACH ROW EXECUTE FUNCTION dropship.prevent_usdc_tx_log_index_collision();
