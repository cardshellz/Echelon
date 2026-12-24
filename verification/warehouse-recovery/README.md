# Picking and replenishment model

Run from this directory with Java 21 and the [TLC 1.8.0 release jar](https://github.com/tlaplus/tlaplus/releases/tag/v1.8.0):

```sh
java -jar /path/to/tla2tools.jar -metadir /temporary/path/tlc-normal -config WarehouseRecovery.cfg WarehouseRecovery
```

Rerun with each alternative configuration and a distinct temporary metadata directory:

| Configuration | Expected result |
| --- | --- |
| WarehouseRecovery.cfg | Pass; 6,697 generated, 972 distinct, 0 remaining, depth 9 |
| duplicate-replay.cfg | NoDuplicateMoves fails: committed pick, lost response, retry moves stock again |
| discard-short-progress.cfg | NoLostProgress fails: committed pick, short resolution loses progress |
| borrow-reserved.cfg | ReservationsProtected fails: replenish after free stock is exhausted, consume another order's reservation |

Invariant violations exit 12 under TLC 1.8.0. The failing cases are negative controls for the model, not observed application defects.

Two orders each have two stable command keys and two reserved units, with two unreserved units shared by both orders. Each physical pick moves one unit; stock changes and command receipts are atomic. The scanner may lose a committed response and replay the same order/key. A short marker can be set and reopened without moving stock. Replenishment moves one unreserved unit to a separate destination counter. The exhaustive state graph covers all reachable interleavings **within these bounds only**. The receipt count and physical progress are independent variables; the reservation and conservation invariants compare the resulting movements.

The model does not show that the application uses one atomic commit, that it keeps and resends a stable key, that users can always recover or that any path meets a latency target. It omits restarts before a commit, incorrect keys, lock timing, multi-unit actions, rollback failures, bin identity and provider calls. Deadlock checking is intentionally disabled because all modeled work may terminate. Check the real TypeScript/PostgreSQL path separately using disposable fixtures before making implementation or release claims.

## Shared donor case

`SharedDonorRecovery` models two orders with separate intent keys, one shared case,
one intact case reserved for a different order, and loose stock already reserved
for somebody else. Either order may start the shared break. The model treats
opening the case, accounting for both orders' entitlements, and committing the
first scan receipt as atomic. Entitlements are an abstraction, not a claim that
application tables always materialize both orders' pack reservations immediately.

Run with the same TLC entry point as above, substituting the module and configs below.
Use a separate metadata directory for each run. With TLC builds that support it,
`-noGenerateSpecTE` avoids writing replay artifacts into the working tree.

| Configuration | Observed with TLC revision `5e4bb0c` |
| --- | --- |
| `SharedDonorRecovery.cfg` | Pass; 841 generated, 196 distinct, 0 remaining, depth 5 |
| `shared-donor-replay-splits.cfg` | `OneBreak` fails; the retry opens a second case (exit 12) |
| `shared-donor-borrow-protected.cfg` | `ReservationsProtected` fails; another order's loose reservation changes (exit 12) |

The companion `canonical-pick-case-break.integration.test.ts` cases create real
claims on disposable PostgreSQL for the donor, follower, and a third order with
an intact case reserved. They launch the two physical commands in both submission
orders (plus a deterministic prepared-then-superseded claim), assert one case break and one movement, FIFO charge, and receipt per order,
then replay the discarded result without a second write. They verify the original
pick-face lot and the third order's resource and lot reservation remain intact.
A claim may legitimately be superseded during the race. When a losing command
references the superseded claim it must fail closed, with no receipt, pick or
cost; the test uses the existing audited strict-rebind primitive to move **only**
that claim reference before retrying the original key. This proves the recovery
primitive and its custody effects, not that the normal scanner calls it
automatically. Confirm that separately through WMS/browser, including a changed
bin or changed quantity, before adding any automatic retry.

The connected browser test is a different scenario with stock already at the
pick face. It advances delayed autofocus while a barcode is partially entered,
then drops the first **committed** scan response at the browser edge. The screen
must recover the durable count without repeating the write and accept a fresh
scan. No handheld or live warehouse timing was measured.

## Scanner retry after reservation replacement

`ScannerReservationRetry` separates the frozen scan, the replacement
reservation, and the atomic pick commit. The bounded model covers one scan
key and one replacement, a possible order-quantity change after rebind, and
replay after a lost committed response. It checks that only unchanged work
can commit and that a rejection or replay cannot add a movement. It does not
prove application behavior or an unlimited retry sequence.

| Configuration | Observed with TLC revision `5e4bb0c` |
| --- | --- |
| `ScannerReservationRetry.cfg` | Pass; 18 generated, 16 distinct, 0 remaining, depth 6 |
| `scan-retry-ignore-lineage.cfg` | `UnchangedWork` fails; a released and re-created reservation is treated as its predecessor's replacement (exit 12) |
| `scan-retry-ignore-commit-quantity.cfg` | `UnchangedWork` fails; a post-rebind quantity edit is allowed through (exit 12) |

The WMS API may retry the original strict scan once in the same request if there
is an immediate same-order successor with a direct reservation for the same
item and bin and unchanged requested demand. It reuses the command key and
checks the locked WMS quantity and custody before accepting the pick. If those
conditions fail, it does not fall back to relocation, conversion, or observed
stock on that retry. The connected browser fixture stages a synthetic successor
after the WMS freeze and before the first real pick attempt. It checks exact
stock, cost, receipt and visible progress, and rejects changed demand, a
release/re-claim without lineage, and a quantity edit after rebind. The fixture
does not run production claim acquisition, touch live data, or measure handheld
latency. The shared-donor database tests above separately exercise real claim
acquisition and the competing case break.

## Exact receipts, not just matching line counts

`PickerReceiptEvidence` models two distinct scanner commands targeting the
same absolute count, where only one can commit. The queue may show the current
line count even while an earlier command is unconfirmed. In the bounded model,
receipt lookup or definitive rejection can settle that command; queue progress
alone cannot.

| Configuration | Observed with TLC revision `5e4bb0c` |
| --- | --- |
| `PickerReceiptEvidence.cfg` | Pass; 16 generated, 9 distinct, 0 remaining, depth 4 |
| `picker-receipt-trust-count.cfg` | `ExactConfirmation` fails; B commits and the queue falsely confirms A (exit 12) |

The connected negative prepares scan A at 2/6, interrupts it before any
physical commit, and has command B commit 3/6. The deployed-base control
discards A on refresh. The revised client shows 3/6 but retains A after a
read-only command receipt check. A new scan cannot replace A silently:
the retry action submits A's original command key, and the server rejects its
stale progress. B remains the only committed receipt, stock movement and FIFO
cost. The companion positive loses A's response after A really commits;
it clears local uncertainty when that exact receipt is found and accepts
a later fresh scan. A PostgreSQL lock test also verifies that read-only status
does not wait for the command writer's row lock, does not modify the command,
and does not reveal a receipt to another picker.


## Unpick recovery: a receipt lookup is not cancellation

A lost response keeps the original unpick key and quantity on the device.
The server may not have seen the command yet, or may have recorded intent
without committing the reversal. Neither observation permits replacing the
retained request: the original dispatch can still finish. Receipt lookup is
read-only and actor/line scoped, including when an older client omits
`checkOnly`. The picker can retry the original request and read the refreshed
queue; replaying an old receipt must not replace a newer count on the screen.

| Configuration | Observed with TLC revision `5e4bb0c` |
| --- | --- |
| UnpickRetention.cfg | Pass; 63 generated, 23 distinct, 0 queued, depth 7 |
| unpick-release-missing.cfg | `NoLateCommitAfterRelease` fails: lookup misses the row, then the original request prepares and commits (exit 12) |
| unpick-release-prepared.cfg | `NoLateCommitAfterRelease` fails: lookup sees an intent without a receipt, then that intent commits (exit 12) |

The model covers one retained unpick, delayed preparation/commit, exact status
lookup, replay, and the decision to start a different unpick. It abstracts
physical reversal and receipt as one commit. It does not prove inventory
accounting, process timing, or handheld behavior. The companion PostgreSQL
cases exercise the two traces against a confirmation-only line with the real
order handler and command table. They fail on the previous implementation's
`canRelease: true` after demonstrating that the original late request can
still finish. The corrected handler leaves the record untouched, and an
explicit replay does not decrease progress again. The stocked connected
browser case separately checks the canonical inventory/FIFO reversal and
exact replay after the first committed response is discarded.

## Shared browser staff handoff

Pending scanner picks and unpicks use a key scoped to the authenticated picker, not just the
order line. Both routes check the optional expected picker against the live
session before preparing any command. It does not trust the expectation as
identity, and a session change cannot clear a prior command. A legacy browser
entry can be adopted only if the authenticated picker owns its prepared request
in the server ledger. If already committed, tell the picker to refresh and do
not also submit fresh work. Preserve unknown entries for operator review.

TLC `PickerHandoff.cfg`: 22 generated, 12 distinct, zero queued, depth 6.
`picker-handoff-shared-slot.cfg` violates `NoForeignReplay` (exit 12).
The connected desktop/mobile cases use real login, release and claim with two
staff accounts in one browser, test a prepared original and a committed reply
lost, and verify the second picker has a distinct command and only their own
stock, cost and receipt changes. The first picker resolves their own confirmed
receipt or retains the still-unresolved intent. This does not test a physical
handheld, fence a request already executing during assignment release, or
partition replenishment slots.

## Designated replenishment source (December 23, 2026)

`ReplenSourceFence` models two reserve bins and a second variant in the same bin,
with two physical units per source, one displayed intent, one task revision,
one assignment handoff and a possibly lost committed response. The commit is
atomic in the model; it must use the exact displayed source, not consume a
second unit on replay, and preserve stock conservation. Competing drains and
replans can occur before commit. The model is a contract, not a proof that all
application owners already share an atomic lock.

Run TLC 1.8.0 from this directory using the same command and a fresh metadir for
each config. Results on TLC revision `7c00e6c`:

| Configuration | Observed result |
| --- | --- |
| ReplenSourceFence.cfg | PASS: 4,678 generated / 1,404 distinct / 0 remaining |
| replen-source-substitution.cfg | FAIL: ExactSource (exit 12) |
| replen-source-stale-task.cfg | FAIL: AssignmentAndTaskCurrentAtCommit (exit 12) |
| replen-source-stale-owner.cfg | FAIL: AssignmentAndTaskCurrentAtCommit (exit 12) |
| replen-source-duplicate.cfg | FAIL: NoDuplicateMovement (exit 12) |

**Implementation finding:** on merged `4613b2fe`, a disposable PostgreSQL
fixture placed stock in reserve 300, demonstrated it as an eligible source,
then transferred the stock out of 300. Requesting 300 returned a completed
physical replenishment from reserve 100 instead of rejecting. This is a real
source/application counterexample in a synthetic database, not a production
incident. The regression now asserts no stock/ledger changes when the requested
bin cannot supply the move. A second fixture establishes an assigned feeder
and proves no substitution when it is empty, followed by successful exact
feeder execution and idempotent replay. Canonical claim tests compare stock,
claim resources, costs, pick receipts and WMS line progress across a wrong-bin
rejection and exact-bin execution. Browser tests check that the displayed
source ID is included in the pick request without an extra confirmation screen.

The configured feeder is a constraint, not a ranking preference. A pick-bin
without an assigned feeder may still use rule-authorized reserve discovery;
once the picker-facing plan specifies a location, the physical conversion must
use that location or reject. No new migration or new warehouse action is required.
The canonical claim retains exact source SKU authority; the complete presented
variant/task-revision/assignment freeze across separate pre-replenishment and
pick transactions remains a follow-up verification requirement. Live deployed
warehouse/handheld evidence is not claimed by these model or fixture results.

Overlapping scan acceptance: the list scanner now freezes the displayed source
on *each* scan. Count coalescing requires the same source as the in-flight
save; an incompatible or newly present/missing source is explicitly rejected
without optimistic progress and requires refresh/rescan. A delayed-response
browser fixture exercises unchanged, changed and absent-to-present source
contexts on desktop/mobile, while preserving normal same-bin bursts. This is
synthetic UI and payload evidence, not a live gun measurement.

### Pre-pick replenishment assignment admission

At merged revision `205dcd0c`, a disposable PostgreSQL counterexample prepared a
real picker command, replaced its order assignment, then submitted the
pre-replenishment leg under the original key. Inventory completed the transfer
of five base units despite the old assignment. The eventual canonical pick
would reject, but that rejection could not undo the earlier stock commit.

The Inventory owner now resolves a picker pre-replenishment key against the
original WMS command. Canonical-mode execution checks that admission before
planning and again inside the physical transaction (global cost-graph lock
first, authority pin, WMS order and line lock, then task and physical movement).
It checks assignment generation, exact line state and requested bin, rather
than trusting the current picker identity. Replaying an already completed task
returns its receipt without moving inventory. A pending *picker-owned* task
whose admission is terminally stale and has zero completed units is cancelled
with explicit audit evidence, allowing a new authorized command to create a
fresh task; a different caller cannot cancel an unrelated active task by
claiming it. Recovery cannot continue the stale movement. A newly claim-owned
conversion requires a fresh canonical pick rather than a second standalone
package execution. Legacy synchronous picking already holds the WMS lock;
legacy recovery without the owning caller is deliberately not authorized.

The disposable integration suite checks reassignment, order hold, changed line,
current assignment and exact replay after handoff, release/reclaim between a
rolled-back attempt and recovery, a replacement command, and a real lock
contender waiting during the stock movement. It asserts stock and transfer
records, not only return status. These are bounded application tests and do not
certify every WMS workflow or the deployed handheld path. The exact client
variant/fulfillment task identity and inventory adjustment legs still require
separate verification.

A later disposable counterexample on PR revision `a4994fb1` found that
a rejected, stale picker could still change a pending independent task before
the movement check: same-source reuse blocked it and alternate-source reuse
also replaced its source and bound a trigger. The task-decision writer now
holds the WMS admission lock before replan, creation or trigger binding; the
movement owner checks it again. A borrowed task's execution failure does not
mark its owner's task failed. Five added integration cases check stale and
authorized same/alternate sources, and reassignment after an authorized trigger
decision but before movement. The independent owner remains able to execute
the unchanged task once; valid picker reuse also moves once. This is disposable
database evidence, not evidence of a live incident or deployed acceptance.

### Found-on-shelf stock adjustment admission

On merged `3342f1c5`, the canonical pick path posted a separate positive
inventory adjustment from an expired picker confirmation. The disposable
PostgreSQL application fixture prepared a real WMS command that observed
20 units and confirmed 22, transferred the assignment, and called the canonical
pick-progress path. The eventual claim writer's real assignment check rejected
the pick, yet two on-hand units and a new lot had already committed. The fixture
stubs the later claim execution only at the actual WMS admission function; stock,
FIFO/lot, journal and receipt writers are real. This is not a live incident.

The adjustment owner now requires the original prepared manual confirmation,
locks the WMS order and line after the cost graph lock, validates the mapped
SKU/bin, and compares the exact observed on-hand quantity under the inventory
level row lock before adjusting. The quantity receipt, inventory transaction
(with original picker command and order/item links), and nonblocking WMS
discrepancy review commit together; a failed later pick cannot hide that count.
The same immutable adjustment key replays an already recorded result without
moving stock or creating a second review. A valid observation may independently
commit before a subsequent pick; this is not a claim that the two legs are one
transaction.

The disposable suite proves assignment change, hold, edited quantity and SKU,
changed stock between read and write, wrong target/quantity rejection, valid
confirmed stock and retry, review insertion failure rollback, and an actual
reassignment contender waiting through the adjustment/review commit. All 34
inline replenishment and stock-observation integration cases passed.

The bounded `FoundStockAdmission` model separates the observed count from
other count changes and picker admission from assignment/line/hold changes,
and makes adjustment, receipt and review atomic. It also models a lost response
and replay. Run with the same TLC invocation described above:

| Configuration | Observed result |
| --- | --- |
| `FoundStockAdmission.cfg` | Pass; 521 generated, 224 distinct states, 0 remaining |
| `found-stock-stale-owner.cfg` | `CurrentAtCommit` fails (exit 12) |
| `found-stock-stale-count.cfg` | `ExactCountBasis` fails (exit 12) |
| `found-stock-missing-review.cfg` | `ReceiptReviewAtomic` fails (exit 12) |
| `found-stock-duplicate.cfg` | `NoDuplicateAdjustment` fails (exit 12) |

The model's finite state proof and PostgreSQL counterexample/regressions do not
establish deployed handheld behavior, the full claim execution after a valid
new count, short-pick discrepancy zeroing, or the complete picker workflow.

The Technical Audit order snapshot now separately reports explicitly linked
found-stock adjustments, their before/after balances and quantity-receipt link.
The projection never changes a pick command's uncommitted state into a
committed pick; historical free-text adjustments are explicitly not covered.
It also recognizes the distinct `:pre-replen` trigger receipt (including
borrowed tasks) instead of treating it as absent. The disposable projection
fixture proves separate committed adjustment versus uncommitted pick and
excludes another order's adjustment.

### Found-on-shelf displayed observation

The assignment fence alone did not cover time spent in the confirmation
dialog. On `910f5852` a disposable PostgreSQL fixture displayed PICK / 20,
then an independent count added one unit before a new confirmation request.
The old boolean-only confirmation posted another unit and new lot (21 → 22);
the displayed basis was never included in its request.

The confirmation now carries the server-returned order, line, SKU/variant,
bin ID/code, displayed count, line and pick quantities, and assignment
revision. It cannot inherit a refreshed queue bin; both the client event and
server validate the identity. The inventory owner compares the original
displayed balance under its physical lock and the original quantity receipt
still provides replay safety. A superseded observation requires a new prompt;
an older boolean-only confirmation fails closed. Ordinary scanner and
replenishment paths remain separate. This is a concurrency consistency
contract, not a cryptographic proof that a picker physically observed stock.

The separate bounded `FoundStockConfirmation` model covers Show → Confirm →
Commit with intervening bin replan, reassignment, and count changes. The valid
model completes with 252 generated / 135 distinct states; recomputing the
count, retargeting the bin, or replacing the original picker generation at
confirmation each violates `ExactDisplayedObservation` (exit 12). Model
coverage is bounded, and these disposable owner/browser fixtures do not
establish production or handheld acceptance.

### Short-pick source and delayed receipt admission

On merged `9091a7ed`, a disposable PostgreSQL fixture created five real
on-hand units in OTHER and recorded a zero-movement short whose committed
line was assigned to PICK, but whose request named OTHER. The former
follow-up accepted the raw bin ID and depleted all five units and their lot
from OTHER. A second counterexample, after correcting source selection,
committed a short at PICK, reopened the line, then delivered the old short
receipt. The former follow-up zeroed 17 unreserved units (20 → 3) and could
enqueue replenishment for that already reopened line.

The status-only new short now checks a supplied explicit source when the
tracked line is assigned. Both inventory correction and queued replenishment
use the same picker SKU/variant/bin/warehouse eligibility resolver as ordinary
picking. No unassigned fallback, inactive/frozen/nonpickable bin, remapped
variant, or wrong warehouse can authorize a stock follow-up. An older
committed receipt can remain historically valid while its stock follow-up is
skipped; both paths compare the current line to its committed short snapshot
before applying follow-up work. Stale receipt skips happen before reservation
release. At that verification step, normal valid shorts still zeroed the quantity the existing owner
allowed and queued the correct bin; the later line-only count authority section
supersedes the zeroing behavior. Existing follow-up behavior for a genuinely
short order's shipment hold is unchanged.

The bounded `ShortPickSource` model establishes source consistency **at
resolution**, not transaction-time authority over a count. The valid model
checked 841 generated / 348 distinct states; trusting a different explicit bin,
a changed SKU mapping, or a reopened line violated `ExactSourceAtResolution`
(exit 12 each). Actual disposable stock/lot regression tests prove the two
counterexamples and their corrections; configuration-ineligibility cases vary
the source read rather than disabling the disposable database's cutover
protection. Queued replenishment is observed at its service call boundary and
shipment-hold behavior is covered separately by existing unit tests.
Remaining proof: races after source/current-line read and before the negative
adjustment or spot-count commit, exact durable count basis, and canonical
claim displacement selection (including another line/order's claims).
No production or deployed handheld acceptance is established by this test.

## Line-only shortage is not a physical count

A new disposable PostgreSQL regression against the #2264 implementation showed
that a status-only short on the correct current bin still set recorded inventory
from 20 to 3 without a physical observation. If five independently received units
arrived after the short receipt, the delayed follow-up set 25 to 3 and removed
those five units from their new lot as well. The calculation also treated the
entire open claim of the order as the shorted line, rather than the claim line.

The short follow-up now records a nonfreezing draft bin-count request rather
than inventing a physical count from reservations. It does not release the
order's remaining claims or issue any independent stock adjustment. The existing
short-replenishment queue still checks the designated source and is separate
from physical count approval, and the existing shipment hold remains. A real
supervisor count uses the normal cycle-count owner and its actual count and
claim-displacement policy. A pending draft is not an approved count, a stock
adjustment, or proof that a bin is empty. The picking log links the exact short
command/line and the draft ID when available, and records no adjustment.
The picker UI distinguishes a committed Short Pick needing count review from
rejected progress and from a successfully corrected inventory variance.

`ShortPickCountAuthority` explores a single status-only short, one possible
independent receipt and delayed follow-up. It starts with 20 on hand, three
units reserved by the shorted line, four by a sibling line, and two by another
order. This bounded model concerns only the short follow-up, not the independent
supervisor count, task execution, or subsequent reserve/release actions.

| Configuration | Observed with TLC 1.8.0 |
| --- | --- |
| `ShortPickCountAuthority.cfg` | Pass; 8 generated / 6 distinct states |
| `short-count-inferred.cfg` | `NoInventedCount` fails (exit 12) |
| `short-count-fallback.cfg` | `NoInventedCount` fails (exit 12) |
| `short-count-false-review.cfg` | `TruthfulReview` fails (exit 12) |

The disposable owner tests create real quantity/lot balances and canonical
claim resources for the same-SKU sibling and the newer unrelated order, then
assert the exact claims, allocations, quantity journal and lots remain unchanged.
The real draft request and picking log are persisted and sequential replay does
not duplicate either. The fixture observes replenishment at its call boundary;
actual designated-source execution is independently tested by the preceding
replenishment suite. The browser callback tests verify that queued or unqueued
count review is not shown as a failed pick or completed inventory adjustment.
Remaining separate verification: latest command identity on equal-state ABA,
atomic admission of replenishment against a current short, concurrent draft
count deduplication, and deployed/handheld acceptance. No production stock or
live provider was touched.

## Current short receipt, not equal-state ABA, owns new Replen work

Previously a Short Pick could pass a read-side eligibility check, reopen while
its Replen plan was being prepared, and still create a queued task or persist a
no-work trigger. Active-task reuse could also bind and replan shared work. The
actual disposable task-owner fixture reproduces both stale new-task and
no-source cases; the latter could mask a later valid retry. A mere `short`
status or equality of all quantities does not prove the same report: a newer
short may have identical values, even with the same application timestamp.

A sparse WMS `current_short_pick_receipts` marker is updated in the *same*
transaction as an actual short command receipt, including canonical positive
partial pick custody. The line-owner trigger invalidates the marker on changed
short progress/identity or deletion, independently of which app writer runs.
No legacy item rows are rewritten or backfilled; a historical command or
older writer with no marker cannot authorize a **new** keyed trigger. A prior
committed trigger receipt is read-only replayable regardless of a subsequent
reopen. A rollback retains the old marker. The migration uses bounded lock
acquisition, a separate table and triggers; disposable PostgreSQL reproduces
read-only compatibility and writer contention rollback/retry. No deployment
is established.

The short-task owner checks that marker, current order/line, exact variant and
pick bin and designated parent source under the actual queue decision locks,
including existing shared task binding and no-work receipt. It does not
replan a shared task during a short-only binding; the existing task execution
owner handles source re-resolution. Queue-only admission does not acquire a
global cost graph lock or perform a physical stock movement. Task execution,
subsequent source stock contention, legacy generic non-picker keys and
historical markerless short recovery remain separate evidence boundaries.

`ShortReplenAdmission` bounds two distinct short receipts, reopen/old-writer ABA,
hold/source changes, queued or no-work decisions, and read-only replay. It does
not model wall-clock latency, actual worker execution or arbitrary line counts.

| Configuration | Observed with TLC 1.8.0 |
| --- | --- |
| `ShortReplenAdmission.cfg` | Pass; 1,046 generated / 298 distinct states |
| `short-replen-equal-state.cfg` | `AuthorizedAtCommit` fails (exit 12) |
| `short-replen-reopened.cfg` | `AuthorizedAtCommit` fails (exit 12) |
| `short-replen-source.cfg` | `AuthorizedAtCommit` fails (exit 12) |
| `short-replen-no-work.cfg` | `AuthorizedAtCommit` fails (exit 12) |
