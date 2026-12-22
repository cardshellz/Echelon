# Reconciling an edited order with ShipStation

Keep the order out of picking and shipping until the edited contents and existing payment are verified. Use the original edit operation and the existing provider jobs. A successful warehouse sync alone does not prove that their contents match.

## Before reconciliation

1. In Order Edits, identify the submitted operation, Shopify order, warehouse orders, active packages and linked ShipStation IDs. Check the order's current unfulfilled quantities, including lines reduced to zero.
2. Check every linked job in ShipStation. If a job was restored externally, stop labeling and restore the hold after verifying its identity. Preserve separate order and line holds. Stop on new picks, labels, unknown splits or shipment activity.
3. Compare the refund marker, amount, original payment and transaction status with Shopify. Pending and settled refunds must never be resubmitted. If the evidence conflicts, keep the order held for financial review.

## Completion checks

Use the original operation's reconciliation command. Do not clear the warehouse edit ID or override a review to force an ordinary push. Verify each package by provider order ID and each item by line key, SKU and quantity. Across all packages and held partitions, the active quantities must match paid demand exactly once.

Confirm the original operation completed, the reservation matches the edited order, no duplicate stock or money movements appeared, and any independent holds remain. On a timeout, read back the same job before retrying. Escalate conflicting evidence with the operation, shipment and retry IDs.
