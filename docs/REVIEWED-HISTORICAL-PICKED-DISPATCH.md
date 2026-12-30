# Reviewed historical picked-custody settlement

## Operational contract

Picked stock has already been deducted from physical on-hand and its original
pick recorded the cost. Dispatch only transfers exact picked custody to consumed
custody. It must never restore available stock, deduct on-hand again, release an
unpicked reservation, create another COGS row, change the shipment's commercial
or warehouse status, or call a provider.

A package-allocation commercial activation can materialize an item in a physical
shipment row at label observation. That fact and a shipped OMS projection do **not**
prove carrier possession.

The normal carrier dispatch source owner now resolves exact direct, allocation,
and replacement physical provenance. One complete, current primary allocation
can dispatch through the existing canonical source command if its originating
immutable allocation is retained exactly in the current proposed plan, its
label is active and outbound, and a matched confirmed carrier event has an
active processing lease or a completed command. Normal dispatch does not depend
on a future success outcome and still supports the pre-materialization direct
source path. A label-only, ambiguous, split, adjusted, voided, replacement,
or unsupported additional allocation is not allowed to fall back to an
unbound source. A narrow retained-root split can also use exact current physical
partition mapping and prior sibling receipts (below); any unposted sibling is
a bounded durable retry rather than invented custody. The normal durable carrier outcome retains the precise source
error in its evidence.

## Discovery and reviewed single-source repair

The release build packages the dedicated one-off executable
`dist/repair-historical-picked-dispatch.cjs`. It does not start the web app,
register a worker or need TypeScript runner dependencies in the deployed slug.
On an authorized Heroku release use the inherited runtime environment (do not
retrieve, copy or print the database URL):

```sh
heroku run --no-tty --app <echelon-app> -- node dist/repair-historical-picked-dispatch.cjs --help
heroku run --no-tty --app <echelon-app> -- node dist/repair-historical-picked-dispatch.cjs --dry-run --limit=50
heroku run --no-tty --app <echelon-app> -- node dist/repair-historical-picked-dispatch.cjs --dry-run --source-item-id=123 --actor=operator --reason="Reviewed historical custody"
```

Help and malformed flags are handled before loading the database. The following
source-checkout commands are for development or disposable fixtures.

Default discovery is a bounded read-only snapshot:

```sh
npx tsx scripts/repair-historical-picked-dispatch.ts --dry-run --limit=50
```

The cohort totals count physical items or candidate rows, not homogeneous
picked units. Different cohorts can contain the same order line; the distinct
total picked units is returned separately. Discovery is not admission.
For each exact source shipment item to review:

```sh
npx tsx scripts/repair-historical-picked-dispatch.ts --dry-run \
  --source-item-id=123 --actor=operator --reason="Reviewed historical custody"
```

Exact preview runs in a SERIALIZABLE READ ONLY transaction with bounded
statement and lock timeouts. It invokes the same source and custody planner,
inventory balance, prior-posting and cost preflight, but neither binds a
missing bin nor posts quantity or inventory journals. It returns an exact
plan and review hash only when the conservative whole-source criteria pass.
Historical settlement requires completed positive carrier evidence or an exact
unleased `review_required / CARRIER_DISPATCH_APPLICATION_FAILED` command with
a current positively confirmed carrier match. The latter is a failed downstream
application, not failed proof of possession. Pending, processing, retry-scheduled,
provider lookup failed or other review states remain blocked. Historical settlement
also requires terminal WMS and exact current OMS fulfillment with
no refund, no open corrective pick, and one remaining picked source. All other
physical sources on the line must reconcile to exact previous canonical
receipts. Any prior unexplained legacy debit, including a voided debit, or
operational posting blocks repair. Any old canonical receipt, including a
different command key, replays rather than debiting again.

A shipment header with a review flag is still blocked on the ordinary carrier
path. Historical custody-only reconciliation may admit a flagged, terminal
source only for an exact recognized reason: ShipStation duplicate order key
repaired, exhausted ShipStation push retries, or the historical
cutover-admission-fence row lock error. The current ShipStation order/engine
mapping, source tracking ID, header external physical identity and tracking,
and the exact physical item/quantity must agree. The existing carrier,
commercial, full line, current allocation, correction and inventory proofs
remain required. The flagged mapping and reason are included in the reviewed
hash, including each flagged partition member. Unknown reasons, stale mapping,
holds, refunds, active work, and absent carrier evidence remain excluded.
Settlement does not clear the flag, change shipment or carrier-command state,
or replay any provider operation; the affected workflow retains its own
review responsibility.
Only after separately approving the exact review, use the same source, actor and
reason and returned hash:

```sh
npx tsx scripts/repair-historical-picked-dispatch.ts --execute \
  --source-item-id=123 --actor=operator --reason="Reviewed historical custody" \
  --review-hash=<approved-hash>
```

There is no bulk execute. The source and original picked owner are locked,
all eligibility checks and the hash are recomputed in the actual serializable
owner transaction, and the existing inventory quantity and receipt writers
are reused. A changed hash rolls back any inferred source bin as well. An
exact prior owner receipt replays safely if the scheduler won first. The
existing publication planner runs inside the same transaction and takes the
ordinary target/variant locks. It does not call a provider synchronously.
A changed or stale desired state can cause ordinary dispatch to enqueue new
publication or selection work despite zero on-hand/reserved delta. Historical
apply specifically refuses that effect: if the planner would enqueue/supersede
a desired row, or encounters blocked selection work, it raises
HISTORICAL_DISPATCH_PUBLICATION_WORK_REQUIRED and rolls back custody, receipt
and publication together. Resolve publication through its own owner first or separately review the
explicit publication-neutral custody policy below. A busy target similarly refuses the
whole transaction. The original carrier review status remains separate:
never replay or mark it succeeded merely to settle picked custody.

## Explicit publication-neutral historical custody mode

When a pre-existing channel mapping or stale desired revision prevents the
default strict historical hook from completing, an operator may separately
review the exact historical source using `--custody-only` on both dry-run and
execute. The policy is bound into the review hash. This does not waive any
source, commercial, carrier, picked lineage, lot, cost or receipt checks.

In the actual owner transaction the canonical publication planner evaluates
the full product before and after settlement, including every target's
underlying ATP, policy, mapping, warehouse and blocked-row evidence, the
resulting publishable intents and blocked scopes. Both calls are dry runs with
an enqueue callback that throws. The repository also verifies the scoped
outbox and publication-selection work fingerprints are unchanged. Any
difference rolls back the entire transaction. No desired revision, new
selection work, provider call or provider mapping change is permitted.
The audit event identifies the exact source and hashes the equal projection
and durable work; it is pending until transaction commit, so verify the
settlement receipt and ledger independently.

This explicit mode is only for settling already-deducted picked custody.
It never authorizes an unpicked reservation release, inventory adjustment,
replayed pick, or repair to a channel listing. The pre-existing publication
defect remains visible to its owner. Normal shipping and the default
historical strict coalescing policy remain unchanged.
## Exact retained-root split partition

A proven legacy split mutation already created distinct current source IDs.
When the root is the last unposted portion, the original immutable allocation
quantity can be reconciled to the root plus all children (up to 64). The WMS
owner matches each portion by exact persisted source tracking_id, header
ShipStation external physical identity, tracking, order/item/variant and
quantity to its distinct physical package and retained current plan entry.
Current carrier confirmation and active outbound label are independent of
commercial posting; each sibling also requires exact legacy provider-label
linkage. The root may lack that redundant link after failed application,
provided its own exact source/header/physical provider and tracking identities
agree. The historical proof and normal last-root dispatch both require every
other child to have an immutable canonical receipt and nonvoided zero-delta
journal through its own source identity. A child's old NULL physical pointer
is retained, never rewritten; the root's new receipt binds only its exact
physical item, which need not be the earliest package. Normal root arrival
before a child receipt commits receives a bounded retry with the original
carrier command. Historical application still requires an explicit reviewed
hash and the root to exhaust remaining picked custody.

## Deliberately blocked cohorts

A source item truly spanning multiple physical packages without the explicit
legacy split partition, or a partial/additional allocation, cannot use the
existing receipt contract: it permits only a complete source quantity and one
optional physical identity, with a unique source shipment item. A partial
receipt under that key would prevent later packages; a full-source receipt
bound to one split package would misrepresent physical provenance. The legacy ship journal also enforces unique shipment
item and shipment/order-item keys. A proper extension must persist immutable
per-physical/allocation coverage (stable source/physical identities and unique
idempotency), enforce cumulative source quantity conservation under the
existing source/claim/inventory owner locks, and separate legacy full-source
replay from split receipt admission. Each consumption must cite exact surviving
pick/lot/cost evidence and reject voids, correction/relabel and additional
consumption ambiguity; no second physical debit or COGS. This change does not
invent such a receipt or reinterpret old headers.

Carrier-confirmation-missing, legacy debit/void, cancelled/queued source
header, partial OMS demand, unresolved correction, and unsupported split rows
remain blocked. A preview may find zero safely actionable records. Keep those
cohorts visible for evidence reconciliation rather than clearing counters.
