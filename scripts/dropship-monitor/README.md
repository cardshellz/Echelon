# G06 · Local outage rehearsal

From the Echelon root, run the following command with Node.js.

```sh
node --test --test-reporter=tap scripts/dropship-monitor/rehearsal.test.mjs
```

The test runner hosts the monitor and an HTTP alert receiver. It starts a separate disposable app process on loopback, checks `GET /api/health` for HTTP 200 with exactly `{"ok":true}`, then stops that process. It uses ephemeral loopback ports, takes no endpoint arguments and needs no secrets or database.

Each sample advances the simulated clock one minute. The first miss records suspicion. The second consecutive miss opens an incident. The receiver records the alert before dropping the first response. The next sample retries the identical alert. The test requires two attempts, one unique receipt and matching acknowledgment. After the mock app returns, two good samples leave the incident in `awaiting_reconciliation`. The TAP diagnostic records the observations.

## Scope

This exercises a single outage in memory. It does not test the actual Echelon deployment, independent probe regions, worker progress, durable deduplication after a monitor restart, paging, status publication, provider access or backlog reconciliation. Platform still needs to verify those operational dependencies before release. No recovery or public notices are sent.
