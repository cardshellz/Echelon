-- dropship_batch3_sso_and_entitlement
-- Option A 1-click SSO single-use nonce ledger and 72h membership grace standing reason.

CREATE TABLE IF NOT EXISTS dropship.dropship_sso_handoff_nonces (
  jti varchar(128) PRIMARY KEY,
  member_id varchar(255) NOT NULL,
  issued_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT dropship_sso_handoff_nonces_window_chk CHECK (expires_at > issued_at)
);

CREATE INDEX IF NOT EXISTS dropship_sso_handoff_nonces_expires_at_idx
  ON dropship.dropship_sso_handoff_nonces (expires_at);

ALTER TABLE dropship.dropship_vendors
  DROP CONSTRAINT IF EXISTS dropship_vendors_standing_reason_chk;

ALTER TABLE dropship.dropship_vendors
  ADD CONSTRAINT dropship_vendors_standing_reason_chk CHECK (
    standing_reason IS NULL
    OR standing_reason IN ('card_declined', 'funding_returned', 'operator', 'membership_grace')
  );
