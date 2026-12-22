# Stage 0 local rehearsal

## Existing portal pilot

Keep the isolated runner below separate from the deployed application.
Never set the site-wide sandbox switch on the shared service.

1. Verify the existing OAuth client, staff redirects and the additional
   vendor callback at `https://cardshellz.io/api/dropship/store-connections/oauth/callback`.
   Keep `DROPSHIP_SHOPIFY_ENABLED` off until the correct app is confirmed.
2. Pin one QA vendor using `DROPSHIP_SHOPIFY_TEST_STORE` in the format
   `vendorId:development-shop.myshopify.com:numericShopId`. Verify both
   identifiers from Shopify. Test receipts require a real development grant.
3. Only with operator approval, set `DROPSHIP_QA_ACCESS` to a strict JSON
   object with a numeric `vendorId` and string `memberId`,
   `membershipSubscriptionId` and `dropshipPlanId`. Use the matching
   current lifetime membership and previously downgraded .ops plan.
   Omit the setting for ordinary access. Removing it revokes the exception
   at re-evaluation. Verify revocation and reconcile standing before
   concluding a pilot. Never edit a subscription to establish QA access.
4. Check the existing allowance. An approved increase to two slots belongs
   only to that vendor. Record the actor and before/after values in the same
   transaction. Neither migration edits existing allowances. Never remove a
   connected store to make an allowance reduction succeed.
5. Use standard sign-in and consent. Check the shop, selected products and
   explicit preview destination before publishing. Confirm the three webhook
   destinations and a paid Shopify test order. Verify exactly one receipt after
   replay and zero new operational intake, wallet, warehouse or notification
   entries. A signed test delivery cannot authorize an uninstall.
6. The owner controls the real eBay listing and order. Real charges and
   warehouse actions remain possible. Keep the live record separate from
   simulated Stripe, shipping and messaging receipts.

## Run the offline checks

From a trusted clean checkout with locked dependencies installed, run

```sh
node scripts/dropship-stage0/run.mjs
```

The runner uses Node 24 and local PostgreSQL 17 tools. See `bin` in
[postgres.mjs](./postgres.mjs) for the platform paths. The Windows path was exercised.
Run as an ordinary user. Root-level `.env`, `.env.local`, `.env.test` or
`.env.test.local` files cause a refusal because suites can load them directly.
The runner supplies its own database URLs and accepts no database options.

[run.mjs](./run.mjs) lists every required suite. Append additional trusted repo-relative
server test paths with forward slashes, for example

```sh
node scripts/dropship-stage0/run.mjs server/modules/dropship/__tests__/unit/dropship-ebay-listing-end.adapter.test.ts
```

To include the full listing-settings PostgreSQL suite and its opt-in heap measurements, run
`node scripts/dropship-stage0/run.mjs --bulk-memory`. The same network probes, no-skip rule
and disposable database restrictions apply. A missing live sample or more than 128 MiB
of retained growth fails the six text cases and the combined 10,000-product edit with
30,000,000 text bytes and typical eBay settings. Measurements follow forced collection
at revision inserts and commit. Allocation spikes during serialization, process RSS
and concurrent workers require separate capacity checks. Regular CI uses the deterministic
writer test to check that only the current batch and one lookahead record are serialized.
The isolated Linux workflow adds the full measurements on manual runs, when a PR
touches the listed settings paths, runner or workflow, or if the diff is unavailable.

The bulk option also runs one targeted sustained case in a second, fresh cluster
after the complete suite passes. For that case alone, use
`node scripts/dropship-stage0/run.mjs --sustained`. The targeted run excludes the
other cases by name. [sustained.mjs](./sustained.mjs) requires the exact case, worker
guard and PostgreSQL-only audit. It reads both heap flags from
[start-web.sh](../start-web.sh). Missing flags or a different launch format stop the run.

[The parent process](./sustained-receipts.mjs) separately validates the ordered JSON
records from the worker. It requires all three memory samples, 14 distinct saved
requests, the complete product and text counts, and the refusal on edit three.
A missing or extra record or a decreasing process high-water mark fails the run.

One process alternates two shelves over two warmups and twelve measured edits.
Each edit must change 10,000 products and account for 30,000,000 bytes of stored
text. The first measured write must reject a competing edit before connection
checkout. Collection occurs at the baseline, after warmup and after cooldown.
A worker high-water mark above the entire 512 MiB web budget or retained heap
growth above the 128 MiB single-edit budget from warmup to cooldown fails the case.
The latter is an additional regression threshold. Neither threshold establishes
available capacity for the web server, concurrent readers or background jobs.

The launcher creates a fresh SCRAM-authenticated loopback cluster. It checks the
postmaster's port, listener and readiness, provisions an unprivileged test login and
fresh databases, then starts Vitest with an explicit environment. Funding,
credential, fulfillment, identity and eBay sync fixtures have dedicated databases. No production data,
provider credentials or application boot process are required. Ordinary completion and
test failures stop the cluster and remove the temporary workspace. If the launcher is
forcibly terminated, verify the matching temporary cluster's status before cleanup.
A failed shutdown leaves its directory intact.

## Private hosting rehearsal

From a clean checkout with the locked dependencies and PostgreSQL 17 including
the extensions in the schema baseline, run these private checks on Node 24.

```sh
npm run build
node --test --test-concurrency=1 test/dropship-stage0/host-databases.test.mjs test/dropship-stage0/host-ingress.test.mjs
node --test test/dropship-stage0/host-web.test.mjs
```

* [Database boundaries](../../test/dropship-stage0/host-databases.test.mjs)
  create independent Echelon, Club and Archon logins, with a separate
  monitor restricted to a synthetic view. Check the actual PostgreSQL refusal
  code even after the monitor turns off its default read-only setting.
* [HTTPS and migration replay](../../test/dropship-stage0/host-ingress.test.mjs)
  use a second empty cluster. The installer owns only the extension needed
  by the baseline and is dropped before the migration process starts.
  The Echelon login owns its disposable database without superuser, role or
  database creation rights. Rerunning migrations must apply zero changes.
  The real monitor route and query run over loopback HTTPS with a certificate
  trusted only for the test. The monitor uses the application's read-only
  transaction here. This is separate from the synthetic monitor role above.
* [Private web boot](../../test/dropship-stage0/host-web.test.mjs) starts the compiled app with another
  fresh database, a generated session secret, no inherited app configuration
  and the transport guard. Verify health, the portal shell, authenticated
  monitor and refusals for a missing token, another host, staff and WebSocket
  access. A signed uninstall for a matching domain but a different stored
  Shop ID must leave the connection and token intact without an uninstall
  audit event. The HTTP requests simulate a local TLS terminator. No tunnel opens.
  The process is stopped before audit reconciliation and database cleanup.
* [Shopify consent](../../test/dropship-stage0/g02-shopify-consent.mjs)
  starts with a synthetic entitlement. The compiled app creates the identity,
  verifies a code, signs out, rotates the session at password login and
  requires another code before consent. The parent captures both messages
  in a temporary [local mailbox](../../test/dropship-stage0/isolation/smtp-sink.mjs).
  Incorrect codes, missing proof and a reused code must fail. The app signs
  its own state, refuses an altered callback and an absent session, persists
  one grant, checks webhook destinations and rejects replay. The other vendor
  begins with a seeded grant.
* [Order deliveries](../../test/dropship-stage0/g02-shopify-orders.mjs)
  use locally signed bodies. Incomplete setup must return HTTP 503 without
  recording an order. Retry after setup succeeds. Swapping store headers or
  altering the body must fail. Each accepted order and its redelivery must
  leave one intake row, one in-app notice and no wallet or warehouse change.
* [Stripe deliveries](../../test/dropship-stage0/g02-stripe-webhook.mjs)
  verify the raw request through the SDK. Reject invalid signatures, ambiguous
  mode, account, vendor and customer identities before writing to the inbox.
  Retry a refused event with a matching account and replay it concurrently at
  both callback paths. Expect one settled credit, an unchanged second vendor
  wallet and a single processed inbox row.
* The [test transport](../../test/dropship-stage0/web-provider-reads.cjs)
  runs only in this guarded child. It synthesizes the OAuth exchange, exact
  read-only Shopify queries and Stripe SDK reads entirely in memory. It never
  forwards a request. The parent checks the exact sequence of these operations
  and one blocked Stripe SDK metadata command. Any additional attempt, missing
  receipt or reordered operation fails the test. No provider credentials are used.

The Linux workflow builds before entering the network-disabled container.
Require successful checks around the entire rehearsal and both
`STAGE0_HOST` and `STAGE0_WEB` receipts. Local guard results alone cannot
verify kernel isolation. None of these checks installs an app on a provider,
starts Club or Archon, or verifies a real network destination.

## Isolated provider configuration

The offline command above never needs provider credentials. For the separate
G02 application environment, use fresh databases and test-only credentials.
Keep scheduled work and provider access disabled until the destinations and
outbound network policy have been independently reviewed. Apply these settings
to every participating Echelon process. Never copy a production configuration.

The [web and migration preflight](../../server/modules/dropship/domain/dropship-sandbox-host.ts)
requires the disposable Echelon role on IPv4 loopback, no alternate database
URL, `SERVER_HOST=127.0.0.1` and `DISABLE_SCHEDULERS=true`. Shared provider,
mail, paging and queue settings must be absent. Leave schema push off. A
permitted URL is insufficient evidence that a local service is disposable.
Only the launcher creates that evidence. Keep the network isolated.

For vendor verification, point `DROPSHIP_SANDBOX_SMTP_PORT` at a local
capture service with no forwarding. Use port 1024–65535, distinct from the
web, database and callback ports. The [mail adapter](../../server/modules/dropship/infrastructure/dropship-email-delivery.ts)
uses only IPv4 loopback and accepts only `vendor-a@stage0.invalid` or
`vendor-b@stage0.invalid`. Without this setting, sandbox sends fail.
The launcher chooses a temporary port for the compiled web check. Keep
verification codes out of logs and evidence files.

The [ingress check](../../server/modules/dropship/interfaces/http/dropship-sandbox-ingress.ts)
runs before the session middleware. Use a private local TLS terminator that
overwrites the scheme and preserves the exact host. Strip all other authority
overrides. Never expose the entire listener. Keep the monitor and portal
private and review the individual callback routes before permitting any
provider ingress. Sandbox mode disables the staff socket and Vite.

**Current eBay decision** — keep eBay synthetic in G02. Omit all eBay keys
and seller settings from the web host. The optional sandbox adapter settings
below describe isolated adapter checks only. Live seller verification belongs
to a separate controlled pilot after owner review. No password recovery or
new eBay registration is required.

**Shopify vendor consent** uses the existing .ops onboarding flow. Register
`/api/dropship/store-connections/oauth/callback` on the vendor portal origin
with the app that owns the configured client ID. In normal operation this
origin is `DROPSHIP_PORTAL_URL` or `https://cardshellz.io` by default.
The staff setting `SHOPIFY_OAUTH_REDIRECT_URI` is separate. Never mix a
dedicated client ID with a shared secret or the reverse.

In isolated mode, supply both `DROPSHIP_SHOPIFY_API_KEY` and
`DROPSHIP_SHOPIFY_API_SECRET`. Set `DROPSHIP_SHOPIFY_OAUTH_REDIRECT_URI`
to the exact sandbox origin plus the callback path above. Confirm both the
Shop ID and order ID after consent. On a live host, a signed test order or
a known development shop receives HTTP 202 with an ignored reason. That
response does not prove order intake. Verify a recorded intake and a single
row after redelivery on the isolated host.

The [subscription check](../../server/modules/dropship/infrastructure/dropship-shopify-webhook-subscription.provider.ts)
verifies every page visible to the grant. Unknown destinations, duplicate
topics and incomplete responses stop setup. After a create, the provider
reads back the complete set. If a write outcome is unknown, start a fresh
setup so it reads existing registrations before creating any missing ones.
Review app-level registrations separately. A reconnect can replace the
grant while setup runs. The repository locks the connection and compares
the grant before recording either success or failure.

| Setting | Required evidence |
| --- | --- |
| `DROPSHIP_REQUIRE_SANDBOX` | Set to `true` for both web and workers. A malformed value or sandbox settings with enforcement missing or disabled cause a refusal. Existing deployments without sandbox settings retain their mode. |
| `DROPSHIP_SANDBOX_ORIGIN` | One separate HTTPS origin without a path or trailing slash. Verify ownership and routing before using it for eBay and Shopify callbacks and webhooks, wallet funding and subscription checkout. |
| `DROPSHIP_SHOPIFY_SANDBOX_SHOPS` | Two distinct development pairs in the form `a.myshopify.com:10,b.myshopify.com:20`. Validate both numeric Shop IDs independently. Consent requires the exact domain and isolated redirect URI. The Shopify identity response must match and confirm [partnerDevelopment](https://shopify.dev/docs/api/admin-graphql/2026-04/objects/ShopPlan). Existing grants without that proof cannot be reused. |
| `DROPSHIP_SHOPIFY_WEBHOOK_SECRET` | Use the isolated app's signing secret. Never fall back to shared keys. If the dedicated API secret is present, both must match. Verify HMAC on raw bytes and reject unapproved or conflicting shop identities before side effects. |
| `EBAY_ENVIRONMENT` | Optional adapter checks only. Set to `sandbox`. Consent, token exchange, identity, refresh and return reads must stay on sandbox endpoints. |
| `DROPSHIP_EBAY_CLIENT_ID`, `DROPSHIP_EBAY_CLIENT_SECRET`, `EBAY_VENDOR_RUNAME` | Provide the sandbox keys through the isolated secret store. The app ID must carry the sandbox marker (`-SBX-`) and no production marker (`-PRD-`). Verify the accepted URL behind the RuName in eBay’s dashboard against the isolated origin and callback path. The stored fingerprint binds the application ID, RuName and isolated origin. Changing any of them requires fresh consent. A change to the URL behind the same RuName requires a new dashboard check. |
| `DROPSHIP_EBAY_SANDBOX_SELLER_ID` | Independently obtain the exact `userId` from [eBay Sandbox getUser](https://www.developer.ebay.com/develop/api/sell/identity_api/user/getUser) with the intended seller and sandbox application using `commerce.identity.readonly`. Verify the seller separately. Never substitute a display name or adopt the first ID offered during .ops login. Set the confirmed ID before enabling .ops consent. |
| `DROPSHIP_STRIPE_SANDBOX_ACCOUNT_ID` | Pin the Stripe sandbox account. Supply its test-only key and dedicated Dropship signing secret through the isolated secret store. Check both the account read and the signed test delivery from that endpoint. Platform events may omit an account identifier. A test flag alone does not establish the sender. |

[Shopify signs the raw body](https://shopify.dev/docs/apps/build/webhooks/verify-deliveries).
An order may omit the shop identity, so the header alone cannot establish
ownership. In sandbox mode require a [read-only order lookup](https://shopify.dev/docs/api/admin-graphql/2026-04/queries/order)
under the selected vendor's verified development grant before recording
the order. Check the returned shop ID, domain, development flag and order ID.
Test swapped shop headers, absent orders and interrupted reads without
using a live shop. Never retrieve the buyer's payment or retail totals for
this ownership check.

Before permitting .ops consent, confirm the isolated warehouse contains only synthetic data. Post-connect setup may register a location. Sign-in needs a separate check of seller access. An initial eBay sandbox grant must include both tokens and a valid positive expiry.

If that optional eBay sandbox exercise is ever resumed, record separate receipts for registration, access to the intended seller and the read-only identity check. Do not enroll in a paid Store plan. A missing store display name does not prove a seller is invalid.

Verify that the vendor callback serves `/api/dropship/store-connections/oauth/callback` on the isolated origin with an active vendor session. If using the shared eBay callback at `/api/ebay/oauth/callback`, verify routing and the signed eBay state there as well. Check that success and failure both land on `/dropship-portal/onboarding` or `/dropship-portal/settings`. Record only redacted outcomes. Do not send a callback URL containing a code or state to a log or tracker.

The settings constrain the covered provider calls. They cannot isolate a shared
database, validate DNS ownership, control unrelated applications or replace
network allowlisting. Verify separate Echelon, Club and Archon origins, queues,
test fixtures, staff and scheduled requests and capture-only destinations for
shipping, mail and paging. Keep provider IDs, keys and raw event payloads out of
the repository. Record only redacted outcomes and stop on any missing receipt.

## What a passing run establishes

* Each Vitest test file runs in its own Node fork. [guard.cjs](./guard.cjs) loads before
  test imports. Only the new PostgreSQL port and that fork's own ephemeral IPv4
  loopback listeners can receive TCP connections. Fetch accepts only local fixture
  HTTP with redirects disabled. The guard also blocks Node HTTP, HTTPS, HTTP/2, TLS,
  DNS, UDP sends, WebSocket, worker and child process entry points.
* [isolation.stage0.mjs](../../test/dropship-stage0/isolation.stage0.mjs) exercises the wallet provider and
  Stripe SDK, SMTP sender and Nodemailer, ShipStation return-label purchase, OMS
  paging and retry to an owned HTTP sink, eBay inventory removal, and Shopify listing
  submission through both a scheduled callback and an admin sweep. Each deliberate
  misroute must hit its expected guard. The staff flow checks the failed audit status.
  PostgreSQL tests check a non-superuser identity and two synthetic vendors against
  the real marketplace credential reader with a fake cipher.
* [Provider fixtures](../../test/dropship-stage0/isolation/providers.stage0.mjs) additionally
  exercise the Stripe SDK, Shopify draft submission, eBay sandbox inventory,
  [warehouse handoff](../../test/dropship-stage0/isolation/shipping.mjs),
  [return labels](../../test/dropship-stage0/isolation/shipping-labels.mjs)
  and a local SMTP receiver. The injected HTTP transport requires the scripted
  URL, method and identity. Tests reject misroutes at the sink. This checks
  request construction and failure handling without proving any deployed
  destination policy or provider account permissions.
* A zero exit and the final `STAGE0_REHEARSAL` JSON line together indicate that
  required files ran, every collected case passed, and there were no unplanned
  refusals, even if a caller caught the exception. Archive stdout and the revision
  together. Temporary event records contain transport names and probe labels only.
  Stripe attempts to start `uname` before HTTPS, so two denials are expected there.

## G02 · Verify destinations and request counts

[The parent audit](./dispatch-audit.mjs) reconciles each refusal against its
probe and transport, and each simulated delivery against its route, method and
outcome. The expected counts live outside the fixtures. Missing, duplicated,
unrecognized and substituted records fail the run, including a staff request
substituted for a scheduled request. Twelve pre-dispatch checks also require
explicit proof that their receivers saw no requests. The audit stores no URL, token, recipient,
customer data or request body. Run the negative controls with
`node --test test/dropship-stage0/dispatch-audit.test.mjs`.

* [Marketplace sweeps](../../test/dropship-stage0/isolation/marketplace-dispatch.mjs)
  run both Shopify and eBay through a staff sweep and a manually started
  schedule. Wrong store and vendor credentials must stop before any request.
  The fixture also refuses an incorrect destination and verifies no repeat
  dispatch when a new worker sees an already completed claim. Locks and claim
  storage in these tests are simulated.
* [Wallet maintenance and staff refunds](../../test/dropship-stage0/isolation/funding-dispatch.mjs)
  use the Stripe SDK with an injected receiver and real repositories in the
  disposable funding database. A lost confirmation followed by a retry produces
  two requests with the same key and one credit. A refused refund must roll
  back and an exact replay after success must not issue a second refund.
* [Staff retries and scheduled notifications](../../test/dropship-stage0/isolation/notification-dispatch.mjs)
  use loopback SMTP and HTTP. Verify recipient refusal before sending message
  content, retry after a rejected page and cooldown after an accepted page.
  The admin handler runs after authentication with a synthetic staff identity.
  Delivery proof comes from the channel outcome and receiver receipt.
* Staff and scheduled shipping checks reject wrong warehouses, missing
  mappings, wrong addresses, buyer emails, stores and orders at the fixture. A held or
  cancelled shipment must stop before the transport. A label recovery uses
  reads after the original purchase. The shipping database is simulated.

`fixtures.captured` counts received requests, including reads, retries and error
responses. `fixtures.refused` counts wrong destinations or identities at the
receiver. `blocked` counts separately planned low-level transport refusals.
None of these proves a real provider account is a sandbox. Do not route
credentials or production queues through this launcher.

## Linux network isolation

The [PR workflow](../../.github/workflows/dropship-stage0.yml) has a connected
setup phase for checkout, migration validation, Node, locked npm dependencies
with lifecycle scripts disabled, and the pinned PostgreSQL 17 image. The
rehearsal then runs inside a disposable Docker container with networking
disabled, the checkout and Node executable mounted read-only, a writable
temporary directory, and no forwarded GitHub or application credentials.

[verify-network.mjs](./verify-network.mjs) runs in separate processes before
and after the rehearsal, outside the Vitest transport hooks. It requires a
non-root user with no effective or bounding capabilities, privilege escalation
disabled and only the loopback interface. A UDP route lookup must work for
127.0.0.1 and return ENETUNREACH for 192.0.2.1 and 2001:db8::1. IPv6 may also
report EAFNOSUPPORT. These lookups send no payload. Unexpected routes, errors,
interfaces or tool versions fail the job. The first check must pass before
PostgreSQL starts.

Retain the checked-out revision and the successful job log with two
`STAGE0_NETWORK` records surrounding `STAGE0_REHEARSAL`. The standalone
`node --test scripts/dropship-stage0/verify-network.test.mjs` command tests
the policy and a loopback control. It cannot supply that job evidence.

## Before creating a new build

With the locked dependencies installed, run `node scripts/dropship-stage0/check-build.mjs`.
The required CI preflight and [build script](../../script/build.ts) each run this
check. The [offline contract](../../test/dropship-stage0/rollback-build.contract.ts)
checks a fresh retired reset, withdrawn cancellation permission, a mixed order
an expired withdrawal lookup on send and settlement, and a lost Shopify send grant. The worker uses synthetic dependencies with no
inherited database or marketplace credentials. A missing, skipped or duplicate
receipt, worker error or timeout stops the build before it replaces existing output.

## Compare rollback sources before scheduling a release

Use Node 24.2 or later and a trusted copy of `check-rollback.mjs` outside the candidate.
Run each comparison in the corresponding local repository with both commits available.
The first SHA must be the full revision that passed the current rehearsal, obtained from
the release record. The second is the proposed target. Never substitute an unverified
revision as the reference. Do not execute the candidate to perform this comparison.

```sh
node "$TRUSTED_STAGE0/check-rollback.mjs" echelon "$TESTED_ECHELON_SHA" "$TARGET_ECHELON_SHA"
node "$TRUSTED_STAGE0/check-rollback.mjs" club "$TESTED_CLUB_SHA" "$TARGET_CLUB_SHA"
```

The script reads Git objects without fetching. It compares the protected source trees and
requires the Echelon #2239 or Club #305 merge in both histories. Both sides must
also contain their build verifier, fixtures and CI workflow. Changed or missing
entries or older history block the comparison (exit 1). Missing Git objects, invalid
arguments or a failed lookup also stop the check (nonzero). Keep the current controls
in place and rehearse a forward repair when any check fails. A match (exit 0) covers
only the paths listed in `scope`. Record the JSON with the release evidence.

This comparison cannot verify that either SHA was actually tested, authenticate a built
artifact, enforce permissions on the hosting platform or validate configuration and
in-flight calls. It never approves a deployment. Follow the
[rollback procedure](../../docs/dropship/stage0-recovery.md#rollback-and-recovery)
even on a match.

## Limits

Running `run.mjs` directly installs only the JavaScript safeguards. Native
code and other processes can bypass those hooks. The CI container isolates
the rehearsal from external networks. Its evidence covers only that container
and revision. Trust the checkout, launcher, runner, container runtime,
PostgreSQL binaries and dependencies. Review deployed workers, browser and
staff access, external destinations and responder evidence separately.

The probes exercise real adapter methods with synthetic inputs and injected
dependencies. They do not verify end-to-end worker composition, provider
sandbox accounts, external delivery, live account statements, production
flags or deployment state.
