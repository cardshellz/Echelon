# Order-edit shipment push failure ownership

## Invariant
An ordinary shipment-push failure must not consume the retry budget, dead-letter
or add a shipment review while an active OMS edit owns that WMS shipment. A
stale claimed retry worker must not add a review after a newer lease takes over.
A genuine deterministic failure without an edit owner still closes the retry and
flags the eligible shipment, as before.

## Actual entry-point evidence (disposable PostgreSQL only)
The ordinary retry worker calls the real WMS shipment-payload assembler and
persists the actual retry row/review flag; the fake shipping engine records
requests, never calls a provider. On the previously merged code five tests
returned `dead` instead of `pending`: simultaneous edit and independent
held/review/terminal flags, and an edit acquired while a permanent or exhausted
transient provider failure was returned. With the correction, an active edit is
classified before those independent guards in both WMS assembly and the legacy
ShipStation adapter. The retry failure classifier locks the current WMS order
then shipment inside the same transaction as the claimed retry and new review
stamp. A changed shipment identity or active owner defers; stale lease updates
cannot add a flag. Existing review evidence is preserved, not cleared by this
change. On release the synthetic fixture changes the quantity from one to three,
then the worker sends exactly the current three units using one engine call.
A concurrent real WMS row lock test confirms the worker waits for the ownership
commit before classifying the failed push. No actual Shopify, ShipStation, order
or production data was contacted. Provider acceptance/readback, shipment
snapshot generation across a completed edit, and historical review recovery
are separate concerns; no persisted incident is identified by this test.

## Bounded formal check
Run the TLC 1.8.0 release jar as documented in `../warehouse-recovery/README.md`,
using `EditPushFailure` and distinct metadata directories. This model covers
one permanent or last-attempt transient failure, edit acquisition/release,
independent held flag, one lease reclaim and failure classification. It models the
atomic state transition only, not HTTP transport or provider operations.

| Configuration | Observed result |
| --- | --- |
| `EditPushFailure.cfg` | Pass; 272 generated, 152 distinct, 0 remaining |
| `edit-push-guard-first.cfg` | `ReviewOnlyWithCurrentLeaseAndOwnership` fails (exit 12) |
| `edit-push-ignore-edit-race.cfg` | `ReviewOnlyWithCurrentLeaseAndOwnership` fails (exit 12) |
| `edit-push-ignore-lease.cfg` | `ReviewOnlyWithCurrentLeaseAndOwnership` fails (exit 12) |
