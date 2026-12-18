# G06 · External process liveness

## Safe local verification

Run from the repository root with Node 24.19.0. No npm install, secrets or deployed endpoints are needed.

```sh
node --test --test-reporter=tap scripts/dropship-monitor/monitor.test.mjs scripts/dropship-monitor/rehearsal.test.mjs
```

[The loopback rehearsal](./rehearsal.test.mjs) stops a disposable process. A separate HTTP receiver records a page, drops its first response and deduplicates the retry. [Service tests](./monitor.test.mjs) use injected HTTP responses, a virtual clock, disposable SQLite and subprocesses for CLI validation. They reopen the database after a lost receipt and exercise escalation, human acknowledgment, reconciliation and recurrence. Neither suite contacts a provider.

## Provisioning for Platform and Operations

Keep this service outside the app and its failure domain. Provision an independent host, supervisor, durable local disk, synchronized clock and two approved staff-only receivers. The owner receives both alerts through independent delivery channels. Verify that backup delivery does not depend on the primary. Different DNS names alone cannot prove independence. No receiver, public status host or live deployment is supplied here.

1. Copy this directory to a read-only release directory on the host with Node 24.19.0. Run as an unprivileged service identity. Use a fresh private directory on local storage for SQLite and journal files. Limit read/write access to trusted operations personnel and the service. Use one active process per target. Independent databases cannot deduplicate each other's pages.
2. Allow outbound HTTPS only to the three reviewed destinations. Disable unapproved proxies and keep TLS verification enabled. Use the supervisor's secret store for bearer tokens. Never log tokens or put them in a URL, shell history, ticket or repository.
3. Configure the following environment values. There are no destination defaults. All URL values must be canonical absolute HTTPS URLs on distinct hosts without user info, query or fragment.

| Variable | Required value |
| --- | --- |
| G06_DB | Absolute persistent SQLite file path outside the checkout |
| G06_HEALTH_URL | Approved application origin with path `/api/health` |
| G06_PRIMARY_URL | Internal primary responder's receiver endpoint |
| G06_BACKUP_URL | Independently reachable alternate receiver endpoint |
| G06_PRIMARY_TOKEN, G06_BACKUP_TOKEN | Distinct bearer credentials with 24–512 token characters and optional trailing base64 padding |

4. From this directory run `node service.mjs init` once for a fresh deployment. It validates configuration and creates the schema locally. It makes no requests. Repeat initialization fails. Bind the supervisor to `node service.mjs run` with restart on failure. **Run initiates outbound requests and can page staff.** Start only with authorized destinations and designated test responders for the drill. Use separate state for drills.
5. Collect JSON stdout and stderr in protected append-only storage. Monitor exit, missing samples, clock drift, unconfirmed deliveries and disk space independently. SQLite records per-sample events and has no automatic pruning. Plan backups and retention. On missing, unreadable or mismatched state, stop and reconcile the last incident IDs and receiver records before restoring a consistent backup. Never reinitialize as a restart action.

## HTTP and incident contract

[The route](../../server/platform/http/liveness.ts) reports process liveness only. [The adapter](./transport.mjs) sends unauthenticated GET and requires HTTP 200 JSON `{"ok":true}` with `Cache-Control: no-store`. Requests have a five-second timeout, reject redirects and limit responses to 1 KiB. A miss can reflect network or contract failure. A success cannot verify login, database, workers, stores, order processing or wallets.

[The service](./service.mjs) checks immediately when due and then every 60 seconds from the prior sample start. [The monitor](./monitor.mjs) commits one active P1 on the second consecutive miss. A restart uses the last recorded sample and pending routes. Missed time is never counted as additional probes. An unacknowledged incident triggers backup on the first sample at least ten minutes after opening, before retrying any failed primary. Scheduling delays, probe timeout or host downtime can delay actual receipt. Two good checks move an incident to `awaiting_reconciliation`. A new miss before reconciliation returns it to open under the same ID.

Both staff receivers must support authenticated HTTPS POST, durable idempotency and HTTP 200 JSON receipts. Example synthetic primary payload follows.

```json
{"id":"g06-app.invalid-120000-primary","incidentId":"g06-app.invalid-120000","route":"primary","severity":"P1","cause":"PROCESS_LIVENESS_FAILED","openedAtMs":120000}
```

Verify the route-specific bearer token and `Idempotency-Key` equal to the page `id`. Atomically persist or deduplicate by that key before returning exactly `{"received":"g06-app.invalid-120000-primary"}`. Repeated keys must return the same receipt without a second page. Backup uses the same incident ID and its own `-backup` suffix. Until confirmable receipt or operator acknowledgment, delivery is retried each sampled minute. A crash after POST can repeat the same request. Receiver-side deduplication is essential.

## Operator response

Use an individually attributable OS account with access to the protected database. Only G06_DB and G06_HEALTH_URL are needed for the commands below. Read the active ID from status, then substitute the actual ID and restricted evidence reference.

```sh
node service.mjs status
node service.mjs ack "$INCIDENT_ID" "$TICKET_ID"
node service.mjs reconcile "$INCIDENT_ID" "$REVIEW_ID"
```

- Acknowledge only when a human takes responsibility. This stops retries and further escalation. A transport receipt never substitutes for human acknowledgment.
- After two healthy samples, check backlog, delayed orders, financial and fulfillment discrepancies with their owners. Record the review in the incident system. Reconcile only after that review and within one minute of the latest good sample. The command records an operator attestation. It cannot independently verify the review. A subsequent two-miss outage gets a new ID.
- Use evidence references of 1–100 letters, digits, underscores, periods or hyphens. Record timestamps, actors, incident ID, keyed receipts, human acknowledgment and backlog disposition in the restricted drill report. The local database trusts its writers.

Before sign-off run an authorized isolated total-loss exercise with both routes to the owner, a lost response, supervisor restart, unavailable primary and real alternate receipt. Verify independent status hosting separately. This monitor sends no vendor notices, publishes no status or recovery messages and takes no operational action in Echelon.

Initialization binds the ordered pair of receiver URLs by SHA-256 digest. Token rotation preserves that binding. If either URL changes, swaps roles or lacks an existing binding, `run` refuses startup before network access. Keep the original database for operator review and reconcile pending deliveries before any planned route migration.
