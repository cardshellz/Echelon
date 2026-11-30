-- dropship_batch2_order_fulfillment_fences
-- Bounded outbound marketplace cancellation retries + backoff schedule on dropship_order_intake.

ALTER TABLE dropship.dropship_order_intake
  ADD COLUMN IF NOT EXISTS cancellation_attempt_count integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS next_cancellation_attempt_at timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'dropship_order_intake_cancellation_attempt_count_chk'
  ) THEN
    ALTER TABLE dropship.dropship_order_intake
      ADD CONSTRAINT dropship_order_intake_cancellation_attempt_count_chk
      CHECK (cancellation_attempt_count >= 0);
  END IF;
END;
$$;

CREATE INDEX IF NOT EXISTS dropship_order_intake_cancellation_retry_due_idx
  ON dropship.dropship_order_intake (next_cancellation_attempt_at, id)
  WHERE status IN ('cancelled', 'rejected')
    AND cancellation_status IN (
      'payment_hold_expired',
      'order_intake_rejected',
      'marketplace_cancellation_retrying'
    );
