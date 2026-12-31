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
