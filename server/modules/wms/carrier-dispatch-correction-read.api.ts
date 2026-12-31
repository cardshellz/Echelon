/** WMS-owned observation only: exact active outbound label maps to one shipped
 * physical package containing a currently unresolved corrective-pick line.
 * The static `label` alias is supplied by the shipping claim / operations
 * read queries. No correction is changed and no mapping is inferred from a
 * tracking number alone. An absent/ambiguous package is not a positive wait.
 * This is a scheduling hint, not an inventory or dispatch authority grant. */
export const exactCarrierPickCorrectionWaitPredicate = `(
  label.provider='shipstation' AND label.label_direction='outbound'
  AND label.label_status='active' AND label.voided_at IS NULL
  AND EXISTS (
    SELECT 1 FROM wms.physical_shipments AS wait_package
    JOIN wms.physical_shipment_items AS wait_item ON wait_item.physical_shipment_id=wait_package.id
    JOIN wms.pick_corrections AS correction ON correction.order_item_id=wait_item.wms_order_item_id
      AND correction.state<>'resolved'
    WHERE wait_package.provider=label.provider
      AND wait_package.provider_physical_shipment_id=label.provider_label_id
      AND wait_package.tracking_number=label.tracking_number AND wait_package.status='shipped'
      AND NOT EXISTS(SELECT 1 FROM wms.physical_shipments AS other_package
        WHERE other_package.provider=label.provider
          AND other_package.provider_physical_shipment_id=label.provider_label_id
          AND other_package.tracking_number=label.tracking_number AND other_package.id<>wait_package.id)
      AND wait_item.quantity_shipped>0 AND wait_item.shipment_item_purpose='customer_fulfillment'
      AND wait_item.replacement_for_order_item_id IS NULL
      AND wait_item.correction_for_physical_shipment_item_id IS NULL
      AND wait_item.label_replacement_source_item_id IS NULL
      AND NOT EXISTS(SELECT 1 FROM wms.physical_shipment_item_quantity_adjustments AS adjustment
        WHERE adjustment.physical_shipment_item_id=wait_item.id)
  )
)`;
