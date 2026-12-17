# Procurement completion pilot

## What changes

The order overview derives physical, financial and costing outcomes in one repeatable-read snapshot. A missing balance, unresolved assignment, unapproved cost or unsupported document can block completion. A normal dock receipt can precede putaway. A short close ends the physical obligation only. Purchasing owns the operational status, the status event and the append-only decision history. AP and Costing own their original evidence. The workspace and the comparison report never repair records.

The historical `purchase_orders.status` is retained for compatibility. Read the live completion section for the overall outcome. A late correction can reopen that outcome while the physical header and prior evidence stay intact. An explicit, approved cost decision must cover all current sources unless the owner proves that nothing was received and no charges exist.

## Reviewing a bill for direct charges

An invoice number typed on a PO charge is only a reference. An authorized human with purchasing view, edit and approve grants can select unlinked charges on one order and review an existing standalone USD bill. Confirm the supplier, reference, full amount and settlement evidence before approval. Search and preview leave the evidence unchanged. An ambiguous claim, a competing PO or shipment, a stale preview or an invalid allocation blocks approval.

Approval links the selected charges through Costing in the AP command transaction. It does not create a bill, post cash or change posted stock values. Recheck final valuation after linking. A dispute places the affected costs on hold. Generic edits and voids cannot detach a linked liability. If an approved link is wrong, pause and escalate for an authorized correction. Do not change the database by hand or post a second bill.

## Before changing a writer

1. Verify the release commit and migration hashes. Check the completion table, chain index, same-order foreign key, immutable triggers and the Administrator grants. Leave `PROCUREMENT_COMPLETION_PILOT` unset. The existing global auto-close setting alone cannot opt in an order.
2. Capture the independent control totals with `psql -X -v ON_ERROR_STOP=1 -f scripts/procurement/phase-five-audit.sql` against the designated read-only database. Use a verified connection from the secret store. No credentials belong in command arguments or reports. Keep each run with its time and revision.
3. Supply `ECHELON_READONLY_DATABASE_URL` through the secret store. Run `node --import tsx scripts/procurement/phase-five-report.ts <order-id>` with one to 25 explicit IDs. A nonzero exit means the report is incomplete. Exit 2 isolates malformed or missing records. Exit 1 discards the run. Each invocation has one snapshot. Compare the owner totals, issues, links and fingerprints for the intended order with contemporaneous original records. The aggregate audit is a separate snapshot. Repeat both after draining in-flight receipts, returns, transfers, amendments, payments and supplier dispatches. Investigate any drift before proceeding.
4. A missing conversion, ambiguous link, unproved payment, stock difference, unallocated charge, cost review, stale dispatch or unexplained variance blocks admission. Review source records by stable identity. Never infer a conversion from today's catalog, create historical approvals, dual-post, or adjust a posted payment from this report. This release makes no historical financial or inventory backfill. Resolve proven corrections through the authorized owner commands, then rerun the report.

## One approved operator and order

After separate rollout approval, select one active human with unscoped Purchasing view and approve grants and one reviewed received, partially received or physically closed PO. Confirm `autoCloseOnReconcile` in global purchasing settings. Configure `PROCUREMENT_COMPLETION_PILOT` as JSON with `operatorId` set to that user's ID and `purchaseOrderIds` set to an array of exactly one integer. An absent, invalid or disabled configuration cannot start a scan. On Heroku only web.1 starts this worker.

After 30 seconds, and then at one-minute intervals, the worker checks current authority and evidence. Observe `procurement.completion_pilot`, the returned source version and the journal chain. An unchanged decision reuses the checkpoint. A serializable conflict requires a fresh read. Check one status event on ordinary closure, retained before and after evidence on amendments, no duplicate vendor history and unchanged stock, invoice, cost and payment ledgers. Verify commands, provider receipts, unresolved intents and retry age separately.

## Stop and recover

A review outcome or error stops the worker in this process. Clear the pilot configuration to keep it stopped across restarts. Drain the current transaction. Pause affected owner commands operationally for any stock or money discrepancy. The pilot switch controls scheduled closure only. Keep reads, saved counts, command results, dispatch identities and financial evidence available. Reconcile again from the latest committed version before any restart. An interrupted transaction rolls back. A committed transaction with a lost reply can be inspected and retried without reposting. Restore only a version that respects all retained evidence and guards. Otherwise fix forward. Never delete journal entries or undo a posted effect without a reviewed compensating command. Rehearse recovery and obtain separate approval before expanding scope.
