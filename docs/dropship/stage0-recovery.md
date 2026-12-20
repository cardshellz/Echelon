# Stage 0 · Reconnection and marketplace listing removal

**Connected testing is on hold.** The first local rehearsal covered Echelon commit `332899e93` on `codex/dropship-recovery-withdrawal`, based on `3b06d098c`. [PR #2238](https://github.com/cardshellz/Echelon/pull/2238) merged at `e2b09f60a` and owns the migration. The subsequent memory and withdrawal changes require their own review.

## What changed

| Decision | Behavior and evidence |
| --- | --- |
| Reconnecting a seller | A disconnected store or a change in eligibility at commit places the order in review. Replaying the same payload leaves the decision intact. See `server/modules/dropship/application/dropship-order-intake-service.ts` in `cancellationStatusForOrderIntakeEligibility` and `revalidateOrderIntakeEligibility`, plus `infrastructure/dropship-order-intake.repository.ts` in `readStoreContext`. |
| Cancelling an order | The original decision, owner, current attempt, order and payment evidence must agree. The worker rechecks before calling a provider and again after credential loading. Mixed or unproven orders never qualify. See `domain/order-cancellation-authorization.ts` in `cancellationAuthorization`, `application/dropship-order-cancellation-service.ts` in `processPendingCancellations` and `infrastructure/dropship-order-cancellation.repository.ts` in `isDispatchAuthorized`. |
| Planned disconnect | The vendor or staff member confirms removal. `infrastructure/dropship-withdrawal-queue.ts` in `queueWithdrawal` captures listing identities while the store is locked. New conflicting pushes are blocked. `dropship-withdrawal-targets.ts` in `readTargets` rechecks the publication, account, product, variant and marketplace references. Missing or inconsistent evidence stops the affected action. |
| eBay | `infrastructure/dropship-ebay-withdrawal.provider.ts` in `withdrawLocked` checks the seller, remote offer and shared inventory. It withdraws the specific offer and reads it back. The prior eBay selection worker remains in place. A local ended label alone is insufficient. |
| Shopify | `infrastructure/dropship-shopify-withdrawal.provider.ts` in `inspect` and `withdraw` checks numeric shop ID, domain, one variant, SKU, listing and push markers. A managed product moves to Draft. No product is deleted. `application/dropship-selection-change-service.ts` rechecks the preview against the actual selection. Re-selecting before a send supersedes unsent removal. |
| Interrupted operations | In `infrastructure/dropship-withdrawal.repository.ts`, `claim`, `authorizeSend` and `settle` use a versioned lease. A durable send marker makes a restarted attempt read-only. A timeout after reservation can leave an active listing requiring manual intervention. Recheck never erases the marker. |
| Final orders | A disconnect with managed listings waits for marketplace checks. eBay requires a clean later order poll. Shopify inspects recent orders and holds incomplete scans. `infrastructure/dropship-withdrawal-orders.ts` in `hasOutstandingStoreWork` checks unresolved orders, tracking, cancellation work and accounting evidence. A selection-only recheck cannot disconnect a store. |
| Alerts | `application/dropship-withdrawal-service.ts` in `tick` requests one email and in-app summary on review, with a separate completion notice for a verified disconnect. Provider access loss warning text covers listings that may still be live. A simulated notification is evidence only of the request to the notification service. |

Paths in the table after the first reference are relative to `server/modules/dropship`.

## Isolated verification on December 19

- The reconnect probe first reproduced a request to a fake cancellation provider on the prior code. The corrected case and mixed order control sent zero requests. The detailed cases are in `__tests__/integration/dropship-ebay-order-intake-recovery.integration.test.ts` lines 448–725.
- The expanded guarded run passed 1,531 tests in 65 files. All 65 forks had the guard installed. It blocked the 25 planned attempts, with zero unexpected denials and no missing probes. The 30 additional release checks passed. The network and worklist checks passed all eight cases. The client and server test TypeScript checks passed.
- The PostgreSQL 17 rehearsal uses the actual proposed SQL over reduced fixtures and simulated marketplace responses. The eBay sync and fulfillment suites each use a fresh database so test processes retain their restricted permissions. The database checks cover worker restart, stale outcomes, lost responses, simultaneous requests, missing or changed owners, revocation, re-selection, a relist, payment evidence, partial shipment and final poll conflict.
- Client coverage includes the vendor and staff settings components, action builders and stale authorization. Actual browser interactions and message delivery to a phone or mailbox remain unverified.

## December 20 follow-up on draft #2238

- The opening revision failed the design and SQL guards. The two settings views now use shared color styles. In `PgWithdrawalRepository.settle`, the completion timestamp is passed separately from the state. Check the [workflow results](https://github.com/cardshellz/Echelon/pull/2238/checks) for the exact revision under review.
- In `dropship-withdrawal.integration.test.ts`, three cases originally entered the grace period after a setup check, an order cursor or product ownership changed during a claim. The worker now retains the poll cutoff and target snapshot through settlement. All three cases held the connection for review.
- An earlier unpaid order may have no local intake yet. In `checkRecentShopifyOrders`, the provider mock returned a false all-clear when the search began at disconnect. It now searches recent orders plus unfinished orders throughout the grant. [Shopify's order search](https://shopify.dev/docs/api/admin-graphql/2026-04/queries/orders) and [query syntax](https://shopify.dev/docs/api/usage/search-syntax) document this filter. [Default order access](https://shopify.dev/docs/api/admin-graphql/latest/objects/Order) is limited to 60 days. Test real search behavior in the development store. Older unseen orders and indexing delays remain a risk.
- A second pair of regressions showed how a listing republished while a disconnect awaited review could escape a fresh inspection. `recheckWithdrawal` now requeues confirmed disconnect items. A persisted `verification_only` flag prevents a new send even for a listing that was already off sale. Selection rechecks continue to cover unresolved items only.
- The first desktop and mobile browser runs showed two stale message expectations and a real count error. `describeChooseSaved` now includes legacy Shopify quantity changes and reports eBay endings separately. The confirmation tests still require renewed consent and a different idempotency key when the preview changes.
- The draft SQL was revised before publication to retain verification-only state. On a disposable PostgreSQL 17.11 cluster with a generated owner, the initial baseline exhausted shared memory. With `max_locks_per_transaction=512`, forcing an exception on the last table left no new objects or migration record. The unmodified release runner then applied the migration once and made no change on repeat. A separate empty build produced 627 active migrations and 818 tables. The [hosted database build](https://github.com/cardshellz/Echelon/actions/runs/50629663241/job/156225346292) independently matched those counts on `3f8b0bb9e`. Production roles, workload and lock contention remain unverified.
- In `dropship-retired-reset-auth.integration.test.ts`, an isolated PostgreSQL staff login exercised permissions, finance step-up and revocation. The valid request returned 409 with a single vendor lookup, no reset command and no refund. A revoked session returned 401. This does not exercise deployed clients.
- The expanded guarded rehearsal passed 1,590 tests in 70 files, with 70 guards, 25 expected blocks, zero unexpected denials and no missing probes. The separate release rehearsal passed 30 tests. The Stage 0 launcher always runs all four standalone integration suites listed in `scripts/dropship-stage0/integration-manifest.ts`. The expanded local run includes additional unit and integration suites.
- A 30,000-size catalog ID read exceeded the 64 MiB threshold by 326,744 bytes. `DropshipSelectionAtpService` now iterates decisions, retains one page or capped ID sets and counts every match. The pricing transaction reads candidates and overrides sequentially. Three fresh local diagnostic runs passed the unchanged 5 s and 64 MiB serial checks (largest increase 46.8 MiB, slowest 3.52 s).
- Across 27 short batches, two pages plus two category reads increased sampled heap by 95.87 to 96.99 MiB combined, above the one prior comparison of 84.00 to 89.53 MiB. Sampling can miss peaks. Post-GC differences stayed within 0.42 MiB in the three runs. Candidates are still fully materialized. The diagnostic used mock ATP and listing tiers with optional production pricing and package checks omitted. Keep P08 open for a sustained Linux capacity drill with the full dependencies.

## Offline browser checks

Local Chrome rendered the actual components with synthetic API responses at 1440 and 390 pixels. All nine vendor cases passed after correcting the clipped confirmation button and grid overflow with an unbroken store name. Both marketplace flows required consent, polled for progress and offered a recheck. The stale Shopify selection challenge made no verification or removal request. The OTP field now has a programmatically associated label.

The staff partners tab passed eight permission and width combinations. It made 24 preview reads and no writes. Incorrect partner identity, an unsafe reset flag and denied access did not enable a wipe. The deployed app, real marketplace permissions and iPhone Safari remain unverified.

## Review the new database writers

Only `modules/dropship` owns writes to the request, item and recheck tables. The [writer manifest](../../scripts/writer-ratchet/baseline.json) adds no writers to existing tables. The [discovery guard](../../server/__tests__/unit/dropship-ci-discovery-ratchet.test.ts) now checks that the separate integration suites run inside the isolated workflow, outside the regular PostgreSQL shards. The [first check with the updated manifest](https://github.com/cardshellz/Echelon/actions/runs/50629663241/job/156225346680) failed because the original PR body omitted the required explanation. The draft now records both reasons. Review the result on the new pull request event.

## Membership and catalog regression coverage

The [PostgreSQL job on 8b01b4eae](https://github.com/cardshellz/Echelon/actions/runs/50630407102/job/156228339108) passed all seven vendor catalog checks, including the page over 30,000 sizes. The same job failed the membership disconnect scenario because the older isolated fixture lacked the withdrawal tables. The fixture now installs the tracking and withdrawal migrations and the unmatched-order table with its actual constraints. The three isolated membership tests passed locally. The grace test checks the exact deadline, absence of a queued removal for an empty store, continued token access during grace and credential purge at expiry.

The [mixed-platform listing test](https://github.com/cardshellz/Echelon/actions/runs/50630407102/job/156228339091) failed on a missing Shopify domain. The test database now includes the seller identity fields and installs the withdrawal migration through the release executor. The save echoes the preview hash. The test checks that a Shopify removal is queued once, stays unchanged on replay and is superseded when the vendor reselects the item before send. The eBay end requests and audit sequence are still checked. All 80 listing-end cases passed in a separate guarded PostgreSQL 17 cluster. Only that disposable fixture role had permission to create its per-suite databases.

## Bulk listing edits

`saveProductListingSettingsBulkWithClient` validates and locks the product set before writing.
`insertBulkRevisions` now projects each change as it builds one bounded payload.
`bulkRevisionPayloads` discards the per-row strings before the query suspends. The writer
keeps the 8 MiB UTF-8 statement limit, revision ordering, child keys, audited fields and
the surrounding transaction. The unit regression stopped on the second insert and used
to see all 250 mapped rows when the first query could require at most 89.

Run [the isolated memory check](../../scripts/dropship-stage0/README.md) with
`node scripts/dropship-stage0/run.mjs --bulk-memory`. PostgreSQL 17.11 on Windows,
Node 24.19.0, 10,000 products, 30,000,000 stored text bytes and 157 bytes of eBay
values per row gave the following observations. Each measurement used a fresh cluster.

| Version | Retained growth at inserts and commit | Sampled allocation peak |
| --- | ---: | ---: |
| Original diagnostic on #2238 | 140.1 MiB | 240.5 MiB |
| Repeat before the change | 124.3 MiB | 324.5 MiB |
| Streaming writer | 102.0 MiB | 266.4 MiB |
| Streaming writer in the expanded rehearsal | 102.0 MiB | 262.2 MiB |

The opt-in tests now check the combined edit and all six text cases against the 128 MiB
retained-growth limit using unrounded bytes. These samples can miss synchronous peaks
during a join. They do not cap process RSS. P08 still needs sustained concurrent load
with the full pricing and packaging dependencies on the deployment platform.

A separate disposable PostgreSQL fault test injected a database exception into batch
two after observing 2,208 revisions and one request. Both directions of `EXCEPT ALL`
matched the original contents of all four tables after rollback. The same key then
committed five batches with one ledger entry, 10,000 changed products and 10,000
audits. Replay returned the same request ID with no write statements.

The same suite exposed a PostgreSQL driver warning on size-price saves. The price
transaction builds its reader from one guarded client. `authorizeListingPrice` now
awaits the six reads in sequence and stops on the first error. The regression observed
six simultaneous reads before and one after. All ten targeted size-price cases passed
with deprecation tracing enabled and the original warning disappeared.

A separate warning came from `DropshipPricingRulesService.buildImpact` during a
profile review. The catalog and cost readers get the same client in
`PgDropshipPricingRulesRepository.execute`. The four price, listing, cost and policy
reads now run in sequence. This keeps the cost reader's savepoint local to its work.
Both the review and apply regressions failed before the fix. All 19 targeted PostgreSQL
cases passed without the warning afterward.

The isolated Windows worker also ran both combined edit cases with the two V8 limits
from `scripts/start-web.sh` (384 MiB old space and 16 MiB semi-space). Retained growth
was 101.4 MiB. The worker reported a high-water resident set of 406,288 KiB, or
396.8 MiB. Its baseline includes the test runner and excludes the web app and its
background jobs. This cannot establish headroom under concurrent production traffic.

## Build and load controls

Echelon #2239 merged as `82f0947a`. The December 20 18:24 UTC read of the last
1,000 releases per app showed Echelon v3707 and Club v1631 current. The platform
still listed 98 Echelon releases through v3706 and 32 Club releases through v1629
as eligible for rollback. These are inventory counts. Only selected versions
were exercised. Eligibility can change after a deploy or artifact expiration.

Echelon [preflight](../../.github/workflows/ci.yml) and
[buildAll](../../script/build.ts) require the
[offline contract](../../scripts/dropship-stage0/check-build.mjs).
Restoring the v3705 cancellation path or the v3706 withdrawal repository
stopped a local build and left a marker in the previous output intact.
Changing the deadline check to allow equality also failed the verifier. The protected build succeeded. Club draft #307
requires a 409 refusal for both a fresh lifecycle reset and the admin POST,
and a read-only CHECK. Its five workflows passed at `9cfa8264`. Reusing a
compiled artifact, or dropping both hooks, bypasses these checks.

In two disposable PostgreSQL 17 rehearsals, the migration entry points from
Echelon v3699, v3705 and Club v1629 each succeeded against a prepopulated
journal, failed with a stale password (28P01), then succeeded with the new
password. Two sessions remained usable after the change until explicitly
terminated. The exercise verified the migration clients with TLS and synthetic
credentials. It did not exercise the hosting platform, full release wrappers or
live jobs. Keep all deployment and connected-test approvals separate.

The [sustained test](../../scripts/dropship-stage0/README.md) runs after the
full listing suite on affected changes. The isolated Windows one-reader trial
completed 14 full edits and 124 reads in 122 seconds with 446.4 MiB peak RSS.
Reads used a separate fixture database on the same cluster. The 512 MiB figure
is a comparison with the entire web budget. No hard process cap, other web routes
or production jobs were present.

**P08 remains blocked.** Four continuous readers and the same 14 edits passed
once in 125 seconds with 702 reads and a peak of 476.70 MiB. A separate
ten-minute attempt stopped issuing work after 69.252 seconds because process
high-water RSS reached 531,280 KiB (518.83 MiB). Sampled RSS alone topped out
at 492.12 MiB, which would have missed this failure. Outstanding calls drained.
The eight committed edits accounted for 80,000 revisions and 80,000 audit rows.
All 402 reads completed in under five seconds. The post-drain heap after
collection was 44.95 MiB versus 45.13 MiB at baseline. The run demonstrates
peak pressure. It cannot establish long-term retention or safe web capacity.
The automated sustained job exercises the writer alone. Keep the combined
capacity result separate even if the job passes.

A second instrumented four-reader attempt reached 538,988 KiB (526.36 MiB)
during revision insertion. The writer-only fork passed at 460,016 KiB
(449.23 MiB) with 0.42 MiB additional heap after collection from warmup to
cooldown. The 77-file rehearsal passed 2,095 tests before the separate fork.
Keep the memory issue open until the combined case is repeatable within the
budget and there is evidence for the whole web process.

### Follow-up experiments and receipt checks

The [parent verifier](../../scripts/dropship-stage0/sustained-receipts.mjs)
requires two warmups, twelve measured edits, fourteen distinct request IDs,
three checkpoints, the full product and text volume and a rejected overlap.
It checks both the high-water RSS and retained heap. The revised normal
runner passed 1,159 tests in 45 files. The separate writer run passed at
438,228 KiB high-water RSS. These tests overlap the earlier extended run.

The current 8 MiB writer and experimental 4 MiB and buffered 8 MiB writers
each rolled back the second-insert failure exactly across four tables in
disposable PostgreSQL. Retrying committed one request covering 10,000 linked
products. The same key replayed without writes in all three cases.

Holding the production heap flags fixed, the 4 MiB diagnostic completed
66 edits and 3,277 reads in 608 seconds. Peak RSS was 491.55 MiB, leaving
20.45 MiB below the entire process budget. Separately, reducing the old-space
limit to 288 MiB completed 66 edits at 433.53 MiB but three page reads took
at least five seconds. The 8 MiB buffer experiment completed 66 edits and 3,610 reads. Peak resident memory reached 473.25 MiB with 0 reads at or above five seconds. No memory strategy has been adopted in production.

The runs shared a host with other diagnostics. Use these observations to choose the next experiment.
They do not establish causation. Full application capacity, shared database effects
and safe operating limits remain unverified. Keep customer testing on hold.

## Rollback and recovery

**Block a return to Echelon v3706 or earlier and Club v1629 or earlier.**
Echelon v3706 predates #2239's expired withdrawal claim fix. In isolated
tests the v3705 cancellation code requested one simulated cancellation after reconnect.
Its disconnect code entered grace with a pending removal. Echelon v3699 attempted
a simulated OMS stop before a conflicting command rolled back. Club v1629 attempted
a simulated subscription cancellation before a deliberately failed deletion. Even
a failed provider response left a canceled local status. Retired handlers avoided
the calls. The Club v1631 lifecycle and route matched the exercised protected source.

1. Prefer a forward repair preserving retired resets, reconnect controls, withdrawal
   tables and worker checks. Run the [source comparison](../../scripts/dropship-stage0/README.md#compare-rollback-sources-before-scheduling-a-release)
   on both repositories. An older migration runner accepted the newer database with
   zero migrations applied. This step cannot rely on release SQL to reject old code.
2. Before switching versions, verify enforced ingress denial of both legacy reset routes
   including the direct origin. Block incompatible staff and scheduled writes, drain
   all web and worker processes with older code, and account for in-flight calls.
   Keep the controls in place throughout recovery. If these conditions cannot be
   established, stop the switch and review affected work without replaying it.
3. Verify the candidate artifact, environment, schema hashes, dispatch gates, queues,
   identity and last clean order polls. Heroku can restore an earlier configuration
   while retaining the database. Check [Heroku release behavior](https://devcenter.heroku.com/articles/releases#rollback).
   A manual platform rollback can bypass this repository's source comparison.
   Review release eligibility and current process release IDs for every app.
   Exclude old artifacts, copied builds and any release with unverified origins.
   A version number alone cannot establish safety. Check that older artifacts
   have expired or are denied, and confirm who can deploy or roll back.
   If changing database access, first inventory every consumer, verify a safe
   build and a forward recovery build, and plan an approved maintenance window.
   Verify new connections, drain old sessions and confirm stale logins fail.
   Never give the replacement login to an unreviewed build. Keep historical
   migration records intact.
4. Reconcile unknown marketplace outcomes by reading the target. A committed send
   reservation permits verification only. In `PgWithdrawalRepository`, `resume` now
   checks both version and deadline. `authorizeSend` rechecks the clock after waits
   and commit. `settle` checks again before applying an outcome and advances the
   version on retry. A retry timestamp cannot reauthorize an expired claim.
5. Confirm release identities for every running process and verify real worker health
   separately. On December 20 around 14:40 UTC, Heroku reported Echelon v3706 web and
   inventory capture, Club v1631 web and Archon v528 web up with matching release IDs.
   This snapshot predates the follow-up fixes and cannot prove permanent exclusion of
   a stale process. No production rollback or destructive reset was attempted.

## Before a connected test

1. Review the registered migration `migrations/900000092000022380001_dropship_store_withdrawal.sql` and check the hosted workflows on the final PR revision. The SQL tested for rollback and retry has SHA-256 `238d817135e97d35658472f5f49072683b70c56853a5c433ed81c9456be200b4`.
2. Rehearse deployment and rollback. Apply the schema before enabling dependent code. Drain older web and worker versions. Verify the listing worker is enabled, its version gates are open and order intake is healthy. Watch pending age and staff review reasons. A stopped worker cannot send its own alerts.
3. On an isolated eBay sandbox seller and a separate external Shopify development store, verify the actual grants, listing markers, readbacks, a late sale and merchant edits. Shopify requests `read_publications`. Neither an expired grant nor an uninstall authorizes further writes. Check remaining listings directly if access is lost. A merchant can edit or republish a product after the final observation.
4. Prove Archon-OS delivery on the owner's iPhone with customer delivery off. Test escalation, acknowledgment and recovery. A shared outage can silence both applications.
5. Keep the six Stage 0 sign-offs open until the release worklist evidence is accepted. The owner confirmed that no physical return occurred. A targeted read-only lookup linked the recorded receipt status to one explicitly test-labeled intake. The return was already closed with no tracking or credit timestamp. The owner confirmed that all eight nonaccepted orders were independent seller orders. The accepted .ops sale matched its debit and delivery. These findings resolve all ten historical dispositions. Keep identifiers private. G05 sign-off still depends on deployed reset and rollback safeguards under G04. Do not replay, charge, ship or cancel those records from their stored flags.

This work does not establish a deadline extension policy across an outage, authorize cancellation of mixed orders or reconcile the seller's retail receipts. A marketplace request already in flight cannot be recalled by changing local state.
