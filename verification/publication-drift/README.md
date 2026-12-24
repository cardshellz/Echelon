# Bounded provider quantity readback recovery

## Invariant
The provider's acknowledged absolute quantity update is not proof that its
readback matches. Both a failed provider request and an acknowledged request
with a mismatched readback have a finite retry budget. Only exact matching,
consistent readback reaches verified. A mismatch must not monopolize the
provider or long-lived cutover freeze.

## Actual regression
A disposable real Shopify stock-send/outbox fixture reproduced both cases:
the next available time equaled the current time (no backoff) after a mismatch,
and the 10th successive mismatched readback still left the outbox queued.
The real worker calls a fixture transport, not Shopify.

The owner now preserves the immutable accepted-write attempt and mismatched
readback, schedules the same exponential backoff as a transport failure, and
moves the exact revision to the existing dead-letter state at attempt 10.
This retains Ops Health visibility and emits the same dead-letter correlation
only after commit. A stopped activation still follows its existing cancellation
path. No fake verification, new provider write, stock adjustment, mapping
change or authority switch occurs from the diagnostic state alone.

The focused regression verifies all 10 acknowledged responses and 10 failed
matching readbacks persist, no immediate repeat, no 11th write, exact
dead-letter status in product progress and one durable dead-letter log.

## Bounded model
The model bounds 10 attempts, acknowledgement with incorrect readback,
unknown response, delayed retry and exact matching readback. It does not model
provider network timing, additional targets, live Shopify or eBay acceptance.

| Configuration | Observed |
|---|---|
| BoundedReadbackRecovery.cfg | Pass: 68 generated, 59 distinct, queue empty |
| drift-ack-is-verified.cfg | VerifiedHasExactReadback violates (exit 12) |
| drift-no-backoff.cfg | NoEarlyRetry violates (exit 12) |
| drift-no-cap.cfg | RetryBound violates (exit 12) |
