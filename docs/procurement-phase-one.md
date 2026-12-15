# Procurement order overview and PO approvals

The entry point is **Purchase Orders → Overview**. A PO number still opens the Purchasing detail page. The overview at `/procurement/orders/:id` shows outstanding pieces, shipment assignments, receipt and putaway evidence, costs, bills and payments. The primary action opens an existing owner screen. Refreshing the overview requests a new read. It cannot approve, receive, send or post a cost.

## Ownership

[readWorkspaceSnapshot](../server/modules/procurement/application/workspace/snapshot.ts) composes one read. [createWorkspaceReader](../server/modules/procurement/application/workspace/index.ts) supplies a read-only, repeatable-read transaction. The composer owns no business table or ledger. Each adapter is allowed to read only its owner’s evidence. The [boundary tests](../server/modules/procurement/__tests__/unit/workspace-boundaries.test.ts) constrain imports, SQL and writes. Existing owner applications remain responsible for commands outside the three [v1 operations](openapi/procurement.v1.json).

| Owner | What the overview uses | Meaning |
| --- | --- | --- |
| [Purchasing](../server/modules/procurement/infrastructure/workspace/purchasing.ts) | Reviewed terms, obligations, exceptions | Open pieces account for cancellation and credited receipts. |
| [Inbound shipping](../server/modules/procurement/infrastructure/workspace/shipping.ts) | Shipment line assignments | A shipment assignment does not add stock. |
| [Receiving](../server/modules/procurement/infrastructure/workspace/receiving.ts) | Posted lines, reversals and custody | Quarantine observations alone do not credit a PO. |
| [Inventory](../server/modules/inventory/receipt-dock-stock.api.ts) | Dock movement allocations | Pending putaway does not establish availability or authorize a transfer. |
| [Costing](../server/modules/procurement/infrastructure/workspace/costing.ts) | Receipt cost requests | Attempts cannot certify current cost of goods sold. |
| [AP](../server/modules/procurement/infrastructure/workspace/ap.ts) | Bill attribution, credits, payments and advances | Amounts are USD cents. An unverified balance stays unknown. |

Return navigation keeps a bounded trail of 12 documents and up to 200 characters of list search. Owner forms handle their own unsaved edits. Only submitted approval intent can be recovered after a hard refresh.

## Approval protocol

1. An authenticated human or delegated account reads `GET /api/v1/procurement/orders/{id}`. The server provides a quoted ETag, permitted actions and a review if approval is allowed. The browser checks the displayed vendor, lines, amount and version against the returned terms in [reviewedApproval](../client/src/features/procurement/approval-review.ts).
2. For a new approval, [the browser](../client/src/lib/purchase-approval-command.ts) saves the reviewed body, version and key before issuing `POST /api/v1/procurement/orders/{id}/approve`. Agents use the same endpoint, exact If-Match and Idempotency-Key. A new operator, target or payload cannot reuse the principal's key.
3. [Platform](../server/platform/commands/command-results.repository.ts) reserves a lease and inserts its immutable operator and intent digests in one transaction. The foreign key keeps bound results through normal expiration. [Purchasing](../server/modules/procurement/purchasing/purchasing-lifecycle-actions.ts) checks locked terms, grants and tier. The approved header, transition history, approval decision event and success receipt commit together. A rejected or interrupted request may retain command evidence while business writes roll back.
4. A timeout is unresolved. Read `GET /api/v1/procurement/commands/{key}` with the original identity. Pending work returns 202. Retry only the saved intent after an explicit decision. Resolve lost access before attempting recovery. The original human adapter recovers pre-v1 saved requests, which lack an ETag. New explicit approvals from the browser use v1. Both routes share the Purchasing writer and key reservation.
5. A buyer without a usable approval grant can submit for review. Preparing or submitting an order cannot grant the buyer approval rights. An approval never attests that a supplier received a document.

## Authorization and deployment

The [policy resolver](../server/modules/procurement/application/workspace/authority/policy.ts) assumes one organization per deployment. `ECHELON_PROCUREMENT_POLICY` is JSON read on process initialization. Without a setting, the organization is `echelon`, the approval separation threshold is disabled and there are no delegated accounts. A human with active permissions may self-approve within the applicable Purchasing tier. Invalid configuration blocks the new authority checks.

To require a second approver at every amount while keeping agents disabled, supply the following policy and ensure an independent approver has access before rollout.

```json
{"version":2,"organizationId":"echelon","independentApprovalFromCents":0,"agents":[]}
```

Use a dedicated authenticated account with an `agent:` ID for each agent. A delegation needs a unique ID, a separate human principal, dates, explicit scopes and an integer cents limit for approval. Both accounts need live grants. New delegations must use fresh identifiers. Preserve disabled bindings to retain attribution. Do not change the organization ID to rotate policy. Replace all processes consistently after changing deployment policy. Revoke live Identity grants for immediate removal. The policy creates no accounts, API credentials or grants. The agent session gate permits the three operations and logout. Staff WebSocket access is denied to agents.

Apply the [platform migration](../migrations/900000081000022160001_financial_command_operators.sql) before this code accepts approvals or runs retention. Verify the operator binding table, its two unique indexes, four constraints and immutable trigger. Drain old approval and retention workers before accepting v1 traffic. The new retention job also preserves legacy approval keys recorded before operator binding. If a release fails, preserve both command tables and disable new submissions until the original outcomes are reconciled. An older server cannot enforce the v1 reservation and delegation rules.

## Verification

- [Approval integration](../server/modules/procurement/__tests__/integration/purchase-approval-authority.integration.test.ts) covers independent operators, stale reviews, duplicate intent across adapters and immutable decisions.
- [Entry integration](../server/modules/procurement/__tests__/integration/purchase-order-entry-recovery.integration.test.ts) covers revoked approval grants and preparation through existing routes.
- [Read model](../server/modules/procurement/__tests__/integration/workspace-snapshot.integration.test.ts) verifies consistent evidence under concurrent changes, fixed query counts and no writes.
- [Overview](../test/connected/procurement/order-workspace.spec.ts) and [approval](../test/connected/procurement/order-approval.spec.ts) exercise a browser, real server and disposable PostgreSQL on desktop and mobile.
- [OpenAPI tests](../server/modules/procurement/__tests__/unit/workspace-openapi.test.ts) exercise the Express contract with simulated command and tier results.

These checks use synthetic data. They do not execute supplier emails or change production orders. The dock workflow, corrections and conversion of other owner commands remain separate work.
