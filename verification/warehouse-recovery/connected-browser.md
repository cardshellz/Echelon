# Connected warehouse acceptance

This complements the model and PostgreSQL pilot. It validates the current picker workflow, not every pick, shipment or replenishment path.

## Run

Build the application, then run the focused browser matrix with the repository's explicitly disposable PostgreSQL fixture:

```text
npm run build
# Set ECHELON_TEST_DATABASE_DISPOSABLE=true and ECHELON_TEST_DATABASE_URL
# to an isolated loopback PostgreSQL admin database before running:
npx playwright test -c playwright.warehouse-connected.config.ts
```

Install Playwright Chromium first or set `PLAYWRIGHT_CHROMIUM_EXECUTABLE` to a compatible local Chromium binary. The harness refuses non-loopback databases and creates a unique database per test. The child does not inherit provider credentials, and no schedulers are started. It serves the built client, registers the real login and picking routes, and uses the real application service graph and PostgreSQL write path. The fixture uses a reduced schema and a seeded canonical claim; it does not validate production migrations, claim acquisition or provider publication.

## Lost reply case

- An already partly picked synthetic line starts at 2/6 with actual on-hand and reserved stock in the test database.
- The picker scans one unit in List View. The browser test forwards the real PATCH once and checks durable stock, reservation, cost and receipt evidence before discarding the response.
- On reload the screen shows 3/6, clears the stale local command, and does not repeat the write. The original two picks remain counted. The new unit contributes one canonical receipt, one movement, one FIFO cost row and exactly one reserved-unit decrement.
- A deliberate second scan advances to 4/6 under a different command, with exactly one more movement, cost row and reservation decrement. This catches a screen that shows the right count but leaves the operator stuck.
- On December 16, 2026 the desktop and mobile viewport tests both passed when run against the production release commit `ceb167399` (Heroku v3685) with a disposable PostgreSQL 17 database. No stock or orders in production were changed by the test.

## Remaining production acceptance

A mobile browser viewport is not a physical handheld. On a staging or otherwise approved isolated setup reachable by a warehouse handheld, record trigger to screen and trigger to durable confirmation for list and focus modes, during and between queue refreshes. Keep actual triggered scans distinct from double reads. Do not deliberately drop replies or create synthetic picks in production. The shared-donor replenishment browser journey is a separate case from this direct stock pick.

## Release acceptance checklist

Keep the result for each gate separate. A green model, a local build, and a
measure on a physical scanner are different pieces of evidence.

1. **Before publishing:** Run the model and its negative controls, the canonical
   case-break and WMS command suites, and the connected desktop/mobile picker.
   In the exact-receipt pair, a real lost reply resolves to the original receipt;
   an identical count from another command does not resolve it. A new action
   must not silently replace the uncertain scan.
2. **After an approved release:** Confirm the production commit and release
   version. Read a bounded window of existing canonical pick receipts for normal
   work and check for outstanding follow-up. Do not create production test orders,
   force connection failures, or probe stock by moving it.
3. **On the next agreed picking shift:** Observe ordinary scans without filming
   barcodes or order details. Record scanner trigger, visible count, and durable
   completion separately; the first two can be timed from the same device.
   Compare List and Focus modes, and note whether a queue refresh overlapped.
   Report sample size and p50/p95 for each usable cohort. Treat a small sample
   as a baseline, not proof of an improvement or a warehouse-wide guarantee.
4. **Go/no-go:** Hold rollout or investigate if a normal scan falsely confirms,
   unexpectedly loses focus, duplicates custody, or fails to progress. Keep
   latency conclusions separate from custody checks. Repeat induced failures
   only in the disposable test environment.

### Local receipt-lookup baseline

Loopback HTTP, fixture authentication and disposable PostgreSQL, with 32
requests per cohort. One Dec 16, 2026 run measured p95 31.63 ms for serial
fresh non-stock commands, 85.11 ms for four concurrent fresh commands,
16.47 ms for four concurrent same-command replays, and 16.47 ms for four
concurrent read-only exact receipt checks. This run does not measure stocked
picks, scanner trigger or display time, or improvements in production.

## Picker-triggered short reservation refresh

An admitted scan may need the planner to reserve stock that was missing when the order was first claimed. The physical pick already checks its assignment, but that alone cannot prevent an earlier reservation write. The planner now uses the server-admitted assignment revision after locking the WMS order row, before replacing the claim. Scheduled refreshes remain order-owned, not picker-owned. Revision metadata is not part of the replacement's durable intent hash.

`ShortRefreshFence.tla` models the reservation and the later physical pick as separate commits. Run TLC with `ShortRefreshFence.cfg`; `short-refresh-fence-disabled.cfg` is the negative control that leaves the physical pick guarded but permits a stale reservation. This is a bounded safety model, not a proof of the TypeScript or production behavior.

The focused connected case pauses a scan before the real reservation owner runs, reassigns the order through the WMS, and checks that the old request leaves the claim, stock, and cost evidence unchanged. The replacement picker scans once; replay cannot reserve or pick it again. Run with `-g "short reservation refresh"`.
