# Echelon visibility and AI audit foundation

## One codebase-wide foundation

The build generates an AST-derived, machine-readable inventory of **every server module**, all supported static HTTP and client route declarations, direct permission hints, local dependency references, public API files, registered scheduler declarations and standalone job entrypoints. The workflow register maps the 16 business systems to the actual module directories and curated owner evidence starting points. Missing module mappings or removed evidence paths fail the build/CI. Dynamic declarations and indirect dependencies remain explicitly unresolved. Test file counts are not test results or coverage percentages.

An AI or SDM can run:

```sh
npm run audit:catalog --silent > echelon-audit-catalog.json
```

No database, credentials, provider calls or application startup are required. The normal build packages a bounded catalog in `dist/technical-audit-catalog.json` (not under public assets). In development, `npm run audit:catalog:artifact` generates it for the UI.

In **Operations Control Tower → Technical Audit**, authorized staff can inspect the map, direct import references, route/access hints, observed technical attempts, registered jobs, exact WMS order diagnostics and download the machine-readable JSON evidence. The same read-only endpoints can be called by a properly authenticated diagnostic client:

- `GET /api/operations/technical-audit/catalog` and `GET /api/operations/technical-audit/runtime`: operations:view and operations:view_technical. No DB query, arbitrary file reads, payloads, secrets, raw errors, or mutations. Runtime is a bounded **current web process** snapshot (up to 2048 attempt groups and 64 recent non-success attempts); no claim of cluster-wide or durable retention. The existing scheduler registry contributes projected in-process status only. Registered jobs link named worker and exact catalog advisory-lock wrapper groups independently (nested observations can describe the same execution and must not be summed). Each retained group has its latest terminal outcome and observation timestamp, last completion observation and last non-success observation. No registry invocation in this process is explicitly not observed, never evidence that a job has never run in the cluster. Durable scheduler last-success history is not queried by this endpoint; wrapper return is not a durable success stamp or evidence that business work converged.
- `GET /api/operations/diagnostics/picking/:orderId`: exact internal WMS ID, operations:view_technical, orders:view, picking:view, inventory:view. WMS supplies command evidence and exact-command short count review observations; Inventory Planning supplies canonical claim movement evidence; Inventory supplies linked replenishment tasks/credits and found-stock quantity receipts. Read-only bounded repeatable-read snapshot; no cost/PII/raw errors. Short count review rows distinguish the recorded system balance, historical count-request state, and count ID (if queued). A review is neither a physical count nor a quantity receipt. Pending and queued observations can coexist for the same command; an empty lane does not prove no historical review. Current cycle-count status, historical unlinked short reviews, legacy movement paths and non-transfer-credit replenishment are explicitly not covered.
- `GET /api/oms/ops/wms-orders/:id/shipment-review`: exact WMS ID, operations:view_technical, orders:view, shipments:view. Review flags, shipment status/engine and physical cutoff indicators; not a provider resend or edit-release operation. Inspect all linked WMS partitions separately.

- `GET /api/operations/diagnostics/order-edit/:operationId`: Operations View + Technical View, Orders View + Edit, and Shipments View. Reads one exact UUID using the operation primary key, paid-projection source key, provider-hold receipt key and current WMS lock index in one bounded read-only snapshot. No event or webhook-history scan, raw document, customer, provider order ID, price, or value. Unknown error codes are classified, and an empty owned-lock list is not historical proof. The diagnostic does not retry/release an edit, validate provider contents or settlement. Master Admin access review lists this narrower journey separately.

The UI never polls this audit view automatically. Export v2 gives every lane an explicit read state and client receipt timestamp, distinguishes unavailable/denied/loading/not-requested from an observed empty result, and omits cached payloads on refresh or rejection. Observer metadata distinguishes packaged and runtime reported revision, unknown, abbreviated match and conflict; it is not a release verification receipt. Master Admin's configured permissions remain authoritative. The HTTP inventory also records ordered, direct pre-handler middleware names and the literal capability arguments of direct requirePermission/requireAnyPermission calls (including any-of grouping). Nonliteral capability arguments are marked unresolved; named or mounted wrappers, aliases, arrays and handler-internal checks require further source review. No middleware bodies or arbitrary argument values are exported. The route filter accepts names and literal capability identifiers. Static UI permission hints are not proof of effective access; a missing direct guard is a review lead, not necessarily an authorization vulnerability.

## Technical attempts versus authoritative business facts

At the common API/webhook HTTP boundary log one classified technical completion (completed/rejected/failed/disconnected), named route template, status, duration, safe correlation UUID and observer release/commit. No raw URL parameters, query, body, identity or credentials. Unmatched or dynamic templates remain unknown. Context starts before body parsing for ordinary web requests; the separate sandbox ingress and unregistered/non-API paths are not claimed as covered. Worker wrappers propagate a UUID within each attempt and emit the same bounded technical evidence; registered jobs and observed worker invocations are distinct. Source version is the observing build, not a guessed historical revision. Backpressure skips are exposed; the existing structured log drain is the longer-term telemetry handoff, not proof a collector or retention policy is configured. No new production DB writes, external collector, secret access or financial state machine.

Existing owner repositories/receipts remain the source of truth for business commits. The typed workflow event contract uses strict reviewed event schemas (receipt, follow-up and replenishment pilot): a logical operation ID is stable across retries, attempt ID changes, and correlation ID joins technical work but is **not** an idempotency key. A successful HTTP response, worker completion, queue state, or missing evidence cannot establish that stock or money moved. Do not invent a generic business event from transport metadata.

This release makes the shared visibility infrastructure and code inventory available across the codebase in one pass. Picking and shipment review have exact evidence adapters; bespoke durable event coverage and proof of all business invariants do not magically follow from a system map. The workflow register records those gaps rather than marking them passed.

## Formal verification acceptance (next work)

Apply the same gates to every registered workflow, upstream first:

1. Declare owning module, entry point, downstream commands, retries, authoritative records, allowed state transitions, and invariant (including money/stock conservation or exact identity).
2. Use the catalog and owner evidence sources to trace an execution. Preserve operation identity through retries; distinguish attempted, committed, asynchronous completion, rejected and unknown.
3. Fault-inject stale input, duplicate/replayed request, rollback, response lost after commit, partial downstream failure and recovery; prove the invariant with unit, property/model and PostgreSQL/HTTP tests appropriate to the boundary.
4. An independent reviewer receives only an authorized synthetic reference and uses the evidence export to identify the diverged stage, source record and revision. Verify denial paths, redaction, bounded reads, concurrency and no repeated stock/money/external action.
5. CI enforces the module map and added tests. Deploy only after approval. Validate the exact release, migration/connection where applicable, and ordinary workflow evidence through the real entry point. A green source test is not deployed validation. Record workflow acceptance only with specific evidence and exclusions.

The source-derived map and technical telemetry establish audit discoverability. Retention, cluster-wide collection, historical trace access, and every workflow's durable business-evidence completeness need independently demonstrated deployment and/or configured log collector before claiming them.

### ShipStation publication pilot

The hydrated ordinary ShipStation push emits the versioned
`oms.shipment.publication_snapshot_observed`,
`oms.shipment.publication_admission_refused`,
`oms.shipment.provider_response_observed`,
`oms.shipment.provider_response_unconfirmed` and
`oms.shipment.local_linkage_committed` events. They share the exact WMS order
and shipment IDs, stable `shipstation-push:<shipmentId>` operation and a
per-attempt UUID. The snapshot event shows line/unit counts and whether
shipment-item membership or quantity changed since pre-lock assembly; it is not
a line-by-line provider acceptance record. Provider reply and local linkage are
separate observations. An unconfirmed reply may have been applied externally;
it never means safe to resend without owner checks. An adopted linkage is
distinguished from a queued write. Events omit customer/address/price/SKU,
provider bodies and errors. This pilot does not cover the legacy direct push
or all order-edit/label/provider paths, and has no deployed acceptance receipt.
### Formal verification register

The Technical Audit adds a source-mapped proof plan for each of the 16
business systems, including the deferred pricing authority. Each obligation
identifies a concrete invariant, named PostgreSQL/unit test cases or bounded
model configuration, and the remaining proof required for connected
acceptance. Every positive bounded-model configuration must be mapped to a business-domain proof obligation. The downloadable source map includes expected results, the model/configuration SHA-256 hashes and the CI receipt artifact name. After downloading an exact `bounded-model-receipt` artifact from its authorized CI run, compare it offline with `node scripts/verification/compare-model-receipt.mjs CATALOG.json model-results.json`. A consistent result means every supplied receipt row matches the expected configuration, exact source revision and positive or named-negative result; it is not artifact authentication, source-code equivalence or deployed acceptance. Negative controls remain in the exact CI model manifest. The catalog generator fails on a missing, renamed or unmapped
test/model reference. The UI and AI JSON show **Deployment not verified** for
every active system; this is intentionally not a test run report, exhaustive
coverage percentage or a statement that a green GitHub check is live.
A source reference must be validated independently against the exact run and
deployed release before any workflow can be marked accepted.

To execute all registered bounded model configurations (not just list their
source), provide a locally acquired TLC jar:
```sh
node scripts/verification/run-bounded-models.mjs --jar /path/to/tla2tools.jar --expected-sha256 <trusted-jar-sha256> > /tmp/echelon-model-results.json
```
The runner checks the exact expected invariant for each deliberately broken
negative control, requires every positive model to complete with an empty state
queue, and returns nonzero on unexpected outcomes. Its JSON records per-model
and configuration digests plus the actual TLC version and jar digest. Git
provenance is null for uncommitted source. No database, provider or network
access is needed by the runner. The **Bounded formal models** CI workflow
runs on changes to verification source and uploads an exact-head JSON receipt.
It uses the TLC asset at the public v1.8.0 tag with the release API's
SHA-256 digest pinned and independently checked before execution; the receipt
records the actual embedded TLC version (not an assumption from the tag).
Any digest change or unexpected model result fails the workflow. The report
is bounded model evidence, not application or deployment acceptance.

### Credential redaction boundary

The structured logger normalizes credential field spellings (snake_case,
camelCase, header names), redacts recognized bearer/basic authorization,
URL/DSN userinfo, credential assignments and nested serialized JSON within
bounded depth/size. Legacy console normalization errors omit raw arguments
rather than bypassing the logger. Error alert text uses the same filter.
Credential getter values are never evaluated by the redactor. This deliberately
preserves ordinary source/operation/lease identifiers for diagnostics.

Synthetic tests exercise the actual logger and stubbed alert dispatch
(no external communication), including redaction before sink delivery,
case variants, embedded JSON, plain URL query credentials, circular/invalid
data, normalization failure and oversize omissions. This filter is defense
in depth; it cannot prove all arbitrary unlabeled private values have been
identified. Do not emit raw credentials, provider response bodies, arbitrary
payloads or unreviewed personally identifying fields. Use the versioned
workflow event contract and bounded owner evidence in AI-facing exports.
### Receiving close and cost queue pilot

Physical receipt recognition has its own typed **committed** observation after
the owner transaction returns. A closed receipt replay is separately labeled
**replayed** and never claims a second stock movement. Closing and later manual
or automatic cost attempts share the stable receiving order identity but have
separate operation identities. The cost queue event reports only the owner's
observed state, request count and number of requests with recorded attempt evidence; a retry requirement
does not erase the physical receipt. An exception in post-commit work is
unconfirmed follow-up, not a rolled-back receipt. No actor, SKU, amounts,
raw notes, error text or provider results are exposed. This is a pilot of
receipt close/cost queue, not every procurement or inventory costing path.

### Exact receiving receipt evidence

The Technical Audit receipt lane reads `GET /api/operations/diagnostics/receiving/:receiptId` only with Operations View, Technical View, Purchasing View and Inventory View. Procurement owns recorded physical receipt lines and durable cost requests/last recorded attempts; Inventory owns exact receipt-linked stock movements. Operations reads these projections in a bounded read-only repeatable-read snapshot. Each list is capped at 100 records and partial coverage is explicit. Frozen pack factors produce decimal-string base-piece counts; missing legacy factors remain unknown, and missing line linkage is reported without guessing attribution; conflicting receipt/line links make exact stock evidence partial. This is recorded receipt evidence, not current custody, valuation completion or carrier/provider acceptance. No amounts, SKU text, operator identities, notes, raw cost results or mutation endpoints are exposed. The AI export distinguishes observed, not requested, not found, unavailable and denied; failed or unauthorized refreshes never export cached evidence as current.

### Exact variant and warehouse evidence

The read-only `GET /api/operations/diagnostics/inventory/:variantId/:warehouseId`
lane requires Operations View, Technical View and Inventory View. The Inventory
owner returns recorded location balances, nonzero custody lots and the highest
50 movement IDs touching the warehouse; Planning returns the observed runtime
authority/revision, outstanding claim resources and their outstanding lot
allocations. All lists except recent movements have a 100-record bound, with
explicit partial coverage. Operations assembles one repeatable-read snapshot;
the authority labels which allocator is recorded, not which provider accepted
a quantity. Signed quantities remain in variant units, and BIGINT IDs and
claim quantities are decimal strings. No guessed base pieces, ATP, valuation
amounts, private actor, customer, supplier, order or notes are returned. The
materialized balances and transaction samples are not the immutable quantity
journal or proof that balances reconcile. An empty result cannot establish
variant or warehouse identity. The AI export suppresses cached data when a
fresh read is unavailable or denied.
