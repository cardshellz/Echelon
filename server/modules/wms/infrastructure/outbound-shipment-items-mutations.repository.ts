import { sql } from "drizzle-orm";
import type { PoolClient } from "pg";
import type { OrderEditShipmentItemPlan } from "../domain/order-edit-shipment-plan";

type SqlExecutor = { execute: (...args: any[]) => any };

export async function backfillPlannedShipmentItemPickLocationInWms(
  executor: SqlExecutor,
  params: { orderItemId: number; productVariantId: number; locationId: number },
): Promise<void> {
  await executor.execute(sql`
    UPDATE wms.outbound_shipment_items osi
    SET from_location_id = ${params.locationId}
    FROM wms.outbound_shipments os
    WHERE osi.shipment_id = os.id
      AND osi.order_item_id = ${params.orderItemId}
      AND osi.product_variant_id = ${params.productVariantId}
      AND osi.from_location_id IS NULL
      AND os.status IN ('planned', 'queued')
  `);
}

export async function consolidateOrderEditHeldShipmentItemsInWms(
  executor: SqlExecutor,
  input: { targetShipmentId: number; heldShipmentId: number },
): Promise<void> {
  await executor.execute(sql`UPDATE wms.outbound_shipment_items SET shipment_id=${input.targetShipmentId}
    WHERE shipment_id=${input.heldShipmentId}`);
}

export async function updateShipmentItemCommercialRequestedQtyInWms(
  executor: SqlExecutor,
  input: { shipmentItemId: number; shipmentId: number; nextQuantity: number },
): Promise<void> {
  await executor.execute(sql`
    UPDATE wms.outbound_shipment_items
    SET commercial_requested_qty = ${input.nextQuantity}
    WHERE id = ${input.shipmentItemId}
      AND shipment_id = ${input.shipmentId}
  `);
}

export async function insertHistoricalSplitCopiedShipmentItemInWms(
  client: Pick<PoolClient, "query">,
  input: {
    sourceItemId: number;
    targetShipmentId: number;
    quantity: number;
    providerShipmentId: number;
  },
): Promise<{ rows: Array<Record<string, unknown>> }> {
  return client.query(
    `INSERT INTO wms.outbound_shipment_items (
       shipment_id, order_item_id, replacement_for_order_item_id,
       shipment_item_purpose, product_variant_id, qty,
       from_location_id, box_id, weight_oz, tracking_id,
       provider_membership_state, created_at
     )
     SELECT $2, order_item_id, replacement_for_order_item_id,
       shipment_item_purpose, product_variant_id, $3,
       from_location_id, box_id, weight_oz, $4, 'authoritative', NOW()
     FROM wms.outbound_shipment_items WHERE id = $1
     RETURNING id`,
    [
      input.sourceItemId,
      input.targetShipmentId,
      input.quantity,
      String(input.providerShipmentId),
    ],
  );
}

export async function updateHistoricalSplitResidentShipmentItemInWms(
  client: Pick<PoolClient, "query">,
  input: { sourceItemId: number; quantity: number; providerShipmentId: number },
): Promise<void> {
  await client.query(
    `UPDATE wms.outbound_shipment_items
     SET qty = $2, tracking_id = $3, provider_membership_state = 'authoritative'
     WHERE id = $1`,
    [input.sourceItemId, input.quantity, String(input.providerShipmentId)],
  );
}

export async function reduceHistoricalSplitSourceShipmentItemQtyInWms(
  client: Pick<PoolClient, "query">,
  input: { sourceItemId: number; subtractQty: number; expectedQty: number },
): Promise<{ rows: Array<Record<string, unknown>> }> {
  return client.query(
    `UPDATE wms.outbound_shipment_items SET qty = qty - $2
     WHERE id = $1 AND qty = $3 AND qty > $2 RETURNING id`,
    [input.sourceItemId, input.subtractQty, input.expectedQty],
  );
}

export async function moveHistoricalSplitSourceShipmentItemInWms(
  client: Pick<PoolClient, "query">,
  input: {
    sourceItemId: number;
    targetShipmentId: number;
    quantity: number;
    providerShipmentId: number;
    expectedShipmentId: number;
    expectedQty: number;
  },
): Promise<{ rows: Array<Record<string, unknown>> }> {
  return client.query(
    `UPDATE wms.outbound_shipment_items
     SET shipment_id = $2, qty = $3, tracking_id = $4,
         provider_membership_state = 'authoritative'
     WHERE id = $1 AND shipment_id = $5 AND qty = $6 RETURNING id`,
    [
      input.sourceItemId,
      input.targetShipmentId,
      input.quantity,
      String(input.providerShipmentId),
      input.expectedShipmentId,
      input.expectedQty,
    ],
  );
}

export async function displaceExactTargetCopyShipmentItemToArchiveInWms(
  client: Pick<PoolClient, "query">,
  input: {
    copiedItemId: number;
    archiveShipmentId: number;
    expectedShipmentId: number;
  },
): Promise<{ rows: Array<Record<string, unknown>> }> {
  return client.query(
    `UPDATE wms.outbound_shipment_items
     SET shipment_id = $2
     WHERE id = $1 AND shipment_id = $3
     RETURNING id`,
    [input.copiedItemId, input.archiveShipmentId, input.expectedShipmentId],
  );
}

export async function archiveDuplicateSourceShipmentItemInWms(
  client: Pick<PoolClient, "query">,
  input: {
    sourceItemId: number;
    archiveShipmentId: number;
    expectedShipmentId: number;
    expectedQty: number;
  },
): Promise<{ rows: Array<Record<string, unknown>> }> {
  return client.query(
    `UPDATE wms.outbound_shipment_items
     SET shipment_id = $2
     WHERE id = $1 AND shipment_id = $3 AND qty = $4
     RETURNING id`,
    [
      input.sourceItemId,
      input.archiveShipmentId,
      input.expectedShipmentId,
      input.expectedQty,
    ],
  );
}

export async function setHistoricalSplitSourceRemainingQtyInWms(
  client: Pick<PoolClient, "query">,
  input: {
    sourceItemId: number;
    remainingQuantity: number;
    expectedShipmentId: number;
    expectedQty: number;
  },
): Promise<{ rows: Array<Record<string, unknown>> }> {
  return client.query(
    `UPDATE wms.outbound_shipment_items
     SET qty = $2
     WHERE id = $1 AND shipment_id = $3 AND qty = $4 AND $2 > 0
     RETURNING id`,
    [
      input.sourceItemId,
      input.remainingQuantity,
      input.expectedShipmentId,
      input.expectedQty,
    ],
  );
}

export async function insertUnmappedRemediationShipmentItemInWms(
  executor: SqlExecutor,
  input: {
    shipmentId: number;
    replacementForOrderItemId: number | null;
    correctionForShipmentItemId: number | null;
    shipmentItemPurpose: string;
    productVariantId: number;
    quantity: number;
    fromLocationId: number | null;
    trackingId: string;
  },
): Promise<void> {
  await executor.execute(sql`
    INSERT INTO wms.outbound_shipment_items (
      shipment_id, order_item_id, replacement_for_order_item_id,
      correction_for_shipment_item_id,
      shipment_item_purpose, product_variant_id, qty,
      from_location_id, tracking_id, created_at
    )
    VALUES (
      ${input.shipmentId}, NULL,
      ${input.replacementForOrderItemId},
      ${input.correctionForShipmentItemId},
      ${input.shipmentItemPurpose}, ${input.productVariantId},
      ${input.quantity}, ${input.fromLocationId}, ${input.trackingId}, NOW()
    )
  `);
}

export async function moveWholeShipmentItemToPhysicalSplitInWms(
  executor: SqlExecutor,
  input: {
    sourceShipmentItemId: number;
    parentShipmentId: number;
    splitShipmentId: number;
    qty: number;
    trackingId: string;
  },
): Promise<any> {
  return executor.execute(sql`
    UPDATE wms.outbound_shipment_items
    SET shipment_id = ${input.splitShipmentId},
        tracking_id = ${input.trackingId},
        split_root_shipment_item_id = COALESCE(
          split_root_shipment_item_id,
          id
        )
    WHERE id = ${input.sourceShipmentItemId}
      AND shipment_id = ${input.parentShipmentId}
      AND qty = ${input.qty}
    RETURNING id
  `);
}

export async function copyPartialShipmentItemToPhysicalSplitInWms(
  executor: SqlExecutor,
  input: {
    sourceShipmentItemId: number;
    parentShipmentId: number;
    splitShipmentId: number;
    rootSourceShipmentItemId: number;
    qty: number;
    childCommercialQty: number | null;
    trackingId: string;
  },
): Promise<any> {
  return executor.execute(sql`
    INSERT INTO wms.outbound_shipment_items
      (shipment_id, order_item_id, replacement_for_order_item_id,
       correction_for_shipment_item_id, split_root_shipment_item_id,
       shipment_item_purpose, product_variant_id, qty,
       commercial_requested_qty,
       from_location_id, box_id, weight_oz, tracking_id, created_at)
    SELECT
      ${input.splitShipmentId}, order_item_id, replacement_for_order_item_id,
      correction_for_shipment_item_id, ${input.rootSourceShipmentItemId},
      shipment_item_purpose, product_variant_id, ${input.qty},
      ${input.childCommercialQty},
      from_location_id, box_id, weight_oz,
      ${input.trackingId}, NOW()
    FROM wms.outbound_shipment_items
    WHERE id = ${input.sourceShipmentItemId}
      AND shipment_id = ${input.parentShipmentId}
    RETURNING id
  `);
}

export async function reduceParentShipmentItemAfterPhysicalSplitInWms(
  executor: SqlExecutor,
  input: {
    sourceShipmentItemId: number;
    parentShipmentId: number;
    splitQty: number;
    retainedCommercialQty: number | null;
  },
): Promise<any> {
  return executor.execute(sql`
    UPDATE wms.outbound_shipment_items
    SET qty = qty - ${input.splitQty},
        commercial_requested_qty = ${input.retainedCommercialQty}
    WHERE id = ${input.sourceShipmentItemId}
      AND shipment_id = ${input.parentShipmentId}
      AND qty > ${input.splitQty}
    RETURNING id
  `);
}

export async function syncOriginalShipmentItemFromShipStationInWms(
  executor: SqlExecutor,
  input: {
    shipmentItemId: number;
    qty: number;
    fromLocationId: number | null;
    trackingId: string;
  },
): Promise<void> {
  await executor.execute(sql`
    UPDATE wms.outbound_shipment_items
    SET qty = ${input.qty},
        commercial_requested_qty = CASE
          WHEN commercial_requested_qty IS NULL THEN NULL
          ELSE LEAST(commercial_requested_qty, ${input.qty})
        END,
        from_location_id = COALESCE(from_location_id, ${input.fromLocationId}),
        tracking_id = ${input.trackingId},
        provider_membership_state = 'authoritative'
    WHERE id = ${input.shipmentItemId}
  `);
}

export async function updateExistingSplitChildShipmentItemFromShipStationInWms(
  executor: SqlExecutor,
  input: {
    childItemId: number;
    productVariantId: number | null;
    qty: number;
    fromLocationId: number | null;
    boxId: number | null;
    weightOz: unknown;
    trackingId: string;
    splitRootShipmentItemId: number | null;
  },
): Promise<void> {
  await executor.execute(sql`
    UPDATE wms.outbound_shipment_items
    SET product_variant_id = ${input.productVariantId},
        qty = ${input.qty},
        commercial_requested_qty = CASE
          WHEN commercial_requested_qty IS NULL THEN NULL
          ELSE LEAST(commercial_requested_qty, ${input.qty})
        END,
        from_location_id = ${input.fromLocationId},
        box_id = ${input.boxId},
        weight_oz = ${input.weightOz},
        tracking_id = ${input.trackingId},
        split_root_shipment_item_id = COALESCE(
          split_root_shipment_item_id,
          ${input.splitRootShipmentItemId}
        ),
        provider_membership_state = 'authoritative'
    WHERE id = ${input.childItemId}
  `);
}

export async function insertLegacySplitChildShipmentItemFromShipStationInWms(
  executor: SqlExecutor,
  input: {
    targetShipmentId: number;
    orderItemId: number | null;
    replacementForOrderItemId: number | null;
    correctionForShipmentItemId: number | null;
    splitRootShipmentItemId: number | null;
    shipmentItemPurpose: string;
    productVariantId: number | null;
    qty: number;
    fromLocationId: number | null;
    boxId: number | null;
    weightOz: unknown;
    trackingId: string;
  },
): Promise<any> {
  return executor.execute(sql`
    INSERT INTO wms.outbound_shipment_items
      (shipment_id, order_item_id, replacement_for_order_item_id,
       correction_for_shipment_item_id, split_root_shipment_item_id,
       shipment_item_purpose, product_variant_id, qty,
       from_location_id, box_id, weight_oz, tracking_id)
    VALUES
      (${input.targetShipmentId}, ${input.orderItemId},
       ${input.replacementForOrderItemId},
       ${input.correctionForShipmentItemId},
       ${input.splitRootShipmentItemId},
       ${input.shipmentItemPurpose},
       ${input.productVariantId},
       ${input.qty}, ${input.fromLocationId}, ${input.boxId},
       ${input.weightOz}, ${input.trackingId})
    RETURNING id
  `);
}

export async function updateReplacementShipmentItemLocationInWms(
  executor: SqlExecutor,
  input: { shipmentItemId: number; warehouseLocationId: number | null },
): Promise<void> {
  await executor.execute(sql`
    UPDATE wms.outbound_shipment_items
    SET from_location_id = ${input.warehouseLocationId}
    WHERE id = ${input.shipmentItemId}
      AND from_location_id IS DISTINCT FROM ${input.warehouseLocationId}
  `);
}

export async function markAppendedShipmentItemsAuthoritativeInWms(
  executor: SqlExecutor,
  input: { shipmentId: number; items: readonly {
    id: number; qty: number; commercialRequestedQty: number | null; sku: string;
  }[] },
): Promise<boolean> {
  if (!input.items.length) return false;
  const result = await executor.execute(sql`
    UPDATE wms.outbound_shipment_items osi
    SET provider_membership_state = 'authoritative'
    FROM (VALUES ${sql.join(input.items.map(item =>
      sql`(${item.id}::int,${item.qty}::int,${item.commercialRequestedQty}::int,${item.sku}::text)`
    ), sql`, `)}) AS expected(id,qty,cap,sku),
      wms.order_items oi, wms.outbound_shipments os, wms.orders wo
    WHERE osi.id=expected.id AND osi.shipment_id=${input.shipmentId} AND osi.qty=expected.qty
      AND osi.commercial_requested_qty IS NOT DISTINCT FROM expected.cap
      AND osi.provider_membership_state='pending_append' AND osi.shipment_item_purpose='customer_fulfillment'
      AND oi.id=osi.order_item_id AND oi.sku=expected.sku AND oi.status<>'cancelled'
      AND oi.quantity>=COALESCE(expected.cap,expected.qty) AND oi.requires_shipping=1 AND NOT oi.on_hold
      AND os.id=osi.shipment_id AND os.order_id=oi.order_id AND NOT os.held AND NOT os.requires_review
      AND wo.id=os.order_id AND wo.order_edit_operation_id IS NULL
    RETURNING osi.id
  `);
  return result.rows?.length === input.items.length;
}

export async function commitAmendedShipmentItemQuantityInWms(
  executor: SqlExecutor,
  input: { shipmentId: number; shipmentItemId: number; targetQuantity: number; currentQuantity: number },
): Promise<any> {
  return executor.execute(sql`
    UPDATE wms.outbound_shipment_items
    SET qty = ${input.targetQuantity}, commercial_requested_qty = NULL
    WHERE id = ${input.shipmentItemId}
      AND shipment_id = ${input.shipmentId}
      AND qty = ${input.currentQuantity}
      AND (commercial_requested_qty IS NULL OR commercial_requested_qty = qty)
    RETURNING id
  `);
}

/** The caller holds the pre-label source rows FOR UPDATE. Existing physical,
 * financial or shipment-request evidence must never be edited or detached.
 * In particular inventory and shipment requests have ON DELETE SET NULL. */
export async function hasLinkedShipmentWorkInWms(
  executor: SqlExecutor,
  ids: readonly number[],
): Promise<boolean> {
  if (!ids.length) return false;
  const keys = sql`ANY(ARRAY[${sql.join(ids.map(id => sql`${id}`), sql`, `)}]::int[])`;
  const result = await executor.execute(sql`
    SELECT (
      EXISTS(SELECT 1 FROM inventory.inventory_transactions WHERE shipment_item_id = ${keys})
      OR EXISTS(SELECT 1 FROM inventory.inventory_transactions t JOIN wms.outbound_shipment_items i
        ON t.shipment_id=i.shipment_id AND t.order_item_id=i.order_item_id
        WHERE i.id = ${keys} AND t.transaction_type='ship')
      OR EXISTS(SELECT 1 FROM wms.shipment_request_items WHERE legacy_wms_shipment_item_id = ${keys}
        OR wms_order_item_id IN (SELECT order_item_id FROM wms.outbound_shipment_items WHERE id = ${keys}))
      OR EXISTS(SELECT 1 FROM wms.physical_shipment_items WHERE legacy_wms_shipment_item_id = ${keys}
        OR label_replacement_source_item_id = ${keys})
      OR EXISTS(SELECT 1 FROM wms.package_allocation_source_lines WHERE source_wms_shipment_item_id = ${keys}
        OR correction_for_shipment_item_id = ${keys})
      OR EXISTS(SELECT 1 FROM wms.outbound_shipment_items WHERE split_root_shipment_item_id = ${keys}
        OR correction_for_shipment_item_id = ${keys})
      OR EXISTS(SELECT 1 FROM inventory.availability_claim_dispatch_receipts WHERE source_shipment_item_id = ${keys})
      OR EXISTS(SELECT 1 FROM inventory.operational_shipment_dispatch_receipts WHERE source_shipment_item_id = ${keys})
      OR EXISTS(SELECT 1 FROM oms.channel_fulfillment_receipt_items WHERE legacy_wms_shipment_item_id = ${keys})
    ) AS linked_work
  `);
  return result.rows?.[0]?.linked_work !== false;
}

/** Recheck the plan when accepting verified pre-pick membership. A zero
 * removes only an unused pre-label placement. Keeping its old positive qty
 * would make the shipping notification treat it as dispatched inventory.
 * The order line and the immutable before/after audit remain intact. */
export async function commitVerifiedOrderEditShipmentItemInWms(
  executor: SqlExecutor,
  item: OrderEditShipmentItemPlan,
): Promise<boolean> {
  const previous = sql`id = ${item.shipmentItemId} AND order_item_id = ${item.orderItemId}
      AND shipment_id = ${item.shipmentId} AND qty = ${item.physicalQuantity}
      AND commercial_requested_qty IS NOT DISTINCT FROM ${item.commercialRequestedQuantity}::integer
      AND provider_membership_state = ${item.providerMembershipState}
      AND shipment_item_purpose = 'customer_fulfillment' AND tracking_id IS NULL`;
  const command = item.quantity === 0
    ? sql`DELETE FROM wms.outbound_shipment_items WHERE ${previous} RETURNING id`
    : sql`UPDATE wms.outbound_shipment_items
        SET qty = ${item.quantity}, commercial_requested_qty = NULL, provider_membership_state = 'authoritative'
        WHERE ${previous} RETURNING id`;
  const result = await executor.execute(command);
  return result.rows?.length === 1;
}

export async function amendPreLabelShipmentItemsForShipPartialInWms(
  executor: SqlExecutor,
  input: { orderId: number },
): Promise<{ deletedItemIds: number[]; amendedItemIds: number[] }> {
  const deleted = await executor.execute(sql`
    DELETE FROM wms.outbound_shipment_items osi
    USING wms.outbound_shipments os, wms.order_items oi
    WHERE osi.shipment_id = os.id
      AND osi.order_item_id = oi.id
      AND os.order_id = ${input.orderId}
      AND os.status IN ('planned', 'queued', 'on_hold')
      AND os.shipped_at IS NULL
      AND os.tracking_number IS NULL
      AND (COALESCE(oi.picked_quantity, 0) <= 0 OR oi.status = 'cancelled')
    RETURNING osi.id
  `);
  const amended = await executor.execute(sql`
    UPDATE wms.outbound_shipment_items osi
    SET qty = LEAST(osi.qty, GREATEST(oi.picked_quantity, 1)),
        commercial_requested_qty = CASE
          WHEN osi.commercial_requested_qty IS NULL THEN NULL
          ELSE LEAST(osi.commercial_requested_qty, GREATEST(oi.picked_quantity, 1))
        END
    FROM wms.outbound_shipments os, wms.order_items oi
    WHERE osi.shipment_id = os.id
      AND osi.order_item_id = oi.id
      AND os.order_id = ${input.orderId}
      AND os.status IN ('planned', 'queued', 'on_hold')
      AND os.shipped_at IS NULL
      AND os.tracking_number IS NULL
      AND COALESCE(oi.picked_quantity, 0) > 0
      AND osi.qty > oi.picked_quantity
    RETURNING osi.id
  `);
  return {
    deletedItemIds: ((deleted?.rows ?? []) as Array<{ id: unknown }>).map((r) => Number(r.id)),
    amendedItemIds: ((amended?.rows ?? []) as Array<{ id: unknown }>).map((r) => Number(r.id)),
  };
}
