# In-flight picker assignment verification

Baseline: Echelon 14c1c658 (live release v3694 at the start of this check).
All database and HTTP experiments use the warehouse connected fixture with a
disposable PostgreSQL database. Nothing here issues a production request.

## Expected behavior

A fresh physical inventory write must still belong to the assignment under
which it was admitted. Release and re-claim create a new assignment even if
the operator is the same. A committed receipt may be replayed to the original
actor without a second inventory operation. Never infer safe retry or undo
from a different worker's count.

## Evidence

The stocked browser fixture holds the real canonical owner call after durable
intent freeze and before the physical transaction, completes normal release
and claim through the HTTP routes, then allows the original request to finish.
The pick baseline fails in all four browser/schedule combinations: the request
returned HTTP 200 and recorded another pick, stock movement, cost record and
receipt after the change in assignment. Each release and claim completed
before resuming the request. The unpick baseline also failed in all four combinations: it returned HTTP 200, reversed one picked unit, restored one on-hand unit and one reservation, and recorded another movement, cost record and receipt. This is not evidence of a production incident.

AssignmentFence.tla explores a bounded two-operator, one-line model with one
pending pick or unpick. TLC explored 130 distinct states (224 generated,
queue empty, depth 8). Disabling the fence violates NoStaleCommit; checking
actor but not assignment generation also violates it on re-claim. The model
does not prove the deployed code, access policy, or all stock/cost invariants.

## Remediation gate

Bind new ordinary pick and unpick intents to a server-verified assignment
generation, and compare it under the same WMS order lock as physical custody.
Replay an existing receipt before applying that new-work fence. Reject a
changed generation before moving inventory or refreshing/rebinding the claim.
Keep correction, assembly, and service-owned commands on their separate
authority paths. Include lost-reply replay, release-only, cross-operator,
same-operator re-claim, and valid current-operator controls. Prove canonical
and legacy separately before treating the warehouse cutover as universal.
Live rollout and physical scanner acceptance are separate gates.

## Implementation in draft #2228

The additive WMS migration maintains an order-local assignment revision. A
timestamp collision on re-claim cannot revive the original request. The
picker API freezes the revision in its command receipt record, independent
of the client-provided command hash. Both physical owners check it under the
order lock used by assignment writers. The WMS-only status path uses the same
fence. Existing completed receipts are recovered before checking the current
assignment; an unfinished historical command without a revision must refresh
instead of acquiring a new assignment silently. Apply the migration before
starting code that reads the new column; let old in-flight processes drain.

Scope: pick progress, stock issue, and stock reversal. An independent inline
replenishment task initiated before the canonical stock transaction remains a
separate inventory-owned operation; this is not proof of its handoff fencing.
No production writes or handheld check were performed.
