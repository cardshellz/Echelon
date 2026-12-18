# Independent scheduled G06 checks

**Disabled by default.** [The manifest](./wrangler.jsonc) has no cron schedules, public routes, destinations or secrets. [The Worker](./index.mjs) requires the literal string `true` in `G06_ENABLED`. No computer at home is needed to run a provisioned Worker. It still needs approved hosting, independent authenticated receivers and protected operator access. This code cannot establish cost, uptime, independence or delivery to a phone.

## Offline checks

Run on Node 24.19.0 from the repository root. Use an isolated directory for the Miniflare development dependency. When an existing copy is available, set `NODE_PATH` to its node_modules directory and skip installation. Installing dependencies uses the package registry. The tests use loopback and intercepted requests to reserved .invalid hosts.

```powershell
$tools = Join-Path ([System.IO.Path]::GetTempPath()) "g06-miniflare"
npm.cmd install --prefix $tools --ignore-scripts --no-save --package-lock=false --no-audit --no-fund miniflare@4.20260730.0
$env:NODE_PATH = Join-Path $tools "node_modules"
node --test --test-reporter=spec scripts/dropship-monitor/*.test.mjs scripts/dropship-monitor/receiver/*.test.mjs scripts/dropship-monitor/worker/*.test.mjs
```

[Runtime tests](./runtime.test.mjs) inject a virtual clock and storage faults only in their local test bundle. They exercise scheduled callbacks, SQLite restarts, concurrent duplicates, delayed events, interrupted writes, escalation, response handling and the [receiver payload validator](../receiver/config.mjs). The simulated day advances 1,440 callbacks without waiting 24 hours. The suite uses no provider, live cron dispatch, real owner credential, actual DNS/TLS path or remote storage.

## Activation prerequisites

Keep the Worker, Durable Object and both alert channels independent from Echelon and Archon. Check free-tier eligibility, CPU, request and storage budgets in an authorized environment before considering activation. Do not enable paid services implicitly. Approve and rehearse the drill separately from production. Never run an existing Node monitor and this Worker on the same targets and routes concurrently.

[Configuration](./config.mjs) requires six distinct hostnames. Provision canonical absolute HTTPS URLs without user info, queries or fragments. Use the [receiver contract](../receiver/README.md) once per source. Alternate DNS names on the same provider or device do not establish independent delivery.

| Variable | Required value |
| --- | --- |
| G06_HEALTH_URL | Portal origin with path `/api/health` |
| G06_HEARTBEAT_URL | Archon origin with path `/api/internal/dropship-monitor/heartbeat` |
| G06_HEARTBEAT_TOKEN | Dedicated Archon heartbeat credential |
| G06_PORTAL_PRIMARY_URL, G06_PORTAL_BACKUP_URL | Separate `portal-primary` and `portal-backup` receiver URLs |
| G06_WATCHDOG_PRIMARY_URL, G06_WATCHDOG_BACKUP_URL | Separate `watchdog-primary` and `watchdog-backup` receiver URLs |
| G06_PORTAL_PRIMARY_TOKEN, G06_PORTAL_BACKUP_TOKEN, G06_WATCHDOG_PRIMARY_TOKEN, G06_WATCHDOG_BACKUP_TOKEN | Corresponding source-specific credentials |
| G06_OPERATOR, G06_OPERATOR_TOKEN | One named human account and its private operator credential |

Receiver URLs end at exactly `/api/internal/dropship-monitor/page`. All six credentials must be different. Use independent 32-byte random values encoded as lowercase hex, provisioned through protected secret bindings. Keep tokens out of source, URLs, command histories, proxy logs, tickets and browser storage. Confirm authorized owner delivery on two independent channels. An HTTP receipt only attests that the receiver accepted the keyed page.

1. Review the production bundle using `index.mjs` as the entry. Never deploy the runtime test harness. Keep the `STATE` SQLite namespace, class and named object stable. Set up restricted, rate-limited HTTPS ingress for the operator path only. Disable request and response capture. Do not expose a public scheduler or inspection route.
2. With no schedules configured, set the reviewed bindings and enable the operator interface. Use an authenticated POST with `{"command":"init"}` once on a verified fresh object. Confirm GET reports both states as `unknown`. Initialization is explicit and makes no outbound requests. Missing state or changed destination, role order or operator identity prevents sampling. Rotating tokens preserves the binding.
3. Only after approval, configure a one-minute cron (`* * * * *`) for the isolated drill. **Scheduled callbacks can send real pages.** Verify owner receipt, backup during primary loss, restart, response loss, a stopped Archon worker, complete Archon loss and recurrence after ACK. Repeat the approval and configuration process separately for production.
4. Monitor missing scheduled invocations externally. Alert independently on failures, sustained probe errors, unconfirmed delivery, timeouts and gaps between `prior` and `slot`. Keep restricted append-only audit exports and monitor database growth. The SQL event history has no automatic pruning. To pause sampling while retaining operator access, remove the cron. Disabling the Worker also disables operator access. Preserve state across restarts. Never initialize replacement state until pending keys, prior receipts, incident history and the last heartbeat have been reconciled.

## Incident response

Use `GET` for both statuses and `POST` for commands at `/api/internal/dropship-monitor/operator`. Require the operator bearer credential and `Content-Type: application/json` for commands. POST accepts only the initialization body or the four fields shown below. Use mode `portal` or `archon`, the exact active ID, and an evidence reference containing 1–100 letters, digits, periods, underscores or hyphens. The server records the bound identity. Never share a credential among responders.

```json
{"command":"ack","mode":"portal","id":"g06-portal.invalid-1800000060000","evidence":"OPS-4"}
```

An ACK means the named operator has taken responsibility. It stops future attempts and escalation for that generation. Already accepted pages cannot be recalled. After two good checks and review of all linked incidents, order backlog and financial discrepancies, use the same shape with command `reconcile` and a review reference. The latest good check must be less than a minute old. Re-read status after an ambiguous response. Conflicts return HTTP 409. Missing or mismatched storage and configuration faults return 503. Never automatically initialize on a failed read.

[Shared incident policy](../policy.mjs) opens after two misses and rearms after two good checks in adjacent one-minute slots. A skipped slot resets recovery progress without disarming an already rearmed incident. Renewed failure twice before reconciliation supersedes the previous generation with a fresh ID. A stale ACK cannot silence it. Backup becomes eligible after ten minutes without human ACK even if primary was accepted. The portal checks process liveness only. A fresh advancing heartbeat proves an Archon cycle completed, independent of its result.

[The HTTP adapter](./http.mjs) requires HTTP 200, no-store JSON of at most 1 KiB, rejects redirects and applies a five-second deadline including streaming. The two probes run concurrently. Slots older than or equal to the last accepted slot cannot count twice. A new callback already a minute late fails without backfilling. The actual receipt clock checks heartbeat freshness. The scheduler can still miss or delay observations.

[Storage](./store.mjs) commits both observations, incident transitions, outbox rows and claims together. The single object serializes scheduled and operator requests across up to three HTTP rounds of five seconds each (parallel probes, parallel due routes and any fallbacks). An ACK may wait for an in-flight request. Uncovered routes retry on the next accepted sample with the identical route key. Receiver-side durable deduplication remains mandatory if a POST succeeds but recording the receipt fails. Both targets share this scheduler and database. Losing either can affect both checks.

## Simultaneous outages

When the same sample opens both generations, the [Worker](./store.mjs) keeps separate incidents and shares a single owner notification per delivery stage while both are unacknowledged. Check both signals in the authenticated status response after any page. The page identifies only its sending signal. The status field `sharedDelivery` identifies the preferred sender and the incident ID whose real primary or backup receipt covers the other signal. A covered route retains its own null receipt. No coverage is inferred across different opening times.

The portal leads if both are failing. The first healthy sample from the sender releases a still-failing peer to send its own page. A restored signal cannot mask the continuing outage. If the preferred receiver fails to return a matching receipt, the Worker tries the other signal's receiver at that stage in the same cycle when both routes are pending. If a receiver accepted the request but lost its response, the two receivers may both deliver. Inspect the two IDs before acting. The original ten-minute backup deadline stays in force.

Acknowledge and reconcile each ID separately. A single ACK ends shared delivery and the other incident can page on the next sample. Recovery and relapse still create new generations under the normal two-check policy.
