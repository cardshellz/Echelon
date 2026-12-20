import type { PoolClient } from "pg";
import { verifyImportBacklog } from "./dropship-order-intake-health.repository";

/** A completed local intake is not necessarily a completed shipment. Require both
 * the OMS fulfillment and its marketplace acknowledgment. One tracking number
 * on a partial shipment is insufficient, even if that push succeeded. */
export async function hasOutstandingStoreWork(
  client: PoolClient,
  store: { id: number; vendor_id: number },
  since: Date,
): Promise<boolean> {
  if (!(await verifyImportBacklog(client, store, since))) return true;
  const result = await client.query(
    `
    SELECT 1 FROM dropship.dropship_order_intake i
    WHERE i.vendor_id=$1 AND i.store_connection_id=$2 AND (
      i.cancellation_status IN ('store_recovery_review','payment_hold_expired','order_intake_rejected',
        'marketplace_cancellation_processing','marketplace_cancellation_retrying','marketplace_cancellation_failed')
      OR (i.status='accepted' AND (
        NOT EXISTS (SELECT 1 FROM oms.oms_orders o
          WHERE o.id=i.oms_order_id AND o.channel_id=i.channel_id AND o.fulfillment_status='fulfilled')
        OR NOT EXISTS (SELECT 1 FROM dropship.dropship_marketplace_tracking_pushes t
          WHERE t.vendor_id=i.vendor_id AND t.store_connection_id=i.store_connection_id
            AND t.intake_id=i.id AND t.oms_order_id=i.oms_order_id AND t.status='succeeded')
      ))
    )
    UNION ALL
    SELECT 1 FROM dropship.dropship_marketplace_tracking_pushes
      WHERE vendor_id=$1 AND store_connection_id=$2 AND status <> 'succeeded'
    LIMIT 1`,
    [store.vendor_id, store.id],
  );
  return !!result.rowCount;
}
