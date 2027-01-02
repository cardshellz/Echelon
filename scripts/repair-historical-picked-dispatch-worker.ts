import { createReviewedShipStationConfirmedSourceReader, type ReadReviewedShipStationConfirmedSource } from "../server/modules/shipping/reviewed-shipstation-confirmed-source.api";
/** Internal implementation of the reviewed historical dispatch CLI. */
import type { Pool, PoolClient } from "pg";
import { WmsCanonicalClaimDispatchSourceOwner, reviewedHistoricalCarrierCommandPredicate, readHistoricalConfirmedProviderScope } from "../server/modules/wms/cutover-and-dispatch.api";
import { PostgresCanonicalClaimInventoryRepository } from "../server/modules/inventory/canonical-claim-inventory.repository.api";
import { PostgresCanonicalClaimDispatchRepository, type ReviewedCanonicalDispatchProof } from "../server/modules/inventory-planning/infrastructure/inventory-availability-dispatch.repository";
import { PostgresCanonicalClaimDispatchSourceCommandResolver } from "../server/modules/inventory-planning/infrastructure/inventory-availability-dispatch-source-command.repository";
import { publishReviewedHistoricalDispatchInsideTransaction } from "../server/modules/inventory-planning/infrastructure/inventory-availability-dispatch-publication";
import type { CanonicalClaimDispatchBeforeCommit } from "../server/modules/inventory-planning/inventory-availability-dispatch.port.api";
import { canonicalClaimDispatchSourceRequestSchema, assertCommittedPartitionSiblingDispatchPg } from "../server/modules/inventory-planning/inventory-availability-dispatch-source-command.api";
import type { Flags } from "./repair-historical-picked-dispatch-cli";
import { readHistoricalUnaffectedLineReturnProof } from "../server/modules/returns/historical-unrefunded-line.api";
import { readHistoricalSiblingRefundAttribution } from "../server/modules/oms/historical-refund-attribution.api";
import { createReviewedShipStationClosedOrderReader, type ReadReviewedShipStationClosedOrder } from "../server/modules/shipping/reviewed-shipstation-closed-order.api";

function fail(code: string, message: string): never { throw Object.assign(new Error(message), { code }); }
function requireFact(condition: boolean, code: string, message: string): asserts condition {
  if (!condition) fail(code, message);
}

export async function readSourceRequest(client: PoolClient, flags: Flags) {
  const result = await client.query(`SELECT source.id AS "sourceShipmentItemId", source.shipment_id AS "outboundShipmentId",
      source.order_item_id AS "orderItemId", source.product_variant_id AS "productVariantId",
      shipment.order_id AS "orderId", source.qty::text AS quantity
    FROM wms.outbound_shipment_items source JOIN wms.outbound_shipments shipment ON shipment.id=source.shipment_id
    WHERE source.id=$1`, [flags.sourceItemId]);
  requireFact(result.rows.length === 1, "HISTORICAL_DISPATCH_SOURCE_MISSING", "Exact source item not found");
  return canonicalClaimDispatchSourceRequestSchema.parse({ ...result.rows[0], actor: flags.actor, reason: flags.reason });
}

/**
 * Cross-system read-only review checks, distinct from the owner mutation. The
 * apply callback takes the same OMS row locks after WMS/claim locks and
 * revalidates all predicates and the hash inside the owner's serializable
 * transaction. No new provider actions or correction replays are authorized.
 */
export function createHistoricalDispatchProof(owner: WmsCanonicalClaimDispatchSourceOwner,
  inventory: PostgresCanonicalClaimInventoryRepository, custodyOnly = false, partitionMember = false): ReviewedCanonicalDispatchProof {
  return async (client, plan, locked) => {
    const { command } = plan;
    requireFact(partitionMember || plan.pickedTargetQtyBefore === command.quantity,
      "HISTORICAL_DISPATCH_PARTIAL_PICKED_SCOPE", "One reviewed source must exhaust the exact remaining picked owner");
    const wmsProof = await owner.historicalProof(client, command, locked);
    if ("shipStationClosedOrder" in wmsProof) {
      requireFact(custodyOnly&&!partitionMember&&command.physicalShipmentId===null&&command.physicalShipmentItemId===null,
        "HISTORICAL_SHIPSTATION_CLOSED_SOURCE_UNPROVEN","Provider operational closure requires exact custody-only settlement without physical identities");
      const commercial=(await client.query(`SELECT line.id::text AS line_id,orders.id::text AS oms_order_id,orders.status,orders.financial_status,
          orders.fulfillment_status AS order_fulfillment_status,line.fulfillment_status AS line_fulfillment_status,
          line.authority_fulfillable_quantity,line.cancelled_quantity,line.refunded_quantity,orders.cancelled_at,orders.refunded_at,
          item.quantity,item.picked_quantity,item.fulfilled_quantity
        FROM wms.order_items item JOIN wms.orders warehouse_order ON warehouse_order.id=item.order_id
        JOIN oms.oms_order_lines line ON line.id=item.oms_order_line_id JOIN oms.oms_orders orders ON orders.id=line.order_id
        WHERE item.id=$1 AND item.order_id=$2 AND line.product_variant_id=$3
          AND (warehouse_order.oms_fulfillment_order_id=orders.id::text OR
            (warehouse_order.oms_fulfillment_order_id IS NULL AND warehouse_order.source='shopify' AND warehouse_order.source_table_id=orders.id::text))
        ${locked?"FOR SHARE OF orders,line":""}`,[command.orderItemId,command.orderId,command.productVariantId])).rows;
      const c=commercial[0];
      requireFact(commercial.length===1&&c.order_fulfillment_status==="fulfilled"&&c.line_fulfillment_status==="fulfilled"
        &&c.financial_status==="paid"&&!["cancelled","refunded"].includes(c.status)&&!c.cancelled_at&&!c.refunded_at
        &&c.cancelled_quantity===0&&c.refunded_quantity===0&&c.quantity===Number(command.quantity)
        &&c.authority_fulfillable_quantity===c.quantity&&c.picked_quantity===c.quantity&&c.fulfilled_quantity===0,
        "HISTORICAL_SHIPSTATION_CLOSED_COMMERCIAL_CONFLICT","Paid, complete OMS and exact legacy picked line must agree; no refund, cancellation or prior projection");
      const returned=await readHistoricalUnaffectedLineReturnProof(client,{wmsOrderId:command.orderId,wmsOrderItemId:command.orderItemId,
        omsOrderId:c.oms_order_id,omsOrderLineId:c.line_id});
      const conflict=(await client.query(`SELECT
        EXISTS(SELECT 1 FROM inventory.inventory_transactions txn WHERE txn.transaction_type='ship'
          AND (txn.order_item_id=$1 OR txn.shipment_item_id=$2
          OR (txn.shipment_id=$3 AND txn.order_item_id IS NULL AND txn.shipment_item_id IS NULL)
          OR (txn.order_id=$4 AND txn.product_variant_id=$5 AND txn.order_item_id IS NULL AND txn.shipment_item_id IS NULL))) AS prior_ship,
        EXISTS(SELECT 1 FROM inventory.availability_claim_dispatch_receipts d WHERE d.order_item_id=$1 OR d.source_shipment_item_id=$2) AS receipt,
        EXISTS(SELECT 1 FROM inventory.operational_shipment_dispatch_receipts d WHERE d.source_shipment_item_id=$2) AS operational,
        EXISTS(SELECT 1 FROM wms.physical_shipment_items p WHERE p.wms_order_item_id=$1) AS physical`,
        [command.orderItemId,command.sourceShipmentItemId,command.outboundShipmentId,command.orderId,command.productVariantId])).rows[0];
      requireFact(conflict&&!conflict.prior_ship&&!conflict.receipt&&!conflict.operational&&!conflict.physical,
        "HISTORICAL_SHIPSTATION_CLOSED_PRIOR_POSTING","Existing shipment posting or physical evidence requires the appropriate owner path");
      const costs=await inventory.loadDispatchCosts({client,costIds:plan.resources.flatMap(resource=>resource.lots.flatMap(lot=>lot.picks.map(pick=>pick.orderItemCostId)))});
      return {wmsProof,commercial:c,returned,conflict,costs};
    }
    requireFact(!partitionMember || (custodyOnly && wmsProof.partition!==null && "partitionMemberPolicy" in wmsProof),
      "HISTORICAL_DISPATCH_SPLIT_SOURCE_UNPROVEN","Explicit custody-only partition evidence is required");
    const commercial = (await client.query(`SELECT line.id::text AS line_id, orders.id::text AS oms_order_id,
        orders.status, orders.financial_status, orders.fulfillment_status AS order_fulfillment_status,
        line.fulfillment_status AS line_fulfillment_status, line.authority_fulfillable_quantity,
        line.cancelled_quantity, line.refunded_quantity, orders.cancelled_at, orders.refunded_at, item.quantity, item.picked_quantity, item.fulfilled_quantity
      FROM wms.order_items item
      JOIN wms.orders warehouse_order ON warehouse_order.id=item.order_id
      JOIN oms.oms_order_lines line ON line.id=item.oms_order_line_id
      JOIN oms.oms_orders orders ON orders.id=line.order_id
      WHERE item.id=$1 AND item.order_id=$2 AND line.product_variant_id=$3
        AND (warehouse_order.oms_fulfillment_order_id=orders.id::text OR
          (warehouse_order.oms_fulfillment_order_id IS NULL AND warehouse_order.source='shopify'
           AND warehouse_order.source_table_id=orders.id::text))
      ${locked ? "FOR SHARE OF orders,line" : ""}`, [command.orderItemId, command.orderId, command.productVariantId])).rows[0];
    // Explicit reviewed physical-provider proof authorizes an independently
    // fulfilled line even when a separate legacy sibling leaves the order partial.
    // Other modes still require complete whole-order fulfillment.
    const confirmedSource = "shipStationConfirmedSource" in wmsProof;
    requireFact(!!commercial && (!confirmedSource || (custodyOnly && !partitionMember && !wmsProof.partition &&
        commercial.financial_status==="paid" && !commercial.refunded_at))
      && (commercial.order_fulfillment_status === "fulfilled" ||
        (confirmedSource && !wmsProof.shipStationConfirmedSource.cancelledProjection && commercial.order_fulfillment_status === "partial"))
      && commercial.line_fulfillment_status === "fulfilled" && !["cancelled","refunded"].includes(commercial.status)
      && !["refunded","voided"].includes(commercial.financial_status) && !commercial.cancelled_at
      && ((!commercial.refunded_at && commercial.financial_status !== "partially_refunded") ||
        (custodyOnly && !wmsProof.partition && commercial.financial_status === "partially_refunded" &&
          !!commercial.refunded_at && commercial.quantity === commercial.authority_fulfillable_quantity))
      && commercial.cancelled_quantity === 0 && commercial.refunded_quantity === 0
      && commercial.quantity > 0 && commercial.fulfilled_quantity === commercial.quantity
      && commercial.picked_quantity === commercial.quantity && commercial.quantity >= commercial.authority_fulfillable_quantity,
    "HISTORICAL_DISPATCH_COMMERCIAL_CONFLICT", "Exact OMS and WMS line must agree on complete non-refunded fulfillment");

    // An order-wide partial refund is not proof that this independently
    // complete, unrefunded line was returned. Admit only the explicit
    // whole-source custody-neutral policy with zero exact return authority
    // and no ambiguous order return evidence. Actual refunded/cancelled
    // lines, fully refunded orders and split evidence remain excluded.
    if("postRefundCancelledSource" in wmsProof) {
      requireFact(custodyOnly&&!partitionMember&&commercial.financial_status==="partially_refunded"&&!!commercial.refunded_at&&
        new Date(commercial.refunded_at).getTime()===new Date(wmsProof.postRefundCancelledSource.scope.cancelled_at).getTime(),
      "HISTORICAL_POST_REFUND_COMMERCIAL_CONFLICT","Original header cancellation must coincide exactly with the proved later refund");
    }
    const unaffectedLineReturnProof= commercial.financial_status === "partially_refunded"
      ? await readHistoricalUnaffectedLineReturnProof(client,{wmsOrderId:command.orderId,wmsOrderItemId:command.orderItemId,
        omsOrderId:commercial.oms_order_id,omsOrderLineId:commercial.line_id}) : null;
    const siblingRefundAttribution= commercial.financial_status === "partially_refunded"
      ? await readHistoricalSiblingRefundAttribution(client,{omsOrderId:commercial.oms_order_id,omsOrderLineId:commercial.line_id}) : null;
    // All remaining physical source rows for the line must be accounted for.
    // Ordinary historical customer sources with reversals, split lineage or
    // previous legacy shipment debit are review-only, including voided debits.
    const mapping = (wmsProof.partition ?? []).map((member) => ({ physical_item_id:member.physicalShipmentItemId,source_id:member.sourceShipmentItemId,shipment_id:member.outboundShipmentId }));
    const physical = (await client.query(`SELECT item.id::text, item.quantity_shipped,
        package.id::text AS physical_id, package.status, item.shipment_item_purpose, item.replacement_for_order_item_id,
        item.correction_for_physical_shipment_item_id::text,
        COALESCE(mapping.source_id,item.legacy_wms_shipment_item_id, item.label_replacement_source_item_id, src.source_wms_shipment_item_id) AS source_id,
        item.label_replacement_source_item_id,
        EXISTS(SELECT 1 FROM wms.physical_shipment_item_quantity_adjustments adj WHERE adj.physical_shipment_item_id=item.id) AS adjusted,
        EXISTS(SELECT 1 FROM oms.shopify_label_void_work void_work WHERE void_work.physical_shipment_id=package.id
          AND void_work.oms_order_id=$2::bigint) AS void_work,
        EXISTS(SELECT 1 FROM wms.shipping_provider_labels label WHERE label.provider=package.provider
          AND label.provider_label_id=package.provider_physical_shipment_id AND label.label_status IN ('voided','superseded')) AS retired_label,
        (SELECT count(*)::integer FROM inventory.availability_claim_dispatch_receipts receipt
          WHERE receipt.physical_shipment_item_id=item.id OR receipt.source_shipment_item_id=
            COALESCE(mapping.source_id,item.legacy_wms_shipment_item_id,item.label_replacement_source_item_id,src.source_wms_shipment_item_id)
        ) AS receipt_count,
        (SELECT count(*)::integer FROM inventory.availability_claim_dispatch_receipts receipt
          JOIN inventory.inventory_transactions txn ON txn.id=receipt.inventory_transaction_id
          WHERE receipt.source_shipment_item_id=
            COALESCE(mapping.source_id,item.legacy_wms_shipment_item_id,item.label_replacement_source_item_id,src.source_wms_shipment_item_id)
          AND (receipt.physical_shipment_item_id IS NULL OR receipt.physical_shipment_item_id=item.id)
          AND receipt.order_item_id=$1 AND receipt.quantity=item.quantity_shipped AND txn.voided_at IS NULL
          AND receipt.product_variant_id=item.product_variant_id
          AND (mapping.shipment_id IS NULL OR receipt.outbound_shipment_id=mapping.shipment_id)
          AND txn.order_id=receipt.order_id AND txn.order_item_id=receipt.order_item_id
          AND txn.shipment_id=receipt.outbound_shipment_id AND txn.shipment_item_id=receipt.source_shipment_item_id
          AND txn.product_variant_id=receipt.product_variant_id AND txn.from_location_id=receipt.warehouse_location_id
          AND txn.source_state='picked' AND txn.target_state='shipped'
          AND txn.transaction_type='ship' AND txn.reference_type='availability_claim_dispatch'
          AND txn.variant_qty_delta=0 AND txn.reserved_qty_delta=0
        ) AS verified_receipt_count
      FROM wms.physical_shipment_items item
      JOIN wms.physical_shipments package ON package.id=item.physical_shipment_id
      LEFT JOIN wms.package_allocation_entries entry ON entry.id=item.package_allocation_entry_id
      LEFT JOIN wms.package_allocation_source_lines src ON src.id=entry.package_allocation_source_line_id
      LEFT JOIN jsonb_to_recordset($3::jsonb) mapping(physical_item_id bigint,source_id integer,shipment_id integer)
        ON mapping.physical_item_id=item.id
      WHERE item.wms_order_item_id=$1 ORDER BY item.id LIMIT 1001`, [command.orderItemId, commercial.oms_order_id, JSON.stringify(mapping)])).rows;
    requireFact(physical.length > 0 && physical.length <= 1000
      && physical.every((item) => item.status === "shipped" && !item.adjusted && !item.void_work && !item.retired_label
        && item.shipment_item_purpose === "customer_fulfillment" && item.source_id !== null
        && item.label_replacement_source_item_id === null && item.replacement_for_order_item_id === null
        && item.correction_for_physical_shipment_item_id === null && item.quantity_shipped > 0)
      && new Set(physical.map((item) => item.source_id)).size === physical.length
      && physical.reduce((total, item) => total + item.quantity_shipped, 0) === commercial.fulfilled_quantity,
      "HISTORICAL_DISPATCH_LINE_PHYSICAL_CONFLICT", "Full effective physical line is incomplete, adjusted, split, replaced or differs from current fulfilled quantity");
    requireFact(physical.every((item) => item.id === command.physicalShipmentItemId
      ? item.receipt_count === 0 && item.source_id === command.sourceShipmentItemId && String(item.quantity_shipped) === command.quantity
      : (item.receipt_count === 1 && item.verified_receipt_count === 1)
        || (partitionMember && item.receipt_count===0 && wmsProof.partition?.some(member=>
          member.sourceShipmentItemId===item.source_id && member.physicalShipmentItemId===item.id)))
      && physical.filter((item) => item.id === command.physicalShipmentItemId).length === 1,
    "HISTORICAL_DISPATCH_LINE_POSTING_CONFLICT", partitionMember ? "The selected source and every other physical member require exact posting or unposted evidence" : "The reviewed source must be the only unposted physical item on the exact line");

    if (partitionMember) {
      requireFact(wmsProof.partition?.length===physical.length &&
        physical.every(item=>wmsProof.partition?.some(member=>member.sourceShipmentItemId===item.source_id
          && member.physicalShipmentItemId===item.id&&member.quantity===item.quantity_shipped)) &&
        physical.filter(item=>item.receipt_count===0).reduce((sum,item)=>sum+BigInt(item.quantity_shipped),BigInt(0))===BigInt(plan.pickedTargetQtyBefore),
        "HISTORICAL_DISPATCH_SPLIT_PICKED_CONSERVATION", "Complete unposted physical partition must equal the exact remaining picked owner");
    }
    const settledSiblings = [];
    for (const member of wmsProof.partition ?? []) {
      if (member.sourceShipmentItemId === command.sourceShipmentItemId) continue;
      const known = physical.find((item) => item.id === member.physicalShipmentItemId);
      if (partitionMember && known?.receipt_count===0) continue;
      requireFact(!!known && known.receipt_count === 1 && known.verified_receipt_count === 1,
        "HISTORICAL_DISPATCH_SPLIT_SIBLING_UNPOSTED", "Every non-root split child must already have its exact immutable dispatch receipt");
      const sibling = { orderId:command.orderId,orderItemId:command.orderItemId,productVariantId:command.productVariantId,
        outboundShipmentId:member.outboundShipmentId,sourceShipmentItemId:member.sourceShipmentItemId,
        quantity:String(member.quantity),actor:command.actor,reason:command.reason };
      const committed = await assertCommittedPartitionSiblingDispatchPg(client,sibling,member,locked);
      requireFact(committed.sourceShipmentItemId===member.sourceShipmentItemId
        && (committed.physicalShipmentItemId===null || (committed.physicalShipmentItemId===member.physicalShipmentItemId
          && committed.physicalShipmentId===member.physicalShipmentId)),
      "HISTORICAL_DISPATCH_SPLIT_RECEIPT_CONFLICT", "Existing child receipt refers to a different exact physical package");
      settledSiblings.push(committed);
    }

    const legacy = await client.query(`SELECT txn.id FROM inventory.inventory_transactions txn
      WHERE txn.transaction_type='ship' AND (txn.order_item_id=$1 OR txn.shipment_item_id=$2
        OR (txn.shipment_id=$3 AND txn.order_item_id IS NULL AND txn.shipment_item_id IS NULL)
        OR (txn.order_id=$4 AND txn.product_variant_id=$5 AND txn.order_item_id IS NULL AND txn.shipment_item_id IS NULL))
        AND NOT EXISTS (SELECT 1 FROM inventory.availability_claim_dispatch_receipts receipt
          WHERE receipt.inventory_transaction_id=txn.id)
      LIMIT 1`, [command.orderItemId, command.sourceShipmentItemId, command.outboundShipmentId, command.orderId, command.productVariantId]);
    const operational = await client.query(`SELECT id FROM inventory.operational_shipment_dispatch_receipts
      WHERE source_shipment_item_id=$1 OR physical_shipment_item_id=$2 LIMIT 1`,
    [command.sourceShipmentItemId, command.physicalShipmentItemId]);
    requireFact(legacy.rows.length === 0 && operational.rows.length === 0,
      "HISTORICAL_DISPATCH_PRIOR_SHIPMENT_POSTING", "Legacy, operational or unproved prior ship posting requires explicit reconciliation, including voids");

    // Current package allocation plan must own the exact commercially activated
    // item. Carrier evidence above remains independent of this commercial fact.
    const activationMembers=partitionMember ? wmsProof.partition!.map(member=>({allocation:member.allocation,physicalShipmentItemId:member.physicalShipmentItemId,quantity:member.quantity}))
      : wmsProof.allocation===null ? [] : [{allocation:wmsProof.allocation,physicalShipmentItemId:command.physicalShipmentItemId,quantity:command.quantity}];
    const activated=[];
    for(const member of activationMembers) {
      const activationRows=(await client.query(`SELECT activation.id::text, push.id::text AS push_id
      FROM oms.package_allocation_commercial_fulfillment_activations activation
      JOIN oms.channel_fulfillment_pushes push ON push.id=activation.channel_fulfillment_push_id
      JOIN oms.channel_fulfillment_push_items item ON item.channel_fulfillment_push_id=push.id
      WHERE activation.package_allocation_plan_id=$1 AND item.physical_shipment_item_id=$2
        AND push.oms_order_id=$3 AND item.oms_order_line_id=$4 AND item.quantity_pushed=$5
        AND push.push_status IN ('success','ignored')
      ORDER BY activation.id LIMIT 2${locked ? " FOR SHARE OF push" : ""}`,
      [member.allocation.plan_id, member.physicalShipmentItemId, commercial.oms_order_id, commercial.line_id, member.quantity])).rows;
      requireFact(activationRows.length===1,"HISTORICAL_DISPATCH_ACTIVATION_MISSING","Exact current package-allocation commercial activation and posting proof is required");
      activated.push(...activationRows);
    }

    const costs = await inventory.loadDispatchCosts({ client, costIds: plan.resources.flatMap((resource) =>
      resource.lots.flatMap((lot) => lot.picks.map((pick) => pick.orderItemCostId))) });
    return { wmsProof, commercial, physical, activated, costs, settledSiblings,
      ...(unaffectedLineReturnProof ? { unaffectedLineReturnProof, siblingRefundAttribution } : {}) };
  };
}

export function createHistoricalDispatchTool(pool: Pick<Pool, "connect">,
  beforeCommit: CanonicalClaimDispatchBeforeCommit = publishReviewedHistoricalDispatchInsideTransaction,
  readClosedOrder?: ReadReviewedShipStationClosedOrder, readConfirmedSource?: ReadReviewedShipStationConfirmedSource) {
  return {
    async run(flags: Flags) {
      if((flags.shipStationConfirmedSource||flags.shipStationConfirmedCancelledSource)&&(!flags.custodyOnly||!flags.sourceItemId||flags.partitionMember||flags.postRefundCancelledSource||flags.shipStationClosedSource||(flags.shipStationConfirmedSource&&flags.shipStationConfirmedCancelledSource)))
        fail("INVALID_ARGUMENT","Confirmed provider source requires one exact whole physical custody-only source");
      if(flags.postRefundCancelledSource&&(!flags.custodyOnly||!flags.sourceItemId||flags.partitionMember)) fail("INVALID_ARGUMENT","Post-refund repair requires one exact whole custody-only source");
      if(flags.partitionMember&&(!flags.custodyOnly||!flags.sourceItemId)) fail("INVALID_ARGUMENT","Partition-member repair requires one exact custody-only source");
      if (!flags.sourceItemId) {
        if (flags.mode === "execute") fail("INVALID_ARGUMENT", "Bulk execute is forbidden");
        return readDiscovery(pool, flags.limit);
      }
      if(flags.partitionMember&&!flags.custodyOnly) fail("INVALID_ARGUMENT","Partition-member repair requires custody-only policy");
      let closedOrder;
      if(flags.shipStationClosedSource){
        requireFact(flags.custodyOnly===true&&!flags.partitionMember&&!flags.postRefundCancelledSource&&!!flags.sourceItemId,
          "INVALID_ARGUMENT","Reviewed provider operational closure requires one exact whole custody-only source");
        const c=await pool.connect();
        let providerId:number;
        try{
          await c.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
          await c.query("SET LOCAL statement_timeout='5s';SET LOCAL lock_timeout='500ms'");
          const r=await c.query(`SELECT h.shipstation_order_id FROM wms.outbound_shipment_items s JOIN wms.outbound_shipments h ON h.id=s.shipment_id
            JOIN wms.orders w ON w.id=h.order_id WHERE s.id=$1 AND h.status='queued' AND w.warehouse_status='completed'
            AND h.shipping_engine='shipstation' AND h.shipstation_order_id>0 AND NOT h.held AND NOT h.requires_review`,[flags.sourceItemId]);
          requireFact(r.rows.length===1,"HISTORICAL_SHIPSTATION_CLOSED_SOURCE_UNPROVEN","No exact completed legacy provider source");
          providerId=Number(r.rows[0].shipstation_order_id);
          await c.query("ROLLBACK");
        }catch(e){await c.query("ROLLBACK").catch(()=>{});throw e}finally{c.release()}
        closedOrder=await (readClosedOrder??createReviewedShipStationClosedOrderReader())(providerId);
      }
      let confirmedSource;
      if(flags.shipStationConfirmedSource||flags.shipStationConfirmedCancelledSource){
        requireFact(flags.custodyOnly===true&&!flags.partitionMember&&!flags.postRefundCancelledSource&&!flags.shipStationClosedSource&&!!flags.sourceItemId,
          "INVALID_ARGUMENT","Reviewed confirmed provider source requires one exact whole physical custody-only source");
        const c=await pool.connect();
        let scope:Awaited<ReturnType<typeof readHistoricalConfirmedProviderScope>>;
        try{
          await c.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
          await c.query("SET LOCAL statement_timeout='5s';SET LOCAL lock_timeout='500ms'");
          scope=await readHistoricalConfirmedProviderScope(c,flags.sourceItemId,false,flags.shipStationConfirmedCancelledSource===true);
          await c.query("ROLLBACK");
        }catch(e){await c.query("ROLLBACK").catch(()=>{});throw e}finally{c.release()}
        confirmedSource=await (readConfirmedSource??createReviewedShipStationConfirmedSourceReader())({
          orderId:scope.orderId,orderNumber:scope.order_number,shipmentId:scope.shipmentId,
          sourceId:scope.source_id,sku:scope.sku,quantity:scope.qty,trackingHash:scope.trackingHash});
      }
      const owner = new WmsCanonicalClaimDispatchSourceOwner(true, flags.custodyOnly === true, flags.partitionMember===true, flags.postRefundCancelledSource===true,closedOrder,confirmedSource,flags.shipStationConfirmedCancelledSource===true);
      const resolver = new PostgresCanonicalClaimDispatchSourceCommandResolver(owner);
      const inventory = new PostgresCanonicalClaimInventoryRepository();
      const repository = new PostgresCanonicalClaimDispatchRepository(pool, owner, inventory, beforeCommit, () => new Date());
      const publicationPolicy = flags.custodyOnly ? "prove_no_exposure_change" as const : undefined;
      const reviewProof = createHistoricalDispatchProof(owner, inventory, flags.custodyOnly === true, flags.partitionMember===true);
      let reviewedSiblingWait: unknown;
      let reviewedPartitionMember: unknown;
      let reviewedPostRefundCancelledSource: unknown;
      let reviewedShipStationClosedOrder: unknown;
      let reviewedShipStationConfirmedSource: unknown;
      const proof: ReviewedCanonicalDispatchProof = async (client, plan, locked) => {
        const result = await reviewProof(client, plan, locked);
        if (!locked && result && typeof result === "object" && "wmsProof" in result) {
          const wms = result.wmsProof;
          if(wms&&typeof wms==="object"&&"shipStationClosedOrder" in wms) reviewedShipStationClosedOrder=wms.shipStationClosedOrder;
          if(wms&&typeof wms==="object"&&"shipStationConfirmedSource" in wms) reviewedShipStationConfirmedSource=wms.shipStationConfirmedSource;
          if(wms&&typeof wms==="object"&&"postRefundCancelledSource" in wms)
            reviewedPostRefundCancelledSource=wms.postRefundCancelledSource;
          if (wms && typeof wms === "object" && "siblingCorrectionEvidence" in wms)
            reviewedSiblingWait = wms.siblingCorrectionEvidence;
          if (wms && typeof wms === "object" && "partitionMemberPolicy" in wms && "partition" in wms && "rootId" in wms)
            reviewedPartitionMember = {policy:wms.partitionMemberPolicy,rootId:wms.rootId,members:wms.partition};
        }
        return result;
      };
      if (flags.mode === "dry-run") {
        const preview = await repository.previewPrepared(async (client) =>
          resolver.preview(client, await readSourceRequest(client, flags)), proof, publicationPolicy);
        return { ...preview, ...(reviewedSiblingWait ? { reviewedSiblingCorrectionWait: reviewedSiblingWait } : {}), ...(reviewedPartitionMember ? {reviewedPartitionMember} : {}), ...(reviewedPostRefundCancelledSource ? {reviewedPostRefundCancelledSource} : {}), ...(reviewedShipStationClosedOrder ? {reviewedShipStationClosedOrder} : {}), ...(reviewedShipStationConfirmedSource ? {reviewedShipStationConfirmedSource} : {}), publicationEffect: flags.custodyOnly ? {
          mode: "prove_no_exposure_change_on_apply",
          physicalOnHandDelta: "0", reservedQuantityDelta: "0",
          synchronousProviderCall: false, mayEnqueueProviderWork: false,
          note: "The reviewed policy requires exact equality of the entire canonical before/after publication projection and durable outbox/selection work in the owning transaction. Existing unrelated defects remain with the publication owner; any changed effect rolls back custody.",
        } : {
          mode: "canonical_replan_on_apply",
          physicalOnHandDelta: "0", reservedQuantityDelta: "0",
          synchronousProviderCall: false, mayEnqueueProviderWork: false,
          note: "A reviewed apply runs the ordinary transactional publication planner. Any new or superseded publication, or blocked selection work, causes the entire settlement to roll back; reconcile publication separately before retrying.",
        } };
      }
      if (!flags.reviewHash || !/^[a-f0-9]{64}$/.test(flags.reviewHash)) fail("INVALID_ARGUMENT", "A reviewed hash is required");
      return repository.dispatchPrepared(async (client) => resolver.resolve(client, await readSourceRequest(client, flags)),
        { expectedHash: flags.reviewHash, proof, publicationPolicy, ...(flags.shipStationClosedSource?{recordReviewEvidence:"historical_shipstation_closed_order_custody_v1" as const}:(flags.shipStationConfirmedSource||flags.shipStationConfirmedCancelledSource)?{recordReviewEvidence:"historical_shipstation_confirmed_physical_source_v1" as const}:{}) });
    },
  };
}

/** Discovery only: one snapshot, no customer information and no write authority. */
async function readDiscovery(pool: Pick<Pool, "connect">, limit: number) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await client.query("SET LOCAL statement_timeout = '5s'");
    await client.query("SET LOCAL lock_timeout = '500ms'");
    const result = (await client.query(`WITH picked AS (
        SELECT line.order_item_id, sum(line.picked_target_qty)::text AS picked_qty
        FROM inventory.availability_claim_lines line WHERE line.picked_target_qty>0 GROUP BY line.order_item_id
      ), evidence AS (
        SELECT picked.order_item_id, picked.picked_qty, item.id::text AS physical_id,
          item.quantity_shipped, source.id AS source_shipment_item_id,
          CASE
            WHEN orders.warehouse_status NOT IN ('shipped','completed') THEN 'current_warehouse_work'
            WHEN item.id IS NULL THEN 'no_physical_item'
            WHEN package.status<>'shipped' OR item.shipment_item_purpose<>'customer_fulfillment'
              OR item.label_replacement_source_item_id IS NOT NULL OR item.correction_for_physical_shipment_item_id IS NOT NULL
              OR EXISTS(SELECT 1 FROM wms.physical_shipment_item_quantity_adjustments a WHERE a.physical_shipment_item_id=item.id)
              THEN 'retired_adjusted_or_operational'
            WHEN EXISTS(SELECT 1 FROM inventory.availability_claim_dispatch_receipts receipt
              WHERE receipt.physical_shipment_item_id=item.id OR receipt.source_shipment_item_id=source.id)
              THEN 'existing_dispatch_receipt'
            WHEN EXISTS(SELECT 1 FROM wms.pick_corrections correction WHERE correction.order_item_id=picked.order_item_id AND correction.state<>'resolved')
              THEN 'open_correction'
            WHEN source.id IS NULL OR header.status<>'shipped' OR header.voided_at IS NOT NULL OR header.cancelled_at IS NOT NULL THEN 'missing_or_nonshipped_legacy_source'
            WHEN source.qty<>item.quantity_shipped THEN 'split_or_partial_source'
            WHEN NOT EXISTS(SELECT 1 FROM wms.shipping_provider_labels label
              JOIN wms.carrier_dispatch_commands command ON command.shipping_provider_label_id=label.id
              JOIN wms.carrier_tracking_events event ON event.id=command.carrier_tracking_event_id
              JOIN wms.carrier_tracking_event_matches match ON match.carrier_tracking_event_id=event.id AND match.shipping_provider_label_id=label.id
                AND match.match_status='matched'
              WHERE label.provider=package.provider AND label.provider_label_id=package.provider_physical_shipment_id
                AND label.tracking_number=package.tracking_number AND label.label_status='active'
                AND label.voided_at IS NULL AND label.label_direction='outbound' AND event.dispatch_evidence='confirmed'
                AND ${reviewedHistoricalCarrierCommandPredicate}
                AND event.normalized_tracking_number=label.normalized_tracking_number
                AND match.id=(SELECT latest.id FROM wms.carrier_tracking_event_matches latest
                  WHERE latest.carrier_tracking_event_id=event.id ORDER BY latest.created_at DESC,latest.id DESC LIMIT 1))
              THEN 'no_current_carrier_proof'
            ELSE 'requires_exact_source_preview'
          END AS cohort
        FROM picked
        JOIN wms.order_items wms_item ON wms_item.id=picked.order_item_id
        JOIN wms.orders orders ON orders.id=wms_item.order_id
        LEFT JOIN wms.physical_shipment_items item ON item.wms_order_item_id=wms_item.id
        LEFT JOIN wms.physical_shipments package ON package.id=item.physical_shipment_id
        LEFT JOIN wms.package_allocation_entries entry ON entry.id=item.package_allocation_entry_id
        LEFT JOIN wms.package_allocation_source_lines alloc ON alloc.id=entry.package_allocation_source_line_id
        LEFT JOIN LATERAL (
          SELECT count(*)::integer AS matches,min(split_item.id) AS source_id
          FROM wms.outbound_shipment_items split_item
          JOIN wms.outbound_shipments split_header ON split_header.id=split_item.shipment_id
          WHERE (split_item.id=alloc.source_wms_shipment_item_id OR split_item.split_root_shipment_item_id=alloc.source_wms_shipment_item_id)
            AND split_item.tracking_id=package.provider_physical_shipment_id
            AND split_header.external_fulfillment_id='shipstation_shipment:'||package.provider_physical_shipment_id
            AND BTRIM(split_header.tracking_number)=BTRIM(package.tracking_number)
            AND split_item.qty=item.quantity_shipped AND split_item.order_item_id=item.wms_order_item_id
            AND split_item.product_variant_id=item.product_variant_id
        ) split_match ON TRUE
        LEFT JOIN wms.outbound_shipment_items source ON source.id=COALESCE(item.legacy_wms_shipment_item_id,
          item.label_replacement_source_item_id,
          CASE WHEN EXISTS(SELECT 1 FROM wms.outbound_shipment_items child
            WHERE child.split_root_shipment_item_id=alloc.source_wms_shipment_item_id AND child.id<>alloc.source_wms_shipment_item_id)
            THEN CASE WHEN split_match.matches=1 THEN split_match.source_id ELSE NULL END
            ELSE alloc.source_wms_shipment_item_id END)
        LEFT JOIN wms.outbound_shipments header ON header.id=source.shipment_id
      )
      SELECT (SELECT COALESCE(sum(picked_qty::bigint),0)::text FROM picked) AS total_picked_units,
        (SELECT COALESCE(jsonb_agg(summary ORDER BY cohort),'[]'::jsonb) FROM (
          SELECT cohort,count(*)::integer AS rows,count(DISTINCT order_item_id)::integer AS lines,
            COALESCE(sum(quantity_shipped),0)::text AS physical_units FROM evidence GROUP BY cohort) summary) AS cohorts,
        (SELECT COALESCE(jsonb_agg(sample),'[]'::jsonb) FROM (
          SELECT * FROM evidence ORDER BY (cohort<>'requires_exact_source_preview'),order_item_id,physical_id LIMIT $1) sample) AS samples`, [limit])).rows[0];
    return { status: "discovery_only", ...result, note: "Physical units are not picked units; lines may occur in multiple cohorts. Exact source preview is mandatory." };
  } finally {
    try { await client.query("ROLLBACK"); } finally { client.release(); }
  }
}
