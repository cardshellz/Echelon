# Current WMS pack plan publication

## Invariant
A prepared carton plan may be published or reused only while its exact order
warehouse/channel, remaining shippable SKU quantities and hold/edit admission
still agree with the current WMS owner. Two equal concurrent requests must not
create different active plans or duplicate calibration rows. A measured outer
dimension change must create a different plan; outer dimensions determine
shipping weight independently of inner physical fit.

## Actual PostgreSQL proof
The isolated owner fixture invokes the real ensurePackPlan entry point, real
Drizzle reads/transaction and shipping plan, parcel and item writes. Only
catalog/box inputs and provider-free DB connection are synthetic. Five prior
failures were reproduced before the fix:
- An old one-unit preparation superseded the current three-unit active plan.
- A prepared plan published after an order hold or edit ownership was acquired.
- Two simultaneous identical requests returned different plan IDs.
- The legacy packaging hash failed to include measured outer dimensions;
  the returned 220 mm parcel reused the persisted 210 mm plan.

Now the publish transaction has a bounded WMS parent order lock, rereads actual
remaining physical lines under share locks, rejects held, edit-owned, terminal
or differently routed/revised orders, and performs active-plan reuse and
publication in the same transaction. A competing edit that commits while
the writer is waiting invalidates the old candidate. Historical multiple active
plans fail closed rather than automatically declaring one correct. Box hashing
includes measured outer dimension inputs; no recalibration of historical rows.
No stock, order lifecycle or parcel close writes; no provider calls.

## Bounded model
Two concurrently prepared plans, one WMS quantity change, hold/release,
current admission and equivalent reuse. It checks the commit boundary,
not subsequent planned vs actual physical packing.

| Configuration | Observed |
|---|---|
| CurrentPackPlan.cfg | Pass; 263 generated, 118 distinct, queue empty |
| plan-ignore-duplicate.cfg | OneEquivalentCreation violates (exit 12) |
| plan-ignore-hold.cfg | NoStaleCommit violates (exit 12) |
| plan-ignore-stale.cfg | NoStaleCommit violates (exit 12) |

Still separate: packing remains a non-live UI in the access rollout; its
legacy HTTP endpoints require a completed scoped role/warehouse policy.
Current order admission for actual parcel confirmation, immutable package
configuration version, full shipment-specific cartonization (rather than order
wide), station workflow/actual dimensions and deployed acceptance are not
established here.
