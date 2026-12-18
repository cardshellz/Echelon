# Owner email receiver

The [HTTP service](./http.mjs) accepts one authenticated P1 source, commits to a local [SQLite outbox](./outbox.mjs) and returns a keyed receipt. A worker sends a plain-text message to one configured owner via the [Resend email adapter](./email.mjs). Sender input cannot supply an address, message, URL or extra field. A receipt proves local acceptance only. Provider acceptance, delivery to the mailbox, phone notification and human acknowledgment require separate evidence.

## Local verification

From the repository root with Node 24.19.0 run `node --test scripts/dropship-monitor/receiver/*.test.mjs`. The [suite](./receiver.test.mjs) uses an ephemeral loopback listener, SQLite fixtures, a virtual clock and injected provider responses. It needs no provider credentials, installation or network access outside loopback.

## Provisioning

Use one instance per source and route, with a unique private local database, service identity, port, origin and bearer credential. Keep the receiver and proxy independently reachable if the sending application or primary channel fails. In particular, keep the watchdog email route outside Archon and Echelon. An email backup can complement Archon Web Push. Using the same provider, host or mailbox for both G06 routes leaves a shared failure point.

| PAGE_SOURCE | Sender settings | PAGE_TARGET_HOST |
| --- | --- | --- |
| `archon-backup` | Set Archon's `DROPSHIP_MONITOR_BACKUP_ORIGIN` to the HTTPS origin and `DROPSHIP_MONITOR_BACKUP_TOKEN` to this receiver's token | Omit |
| `watchdog-primary` or `watchdog-backup` | In the Archon watchdog service set the matching `G06_PRIMARY_URL` or `G06_BACKUP_URL` to the full HTTPS page endpoint and the corresponding token | Exact host from `G06_HEARTBEAT_URL` |
| `portal-primary` or `portal-backup` | In the portal service set the matching full G06 URL and corresponding token | Exact host from `G06_HEALTH_URL` |

The target host includes any nondefault port, without scheme or path. The endpoint is `POST /api/internal/dropship-monitor/page`. Require HTTPS at an approved reverse proxy and forward only this path to `127.0.0.1` on the configured port. Restrict caller access, rate limit, enforce a 1 KiB body limit and preserve a single Authorization and Idempotency-Key header. Forward application/json without caching. Disable request and header capture. Allow outbound HTTPS to the Resend API only.

Supply [configuration](./config.mjs) through a protected supervisor environment. Keep secrets out of command arguments, source control, logs and support tickets.

| Setting | Required value |
| --- | --- |
| PAGE_DB | Absolute persistent SQLite path in a private local directory outside the release. Never reuse G06_DB |
| PAGE_PORT | Loopback TCP port for an unprivileged process |
| PAGE_TOKEN | 32 newly generated random bytes encoded as 64 lowercase hexadecimal characters, shared only with the matching sender |
| PAGE_OWNER | One verified owner mailbox, plain address only. Confirm it is private and has no forwarding or distribution rules |
| PAGE_FROM | One approved sending address on a verified domain |
| PAGE_RESEND_KEY | Dedicated restricted sending credential for that domain |

1. Before enabling outbound mail, authorize the sender domain, provider, owner mailbox and test scope. Keep drills isolated from live state and the live provider account.
2. From this directory run `node service.mjs init` once. This validates settings and creates the local schema without listening or sending. It binds the source, monitored host and both mailboxes by digest. Preserve the database across restarts.
3. **`node service.mjs run` listens and can send real email, including previously queued work.** Enable it under a supervisor only after approval. Keep TLS verification enabled, use a synchronized clock and monitor the supervisor independently.
4. Run `node service.mjs status` with only PAGE_DB to see counts and oldest enqueue times in milliseconds by state. Keep stdout and stderr in protected append-only storage. Maintain consistent backups, capacity checks and retention of deduplication records. No auto-pruning occurs.

## Delivery and recovery

- Incoming requests require an exact source-specific ID, matching Idempotency-Key, bearer token and payload. Only a committed enqueue or duplicate receives HTTP 200 JSON `{"received":"<page-id>"}`. Retries preserve the existing row, even after delivery. The queue rejects new pages with HTTP 503 at 500 outstanding deliveries or on write failure. Monitor these failures independently.
- The worker claims one page at a time with a 30-second lease and sends with a five-second timeout. An expired claim can be reclaimed. The attempt number fences late completions. Unconfirmed delivery retries after 60 seconds with the same hashed key and message. The [send email API](https://resend.com/docs/api-reference/emails/send-email) returns an email ID. The adapter records it as provider acceptance.
- Investigate `DELIVERY_UNCONFIRMED`, `PROVIDER_AUTH_FAILED`, `PROVIDER_THROTTLED`, `PROVIDER_REJECTED`, `LEASE_LOST`, any growing backlog and any `review` row immediately. Use the independent alternate route to contact the owner. Resend documents [24-hour key retention](https://resend.com/docs/dashboard/emails/idempotency-keys). The worker stops starting attempts at age 23 hours and records `REVIEW_REQUIRED`. Check provider logs and owner receipt before any manual resend. Keep the same provider account, key derivation and message format while pending work exists.
- Acknowledgment in the sending system cannot recall accepted mail. Check the active incident and generation before responding. A lost database, rollback or provider account change can invalidate deduplication. Stop and reconcile pending IDs, provider records and owner receipt before recovery. Never use initialization to recover missing state.
- Before sign-off rehearse primary loss, receipt loss, supervisor restart, provider timeout, owner receipt and acknowledgment with approved isolated destinations. Check bounces and phone delivery independently. No live sender, recipient, proxy, service or provider account is provisioned by this code.
