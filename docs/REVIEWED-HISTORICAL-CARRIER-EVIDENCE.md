# Reviewed historical carrier evidence

Historical picked custody can remain outstanding when the carrier already
accepted the physical package, but the current tracking database lacks a
dispatch command. Ordinary tracking hydration creates a leased dispatch
command. That is not appropriate for an exact historical evidence review
that must not replay warehouse or channel operations.

Use the explicit one-label maintenance entry point:

    npx tsx scripts/review-historical-carrier-evidence.ts --dry-run --label-id=N --operator=warehouse-audit --reason="Historical carrier evidence review"

The dry run reads the active outbound label by its exact internal ID, performs
a GET through the existing ShipStation label tracking client, normalizes the
provider event using the current shipping parser, and checks the current
label match and complete already-picked, terminal physical and commercial
package scope in a database-enforced read-only transaction.

Only after separate review, execute the same exact label, actor and reason
with the returned review hash:

    npx tsx scripts/review-historical-carrier-evidence.ts --execute --label-id=N --operator=warehouse-audit --reason="Historical carrier evidence review" --review-hash=HASH

The service re-reads the provider snapshot. The normalized event hash, exact
label and current matching attempt are bound to the review hash. Apply runs
serializably, locks carrier tracking identity and the package/linked order
evidence, refuses current or partial/unpicked demand, holds, replacements,
refunds, voided labels and unresolved foreign links. An exact physical link
to the proven package can legitimately have no independent shipment request;
unknown links are excluded.

The application persists the immutable event and match, then inserts a
non-leasable review-required command with reason
HISTORICAL_CUSTODY_EVIDENCE_ONLY. It does NOT enqueue a pending command, mark
a dispatch succeeded, mutate a physical shipment or inventory, or call a
provider write endpoint. Existing ordinary commands are not taken over;
identical reviewed capture replays one held command. Normal reconciliation
continues to reuse that same unique label command rather than starting a
duplicate. Existing repair-cohort replay does not admit the historical
evidence-only state.

A held command is evidence, not a shipment reconciliation or authorization
to settle picked custody. A subsequent WMS-owner reviewed projection and
exact historical custody tool must separately prove and reconcile the
legacy header, current physical allocation, previous receipts, original
pick/lot/cost evidence, and no new publication effects. Do not run the
ordinary carrier dispatch scheduler or forcibly requeue the parked command.

## Exact historical whole-source custody admission

The reviewed historical custody tool recognizes the parked command only when
its exact immutable event is still the current matched carrier-possession
event, the stored review policy and event hash match, actor/reason are
present and bound to the command, and no attempt, lease, next-attempt time,
or success exists. This is additional evidence, not scheduler eligibility.
The exact reviewed event and evidence are included in the custody review
hash; a changed review invalidates the hash. Normal dispatch and split-source
partition proof do not gain this admission. The existing shipped-header,
whole-source, terminal commerce, inventory lineage and publication-neutral
checks still apply. A queued historical header remains ineligible until a
separate WMS-owner projection proves the whole package.

## Reviewed WMS historical queued-header projection

Use this separate one-header maintenance entry point only after reviewed
carrier evidence has been captured as a non-leasable command:

    npx tsx scripts/review-historical-shipment-projection.ts --dry-run --shipment-id=N --label-id=N --actor=warehouse-audit --reason="Historical shipment header projection"

The database-enforced read-only review proves a terminal WMS order and exact
OMS order/lines; one exclusive, active outbound label and one shipped physical
package; complete, distinct, unadjusted customer source and physical item
membership; current allocation plus the reviewed carrier event; compatible
header metadata; and no active shipment request, conflicting source, recovery,
replacement, label void or channel push work. It does not admit split/combined
packages. A canonical request link whose ID differs from the package's legacy
compatibility request pointer is eligible only when the request belongs to
the exact warehouse order and header, and is an actual physical package member.

Only after specific review and approval:

    npx tsx scripts/review-historical-shipment-projection.ts --execute --shipment-id=N --label-id=N --actor=warehouse-audit --reason="Historical shipment header projection" --review-hash=HASH

The serializable transaction revalidates the complete evidence hash, uses the
existing WMS header writer, preserves historical carrier cost, external
fulfillment identity and tracking URL, and proves unchanged durable provider
work and complete inventory publication exposure through the Inventory
Planning owner. Any effect or proof mismatch rolls back the header and its
receipt. The dedicated WMS projection receipt is unique by legacy header,
physical package, label and parked carrier command; replay checks the stored
review hash and current projected metadata, and cannot reapply the header.

This is not a shipment notification or inventory dispatch. It never changes
physical stock, reservations, order lines, COGS, package contents, carrier
command state, or provider data. After actual projection proof, preview the
separate explicit historical picked-custody settlement per exact source;
execute only under its own reviewed hash and publication-neutral policy.

## Historical line on a partially refunded order

A commercial order can have a genuine partial refund on another line while
a different fully shipped, fulfilled line remains unrefunded. The explicit
historical **whole-source custody-only** review can admit the unaffected line
only if its exact OMS authority still equals the complete WMS quantity, its own
cancelled and refunded quantities are zero, and the Returns owner proves zero
allocated return quantity, no WMS or OMS return item, no attributable or
ambiguous return journal, and no unallocated return header/item/case on the
order. A local zero is not proof of a provider's line attribution. The OMS
owner additionally requires a supported Shopify order, its complete durable
refund financial-event ledger (cumulative cents equal the OMS refund amount),
unique succeeded refund-specific inbox receipts from the exact store and order,
positive explicit refund-line arrays, exact matching canonical sibling line
adjustments and cumulative line refund quantities. Zero-detail (including
money-only or unclassified), missing, unknown-disposition, mismatched, duplicate
or failed receipts are refused; eBay and other channels without this proof are
intentionally excluded. The entire provider attribution and return proof are
hash-bound and rechecked under the exact locked serializable apply. A later
return or changed provider evidence fails the review.

This does not admit fully refunded orders, refunded or cancelled lines,
partial/current fulfillment, split allocations, cancelled or queued header
states, or ordinary dispatch. The same exact physical allocation, original
picked lot and cost, no prior receipt, and canonical no-publication-effect
fences are still required. No refund, physical stock or cost action is
performed by this exception.
