# Dropship launch record · Stage 0

**17 December 2026 · Live testing on hold.** Use new synthetic accounts in isolated systems. Do not follow the old walkthrough's step 3.3, charge a card, post a listing, send a customer notice, cancel a vendor order or release a shipment. The changes described here are local candidates. The deployed releases below predate these safeguards.

[Release worklist](release-worklist.json) · [Isolation guide](../../scripts/dropship-stage0/README.md) · [Outage drill](../../scripts/dropship-monitor/README.md)

**Local candidates on codex/dropship-stage-0** · Echelon `a9bfa739aeb42496593085e7852f7cc45d0bdc98` and Club `d881f014d511db618247e35527f5b7403eda6740`. No push, merge to main or deployment. Use the original three source revisions in the JSON for issue reproduction and these candidate revisions for local verification.

## Operating decisions

Preserve both subscription purchase paths for launch and manage both in .ops. Earn ACH advances and charge a backup card only for the authorized shortfall. Account for what the vendor owes .ops. Buyer payments, retail proceeds and reconciliation belong to the vendor. Require merchant authorization, known exclusive line ownership, a valid reason, an independently confirmed stop and correct outage-adjusted deadlines before automatic cancellation. Never cancel mixed or uncertain orders. Keep incident thresholds configurable in Echelon. Separate staff alerts from affected-vendor communication and public status. These are requirements for the later gates.

## G01

**Release · evidence needed.** Release and process metadata were read using Heroku releases and ps JSON output, retaining only version, commit prefix, status and process counts. Recheck before promoting any candidate. Repository names below are under cardshellz. All source paths in this record refer to Echelon unless marked Club or theme.

| Source | Checked main revision and release | Basis and outstanding proof |
| --- | --- | --- |
| Echelon | `12e633b095d1b57deb56c79681a20b54215f283e`, v3698 succeeded, prefix `12e633b0` | Previously v3697 at `aed2f434`. Latest sample had one web and one inventory-capture process up. `git diff --stat 14c1c6581..12e633b09` showed 36 changed files. `git rev-list --count 14c1c6581..12e633b09` returned 10. Changes include picker, inventory, CI and migrations. No changes under server/modules/dropship in this range. |
| Club | `3233a6afb1a00a42283cd4cf4c968d57e51a77f4`, v1629 succeeded, prefix `3233a6af` | Same as the review. One web process up at both reads, scheduler visible on the first only. Insufficient evidence for scheduled completion or downtime. |
| Theme | `2cae00d5c51a62c2bcff9423577a2074ff7e258e` | Six files changed from `a5aaff3f1c3d9a53db1e32744f27cc85ece452e7`, including `templates/page.shellz-club-2.json`. Storefront owner must compare the published theme ID and asset digests to this revision. |

**Read-only database evidence.** Both application database connections reported 170011 and en_US.UTF-8 for datcollate and datctype. Transactions reported read_only on, used a three-second statement timeout, 500 ms lock timeout and rollback. No customer details were requested. Echelon's `_migrations` held 629 records, including the online picker migration and excluding the retired one. [activeMigrationFiles](../../scripts/migrations/active-migrations.mjs#L18) explicitly excludes the retired file. Club returned 26 journal and 119 manual rows from the two tables named in Club `server/migrate.ts:39,124–172`. Counts alone cannot prove schema parity or backup restorability.

Reproduce the three aggregate queue samples in a read-only session. Each returned zero, so the oldest age was null. These are open-state counts, including future retries. They cannot establish polling success, provider backlogs or the absence of missing orders. The exact due predicates are in `dropship-order-processing-runner.ts:132–149` and `dropship-listing-push-job-runner.ts:57–69` under server/modules/dropship/infrastructure.

```sql
BEGIN READ ONLY;
SET LOCAL statement_timeout = '3s';
SET LOCAL lock_timeout = '500ms';
SELECT 'intake' AS queue, count(*), now() - min(updated_at) AS age
FROM dropship.dropship_order_intake WHERE status IN ('received','retrying','processing','payment_hold')
UNION ALL SELECT 'listing_jobs', count(*), now() - min(created_at)
FROM dropship.dropship_listing_push_jobs WHERE status IN ('queued','processing')
UNION ALL SELECT 'listing_ends', count(*), now() - min(created_at)
FROM dropship.dropship_listing_end_requests WHERE state IN ('pending','ending','failed');
ROLLBACK;
```

**Worker configuration and inference.** [Web startup](../../scripts/start-web.sh#L4) exports production mode. [Web scheduler registration](../../server/index.ts#L984) starts 12 dropship workers subject to [scheduler flags](../../server/infrastructure/scheduler-config.ts#L8) and individual gates. Heroku config:get returned DISABLE_SCHEDULERS=false. Under DROPSHIP_, EBAY_ORDER_INTAKE_WORKER_DISABLED, LISTING_PUSH_WORKER_DISABLED and ORDER_PROCESSING_WORKER_DISABLED were false, ORDER_PROCESSING_WORKER_ENABLED true. The other listed worker enable/disable and interval settings returned blank. The table gives **source defaults**, never observed completion times. The worker source files in the following table are in server/modules/dropship/infrastructure unless indicated.

| Worker | Expected cadence or gate | Source |
| --- | --- | --- |
| Order processing and listing push | 10 seconds each | dropship-order-processing-runner.ts:65,291–300 and dropship-listing-push-job-runner.ts:41 |
| eBay sales and returns ingestion | 5 minutes each | dropship-ebay-order-intake-runner.ts:9,43–57 and dropship-return-intake-runner.ts:27,58–62 |
| Returns maintenance | Hourly in production | dropship-returns-maintenance-runner.ts:90,182–198 |
| USDC | Requires explicit true, absent in this read | dropship-usdc-watcher-runner.ts:27,46 |
| Cost detection and catalog arrivals | 60 seconds each | dropship-cost-detection-config.ts:13–20, dropship-cost-detection-runner.ts:51,91–93 and dropship-catalog-arrivals-runner.ts:38–42 |
| Ends, category marks and rules conversion | 10 seconds, 1 hour and 1 hour | dropship-listing-end-runner.ts:29–33, dropship-category-marks-runner.ts:27–28 and dropship-rules-conversion-runner.ts:31–32 |
| Marketplace sync back | 15 minutes | dropship-marketplace-sync-runner.ts:34–43 and ../domain/marketplace-sync-sweep.ts:18 |

Platform must demonstrate last successful completion, oldest unserved item and independent alarm for each required job. Finance must decide whether USDC stays unavailable until F09. Release must verify applied hashes, restoration, the precise published theme, individual reviewers and a second serving path or tested failover. A single web process at the time of sampling is insufficient evidence for high availability.

## G02

**Release · local coverage passed, independent isolation evidence needed.** Use locked dependencies in a clean checkout without environment files, Node 24 and PostgreSQL 17. Run `node scripts/dropship-stage0/run.mjs`. [Launcher](../../scripts/dropship-stage0/run.mjs#L8), [temporary database](../../scripts/dropship-stage0/postgres.mjs#L27), [transport checks](../../scripts/dropship-stage0/guard.cjs#L20) and [probes](../../scripts/dropship-stage0/isolation.stage0.mjs#L38) exercise two synthetic vendors, a non-superuser database login, Stripe, mail, ShipStation, eBay, scheduled and staff Shopify calls and paging. Latest run had 288 passes, 11 files, 11 guarded processes, 15 accepted local connections, 24 planned denials across 23 probe names, no unexpected denials and no missing required probes. The process exit and final JSON record must both pass.

The runner initializes its disposable PostgreSQL cluster with locale C. The guard covers the selected JavaScript test workers. It cannot certify native dependencies, arbitrary programs, browser traffic, staff actions in deployed apps or a whole host. Platform must supply an independently verified outbound deny policy and destination inventory. Commerce, Finance and Fulfillment must validate scoped stores, provider test identities, no-ship labels, mail and paging sinks and reconcile dispatch logs. Never substitute a live vendor or a QA flag. If the runner is killed, check its temporary directory for a running PostgreSQL instance before cleanup.

## G03

**Release · in progress.** Local Windows runs used Node 24.19.0 and PostgreSQL 17.11. The Echelon application build completed with a bundle-size warning. Application, server, client and browser TypeScript checks passed. The design guard reported no new violations against 12e633b09. The targeted six-file liveness, discovery, browser selection and finance guard run passed 143 tests. Counts overlap across suites. Do not add them into a single release score. Club's local PostgreSQL suite passed 1,876 tests in 190 files. The theme snapshot passed npm run check and 318 tests with Chrome. The four original Club checks failed at Initialize containers. The unchanged revision passed all reruns on GitHub [CI](https://github.com/cardshellz/shellz-club-app/actions/runs/49896834240/job/154751709402), [orders](https://github.com/cardshellz/shellz-club-app/actions/runs/49896834242/job/154751763386), [coupons](https://github.com/cardshellz/shellz-club-app/actions/runs/49896834350/job/154751811579) and [collections](https://github.com/cardshellz/shellz-club-app/actions/runs/49896834159/job/154751840806). The [refreshed Echelon base](https://github.com/cardshellz/Echelon/actions/runs/50178682588) also passed CI. Local revisions still require CI.

| Check | Evidence and next requirement |
| --- | --- |
| URL regression | Prior replacement produced port 4-19 and left channel 104 when the port was 41049. [listingUpdatesUrl](../../server/modules/marketplace-listings/__tests__/unit/listing-update-http.test.ts#L24) now builds the path from independent values. The invalid-channel HTTP test must return 400 before calling the service. |
| Browser skip audit | Two former mobile skips now pass on both layouts. [In-flight navigation](../../test/browser/dropship-policy-catalog-steps.spec.ts#L171) exercises Back while a save is unconfirmed. [Bulk price limit](../../test/browser/dropship-policy-listing-settings-prices.spec.ts#L320) verifies zero writes at 201 and a single save at 200. |
| Seven intentional layout exclusions | Run the original nine cases and the new QA check on both projects of playwright.dropship-pricing.config.ts. Result was 13 passes, 7 exclusions. Under test/browser/dropship-policy-listing-settings-, six phone-only cases passed on mobile at bulk.spec.ts:487, categories.spec.ts:961, drawer.spec.ts:474 and 1266, prices.spec.ts:428 and updated.spec.ts:510. Desktop pagination passed at updated.spec.ts:488. [UpdatedProductsSheet](../../client/src/pages/dropship/listing-settings/UpdatedProductsSheet.tsx#L358) renders Load more on mobile. No physical-device claim. |
| P08 | The original review found 12 catalog-arrival failures under the C locale. Another locale passed all 13. Repeat the [case mapping](../../server/modules/dropship/__tests__/integration/dropship-catalog-arrivals.integration.test.ts#L336) on a disposable en_US.UTF-8 cluster. [Catalog heap](../../server/modules/dropship/__tests__/integration/dropship-vendor-catalog-read.integration.test.ts#L231) exceeded 64 MiB twice in three runs. Profile concurrency and retained memory. The 22 listing diagnostics are a different test. |

**Regression register.** The original 17 December review bundle retains its probes, logs and Chrome observations. The following characterizations recorded unsafe outcomes. For each row retain the original evidence, write a failing safe-outcome assertion against the candidate's parent, fix it, then attach the passing test, revision and reviewer. Do not count a reproduction of a defect as a passing release check.

| Review evidence within the original bundle | Required regression and worklist IDs |
| --- | --- |
| probes/money.test.ts and results/money.log | F03–F04. Lost response, local credit failure and reordered events must produce one confirmed charge and one credit. |
| probes/refund.test.ts and results/refund.log | O01, O10. A $12 debit already fully reversed cannot receive another $5 credit. Exercise both event orders and concurrency. |
| probes/direct.test.ts and results/direct.log | B01, B03, B05. Reject unavailable plans, preserve suspension and later access decisions and remove request-time schema changes. |
| probes/fulfillment.test.ts and results/fulfillment.log | O02, O03, O05, O08, C02, C05. Exclude fulfilled units, isolate malformed sales, retain variants and never treat an empty 202 as final cancellation. |
| probes/alerts.test.ts and results/alerts.log | N01–N06. Retry lost sends, suppress oscillation, persist incident identity and require reconciliation before a recovery notice. |
| results/observations.log, results/captures.log and ux/ | U01, U04–U08. Exercise two vendors, delayed logout, visible verification prompts, receipt identity, hold deadlines, correct return lines and readable costs. |

## G04

**Operations · local containment passed.** In [PartnerLifecycleOpsTab](../../client/src/pages/dropship-admin/PartnerLifecycleOpsTab.tsx#L792) use QA safety check. [VendorQaPreview](../../client/src/pages/dropship-admin/VendorQaPreview.tsx#L20) validates partner identity and a disabled result. [Preview HTTP](../../server/modules/dropship/interfaces/http/dropship-admin-vendor-lifecycle.routes.ts#L204) requires manage_operations, returns no-store and passes validated IDs to [previewTestReset](../../server/modules/dropship/application/dropship-admin-vendor-lifecycle-service.ts#L370). The [single snapshot](../../server/modules/dropship/infrastructure/dropship-admin-vendor-lifecycle.repository.ts#L1320) lists local stores, all listings, withdrawals, orders, unsettled stops, unmatched lines, unclosed returns and wallet exposure. The initial preview reused the summary count and omitted five of six unclosed fixture returns. The [expanded SQL test](../../server/modules/dropship/__tests__/integration/dropship-admin-reset-review.integration.test.ts#L61) now passes without changing normal settlement policy. [Browser tests](../../test/browser/dropship-policy-qa-preview.spec.ts#L16) cover wrong partner, unsafe response, denied access and explicit retries.

In Club use Check QA Account History. Club `client/src/pages/Members.tsx:778–800,3277–3282,3376` sends CHECK. `server/routes/members.ts:683–710` requires admin. `server/application/member-account-lifecycle.ts:1861` rejects RESET before account access. `server/infrastructure/repos/qaMemberHistory.ts:19–64` performs a single scoped lookup. `server/routes/members-qa.integration.test.ts:82–86,142–166` covers lifetime .dealer and .club plus .ops, free plans, order, ledger, canonical and alias Shopify IDs. Six opposite-format cases failed before the identity fix and passed afterward. Records without attributable IDs cannot be excluded.

The two checks are advisory. Neither establishes remote ownership, final import, shared-offer withdrawal or safe erasure. Confirm old clients cannot run wipes against both upgraded servers and inspect historical offers independently before sign-off. QA toggles and normal settlement remain separate writable actions. **F07** must review the [existing QA exception for external payouts](../../server/modules/dropship/infrastructure/dropship-admin-vendor-lifecycle.repository.ts#L655). Do not use manual settlement as a reset workaround.

## G05

**Operations · execution disabled, recovery still open.** [Legacy handler](../../server/modules/dropship/interfaces/http/dropship-admin-vendor-lifecycle.routes.ts#L220) retains finance step-up. [resetTestVendor](../../server/modules/dropship/infrastructure/dropship-admin-vendor-lifecycle.repository.ts#L1374) checks command type, target and original request hash before reading the current summary. A matching completed request returns a read-only replay. New, incomplete and conflicting commands cannot start warehouse work. [Tests](../../server/modules/dropship/__tests__/unit/dropship-admin-vendor-lifecycle.test.ts#L907) cover concurrent requests, newer orders and interrupted state.

The read-only sample found two historical vendor_lifecycle_reset_test commands, zero with null completed_at, zero accepted intakes joined to cancelled OMS orders lacking marketplace_cancel_stopped, and zero non-closed RMAs. Command completion alone cannot prove withdrawal or settlement. Reconcile each prior command against marketplace offers, late imports, warehouse evidence and ledger postings in a restricted operations review. Never retry a historical stop blindly. No resumable destructive reset exists. If it is ever needed, first require approval, fixed target manifest, per-object provenance, persisted results, ambiguous-outcome review and crash-after-first-stop recovery. Otherwise formally retire execution and replace the walkthrough step with fresh fixtures before closing this item.

## G06

**Platform · local drill passed, outside delivery unverified.** [Process route](../../server/platform/http/liveness.ts#L3) runs after the portal boundary and before session handling in [server/index.ts](../../server/index.ts#L255). GET /api/health returns only a no-store liveness response. It cannot confirm database, worker, login or wallet readiness. [Rehearsal](../../scripts/dropship-monitor/rehearsal.test.mjs#L59) stops a separate mock process, checks once per simulated minute and opens an incident at 120 seconds. One dropped acknowledgment produced two deliveries and one unique receipt at the local receiver. Two healthy responses left recovery pending reconciliation. Four local tests passed. There is no external pager or public posting in this drill.

| Owner | Evidence required before connected tests |
| --- | --- |
| Platform and Operations | Independent monitor and status host, primary and alternate responder, acknowledged test page during total loss, duplicate suppression across restarts and backup escalation. Rehearse the approved thresholds and affected-store targeting under N01–N06. No customer messages in drills. |
| Shopify integration owner | Independent merchant test shops, distribution review and protected customer data authorization, granted order and address permissions, install, uninstall, renewal and token lifecycle evidence. [OAuth scopes requested](../../server/modules/dropship/infrastructure/dropship-marketplace-oauth.providers.ts#L42) cannot establish those grants. P02 must check the plan's 1 January 2027 token milestone before new installs. |
| eBay integration owner | Verify sandbox seller, access and headers, supported cancellation endpoint, idempotent read-back, mixed-cart refusal and seller safeguards before C05. [The current provider](../../server/modules/dropship/infrastructure/dropship-ebay-order-cancellation.provider.ts#L71) reports cancelled from the POST result. Track the plan's 30 June 2027 migration milestone. |
| Release | Attach actual reviewer names, tested revisions and independent provider evidence. The local worktrees are not deployed. Before rollback, keep old reset endpoints blocked. Restoring earlier code could restore the original wipe capability. |

## Keeping the worklist current

Edit [release-worklist.json](release-worklist.json) for every change of status. Keep source links pinned to the original finding. Record the date, evidence, remaining checks, lead, revision and reviewer. Run `node scripts/dropship-stage0/render-worklist.mjs` from the repository root or call it by absolute path from the folder where the offline copy belongs. It writes Dropship-worklist.html in the current directory. The renderer rejects out-of-order dependencies and premature verification. Run `node --test scripts/dropship-stage0/check-worklist.test.mjs scripts/dropship-monitor/rehearsal.test.mjs` for the seven tracker and outage tests. The CSV is a filtered snapshot. No background synchronization, deployments or messages are performed.
