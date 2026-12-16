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
