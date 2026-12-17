# Review a supplier invoice revision

A carrier may revise the same bill after its first payment. Keep the supplier invoice number, every original application and the evidence seen at approval.

## Before approval

1. Match the supplier statement, shipment reference, dates, currency and captured payment references. Confirm the billing vendor separately from the company performing the work. An amount match alone does not establish a link.
2. Keep the existing duty on the shipment. Link that charge once. Identify any separate reduction in price and the final fee. Review each original line and the updated total.
3. Compare recorded payments with payment confirmations. Preserve a valid wire, identify any incorrect record and verify a replacement against its source. Check all existing applications before recording a missing capture. This workflow is for bookkeeping. It must never charge a card or send a wire.
4. Review the invoice total, payments, balance, changes to shipment allocation and any inventory review required. Record a reason and a durable evidence reference without account numbers, credentials or private URLs.

## Failure and recovery

Reject ambiguous, stale and unsupported evidence. A retry with the same command key and body must return the committed result or the saved rejection. When the response is lost, recover that exact command before starting another. A change to a committed revision needs another review. Preserve the audit chain.

Rehearse using isolated fixtures and compare source totals before and after. Deployment must leave all historical bills, stock and payments untouched. Production correction is a separate approved operation.
