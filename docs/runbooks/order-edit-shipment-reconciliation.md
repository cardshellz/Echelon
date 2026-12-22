# Reconciling an edited order with ShipStation

Keep the order out of picking and shipping until the edited contents and existing payment are verified. Use the original edit operation and the existing provider jobs. A successful warehouse sync alone does not prove that their contents match.

## Before reconciliation

1. In Order Edits, identify the submitted operation, Shopify order, warehouse orders, active packages and linked ShipStation IDs. Check the order's current unfulfilled quantities, including lines reduced to zero.
2. Check every linked job in ShipStation. If a job was restored externally, stop labeling and restore the hold after verifying its identity. Preserve separate order and line holds. Stop on new picks, labels, unknown splits or shipment activity.
3. Compare the refund marker, amount, original payment and transaction status with Shopify. Pending and settled refunds must never be resubmitted. If the evidence conflicts, keep the order held for financial review.

## Resume a blocked submission

Open the original operation in **Order Edits** and use **Check status**. Staff need both order editing and hold permissions to clear a review. Echelon can clear a failed push only when the original hold receipt, shipment key, exhausted retry, operation version, and live held job all agree. A scheduled check cannot clear this review. The failed retry stays in the history.

After payment verification the edit owns the whole shipment update. New items remain pending until ShipStation returns the expected keys, SKUs and quantities. A removed unit can leave an active pre-label package only when no picks, labels, shipment requests, physical allocations or inventory transactions depend on it. The original order line and a before-and-after audit remain available. Independent holds stay in effect.

Stop for review if a change could go to more than one package, would leave an empty provider job, or has an unexpected provider line. A split retains its existing amounts. The single job for an entire paid order receives its updated payment, tax and shipping amounts. No money moves as part of this update.

A Shopify removal can arrive before the replacement items. The event `refund_shipment_deferred_to_edit` means the warehouse recorded that reduction and left provider changes to the submitted edit. A temporarily empty package must stay held until the final item list is known. Check the edit status before attempting a manual cancellation. A cancelled Shopify order or a separate order cancellation continues through cancellation handling.

## Completion checks

Use the original operation's reconciliation command. Do not clear the warehouse edit ID or override a review to force an ordinary push. Verify each package by provider order ID and each item by line key, SKU and quantity. Across all packages and held partitions, the active quantities must match paid demand exactly once.

Confirm the original operation completed, the reservation matches the edited order, no duplicate stock or money movements appeared, and any independent holds remain. On a timeout, read back the same job before retrying. Escalate conflicting evidence with the operation, shipment and retry IDs.
