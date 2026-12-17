# Review a supplier invoice revision

A carrier may revise the same bill after its first payment. Keep the supplier invoice number, every original application and the evidence seen at approval.

## Who can approve

An active human approver needs unscoped purchasing view, edit and approve access. Changing a bill's shipment charges also requires the current system Administrator role used by the freight approval workflow. Payment-only corrections preserve the AP permission boundary. A saved command cannot restore a revoked grant.

## Before approval

1. Match the supplier statement, shipment reference, dates, currency and captured payment references. Confirm the billing vendor separately from the company performing the work. An amount match alone does not establish a link.
2. Keep the existing duty on the shipment. Link that charge once. Identify any separate reduction in price and the final fee. Review each original line and the updated total.
3. Compare recorded payments with payment confirmations. Preserve a valid wire, identify any incorrect record and verify a replacement against its source. Check all existing applications before recording a missing capture. This workflow is for bookkeeping. It must never charge a card or send a wire.
4. Review the invoice total, payments, balance, changes to shipment allocation and any inventory review required. Record a reason and a durable evidence reference without account numbers, credentials or private URLs.

## What approval changes

| Owner | Action | Evidence |
| --- | --- | --- |
| AP invoices | Maintain the original invoice and line identities. Connect every older charge explicitly. | Append the reviewed before and after states, reason, reference, approver, affected payment IDs and prior revision. |
| AP payments | Retire a mistaken whole payment and record its verified successor. A missing capture can be recorded separately. | Preserve the original payment and all applications. Keep unrelated payments intact. |
| Inbound costs | Record the billing vendor and separate performer. Allocate the signed amounts and verify every persisted split. | Preserve valid historical splits when no PO basis exists. Hold previously posted stock for separate cost review. |

Open **Bills & Payments**, choose the invoice, then use **Revise invoice** for shipment changes or **Correct payments** for cash records alone. Review the displayed balance, excess, shipment allocation and stock warnings before confirming. A supplier credit, disputed amount, shared payment or advance may require its own workflow.

The review uses `GET /api/vendor-invoices/:id/revisions`, then `POST /api/vendor-invoices/:id/revisions/preview`. Preview runs the same database checks as approval inside a rolled-back savepoint. PostgreSQL can consume sequence numbers during a preview. Only `POST /api/vendor-invoices/:id/revisions/approve` with the reviewed version, explicit confirmation and an idempotency key can retain a revision.

## Failure and recovery

Reject ambiguous, stale and unsupported evidence. A retry with the same command key and body must return the committed result or the saved rejection. When the response is lost, recover that exact command before starting another. A change to a committed revision needs another review. Preserve the audit chain.

Rehearse using isolated fixtures and compare source totals before and after. Deployment must leave all historical bills, stock and payments untouched. Production correction is a separate approved operation.
