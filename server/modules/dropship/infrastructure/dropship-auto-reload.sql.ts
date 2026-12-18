// Historical workers changed every error (including a lost response or a
// stale reservation) to failed. Exempt only confirmed refusal or preflight
// errors from dropship-stripe-error.ts and getStripe(), and an exact posting.
// Requires dropship_auto_reload_attempts alias a. Shared with the monitor.
export const HISTORICAL_UNRESOLVED_AUTO_RELOAD_SQL = `
  a.status = 'failed'
  AND a.wallet_ledger_id IS NULL
  AND NOT (
    COALESCE(a.failure_code, '') = 'DROPSHIP_AUTO_RELOAD_PROVIDER_FAILED'
    AND EXISTS (
      SELECT 1 FROM dropship.dropship_audit_events e
      WHERE e.vendor_id = a.vendor_id AND e.entity_type = 'stripe_payment_intent'
        AND e.entity_id = a.provider_payment_intent_id AND e.event_type = 'wallet_auto_reload_provider_failed'
        AND e.payload->>'attemptId' = a.id::text
    )
  )
  AND (
    a.provider_payment_intent_id IS NOT NULL
    OR COALESCE(a.failure_code, '') NOT IN (
      'DROPSHIP_STRIPE_CARD_DECLINED', 'DROPSHIP_STRIPE_SECRET_NOT_CONFIGURED',
      'DROPSHIP_STRIPE_CREDENTIALS_REJECTED', 'DROPSHIP_STRIPE_PERMISSION_DENIED',
      'DROPSHIP_STRIPE_REQUEST_REJECTED', 'DROPSHIP_STRIPE_GRANT_INVALID'
    )
  )
  AND NOT EXISTS (
    SELECT 1 FROM dropship.dropship_wallet_ledger l
    WHERE l.vendor_id = a.vendor_id AND l.type = 'funding'
      AND l.reference_type = 'stripe_payment_intent' AND l.reference_id = a.provider_payment_intent_id
      AND l.amount_cents = a.credit_amount_cents AND l.currency = a.currency
      AND l.funding_method_id = a.funding_method_id
  )`;
