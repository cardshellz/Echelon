# Dropship launch record · Stage 0

## G02 · Two-store testing and reconnect protection · 22 December 2026

[Echelon #2249](https://github.com/cardshellz/Echelon/pull/2249) deployed as v3717.
The merge tree matched the revision with 65 successful GitHub jobs.
Read-only checks confirmed the receipt primary key, unique platform index,
both capacity triggers and removal of the prior single-store index.

The owner will purchase the ordinary paid membership and handle live orders
after engineering is ready. The new testing allowance covers one eBay and
one Shopify store. A development shop occupies the Shopify position. It
may receive test listings, but its test receipts cannot authorize a charge,
shipment or cancellation. Do not use the Club app for vendor installs.

[Draft #2251](https://github.com/cardshellz/Echelon/pull/2251) changes the
[testing allowance](../../migrations/900000096000022510001_dropship_two_store_testing.sql)
and audits upgrades from one to two without changing subscription status.
The existing per-platform index remains in effect. Before release, verify
the number of one-store accounts. After release, check the saved limits and
audit count. An earlier binary can still insert its former one-store value
during deployment, so check for remaining one-store profiles before testing.

* **Reconnect** — Onboarding can target a saved seller. New eBay grants
  can reuse only a verified account on the same vendor and environment.
  [Destination tests](../../server/modules/dropship/__tests__/integration/dropship-ebay-store-destination.integration.test.ts)
  cover the older matching seller and a newer unrelated connection.
* **Order recovery** — Orders seen during onboarding or with uncertain
  timing after reconnect or activation go to `store_recovery_review`.
  [Cancellation checks](../../server/modules/dropship/infrastructure/dropship-order-cancellation.repository.ts)
  examine the recovery boundary at claim and immediately before dispatch.
* **Development store** — Verify the [Shopify identity](../../server/modules/dropship/infrastructure/dropship-shopify-write-guard.ts)
  again before listing or withdrawal. Operational cancellation and
  fulfillment cannot target the pinned development shop on this site.
  The vendor app, callback, webhook destination and development shop binding
  must still be verified with the provider before activation. P07 tracks
  vendor Shopify stock publication and readback separately from product creation.

**After testing, before launch · B04** — Reduce the included allowance to
one store per plan and offer a second store for a monthly fee. Confirm the
price, renewal, cancellation and transition for vendors with two stores.
Never enroll a vendor automatically, remove a live connection to fit a
lower limit or change a plan before resolving its pending orders.

## Historical paid onboarding check on cardshellz.io · 22 December 2026

**At the time of [#2249](https://github.com/cardshellz/Echelon/pull/2249).**
The owner will purchase a normal .ops membership and test after the backend
is ready. There is no manual membership grant, automatic account activation
or live payment in this change. Earlier hosting experiments below are archived.

* **Checkout.** The existing storefront membership is active. Its previous
  .ops add-on was downgraded. The portal's ineligible screen offers purchase.
  [Subscription processing](../../server/modules/dropship/application/dropship-direct-subscription-service.ts)
  must resolve prior checkouts, a concurrent return and a webhook to the same
  entitlement. Keep the existing storefront subscription and pricing intact.
  If a paid term commits before the vendor profile can sync, the webhook
  remains retryable. The browser advises signing in again without repurchasing.
  [Redelivery coverage](../../server/modules/dropship/__tests__/integration/dropship-direct-subscription.integration.test.ts)
  checks that recovery keeps one paid term and retires the prior term once.
* **Stores.** The [published design](../../DROPSHIP-V2-CONSOLIDATED-DESIGN.md#L158)
  originally allowed one active store per standard membership. The [capacity constraint](../../migrations/900000095000022490002_dropship_store_capacity.sql)
  serializes connections against the existing allowance. It grants no extra
  slots. When an account has more than one allowed store, the catalog sends
  the preview and publish requests to the explicitly selected destination.
* **Shopify registration.** The shared client matched Shellz Membership Portal
  in the partner organization. Its active version lists the Club admin callback
  and its custom distribution is restricted to one Plus organization. Leave
  that app alone. The vendor app needs separate credentials, permission to
  install on external shops and the [vendor callback](../../server/modules/dropship/domain/shopify-oauth-config.ts).
* **Order verification.** The [webhook handler](../../server/modules/dropship/interfaces/http/dropship-marketplace-order-intake.routes.ts)
  checks the signed payload and confirms ownership using the current shop grant.
  A delayed payment or unavailable provider defers intake. A cancelled or
  refunded order cannot enter the live queue. A verified development order
  creates only a [separate receipt](../../server/modules/dropship/application/dropship-shopify-test-order-service.ts).
  Live eBay sales use ordinary billing and fulfillment.
* **Activation.** [Preview](../../shared/dropship/listing-access.ts) is available
  during onboarding. [Live publishing](../../server/modules/dropship/application/dropship-vendor-provisioning-service.ts)
  requires a ready store, selected products, a backup card and auto-reload.
  The owner controls these steps and the live order.

**Verification boundary.** Automated checks use disposable databases, local
mailboxes and simulated providers. They cannot verify an external installation,
real checkout or shipment. Record those after deployment and owner testing.
Keep pricing, membership and automatic funding checks in force.


## Previous G02 rehearsal · Vendor login and Shopify setup · 22 December 2026

**Open.** [Echelon #2248](https://github.com/cardshellz/Echelon/pull/2248)
merged at `2672858c8` and deployed as v3716. The final PR revision
`7b0f180cc` and the merge have the same Git tree. All 65 PR jobs passed,
including [the network-disabled rehearsal](https://github.com/cardshellz/Echelon/actions/runs/50956161944/job/157307264378).
[CI on the merge](https://github.com/cardshellz/Echelon/actions/runs/50959201370)
also passed. The results below cover the follow-up on top of that release.

* **Vendor sign-in.** The [compiled web check](../../test/dropship-stage0/host-web.test.mjs)
  passed 44 local probes. Starting with a synthetic entitlement,
  [the vendor](../../test/dropship-stage0/g02-shopify-consent.mjs) enrolled,
  signed out, logged in by password and verified the Shopify action. Two
  messages reached the loopback mailbox. Wrong codes, missing proof and
  replay failed. One grant came through simulated consent. The other was seeded.
* **Store ownership.** The [sandbox subscription check](../../server/modules/dropship/infrastructure/dropship-shopify-webhook-subscription.provider.ts)
  refuses unexpected destinations and verifies newly created registrations
  by reading them back. [PostgreSQL contention tests](../../server/modules/dropship/__tests__/integration/dropship-ebay-order-intake-recovery.integration.test.ts)
  proved that stale success and failure could not update a replacement grant.
  A [signed fixture delivery](../../test/dropship-stage0/g02-shopify-orders.mjs)
  during setup returned HTTP 503 without recording an order. After recovery,
  two orders were recorded once each across replays. They created no warehouse
  orders or wallet entries. Eight invalid Stripe deliveries failed. A valid
  retry and concurrent replays resulted in one settled test credit.
* **Isolation.** 1,785 local cases passed in 61 guarded files. All 25 planned
  transport blocks matched with zero unexpected attempts. The separate
  dispatch audit matched 47 captures, 28 refusals and 12 stops before dispatch.
  The database and HTTPS suite passed all 25 checks on a fresh run after
  Windows blocked temporary database cleanup once. Replaying migrations
  applied zero changes.

**Connected evidence still needed.** Both development stores were visible.
The active Echelon Shopify version inspected listed only the staff callback.
Confirm the existing vendor client and its exact isolated redirect. Check
app-level destinations separately from those visible to the grant. Stripe's
test dashboard showed no webhook destination. Verify the isolated host and
its outbound restrictions, then collect provider-signed events from both
stores and Stripe, including redelivery. Reconcile staff and scheduled
requests with capture-only receipts. Keep eBay synthetic. Production ignores
test orders and known development shops, so an HTTP 202 there cannot prove
this flow.

## G02 · Vendor, payment and dispatch isolation · 22 December 2026

**Open.** [Echelon #2246](https://github.com/cardshellz/Echelon/pull/2246) and
[Club #309](https://github.com/cardshellz/shellz-club-app/pull/309) merged.
The owner confirmed that the Shopify app is registered. The checks below use
the compiled app, a fresh PostgreSQL database and simulated provider responses.

* [The web test](../../test/dropship-stage0/host-web.test.mjs) passed 32 local
  probes. Shopify consent starts with a synthetic authenticated session. The
  callback saved a verified fixture grant for one vendor. The second grant
  was seeded. Two signed orders survived redelivery with one intake each.
  Altered signatures and swapped stores failed. No order changed a wallet,
  created a warehouse order or sent an external notice.
* The [sandbox webhook parser](../../server/modules/dropship/application/dropship-stripe-client.ts)
  rejects contradictory resource modes. The [funding provider](../../server/modules/dropship/infrastructure/dropship-stripe-funding.provider.ts)
  checks setup ownership, vendor metadata, test mode and customer attachment
  before passing a method to the wallet. An unattached method, including on a
  processing intent, fails this sandbox check. Eight rejected deliveries left
  the inbox empty. A verified retry and concurrent replays on both routes left
  one settled 1,250-cent test credit. Other vendors' wallet rows were unchanged.
* [The guarded suite](../../scripts/dropship-stage0/README.md) passed 1,718
  cases across 60 files, with 25 expected blocks and zero unexpected attempts.
  Its separate dispatch audit matched 47 captured requests, 28 receiver
  refusals and 12 stops before dispatch. Staff and scheduled mail checks
  distinguish an accepted batch from successful delivery to the intended
  recipient. Scheduled paging verifies retry and cooldown.

**Still required** — Confirm the isolated callback and outbound restrictions,
provider-signed Shopify and Stripe test deliveries, and capture-only receipts
for the configured targets. Synthetic eBay remains in scope here. The owner's
existing live seller is reserved for a separate controlled pilot.

## G02 · Vendor store connections · 21 December 2026

**Open.** [Echelon #2246](https://github.com/cardshellz/Echelon/pull/2246)
uses the existing .ops settings and onboarding pages. An eligible vendor with
only disconnected history can choose a platform again. The existing store
limit, grace period, withdrawal checks and membership rules still apply.

The Shopify callback now checks the signed-in member separately from the
provider signature. The vendor return URL uses the portal, independent of the
staff channel callback. The order handler reads the authenticated bytes and
keeps test orders and known development shops out of live processing.
A changed grant during intake returns a retryable error before saving an order.

The local rehearsal passed 1,689 cases across 60 files with 25 expected network
blocks and no unexpected requests. All 30 release checks passed. Overlapping
checks passed for 382 connection and order cases, 16 Settings cases,
19 PostgreSQL intake cases and eight compiled web probes.
The database race test rotated a grant between lookup and
admission. The failed attempt left no intake or audit row. A fresh retry with
the same ID recorded one order, and redelivery replayed it.

At that checkpoint, unverified items included the Shopify app registration, an actual consent
return and provider-signed test orders from both development stores. No store
was connected, no production switch was changed and no order was placed.

## G02 · Private hosting and isolation · 21 December 2026

**Open.** [#2245](https://github.com/cardshellz/Echelon/pull/2245) merged at
`d4022bf60`. [CI](https://github.com/cardshellz/Echelon/actions/runs/50899645450)
and the [returns preview](https://github.com/cardshellz/Echelon/actions/runs/50899645205)
passed on that merge. Recheck this follow-up independently.

The owner chose synthetic eBay tests for G02 and the existing seller for a
separate controlled pilot after owner review. This supersedes earlier sandbox
seller tasks. No new account, password recovery or redirect change is needed.
Verify seller and listing ownership before any pilot write. Never use the
real seller for retry drills, simulated orders or mixed-order cancellations.

The [private hosting rehearsal](../../scripts/dropship-stage0/README.md#private-hosting-rehearsal)
ran locally. An empty database recorded 606 baseline entries and applied 21
new migrations. Replay applied zero. Stores, order intake and wallet ledger
were empty. The real monitor query returned an empty snapshot over HTTPS.
A separate privilege test denied 16 database connections and six monitor
operations. The compiled Echelon app passed eight private probes with one
loopback listener and no unexpected transport events. A signed uninstall
for a stale Shop ID returned 403 without revoking the credential. The
connection stayed active and no uninstall audit event was recorded.

Club passed 18 local integration cases and Archon passed 21 simulated checks.
These results do not establish isolated deployments. Shared Club staging
remains excluded because its normal entry can read Shopify settings and
start workers. Verify independent test hosts, restricted network access,
dedicated Shopify and Stripe grants, signed delivery and capture-only sinks
for warehouse, shipping, mail and paging before closing G02. Record owner
review separately. Keep connected testing on hold.

## Earlier G02 evidence · before the owner selected the separate eBay pilot

[PR #2244](https://github.com/cardshellz/Echelon/pull/2244) merged at `8e48a82e7` after all 65 jobs passed at `a795a93f7`. Its [initial isolated Linux run](https://github.com/cardshellz/Echelon/actions/runs/50837801120/job/156901621671) passed at `46e7a4f93`. Require checks on the current revision after updates. The owner authorized free test resources. Shopify lists two new blank Basic preview stores as Dev. The new Stripe sandbox displays Test and was created with copying live settings disabled. Existing staging and all live stores remain excluded. The company eBay developer login was verified. The owner confirmed US sandbox user registration and the username. Sandbox sign-in reached the password prompt for that username. A separate public profile lookup returned user not found. Neither observation establishes an authenticated session, seller privileges or the stable user ID. No provider was connected to .ops.

The existing sandbox application offers all six [requested eBay scopes](../../server/modules/dropship/infrastructure/dropship-marketplace-oauth.providers.ts#L33-L40). This confirms availability at the app level only. In the developer dashboard both accepted and declined destinations lead to the public storefront. Preserve that registration. Add a distinct .ops redirect registration under the sandbox application only after the isolated HTTPS callback is verified. The [earlier eBay sandbox drill](../../scripts/ebay-sandbox-listing-membership.ts#L23-L31) establishes prior testing but does not identify a current seller. Use the new owner-confirmed user for verification. Do not reset the old account.

[CI](https://github.com/cardshellz/Echelon/actions/runs/50887282399) and the [returns preview](https://github.com/cardshellz/Echelon/actions/runs/50887282391) passed on the merge commit. These checks predate the seller and callback follow-up.

The [previous Linux rehearsal](https://github.com/cardshellz/Echelon/actions/runs/50883551689/job/157061146978) passed at `a795a93f7`. The follow-up adds a check of the sandbox seller ID before accepting the grant, binds its use to the same application and callback registration, and rechecks seller identity on refresh. Both marketplace callbacks validate the final destination before exchanging a code. The seller ID must be verified independently. The test username and developer login cannot substitute for this ID.

The final local seller check exposed 16 cases before the additional guard and passed 226 cases in five suites after it. The guard requires a sandbox-formatted application ID, an isolated HTTPS origin and a usable initial token pair with expiry. Reuse fails when the configured origin changes. These checks cannot establish the destination behind an eBay redirect registration. Independently inspect both URLs before any authorization.

Keep identity verification separate from .ops consent. A [successful connection](../../server/modules/dropship/application/dropship-store-connection-service.ts#L738-L753) can trigger [warehouse location setup](../../server/modules/dropship/application/dropship-ebay-listing-setup-service.ts#L647-L665). Confirm a fresh database and synthetic warehouse before that step.

The [sandbox controls](../../scripts/dropship-stage0/README.md#isolated-provider-configuration) bind Shopify to approved development grants, resolve the eBay environment before return tracking and token refresh, and check Stripe identity before funding or subscription requests. Wrong-mode webhooks and mismatched callback origins must stop before processing. Record deployment and provider receipts separately. Passing isolated tests alone does not close G02.

**Connected testing remains on hold.** [Echelon #2242](https://github.com/cardshellz/Echelon/pull/2242) merged as 4076f1d55. Heroku reported v3709 current. The [pre-merge rehearsal](https://github.com/cardshellz/Echelon/actions/runs/50813431644/job/156817182548) passed 1,306 guarded cases, 30 release checks and the portal regressions. The [main CI](https://github.com/cardshellz/Echelon/actions/runs/50823777593) and [returns preview](https://github.com/cardshellz/Echelon/actions/runs/50823777687) passed on that revision. The [worklist](release-worklist.json) retains the six original gates and their dependencies.

The initial follow-up at `5d2399b69` passed 1,488 cases in 57 guarded files and 30 separate release checks locally. All 25 expected network blocks were observed with zero unexpected attempts. No seller account was used by the tests.

The G02 branch uses the [guarded rehearsal](../../scripts/dropship-stage0/README.md) to test staff and scheduled marketplace, shipping and funding paths. [The parent audit](../../scripts/dropship-stage0/dispatch-audit.mjs) reconciles test requests and requires evidence from checks where dispatch must never start. A lost reload response must reuse its durable reservation and yield one credit. An exact staff refund replay must not post a second debit.

The credential query already filters by vendor, connection and platform. Six injected owner mismatches failed across Shopify listing, cancellation, tracking and return intake before [the shared provider check](../../server/modules/dropship/infrastructure/dropship-shopify-credential.ts) was added. Afterward all 88 targeted cases passed. There is no evidence of an actual wrong-store transaction. The test receiver rejects wrong destinations independently of the provider check.

The initial standard run at `46e7a4f93` passed 1,225 checks in 49 guarded files, with 25 planned network blocks and zero unexpected attempts. Receivers captured 44 fixture requests and refused 21. Twelve checks stopped before any dispatch. The 30 release checks passed separately. G02 still needs separate application targets, verified Shopify grants, an eBay sandbox seller, Stripe test funding and webhook identity, and independent evidence for capture-only shipping, mail and paging. Preserve the existing hold on real money, orders, listings, shipments and customer notifications.

## Previous portal regression rerun · 21 December 2026

**Only offline owner review is ready.** All five failures reproduced against the v3708 source at 75ed86a36. Each now passes locally. The candidate is separate from Stage 2 draft #2241. Hosted checks, owner review and deployment of these changes remain open. Keep connected testing on hold.

| Check | Original failure | Local result on the repair |
| --- | --- | --- |
| [U04](../../test/dropship-stage0/portal/orders.release.ts#L104) | The rejection dialog had no verification field. | Enter a code without leaving the dialog. The reason survives a challenge. Retrying an uncertain request reuses its key. The marketplace result is separate. |
| [U05](../../test/dropship-stage0/portal/confirm-deposit.cjs#L33) | A 1,000-cent order debit confirmed an unrelated deposit. | Only a matching Checkout and posted credit count. [Database checks](../../server/modules/dropship/__tests__/integration/dropship-wallet-deposit.integration.test.ts) include disputes, reinstatement and late bank failure. Stripe was simulated. |
| [U06](../../test/dropship-stage0/portal/orders.release.ts#L246) | The countdown stayed at 1d 3h after 29 hours. | Both Orders displays expire. Dashboard catches up on resume. Rewards and the remaining funding calculation still need Stage 4 review. |
| [U07](../../test/dropship-stage0/portal/returns.release.ts#L104) | An identical second line was lost. Retries used a new key and errors were hidden. | The selected line, key and inline feedback survive sheet reopen while mounted. [PostgreSQL and HTTP](../../server/modules/dropship/__tests__/integration/dropship-batch1-financial-fences.integration.test.ts#L906) verified one return and one audit, redaction and replay after expiry. A full page reload clears the draft. |
| [U08](../../test/dropship-stage0/portal/statement.release.ts#L19) | Two equal debits were indistinguishable. | Each opens the correct owned order. [Database checks](../../server/modules/dropship/__tests__/integration/dropship-wallet-orders.integration.test.ts) reject ambiguous or unrelated links and confirm the fixture balance. Period reporting stays in Stage 4. |

The final rerun passed six wallet checks, 11 offline Chrome exercises and two account-switch cases. The guarded rehearsal passed 1,163 tests in 47 files, with 25 planned denials and zero unexpected attempts. All 30 original automated release checks passed. The suites overlap. No connected provider, delivery, customer, payment or shipping outcome was tested.

## Deployment · 21 December 2026, 12:35 UTC

[Club #307](https://github.com/cardshellz/shellz-club-app/pull/307) merged as 00c3b830. Heroku built this commit, ran all three reset checks and released v1632. Five PR workflows and four main workflows passed. [Main CI](https://github.com/cardshellz/shellz-club-app/actions/runs/50801718348) passed 1,893 tests. The [isolated Club rehearsal](https://github.com/cardshellz/shellz-club-app/actions/runs/50662501591/job/156328209325) recorded 18 passes including seven refused RESET requests. Do not exercise RESET against a real account. No live rollback was attempted.

Echelon v3708 contains the tested #2240 tree. Its [own rehearsal](https://github.com/cardshellz/Echelon/actions/runs/50670851137/job/156354316037) recorded 1,302 guarded passes, 25 planned denials, no unexpected attempts, 30 release checks and two offline browser passes. Archon v530 includes #358. The owner monitor remains off. Club, Archon, Echelon and cardshellz.io returned HTTP 200. Process and database checks do not establish provider health.

The previous baseline and #2241 results below remain historical. The Stage 2 catalog and warehouse draft was excluded from this deployment. The reviewed portal files are identical across the two Echelon revisions. The five interface checks were still failing at deployment time. The local rerun above supersedes that result for this branch only. The private owner walkthrough covers synthetic Orders and Returns. Keep connected testing on hold.

## Stage 0 scope and evidence · 21 December 2026 UTC

**Hold connected testing.** The [worklist](release-worklist.json) is the current decision record. The dated notes below are historical. A green CI run alone cannot clear a gate. The owner is the sole reviewer.

| Gate | Evidence | Remaining work |
| --- | --- | --- |
| G01 · Baseline verified | Echelon v3708, Club v1631 and Archon v528 matched the observed running releases. Storefront acquisition passed on theme main e376c724. Read-only PostgreSQL 17.11 samples reported en_US.UTF-8 and no open Echelon intake, push or listing-end work. | The owner accepted five missing historical execution records for this baseline only. Never replay scripts to replace the evidence. Verify old amounts and order lines independently before relying on them. Published theme parity and business outcomes remain unproven. |
| G02 · Target isolation | 1,159 guarded cases in 45 files, 25 planned blocks and zero unexpected attempts. | No verified provider test targets. Keep existing Club staging excluded. Establish sandbox, funding, no-ship, mail and paging destinations and reconcile dispatch counts for staff and scheduled paths. |
| G03 · Regression record | URL fixture, 30 release checks and two account-switch tests passed. Nine browser skips and 22 diagnostic skips are accounted for. | All five subsequent portal checks passed locally. Hosted checks on this revision, coverage reconciliation and owner acceptance of the original register are outstanding. |
| G04 · Wipes retired | Current reset code refuses destructive commands. Build and rollback guards passed in isolation. | G02 is open. Heroku still lists prebuilt Echelon v3698/v3699 and Club v1629. Verify incompatible builds cannot reach current data. Do not roll back production as a test. |
| G05 · History reconciled | [All ten dispositions](stage0-recovery.md) stand. Three fresh replay and refusal checks passed. Never resume an old reset. | Await G04. No further seller-history answers, compensating writes or order replays are needed. |
| G06 · Owner alerts | 39 simulated Archon checks passed. The monitor was disabled and there were no enrolled devices or sampled cycles. | Isolate the owner push path and verify receipt on a locked iPhone, a five-minute reminder, acknowledgment, recovery and recurrence. Keep customer messages off. |

### Reproduce the portal checks

Use Node 24, locked dependencies and Chrome. The [isolated workflow](../../.github/workflows/dropship-stage0.yml) runs these checks in addition to the 30 existing release checks. Use only the guarded database runner for the PostgreSQL fixtures.

```sh
node --import tsx --test test/dropship-stage0/portal/confirm-deposit.cjs test/dropship-stage0/portal/statement.cjs
node node_modules/@playwright/test/cli.js test -c test/dropship-stage0/portal/portal.config.ts --forbid-only
node node_modules/@playwright/test/cli.js test -c test/dropship-stage0/u01.config.ts --forbid-only
node scripts/dropship-stage0/run.mjs
node scripts/dropship-release-checks/run.mjs
```

**Scope.** Keep seller sessions in Stage 1 (U01). Stage 2 owns catalog capacity (P08), automatic listing withdrawal (P09) and warehouse contention (O06). The 512 MiB failure still blocks that workload. Stage 3 owns ongoing worker coverage and vendor alerts (N01–N06). Stage 4 owns the outstanding interface fixes. Stage 5 owns shutdown, failover, off-host restoration (V03) and historical money reconciliation (V04). The Shopify and eBay integration owners have review checkpoints of 23 December 2026 (P02) and 15 June 2027 (C05) ahead of the existing plan dates. These are worklist dates. No provider authorization or delivery was inferred.

## Previous decision · 18 December 2026

**Keep connected testing on hold.** Only isolated fixtures are authorized for these drills. The owner is the sole reviewer. None of the six gates is signed off. The dated 17 December record below preserves the original observations. The following results supersede its build, health and test status.

[Release worklist](release-worklist.json) · [Archon #358](https://github.com/cardshellz/archon/pull/358) · [Club #305](https://github.com/cardshellz/shellz-club-app/pull/305) · [P08 catalog drill](stage-0-p08-drill.md)

### Historical exceptions and isolated tests · 18 December, afternoon

GitHub recorded merges of Echelon #2234, Club #305 and Archon #358. Heroku release and process metadata subsequently showed Echelon v3704 (bd3c101e), Club v1630 (484e6ce3) and Archon v524 (44647a1b) running. These observations supersede older release numbers below. No live command was used to verify retirement.

* **G01** — The recovered Club journal entry 0019 and current catalog agree on four member deletion rules. Three manual tags and two historical backfill digests remain unverified. Keep legacy deletion differences and prior seed history open. Never rerun those backfills to generate a digest.
* **G02 and G03** — The Echelon rehearsal now requires success and wrong-target checks against controlled HTTP and SMTP destinations. The [Club follow-up](https://github.com/cardshellz/shellz-club-app/pull/306) exercises account routes inside a network-disabled container. Hosted Club staging is excluded. Continue to use fresh fixtures. Verify CI on the revised heads.
* **G04** — The [Echelon repository](../../server/modules/dropship/infrastructure/dropship-admin-vendor-lifecycle.repository.ts#L1374) and [Club lifecycle](https://github.com/cardshellz/shellz-club-app/blob/484e6ce38f23ce939e147dcd16f57d1ac2fb8629/server/application/member-account-lifecycle.ts#L1861) contain the retirement protections. Club v1629 is unsafe as a rollback target. Check worker revisions independently. The Echelon catalog heartbeat version is shared by older code.
* **G05** — Use the [aggregate audit instructions](../../scripts/dropship-reset-audit/README.md) to trace stopped orders, their returns, listing updates, order debits and dispatch. Keep private evidence outside source control. Seller confirmation and independent test or warehouse evidence remain required.
* **G06** — Archon-OS only. Keep customer delivery off during drills. Verify enrollment and delivery on the owner's iPhone separately.

### Follow-up · Archon-OS only and release verification

The [updated worklist](release-worklist.json) supersedes the earlier observations below. All 18 workflows on Echelon 2d188c38, Archon 39804321 and Club dc5bb408 passed. Check the new draft revisions separately. Keep connected testing on hold.

| Gate | New observation on 18 December | Remaining limit |
| --- | --- | --- |
| G01 | Read-only release and process snapshots showed Echelon v3702 at e7284994, Archon v521 at 261258fb and Club v1629 at 3233a6af. Web processes and Echelon inventory capture showed up. An isolated PostgreSQL 17.11 exercise stopped the source before initializing a separate cluster. Provisioning through verification took 13.076 seconds, including 1.221 seconds to restore. All 111 tables and sequences matched and both clusters rejected six invalid writes. | Synthetic data on one host. Verify a representative backup off-host and actual worker completion. |
| G02 and G03 | The local guarded rehearsal passed 330 cases in 13 files with 24 intentional denials and zero unexpected denials. [Catalog checks](stage-0-p08-drill.md) exercise missing and populated line arrays. | Verify the exact deployment, provider isolation, shipping sink and remaining memory variation. |
| G04 | [Echelon HTTP and database](../../server/modules/dropship/__tests__/integration/dropship-admin-reset-review.integration.test.ts) refused legacy retries and interrupted commands even after valid step-up. [Club HTTP](https://github.com/cardshellz/shellz-club-app/blob/7b80dfcfdd412ee47cddf4e8d2347f5e860a73eb/server/routes/members-qa.integration.test.ts#L150) refused authenticated wipes and rejected revoked sessions. | Echelon synthetic grants and Club in-memory sessions. Prove rollout, rollback and old worker retirement independently. |
| G05 | [Additional aggregate checks](../../scripts/dropship-reset-audit/README.md#missing-links-and-late-sales) followed alternate OMS, warehouse claims, debit keys and store-matched sales. One historical stopped intake had no additional linked evidence. Neither listing had a retained import cursor after the last reset. | Missing local sales cannot exclude unimported orders. Establish listing identity, withdrawal and later orders with the seller and independently verify warehouse, carrier and payment history. No new listing, buyer price or corrective movement needed. |
| G06 | **Archon-OS only, by owner decision.** [Archon](https://github.com/cardshellz/archon/blob/0e00ccc167b5fb27fa8ba0a1fc7afa448ab8d7b2/docs/dropship-monitor.md) passed 39 local cases, including failed delivery, authorization, reminder, acknowledgment and recurrence. External monitoring is removed from scope. Leave optional receivers and external schedulers off. | Prove Web Push to the locked iPhone from an isolated Archon build. There is no alternate call. A stopped Archon or regional outage can silence alerts. Keep marketplace access checks and customer status work separate. |

The 18:12 UTC read-only queue snapshot showed zero connected stores, open intake, listing work and reloads flagged by the draft predicate. Eight sampled scheduler groups reported completions without failures. These can be idle callbacks. This is insufficient evidence of a successful import or full financial reconciliation.

### Earlier 18 December snapshot

Historical references below to external monitoring or alternate delivery are superseded by the Archon-only decision.

| Gate | Current evidence and work left |
| --- | --- |
| G01 | [Echelon #2232](https://github.com/cardshellz/Echelon/pull/2232) merged at `3a502c93`. Read-only Heroku release metadata showed Echelon v3700 at that prefix, Club v1629 at `3233a6af` and Archon v516 at `ff3354ab`. Verify worker outcomes, restore and dependency parity again before release. |
| G02 | [The GitHub rehearsal](https://github.com/cardshellz/Echelon/actions/runs/50326318749/job/155242041326) at `5e771dcc` passed 329 tests in 13 files. The expanded local run with the renewal guard passed 587 tests in 26 files. Each blocked all 24 intentional network attempts with no unexpected blocks. Store, provider and dispatch isolation need separate evidence. |
| G03 | The [30 release checks](../../scripts/dropship-release-checks/README.md) moved from 8 passing on 15f995cb to all 30 passing locally. The [workflow](../../.github/workflows/dropship-stage0.yml) now requires these checks in the network-isolated container. Review the results on the exact candidate. |
| G04 | The Echelon retirement of destructive resets is in the merged build. Club `dc5bb408` remains a draft and passed all 15 local member QA and three expiry cases. Verify refusal on both sides with fresh disposable accounts. Never invoke a production reset. |
| G05 | No new seller withdrawal, warehouse or ledger evidence. Keep both historical records open. No corrective transaction is authorized. |
| G06 | A read-only request to cardshellz.io/api/health returned HTTP 200, no-store and `{"ok":true}`. That proves process liveness for one observation. No phone receipt, independent host, external status publishing or provider access has been proven. |

### Financial and monitoring follow-up

These findings concern the unmerged Echelon candidate. The original release fixtures and assertions are unchanged. A successful run does not prove production health, settlement, shipping, consent or delivery.

- **Payment recovery.** [The reservation](../../server/modules/dropship/infrastructure/dropship-wallet.repository.ts) rechecks settings under lock, retains request facts and blocks unresolved historical attempts. [Recovery policy](../../server/modules/dropship/domain/auto-reload-recovery.ts) uses a 15-minute lease and a conservative six-hour replay window. The latter is a local safeguard. Beyond it, a missing receipt needs reconciliation. An earlier signed failure blocks a conflicting late auto-reload credit. Other disputes and chargebacks remain separate.
- **Held orders.** [The backstop decision](../../server/modules/dropship/domain/acceptance-funding.ts) funds only the shortfall. Both the program ceiling and the configured vendor cap include any authorized fee on this charge. Missing fee acknowledgment leaves a fee-bearing charge on hold. Verify the vendor mandate and that the order remains eligible at dispatch. [Wallet terms](../../client/src/lib/dropship-wallet-flow.ts) distinguish reserve funding and order rescue.
- **Refunds.** [All four settlement paths](../../server/modules/dropship/infrastructure/dropship-order-credit.ts) lock the intake and [reconcile prior credits against paid principal](../../server/modules/dropship/domain/order-credit.ts). Missing or contradictory evidence requires review. Three additional disposable PostgreSQL suites passed 33 tests, covering late failures, concurrent claims, rollback, shipping, cash and rewards. The separate test cluster allowed two suites to create their own databases. The release runner retains its restricted role.
- **Order ownership.** [Cancellation handling](../../server/modules/dropship/application/dropship-order-cancellation-service.ts) refuses mixed and unknown ownership. All Shopify candidates lacking proof stay in review. A [Shopify job](https://shopify.dev/docs/api/admin-graphql/latest/mutations/orderCancel) or [eBay request ID](https://developer.ebay.com/Devzone/post-order/post-order_v2_cancellation__post.html) does not establish the final state. Never use this result to infer a buyer refund. Before activation, prove current seller consent and complete live lines, outage-adjusted deadlines and an independent final-state read. The eBay eligibility check still uses saved order data.
- **Subscriptions.** [Direct checkout](../../server/modules/subscriptions/infrastructure/direct-plan-subscription.repository.ts) checks the Club-owned schema without runtime DDL. The local member transaction ends before checkout. The email lease is specific to this flow. Cross-application prevention and entitlement proof remain open.
- **Monitoring.** [Store health](../../server/modules/dropship/domain/dropship-order-intake-health.ts) separates in-app and email milestones. Echelon configuration uses DROPSHIP_ORDER_INTAKE_VENDOR_STATUS_AFTER_MINUTES and DROPSHIP_ORDER_INTAKE_VENDOR_EMAIL_AFTER_MINUTES. The defaults are 10 and 30 minutes for eBay imports. [The independent Worker](../../scripts/dropship-monitor/worker/README.md) is disabled by default. The combined monitor suites passed 40 local tests including simulated delivery, retries and paired outage recovery. A lost receipt may cause duplicate delivery across independent destinations. Real hosting, operator ingress, phone receipt, public status, customer delivery and admin controls need verification.

**Restore and renewal checks**

- A local PostgreSQL 17.11 custom dump of the [financial fixtures](../../test/dropship-stage0/financial.release.ts) restored in a single transaction into an empty database in the same disposable cluster. Exact data and sequence values matched across 111 objects. Catalog comparison matched 354 constraints, 171 indexes, four triggers and five functions after normalizing 56 PostgreSQL array-cast rewrites. Both databases rejected six invalid writes. The deliberately unresolved balance in F03.restored stayed unresolved. This does not time recovery on a separate host or verify real backups.
- The [membership service](../../server/modules/dropship/application/dropship-direct-subscription-service.ts) now distinguishes a charged but locally terminated membership from a cancelled untracked subscription. A conflicting active renewal stays failed in the [webhook inbox](../../server/modules/dropship/interfaces/http/dropship-wallet.routes.ts), and the checkout directs the member to support. This preserves the local decision and prevents a duplicate charge or a duplicate-resolution refund on that path. Compare existing discrepancies with authoritative provider records before any correction. Pair with [Club #305](https://github.com/cardshellz/shellz-club-app/pull/305) to keep Stripe-managed rows out of local expiration.

**Cross-application checks at Echelon 0b9a8c0c, Club dc5bb408 and Archon 39804321**

- [The isolated job](https://github.com/cardshellz/Echelon/actions/runs/50329696626/job/155253792326) passed both Chrome cases, the 30 original release checks and the network challenge rehearsal. All nine originally skipped scenarios were matched by file and name and repeated locally on both layouts. Eleven passed, six phone-only tests excluded desktop and one desktop-only test excluded mobile. The [full browser workflow](https://github.com/cardshellz/Echelon/actions/runs/50329696639) passed 787 cases with those seven layout exclusions.
- [A separate database job](https://github.com/cardshellz/Echelon/actions/runs/50329696603/job/155255283939) reproduced a stale assertion that an eBay request ID proves final cancellation. The [updated integration case](../../server/modules/dropship/__tests__/integration/dropship-batch2-order-fulfillment-fences.integration.test.ts#L469) retains the payload and local OMS assertions. It checks an unconfirmed order, audit receipt and zero resubmissions. All four cases in that file passed locally on a fresh database. Review the subsequent workflow before sign-off.
- [Club CI](https://github.com/cardshellz/shellz-club-app/actions/runs/50328200866/job/155248576583) passed 1,887 tests. [Archon monitoring](https://github.com/cardshellz/archon/actions/runs/50330466504/job/155256456361) passed 34. Deploy Club protections and retire old workers before relying on Echelon renewal handling. Check schema access, connection affinity, rollback and Archon startup migration 0088 separately. No deployment is requested.
- The combined offline Worker and receiver drill passed 72 mocked probes with four loopback SQLite queues and three restarts. The same key deduplicated. A missing HTTP receipt after queue insertion produced a second simulated primary acceptance through a separate receiver. Treat those as the same operational outage while reviewing both incident IDs. No mail provider or iPhone participated.

**Other recorded evidence**

**Two-tab isolation.** Offline Chrome reproduced a prior vendor's identity alongside another account's wallet on `bfa4875c`. The [document guard](../../client/src/lib/dropship-browser-session.ts) now locks other tabs on authentication changes, retires the prior cache and blocks stale responses. [Protected requests](../../server/modules/dropship/interfaces/http/dropship-auth.routes.ts) compare the expected member with the server session. The header is a precondition only. Older clients can omit it and need separate coverage. The original and new [browser cases](../../test/dropship-stage0/u01.release.ts) passed three local repeats each with simulated identities and intercepted responses. Real multi-device revocation, in-flight server mutations, browser history and SSO still need evidence.

**Catalog.** The [P08 changes](stage-0-p08-drill.md) cover test portability only. The previous single-read memory failure is unresolved.

**In-house alerts.** The [read-only repository](../../server/modules/dropship/infrastructure/dropship-monitor.repository.ts#L41) reports due intake and eligible eBay cursors. [observeDropship](../../server/modules/dropship/application/dropship-monitor.ts#L26) counts unresolved auto-reload attempts. Other payment types still require separate monitoring. [Archon monitoring](https://github.com/cardshellz/archon/blob/2108cd0e25da067a0e34be5f02aef3283a360cf6/docs/dropship-monitor.md) is opt-in. It uses owner Web Push and durable incident generations. An unacknowledged P1 schedules a five-minute reminder and ten-minute alternate, sooner on push failure. The [watchdog](../../scripts/dropship-monitor/README.md) validates completed cycles and the [receiver](../../scripts/dropship-monitor/receiver/README.md) queues pages independently. Run both away from the applications. A queue receipt cannot establish human acknowledgment.

Local tests passed for Archon (34, synthetic PostgreSQL and mocked providers) and the independent monitor and receiver (25). A loopback drill through the Echelon HTTP routes, Archon and the receiver recorded two distinct backup receipts after failure, acknowledgment, recovery and relapse. An acknowledgment for generation one was rejected during generation two. The drill used a simulated source for the Echelon aggregates and a fake email provider. No real phone, vendor alert, SMS campaign or public post participated. Prove independent phone escalation during total loss and complete payment, Shopify and fulfillment signals. Keep vendor notification thresholds separate.

**Follow-up evidence.** [Echelon #2234](https://github.com/cardshellz/Echelon/pull/2234) at `dea1b44d` passed the [isolated GitHub run](https://github.com/cardshellz/Echelon/actions/runs/50311547048/job/155190815866) with 313 tests and 34 companion checks. Its [unit shard](https://github.com/cardshellz/Echelon/actions/runs/50311547114/job/155190816915) exposed a test-only Node 20 incompatibility. The [session test](../../client/src/lib/__tests__/unit/dropship-session.test.ts#L16) now uses a deferred promise with identical ordering and assertions. Repeat CI for this revision.

[Archon 2108cd0e](https://github.com/cardshellz/archon/blob/2108cd0e25da067a0e34be5f02aef3283a360cf6/server/dropship-monitor/monitor.test.ts#L93) adds a 34th passing local case. Alternating portal failures previously masked continuous loss of the internal report. The second visible missed report now trips the alarm. In a further loopback drill, stopping both HTTP listeners led to separate portal and heartbeat receipts at minute 2 and separate backup receipts at minute 12. No owner acknowledgment was simulated until minute 13. The receivers shared a test host and used simulated email acceptance. Separate real-world delivery and correlation of these two incidents are still unverified.

**Browser coverage.** At `1e68580a`, the [Node 20 rerun](https://github.com/cardshellz/Echelon/actions/runs/50312844507/job/155195822739) passed 9,786 tests including the four session cases. The [isolated workflow](https://github.com/cardshellz/Echelon/actions/runs/50312844488/job/155195251523) repeated the 313 checks. [Full browser coverage](https://github.com/cardshellz/Echelon/actions/runs/50312844493) then reported 17 failures. The [wallet harness](../../test/browser/fixtures/dropship-wallet-harness.tsx) mounted before the session read. A local browser trace showed private requests before auth/me, followed by a remount that discarded the consumed Stripe return marker. Five protected-page fixtures now use [the same route guard as the portal](../../client/src/pages/dropship/DropshipPortalProtectedRoute.tsx#L13). The vendor session owns the query cache, so the outer test caches and the unused catalog cache switch were removed. Preserve request counts and return-state assertions. The separate staff finance dialog timeout passed on both local layouts. Its original cause remains unproven. Check all browser shards on the updated candidate. The guard is a stand-alone module so importing it cannot pull every unrelated page into the browser test dependency graph.

The [listing conversion case](../../test/browser/dropship-policy-listing-settings-convert.spec.ts#L1214) separately reproduced a redundant read in the product. After the guard correction there were still three notice requests. The [sheet observer](../../client/src/pages/dropship/listing-settings/OlderRulesSheet.tsx#L202) now uses the notice's freshness interval when mounting. It preserves the first step read and the explicit invalidation after detection of a move. All eight wallet returns and all 22 focused finance, order and onboarding cases passed in local desktop and mobile Chrome.

**Owner setup.** Use the installed Archon Home Screen app on the owner’s iPhone and verify a locked-device push, acknowledgment, five-minute reminder and recurrence in an approved isolated build. No additional monitoring service is planned.

## Historical record · 17 December 2026

**17 December 2026 · Live testing on hold.** Use new synthetic accounts in isolated systems. Do not follow the old walkthrough's step 3.3, charge a card, post a listing, send a customer notice, cancel a vendor order or release a shipment. The changes described here are review candidates. The deployed releases below predate these safeguards.

[Release worklist](release-worklist.json) · [Isolation guide](../../scripts/dropship-stage0/README.md) · [Outage drill](../../scripts/dropship-monitor/README.md)

**Draft review on codex/dropship-stage-0** · [Echelon #2232](https://github.com/cardshellz/Echelon/pull/2232) application change `a9bfa739aeb42496593085e7852f7cc45d0bdc98` plus the checks in this branch, and [Club #305](https://github.com/cardshellz/shellz-club-app/pull/305) at `d881f014d511db618247e35527f5b7403eda6740`. The owner is the only reviewer. An assignment does not record approval. Keep both drafts out of production pending review. The original three source revisions in the JSON identify the versions used to reproduce findings.

## Operating decisions

Preserve both subscription purchase paths for launch and manage both in .ops. Earn ACH advances and charge a backup card only for the authorized shortfall. Account for what the vendor owes .ops. Buyer payments, retail proceeds and reconciliation belong to the vendor. Require merchant authorization, known exclusive line ownership, a valid reason, an independently confirmed stop and correct outage-adjusted deadlines before automatic cancellation. Never cancel mixed or uncertain orders. Keep incident thresholds configurable in Echelon. Separate staff alerts from affected-vendor communication and public status. These are requirements for the later gates.

## G01

**Release · evidence needed.** Release and process metadata were read using Heroku releases and ps JSON output, retaining only version, commit prefix, status and process counts. Recheck before promoting any candidate. Repository names below are under cardshellz. All source paths in this record refer to Echelon unless marked Club or theme.

| Source | Checked main revision and release | Basis and outstanding proof |
| --- | --- | --- |
| Echelon | `12e633b095d1b57deb56c79681a20b54215f283e`, v3698 succeeded, prefix `12e633b0` | Previously v3697 at `aed2f434`. Latest sample had one web and one inventory-capture process up. `git diff --stat 14c1c6581..12e633b09` showed 36 changed files. `git rev-list --count 14c1c6581..12e633b09` returned 10. Changes include picker, inventory, CI and migrations. No changes under server/modules/dropship in this range. |
| Club | `3233a6afb1a00a42283cd4cf4c968d57e51a77f4`, v1629 succeeded, prefix `3233a6af` | Same as the review. One web process up at both reads, scheduler visible on the first only. Insufficient evidence for scheduled completion or downtime. |
| CardShellz storefront theme | `2cae00d5c51a62c2bcff9423577a2074ff7e258e` | Shopify Themes showed published theme 174464958623 linked to cardshellz-theme/main and a distinct draft 174740308127. The 17 December 16:36 EST sync showed two successful files and one ignored test matching the change set of this commit. This corroborates the revision without proving all published file digests or checkout success. |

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

**Vendor access.** The vendor signs in at cardshellz.io. See [portal host](../../server/ops-portal-branding.ts#L15), [entry point](../../client/src/OpsApp.tsx#L11), [router](../../client/src/pages/dropship/DropshipPortalRouter.tsx#L46) and [auth](../../client/src/lib/dropship-auth.tsx#L233). Anonymous GETs to / and /login returned the portal shell. No authenticated session was tested. The www.cardshellz.com theme is relevant to the storefront subscription path. A vendor connects a marketplace separately in .ops. See [store connection records](../../shared/schema/dropship.schema.ts#L454).

**Worker sample.** A read-only query found no currently connected stores. From 23:31:45 to 23:43:12 UTC on 17 December, runtime.work_memory records reported completed callbacks for listing push (58), orders (59), eBay intake and health (4 on the same lock), sync back (1), returns intake (2), cost (10), ends (60) and arrivals (10), with zero reported failures on these locks. [Scheduler wrapper](../../server/infrastructure/scheduler-lock.ts#L100) and [runtime observer](../../server/platform/observability/runtime-memory-observer.ts#L115) count callbacks, including idle sweeps. No evidence here proves that a marketplace order was fetched. The [runtime catalog](../../server/infrastructure/runtime-job-catalog.ts#L136) uses different intervals from the actual order, listing, return maintenance and cost runners. Verify actual schedules under N01.

Still needed are the last successful business outcome, oldest unserved item and independent alarm for each required job. Confirm the USDC decision under F09, applied hashes, restoration, published assets and tested failover. A single web process at sampling cannot establish high availability.

## G02

**Release · isolated CI passed, connected environment unverified.** Use locked dependencies in a clean checkout without environment files, Node 24 and PostgreSQL 17. Run `node scripts/dropship-stage0/run.mjs`. [Launcher](../../scripts/dropship-stage0/run.mjs#L8), [temporary database](../../scripts/dropship-stage0/postgres.mjs#L27), [transport checks](../../scripts/dropship-stage0/guard.cjs#L20) and [probes](../../test/dropship-stage0/isolation.stage0.mjs#L38) exercise two synthetic vendors, a non-superuser database login, Stripe, mail, ShipStation, eBay, scheduled and staff Shopify calls and paging. Latest run had 288 passes, 11 files, 11 guarded processes, 15 accepted local connections, 24 planned denials across 23 probe names, no unexpected denials and no missing required probes. The process exit and final JSON record must both pass.

[Isolated job on the first draft](https://github.com/cardshellz/Echelon/actions/runs/50186189873/job/154771411870) · source `8bd9a88bd`, GitHub merge checkout `d77d4052819dd7f9ad1f8f0839678b497c32049a`, Node 24.22.3 and PostgreSQL 17.12. The start and end checks saw only loopback and reported ENETUNREACH on IPv4 and IPv6. The 288 tests and 19 script checks passed. Separate CI ownership guards required moving database fixtures into test/dropship-stage0 and removing two obsolete writer permissions from the baseline.

The runner initializes its disposable PostgreSQL cluster with locale C. The [workflow](../../.github/workflows/dropship-stage0.yml) adds a non-root container without external networking, transport checks, monitor tests and a synthetic reset audit. Require both independent [route checks](../../scripts/dropship-stage0/verify-network.mjs) around the rehearsal on the candidate. This isolation covers only that CI container. Separately confirm browser, staff and deployed worker destinations, provider test identities, no-ship labels, mail and paging sinks and dispatch logs. Never substitute a live vendor or a QA flag. If the runner is killed, check its temporary directory for a running PostgreSQL instance before cleanup.

## G03

**Release · in progress.** Local Windows runs used Node 24.19.0 and PostgreSQL 17.11. The Echelon application build completed with a bundle-size warning. Application, server, client and browser TypeScript checks passed. The design guard reported no new violations against 12e633b09. The targeted six-file liveness, discovery, browser selection and finance guard run passed 143 tests. Counts overlap across suites. Do not add them into a single release score. Club's local PostgreSQL suite passed 1,876 tests in 190 files. The theme snapshot passed npm run check and 318 tests with Chrome. The four original Club checks failed at Initialize containers. The unchanged revision passed all reruns on GitHub [CI](https://github.com/cardshellz/shellz-club-app/actions/runs/49896834240/job/154751709402), [orders](https://github.com/cardshellz/shellz-club-app/actions/runs/49896834242/job/154751763386), [coupons](https://github.com/cardshellz/shellz-club-app/actions/runs/49896834350/job/154751811579) and [collections](https://github.com/cardshellz/shellz-club-app/actions/runs/49896834159/job/154751840806). The [refreshed Echelon base](https://github.com/cardshellz/Echelon/actions/runs/50178682588) also passed CI. See the candidate checks below.

| Check | Evidence and next requirement |
| --- | --- |
| URL regression | Prior replacement produced port 4-19 and left channel 104 when the port was 41049. [listingUpdatesUrl](../../server/modules/marketplace-listings/__tests__/unit/listing-update-http.test.ts#L24) now builds the path from independent values. The invalid-channel HTTP test must return 400 before calling the service. |
| Browser skip audit | Two former mobile skips now pass on both layouts. [In-flight navigation](../../test/browser/dropship-policy-catalog-steps.spec.ts#L171) exercises Back while a save is unconfirmed. [Bulk price limit](../../test/browser/dropship-policy-listing-settings-prices.spec.ts#L320) verifies zero writes at 201 and a single save at 200. |
| Seven intentional layout exclusions | Run the original nine cases and the new QA check on both projects of playwright.dropship-pricing.config.ts. Result was 13 passes, 7 exclusions. Under test/browser/dropship-policy-listing-settings-, six phone-only cases passed on mobile at bulk.spec.ts:487, categories.spec.ts:961, drawer.spec.ts:474 and 1266, prices.spec.ts:428 and updated.spec.ts:510. Desktop pagination passed at updated.spec.ts:488. [UpdatedProductsSheet](../../client/src/pages/dropship/listing-settings/UpdatedProductsSheet.tsx#L358) renders Load more on mobile. No physical-device claim. |
| P08 | The original review found 12 catalog-arrival failures under the C locale. Another locale passed all 13. Repeat the [case mapping](../../server/modules/dropship/__tests__/integration/dropship-catalog-arrivals.integration.test.ts#L336) on a disposable en_US.UTF-8 cluster. [Catalog heap](../../server/modules/dropship/__tests__/integration/dropship-vendor-catalog-read.integration.test.ts#L231) exceeded 64 MiB twice in three runs. Profile concurrency and retained memory. The 22 listing diagnostics are a different test. |

**Release blocked.** [Club draft CI](https://github.com/cardshellz/shellz-club-app/actions/runs/50185025670), [orders](https://github.com/cardshellz/shellz-club-app/actions/runs/50185025633), [coupons](https://github.com/cardshellz/shellz-club-app/actions/runs/50185025586) and [collections](https://github.com/cardshellz/shellz-club-app/actions/runs/50185025555) passed on d881f014. Check the Echelon draft separately. Ordinary CI does not run the deliberately separate [release suite](../../scripts/dropship-release-checks/README.md). Run `node scripts/dropship-release-checks/run.mjs` in isolation before sign-off. Exit 1 with 24 failures and six passes in 30 cases on the Stage 0 application revision. The [financial probes](../../test/dropship-stage0/financial.release.ts#L264) produced a second payment confirmation attempt with a new key after lost response or failed wallet write, and $5 of additional credit against a fully reversed $12 test debit on two paths. The restored-balance control passed. [Subscription probes](../../test/dropship-stage0/legacy.release.ts#L103) reproduced disabled purchase eligibility, late events overriding later decisions, a lost staff suspension and a concurrent read timing out during checkout. These results come from synthetic data and simulated providers. No live loss is established. Trace the concurrent PostgreSQL client query warning separately.

**Expanded evidence from isolated runs.** The following cases are part of those 30 except for the separate Chrome test. Failures are scenarios and may share causes.

| Work | Observed result and limits |
| --- | --- |
| C02, C05 | [Hold expiry and two cancellation sweeps](../../test/dropship-stage0/financial.release.ts#L386) blocked a mixed eBay order. The mixed Shopify order produced a whole-order mutation captured by a mock transport. The [SQL ownership check](../../server/modules/dropship/infrastructure/dropship-order-cancellation.repository.ts#L74) emits null for Shopify. [assertCancellationCoversOnlyDropshipLines](../../server/modules/dropship/application/dropship-order-cancellation-service.ts#L175) rejects only false. The [Shopify provider](../../server/modules/dropship/infrastructure/dropship-shopify-order-cancellation.provider.ts#L79) returned cancelled even with job.done false. [Empty eBay 202](../../test/dropship-stage0/fulfillment.release.ts#L155) also returned cancelled. No remote mutation occurred. |
| O02, O03, O05, O08 | [Mocked provider and service boundaries](../../test/dropship-stage0/fulfillment.release.ts#L58) reproduced shipped and ambiguous quantities entering demand, a single malformed amount stopping a batch, a manual acceptance variant error and the wrong return variant for a repeated SKU. No live pick or physical return was tested. |
| N02–N06 | [Simulated polling and staff checks](../../test/dropship-stage0/alerts.release.ts#L50) showed count-sensitive duplicates and suppressed recurrence. A failed notice insert was not retried. Email was requested at minutes 5 and 25. The agreed target is one email at minute 30 for ongoing eBay import impact. Recovery occurred before reconciliation. This tests request timing only. |
| U01 | [Offline Chrome](../../test/dropship-stage0/u01.release.ts#L130) failed the separate same-tab account change check. The rendered document contained the prior business name, order, store and balance during the second sign-in. The isolated production-mode bundle lacks CSS and uses synthetic responses. Run the separate browser command in the release suite guide. |

**Regression register.** Preserve the original 17 December review probes, logs and Chrome observations. For each row record the failing safe-outcome assertion before the fix, then attach the passing test, revision and reviewer. Do not count a reproduction of a defect as a passing release check.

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

**Operations · execution retired, historical review open.** [Legacy handler](../../server/modules/dropship/interfaces/http/dropship-admin-vendor-lifecycle.routes.ts#L220) retains finance step-up. [resetTestVendor](../../server/modules/dropship/infrastructure/dropship-admin-vendor-lifecycle.repository.ts#L1374) checks command type, target and original request hash before reading the current summary. A matching completed request returns a read-only replay. New, incomplete and conflicting commands cannot start warehouse work. [Tests](../../server/modules/dropship/__tests__/unit/dropship-admin-vendor-lifecycle.test.ts#L907) cover concurrent requests, newer orders and interrupted state.

**Owner decision for step 3.3** · Permanently retire account wipes in both products. Start another test using a fresh isolated fixture. Preserve previous accounts, orders, independent plans and funds. Never resume, retry or re-enable a destructive reset, including during rollback.

**Historical review.** [Read-only audit and diagnostics](../../scripts/dropship-reset-audit/README.md) found two completed commands with matching audits on one target. One record lacks wallet fields, consistent with an earlier format. No wallet wipe markers were found. One accepted stop had a null OMS link, zero reported credit and no matching debit or credit. A stored cost does not prove a debit. Other activity for that vendor cannot substitute for an order-specific reference. The two locally ended eBay listings had no marketplace end timestamps. Both matching public pages showed “out of stock” on 17 December. This leaves withdrawal unconfirmed.

A second read-only search matched zero OMS, warehouse or shipment records using the [channel and external identity](../../server/modules/dropship/application/dropship-order-acceptance-service.ts#L1094) and [OMS metadata](../../server/modules/oms/application/dropship-order-command.ts#L148). The reference contained a test marker and the intake lacked a raw payload. That suggests a fixture without establishing provenance. Never treat an internal cancellation timestamp as seller confirmation.

Obtain seller-side evidence for both listings, later orders and final import, then check warehouse, carrier and .ops payment history for the stopped intake. Keep restricted references outside Git. The sample supports no automatic debit, refund, shipment or listing action.

## G06

**Platform · local drill passed, outside delivery unverified.** [Process route](../../server/platform/http/liveness.ts#L3) runs after the portal boundary and before session handling in [server/index.ts](../../server/index.ts#L255). GET /api/health returns only a no-store liveness response. It cannot confirm database, worker, login or wallet readiness. [Rehearsal](../../scripts/dropship-monitor/rehearsal.test.mjs#L59) stops a separate mock process, checks once per simulated minute and opens an incident at 120 seconds. One dropped acknowledgment produced two deliveries and one unique receipt at the local receiver. Two healthy responses left recovery pending reconciliation. Four local tests passed. There is no external pager or public posting in this drill.

| Owner | Evidence required before connected tests |
| --- | --- |
| Platform and Operations | The owner is the sole reviewer and recipient. Test Archon alerts, acknowledgment, recovery and deduplication across restarts. No customer messages in drills. |
| Shopify integration owner | Independent merchant test shops, distribution review and protected customer data authorization, granted order and address permissions, install, uninstall, renewal and token lifecycle evidence. [OAuth scopes requested](../../server/modules/dropship/infrastructure/dropship-marketplace-oauth.providers.ts#L42) cannot establish those grants. P02 must check the plan's 1 January 2027 token milestone before new installs. |
| eBay integration owner | Verify sandbox seller, access and headers, supported cancellation endpoint, idempotent read-back, mixed-cart refusal and seller safeguards before C05. [The current provider](../../server/modules/dropship/infrastructure/dropship-ebay-order-cancellation.provider.ts#L71) reports cancelled from the POST result. Track the plan's 30 June 2027 migration milestone. |
| Release | Collect owner sign-off, tested revisions and independent provider evidence. Neither draft is deployed. During rollback keep legacy wipe endpoints blocked. Earlier releases include destructive actions. |

A configuration presence check found a Discord webhook for [existing operations alerts](../../server/modules/oms/application/oms-ops-alert.service.ts#L99). Its in-process [scheduler](../../server/modules/oms/application/oms-ops-alert.service.ts#L143) cannot detect its own complete loss. This says nothing about channel membership or delivery. The independent receiver requires authenticated receipts and cannot be replaced with a direct Discord webhook.

[The monitor service](../../scripts/dropship-monitor/service.mjs#L11) persists incidents separately from Echelon. [Ten synthetic tests](../../scripts/dropship-monitor/monitor.test.mjs) cover retry, restart, alternate delivery after ten unacknowledged minutes and explicit reconciliation. The deployed cardshellz.io/api/health returned portal HTML with HTTP 200. [The monitor](../../scripts/dropship-monitor/transport.mjs#L52) rejects this. Confirm the JSON route on an isolated host before connecting alerts. No live receipt or status publishing is proven.

## Keeping the worklist current

Edit [release-worklist.json](release-worklist.json) for every change of status. Keep source links pinned to the original finding. Record the date, evidence, remaining checks, lead, revision and reviewer. Run `node scripts/dropship-stage0/render-worklist.mjs` from the repository root or call it by absolute path from the folder where the offline copy belongs. It writes Dropship-worklist.html in the current directory. The renderer rejects out-of-order dependencies and premature verification. Run `node --test scripts/dropship-stage0/check-worklist.test.mjs scripts/dropship-monitor/rehearsal.test.mjs` for the seven tracker and outage tests. The CSV is a filtered snapshot. No background synchronization, deployments or messages are performed.
