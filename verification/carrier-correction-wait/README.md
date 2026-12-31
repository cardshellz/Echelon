# Carrier corrective-pick wait admission

The carrier command stays durable and retryable, without spending a provider
or inventory attempt while the same active outbound label maps to one shipped
physical package and an ordinary unchanged member has an unresolved WMS pick
correction. Once that correction is resolved, a normally due retry is again
eligible on the next ordinary scheduler sweep. Unknown/ambiguous evidence,
new pending commands, expired leases and other error types are not suppressed.

This bounded model checks admission for the single current scheduler sweep
with an optional correction resolution before the sweep. The two negative
controls ignore a proven wait or permanently suppress a resolved wait. The
actual PostgreSQL fixture exercises repeated due sweeps, unchanged attempt
history, ordinary recovery after resolution, and positive admission of six
ambiguous/noneligible correction evidence shapes. It does not prove carrier
availability, physical corrections or live deployment acceptance.

TLC 1.8.0 publisher-verified jar: 120 states generated, 96 distinct, zero
remaining; both deliberate invariant violations exited 12 with the specified
name. This is bounded model output, not a claim of production acceptance.
