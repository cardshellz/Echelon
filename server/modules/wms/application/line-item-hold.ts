/**
 * Line-item hold — shipment split/un-split (LINE-ITEM-HOLD-DESIGN.md, P2).
 *
 * P1 (#679) only recorded the hold (wms.order_items.on_hold). P2 makes a held
 * line actually NOT ship while the rest of the order does, by moving the held
 * line into its OWN shipment with held=true. A held shipment is never pushed to
 * the engine (pushShipment refuses held=true — the single chokepoint), so the
 * line sits out until released. On release the held flag clears and the caller
 * pushes that shipment so it ships on its own.
 *
 * The data model already supports N shipments per order (FK only); this just
 * creates one more and reassigns the line's outbound_shipment_items row.
 */

import { sql } from "drizzle-orm";

const HELD_SHIPMENT_SOURCE = "line_item_hold";

export type HoldSplitProviderSyncStatus =
  | "not_needed"
  | "queued_repush"
  | "queued_cancel"
  | "review_required_labeled";

export class LineItemHoldNotFoundError extends Error {
  constructor(wmsOrderId: number, orderItemId: number) {
    super(`Line ${orderItemId} is not on WMS order ${wmsOrderId}`);
    this.name = "LineItemHoldNotFoundError";
  }
}

export class LineItemHoldEligibilityError extends Error {
  constructor(
    readonly status: string,
    readonly pickedQuantity: number,
    readonly fulfilledQuantity: number,
  ) {
    super("Line has already started picking or fulfillment and cannot be held");
    this.name = "LineItemHoldEligibilityError";
  }
}

export interface HoldSplitResult {
  heldShipmentId: number | null;
  mainShipmentId: number | null;
  /** main was already in ShipStation (queued/labeled) → caller re-pushes or cancels it */
  mainShipmentPushed: boolean;
  /** main still has shippable items after the move (don't re-push an emptied shipment) */
  mainStillHasItems: boolean;
  providerSyncStatus: HoldSplitProviderSyncStatus;
}

/**
 * Atomically mark a line held and split it into its own held shipment.
 * Re-validates pending/unpicked/unfulfilled state under FOR UPDATE inside the
 * transaction (FW-04) and handles emptied main shipments safely (FW-03).
 */
export async function holdLineItemWithSplit(
  db: any,
  args: {
    wmsOrderId: number;
    orderItemId: number;
    reason: string;
    now: Date;
    afterSplitInTransaction?: (tx: any, split: HoldSplitResult) => Promise<void>;
  },
): Promise<HoldSplitResult> {
  const reason = args.reason.slice(0, 200);
  return await db.transaction(async (tx: any) => {
    // 0. Lock the order_item row inside the transaction (FW-04) so concurrent
    //    pick/ship completions cannot slip past a route-level precheck.
    const lockedItemRows: any = await tx.execute(sql`
      SELECT status,
             COALESCE(picked_quantity, 0) AS picked_quantity,
             COALESCE(fulfilled_quantity, 0) AS fulfilled_quantity
      FROM wms.order_items
      WHERE id = ${args.orderItemId} AND order_id = ${args.wmsOrderId}
      FOR UPDATE
    `);
    const lockedItem = lockedItemRows?.rows?.[0];
    if (!lockedItem) {
      throw new LineItemHoldNotFoundError(args.wmsOrderId, args.orderItemId);
    }
    const itemStatus = String(lockedItem.status ?? "");
    const pickedQuantity = Number(lockedItem.picked_quantity ?? 0);
    const fulfilledQuantity = Number(lockedItem.fulfilled_quantity ?? 0);
    if (
      itemStatus !== "pending" ||
      pickedQuantity > 0 ||
      fulfilledQuantity > 0
    ) {
      throw new LineItemHoldEligibilityError(
        itemStatus,
        pickedQuantity,
        fulfilledQuantity,
      );
    }

    // 1. Mark the line held (intent — same column P1 writes).
    await tx.execute(sql`
      UPDATE wms.order_items SET on_hold = true, hold_reason = ${reason}
      WHERE id = ${args.orderItemId}
    `);

    // 2. Find and lock the line's current shippable (non-held, non-terminal) shipment.
    const mainRows: any = await tx.execute(sql`
      SELECT os.id, os.status, os.channel_id, os.shipstation_order_id, os.engine_order_ref
      FROM wms.outbound_shipment_items osi
      JOIN wms.outbound_shipments os ON os.id = osi.shipment_id
      WHERE osi.order_item_id = ${args.orderItemId}
        AND os.order_id = ${args.wmsOrderId}
        AND os.held = false
        AND os.status NOT IN ('shipped', 'voided', 'cancelled', 'returned', 'lost')
      ORDER BY os.id
      LIMIT 1
      FOR UPDATE OF os
    `);
    const main = mainRows?.rows?.[0];
    if (!main) {
      const noMainResult: HoldSplitResult = {
        heldShipmentId: null,
        mainShipmentId: null,
        mainShipmentPushed: false,
        mainStillHasItems: false,
        providerSyncStatus: "not_needed",
      };
      if (args.afterSplitInTransaction) {
        await args.afterSplitInTransaction(tx, noMainResult);
      }
      return noMainResult;
    }
    const mainShipmentId = Number(main.id);
    const mainStatus = String(main.status);

    // 3. Create the held shipment (planned, held=true — never pushed until released).
    const inserted: any = await tx.execute(sql`
      INSERT INTO wms.outbound_shipments
        (order_id, channel_id, status, source, held, held_at, on_hold_reason)
      VALUES
        (${args.wmsOrderId}, ${main.channel_id ?? null}, 'planned', ${HELD_SHIPMENT_SOURCE}, true, ${args.now.toISOString()}, ${reason})
      RETURNING id
    `);
    const heldShipmentId = Number(inserted?.rows?.[0]?.id);

    // 4. Move the held line's item row into the held shipment.
    await tx.execute(sql`
      UPDATE wms.outbound_shipment_items SET shipment_id = ${heldShipmentId}
      WHERE shipment_id = ${mainShipmentId} AND order_item_id = ${args.orderItemId}
    `);

    // 5. Report whether the main still ships anything + was already pushed (FW-03).
    const remainRows: any = await tx.execute(sql`
      SELECT COUNT(*)::int AS n FROM wms.outbound_shipment_items WHERE shipment_id = ${mainShipmentId}
    `);
    const mainStillHasItems = Number(remainRows?.rows?.[0]?.n ?? 0) > 0;
    const hasProviderOrderRef =
      (main.shipstation_order_id != null && Number(main.shipstation_order_id) > 0) ||
      (typeof main.engine_order_ref === "string" && main.engine_order_ref.trim().length > 0);
    const mainShipmentPushed =
      hasProviderOrderRef &&
      ["queued", "labeled"].includes(mainStatus);

    let providerSyncStatus: HoldSplitProviderSyncStatus = "not_needed";
    if (!mainStillHasItems) {
      if (!mainShipmentPushed) {
        // Emptied pre-push shipment: retire immediately so no empty planned shipment lingers.
        await tx.execute(sql`
          UPDATE wms.outbound_shipments
          SET status = 'cancelled',
              cancelled_at = ${args.now.toISOString()},
              voided_reason = 'emptied_by_line_item_hold',
              updated_at = ${args.now.toISOString()}
          WHERE id = ${mainShipmentId} AND status = 'planned'
        `);
        providerSyncStatus = "not_needed";
      } else if (mainStatus === "labeled") {
        // Physical carrier label already exists — never erase physical truth (FW-03).
        // Quarantine locally and surface for operator review / manual void.
        await tx.execute(sql`
          UPDATE wms.outbound_shipments
          SET held = true,
              held_at = ${args.now.toISOString()},
              on_hold_reason = 'emptied_by_line_item_hold',
              requires_review = true,
              review_reason = 'line_item_held_after_label',
              updated_at = ${args.now.toISOString()}
          WHERE id = ${mainShipmentId}
        `);
        providerSyncStatus = "review_required_labeled";
      } else {
        // Emptied queued provider order: quarantine locally so pushShipment refuses it,
        // and trigger durable provider cancellation.
        await tx.execute(sql`
          UPDATE wms.outbound_shipments
          SET held = true,
              held_at = ${args.now.toISOString()},
              on_hold_reason = 'emptied_by_line_item_hold',
              updated_at = ${args.now.toISOString()}
          WHERE id = ${mainShipmentId}
        `);
        providerSyncStatus = "queued_cancel";
      }
    } else if (mainShipmentPushed) {
      providerSyncStatus = "queued_repush";
    }

    const result: HoldSplitResult = {
      heldShipmentId,
      mainShipmentId,
      mainShipmentPushed,
      mainStillHasItems,
      providerSyncStatus,
    };
    if (args.afterSplitInTransaction) {
      await args.afterSplitInTransaction(tx, result);
    }
    return result;
  });
}

/**
 * What a released line's held shipment must do. A held shipment is never pushed,
 * but ShipStation can still ship the line through the shipment it was split from
 * (for example before the main shipment was re-pushed without it). Pushing the
 * held shipment then would create a second provider order for units that already
 * left, so it may only be pushed while none of the line has shipped.
 */
export type HeldShipmentReleaseAction = "push" | "cancel_already_shipped" | "review_partially_shipped";

export function heldShipmentReleaseAction(line: {
  quantity: number;
  fulfilledQuantity: number;
}): HeldShipmentReleaseAction {
  if (!Number.isSafeInteger(line.quantity) || !Number.isSafeInteger(line.fulfilledQuantity)
    || line.quantity < 0 || line.fulfilledQuantity < 0) {
    throw new Error("Line quantities must be non-negative integers");
  }
  if (line.fulfilledQuantity === 0) return "push";
  if (line.fulfilledQuantity >= line.quantity) return "cancel_already_shipped";
  return "review_partially_shipped";
}

export interface LineHoldReleaseResult {
  /** Push this shipment so the released line ships; null when nothing may be pushed. */
  heldShipmentId: number | null;
  action: HeldShipmentReleaseAction | "none";
  /** The held shipment closed or sent to review instead of being pushed. */
  retiredShipmentId: number | null;
}

/**
 * Release a line's hold inside the caller's transaction. The line flag always
 * clears. Its held shipment is un-held for push only while nothing has shipped;
 * a fully shipped line's held shipment is cancelled (it never reached the engine,
 * so there is nothing to cancel there), and a partly shipped one stays held and
 * is flagged for review because its quantity still covers the shipped units.
 */
export async function releaseLineHoldInTransaction(
  tx: any,
  args: { wmsOrderId: number; orderItemId: number; now: Date; manualOnly?: boolean },
): Promise<LineHoldReleaseResult> {
  const itemRows: any = await tx.execute(sql`
    SELECT quantity, COALESCE(fulfilled_quantity, 0) AS fulfilled_quantity
    FROM wms.order_items
    WHERE id = ${args.orderItemId} AND order_id = ${args.wmsOrderId}
    FOR UPDATE
  `);
  const item = itemRows?.rows?.[0];
  if (!item) throw new Error(`Line ${args.orderItemId} is not on WMS order ${args.wmsOrderId}`);
  await tx.execute(sql`
    UPDATE wms.order_items SET on_hold = false, hold_reason = NULL
    WHERE id = ${args.orderItemId}
  `);
  const heldRows: any = await tx.execute(sql`
    SELECT os.id
    FROM wms.outbound_shipment_items osi
    JOIN wms.outbound_shipments os ON os.id = osi.shipment_id
    WHERE osi.order_item_id = ${args.orderItemId}
      AND os.order_id = ${args.wmsOrderId}
      AND os.held = true
      ${args.manualOnly ? sql`AND os.status = 'planned' AND os.source = 'line_item_hold' AND NOT os.requires_review` : sql``}
    ORDER BY os.id DESC
    LIMIT 1
    FOR UPDATE OF os
  `);
  const held = heldRows?.rows?.[0];
  if (!held) return { heldShipmentId: null, action: "none", retiredShipmentId: null };
  const heldShipmentId = Number(held.id);
  const action = heldShipmentReleaseAction({
    quantity: Number(item.quantity),
    fulfilledQuantity: Number(item.fulfilled_quantity),
  });
  if (action === "push") {
    await tx.execute(sql`
      UPDATE wms.outbound_shipments
      SET held = false, held_at = NULL, on_hold_reason = NULL, updated_at = ${args.now.toISOString()}
      WHERE id = ${heldShipmentId}
    `);
    return { heldShipmentId, action, retiredShipmentId: null };
  }
  if (action === "cancel_already_shipped") {
    // Stays held as a second guard; cancelled is terminal and never pushable.
    const cancelled: any = await tx.execute(sql`
      UPDATE wms.outbound_shipments
      SET status = 'cancelled', cancelled_at = ${args.now.toISOString()},
          voided_reason = 'line_shipped_while_held', updated_at = ${args.now.toISOString()}
      WHERE id = ${heldShipmentId} AND status = 'planned'
      RETURNING id
    `);
    if ((cancelled?.rows?.length ?? 0) === 1) return { heldShipmentId: null, action, retiredShipmentId: heldShipmentId };
  }
  // Partly shipped, or a held shipment that is unexpectedly past 'planned':
  // keep it held (never pushed) and ask a person to split the remainder.
  await tx.execute(sql`
    UPDATE wms.outbound_shipments
    SET requires_review = true, review_reason = 'held_line_partially_shipped', updated_at = ${args.now.toISOString()}
    WHERE id = ${heldShipmentId}
  `);
  return { heldShipmentId: null, action: "review_partially_shipped", retiredShipmentId: heldShipmentId };
}

/**
 * Atomically release a line's hold. Returns the held shipment id only when the
 * caller must push it (nothing on the line has shipped yet).
 */
export async function releaseLineItemFromHold(
  db: any,
  args: { wmsOrderId: number; orderItemId: number; now: Date },
): Promise<LineHoldReleaseResult> {
  return await db.transaction((tx: any) => releaseLineHoldInTransaction(tx, args));
}
