# Warehouse recovery verification pilot

## What this verifies

| Rule | Checked in the model | Checked in production code with disposable PostgreSQL |
| --- | --- | --- |
| A lost reply and replay do not move stock twice | One move per command through a committed, unacknowledged state | Existing confirmed-pick correction path commits real inventory and FIFO cost, discards the application reply, and restarts with the same command. The inventory, costs, and progress are unchanged after replay. |
| A short pick does not erase earlier progress | Short and reopen cannot decrease committed progress | The scanner use case records and replays a short on a synthetic non-stock line; reopening the line preserves the four previously recorded units without applying the reopen twice. |
| Replenishment cannot take another order's reserved stock | Only unreserved donor stock can move | Two workers executing the same case-break task obtain one physical transfer. A separate task cannot consume the reserved-only remainder. Reservation is seeded at both level and lot, not created through the other order's flow. |

The [TLC instructions](./README.md) include three deliberate negative controls. These checks do not certify the full Echelon application. In particular, the stocked replay test uses the correction path, not the ordinary scanner path, and the short-pick fixture does not exercise on-hand shortage or automatic replenishment. The timing test uses the actual scanner HTTP route and WMS application service over loopback. It substitutes a local test auth context and no physical inventory movement; it is not a benchmark of real handhelds, Wi-Fi, shared-stock locks, production data sizes, or external services.

## Local run

Start a disposable loopback PostgreSQL server with an account allowed to create test databases. Never use a production URL. These fixtures create and drop uniquely named databases. Set timezone to UTC because existing suites include timestamp assertions.

```powershell
$env:ECHELON_TEST_DATABASE_URL = '<disposable loopback Postgres URL>'
$env:ECHELON_TEST_DATABASE_DISPOSABLE = 'true'
$env:TZ = 'UTC'
$env:PGOPTIONS = '-c timezone=UTC'

npx vitest run server/modules/orders/__tests__/integration/confirmed-pick-inventory.integration.test.ts server/modules/orders/__tests__/integration/warehouse-operation-commands.integration.test.ts server/modules/inventory/__tests__/integration/replenishment-claim-safety.integration.test.ts

$env:ECHELON_WAREHOUSE_PILOT_BENCHMARK = 'true'
npx vitest run server/modules/orders/__tests__/benchmarks/picking-pilot-latency.test.ts
```

The timing harness emits sample count, p50, p95 and maximum for sequential fresh shorts, four independent orders at once, and four simultaneous retries of one already committed short. The fixture destroys the first HTTP reply after the handler reports a successful commit. The original command is retried through the scanner route and must retain one receipt, one short log and the same recorded count. The elapsed time includes a local HTTP round trip and excludes database setup and warm-up. No latency threshold is enforced in CI.

**Recorded control, December 15, 2026 (PostgreSQL 17, 32 calls per row):**

| Workload | p50 | p95 |
| --- | ---: | ---: |
| New short, one at a time | 29 ms | 38 ms |
| New shorts, four independent orders at once | 44 ms | 103 ms |
| Same committed short retried four at a time | 16 ms | 19 ms |

These are fixture measurements, not warehouse response-time estimates or a before/after speedup. Several local components share the same computer.

## Next performance experiment

Run the ordinary stocked scan and the no-free-stock inline replenishment path on the same synthetic data shape with 1, 4 and 8 scanners. Include both independent bins and a shared donor bin. Emit separate timing for the persisted receipt, waiting on row/transaction locks, inventory and FIFO work, and follow-up projection. Compare baseline and candidate on the same fixture before changing locks, queues, or SQL. A green control benchmark does not show that the stocking path meets a production latency target.
