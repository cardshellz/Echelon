# Stage 0 · Reconnection and marketplace listing removal

**Local verification only. Connected testing is on hold.** The reviewed code is Echelon commit `332899e93` on `codex/dropship-recovery-withdrawal`, based on `3b06d098c`. The new database tables are pending allocation. This checkout must not be deployed as it stands.

## What changed

| Decision | Behavior and evidence |
| --- | --- |
| Reconnecting a seller | A disconnected store or a change in eligibility at commit places the order in review. Replaying the same payload leaves the decision intact. See `server/modules/dropship/application/dropship-order-intake-service.ts` in `cancellationStatusForOrderIntakeEligibility` and `revalidateOrderIntakeEligibility`, plus `infrastructure/dropship-order-intake.repository.ts` in `readStoreContext`. |
| Cancelling an order | The original decision, owner, current attempt, order and payment evidence must agree. The worker rechecks before calling a provider and again after credential loading. Mixed or unproven orders never qualify. See `domain/order-cancellation-authorization.ts` in `cancellationAuthorization`, `application/dropship-order-cancellation-service.ts` in `processPendingCancellations` and `infrastructure/dropship-order-cancellation.repository.ts` in `isDispatchAuthorized`. |
| Planned disconnect | The vendor or staff member confirms removal. `infrastructure/dropship-withdrawal-queue.ts` in `queueWithdrawal` captures listing identities while the store is locked. New conflicting pushes are blocked. `dropship-withdrawal-targets.ts` in `readTargets` rechecks the publication, account, product, variant and marketplace references. Missing or inconsistent evidence stops the affected action. |
| eBay | `infrastructure/dropship-ebay-withdrawal.provider.ts` in `withdrawLocked` checks the seller, remote offer and shared inventory. It withdraws the specific offer and reads it back. The prior eBay selection worker remains in place. A local ended label alone is insufficient. |
| Shopify | `infrastructure/dropship-shopify-withdrawal.provider.ts` in `inspect` and `withdraw` checks numeric shop ID, domain, one variant, SKU, listing and push markers. A managed product moves to Draft. No product is deleted. `application/dropship-selection-change-service.ts` rechecks the preview against the actual selection. Re-selecting before a send supersedes unsent removal. |
| Interrupted operations | In `infrastructure/dropship-withdrawal.repository.ts`, `claim`, `authorizeSend` and `settle` use a versioned lease. A durable send marker makes a restarted attempt read-only. A timeout after reservation can leave an active listing requiring manual intervention. Recheck never erases the marker. |
| Final orders | A disconnect with managed listings waits for marketplace checks. eBay requires a clean later order poll. Shopify inspects recent orders and holds incomplete scans. `infrastructure/dropship-withdrawal-orders.ts` in `hasOutstandingStoreWork` checks unresolved orders, tracking, cancellation work and accounting evidence. A selection-only recheck cannot disconnect a store. |
| Alerts | `application/dropship-withdrawal-service.ts` in `tick` requests one email and in-app summary on review, with a separate completion notice for a verified disconnect. Provider access loss warning text covers listings that may still be live. A simulated notification is evidence only of the request to the notification service. |

Paths in the table after the first reference are relative to `server/modules/dropship`.

## Isolated verification on December 19

- The reconnect probe first reproduced a request to a fake cancellation provider on the prior code. The corrected case and mixed order control sent zero requests. The detailed cases are in `__tests__/integration/dropship-ebay-order-intake-recovery.integration.test.ts` lines 448–725.
- The expanded guarded run passed 1,531 tests in 65 files. All 65 forks had the guard installed. It blocked the 25 planned attempts, with zero unexpected denials and no missing probes. The 30 additional release checks passed. The network and worklist checks passed all eight cases. The client and server test TypeScript checks passed.
- The PostgreSQL 17 rehearsal uses the actual proposed SQL over reduced fixtures and simulated marketplace responses. The eBay sync and fulfillment suites each use a fresh database so test processes retain their restricted permissions. The database checks cover worker restart, stale outcomes, lost responses, simultaneous requests, missing or changed owners, revocation, re-selection, a relist, payment evidence, partial shipment and final poll conflict.
- Client coverage includes the vendor and staff settings components, action builders and stale authorization. Actual browser interactions and message delivery to a phone or mailbox remain unverified.

## Before a connected test

1. Allocate the SQL in `scripts/dropship-stage0/pending/dropship_store_withdrawal.sql` to the new draft PR using `docs/migration-allocation.md`. Move the tested SQL bytes into the generated file, update all three test paths and verify the allocation, schema and migration on an isolated database. The normal migration inventory check currently covers existing migrations only.
2. Rehearse deployment and rollback. Apply the schema before enabling dependent code. Drain older web and worker versions. Verify the listing worker is enabled, its version gates are open and order intake is healthy. Watch pending age and staff review reasons. A stopped worker cannot send its own alerts.
3. On an isolated eBay sandbox seller and a separate external Shopify development store, verify the actual grants, listing markers, readbacks, a late sale and merchant edits. Shopify requests `read_publications`. Neither an expired grant nor an uninstall authorizes further writes. Check remaining listings directly if access is lost. A merchant can edit or republish a product after the final observation.
4. Prove Archon-OS delivery on the owner's iPhone with customer delivery off. Test escalation, acknowledgment and recovery. A shared outage can silence both applications.
5. Keep the six Stage 0 sign-offs open until the release worklist evidence is accepted. Use the restricted seller review to resolve outstanding order ownership and return receipt questions. Do not replay, charge, ship or cancel those records from their stored flags.

This work does not establish a deadline extension policy across an outage, authorize cancellation of mixed orders or reconcile the seller's retail receipts. A marketplace request already in flight cannot be recalled by changing local state.
