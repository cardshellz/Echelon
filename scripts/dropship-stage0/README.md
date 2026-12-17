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
* [isolation.stage0.mjs](./isolation.stage0.mjs) exercises the wallet provider and
  Stripe SDK, SMTP sender and Nodemailer, ShipStation return-label purchase, OMS
  paging and retry to an owned HTTP sink, eBay inventory removal, and Shopify listing
  submission through both a scheduled callback and an admin sweep. Each deliberate
  misroute must hit its expected guard. The staff flow checks the failed audit status.
  PostgreSQL tests check a non-superuser identity and two synthetic vendors against
  the real marketplace credential reader with a fake cipher.
* A zero exit and the final `STAGE0_REHEARSAL` JSON line together indicate that
  required files ran, every collected case passed, and there were no unplanned
  refusals, even if a caller caught the exception. Archive stdout and the revision
  together. Temporary event records contain transport names and probe labels only.
  Stripe attempts to start `uname` before HTTPS, so two denials are expected there.

## Limits

These hooks protect the covered JavaScript paths from accidental dispatch. Use a separate operating-system firewall for host-level isolation. Trust the checkout, launcher environment,
Vitest coordinator, PostgreSQL binaries and dependencies. Native code, hostile test
code, browser processes, other applications and deployed workers are outside this
guard. Use a network-isolated host for independent egress verification. The probes
exercise real adapter methods with synthetic inputs and injected dependencies.
They do not verify end-to-end worker composition, provider sandbox accounts,
external delivery, live account statements, production flags or deployment state.
