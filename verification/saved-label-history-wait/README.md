# Saved-label history review wait

A settled saved-label status retry depends on the exact order's package history. If an earlier attempt returned SOURCE_REFRESHING and the history owner is in stale-generation review with no new invalidation, a due active unleased history job does not consume another attempt. New/pending jobs, return labels, missing or retrying dependency, other failures, and expired leases remain eligible. A new invalidation or history reopen restores admission. This model abstracts the scheduler gate, not historical package contents, provider service, or actual delivery.

The real PostgreSQL integration exercises the owner queue, lease fencing, invalidation and resumption. Worker/scheduler tests distinguish claimed/completed/errors from exact history review wait metrics; count unavailable is null, not zero.
