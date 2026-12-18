# Stage 0 local rehearsal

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

The launcher creates a fresh SCRAM-authenticated loopback cluster. It checks the
postmaster's port, listener and readiness, provisions an unprivileged test login and
two empty databases, then starts Vitest with an explicit environment. The credential
repository fixture uses a separate database from the other suites. No production data,
provider credentials or application boot process are required. Ordinary completion and
test failures stop the cluster and remove the temporary workspace. If the launcher is
forcibly terminated, verify the matching temporary cluster's status before cleanup.
A failed shutdown leaves its directory intact.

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
  [warehouse handoff and label requests](../../test/dropship-stage0/isolation/shipping.mjs)
  and a local SMTP receiver. The injected HTTP transport requires the scripted
  URL, method and identity. Tests reject misroutes at the sink. This checks
  request construction and failure handling without proving any deployed
  destination policy or provider account permissions.
* A zero exit and the final `STAGE0_REHEARSAL` JSON line together indicate that
  required files ran, every collected case passed, and there were no unplanned
  refusals, even if a caller caught the exception. Archive stdout and the revision
  together. Temporary event records contain transport names and probe labels only.
  Stripe attempts to start `uname` before HTTPS, so two denials are expected there.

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
