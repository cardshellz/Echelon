import { z } from "zod";
import { assertShipmentNotRetiredPg } from "../../inventory-planning/cutover-retired-work.api";
import { exactCarrierPickCorrectionWaitPredicate } from "../carrier-dispatch-correction-read.api";
import { WMS_WAREHOUSE_STATUS_VALUES } from "@shared/enums/order-status";
import { canonicalClaimDispatchCommandSchema, canonicalClaimDispatchEvidenceSchema, type CanonicalClaimDispatchEvidence } from "@shared/types/inventory-availability-dispatch";
import type { CanonicalClaimDispatchSourceOwner } from "../../inventory-planning/inventory-availability-dispatch.port.api";
import type { CanonicalClaimDispatchSourcePreparationOwner, CanonicalClaimDispatchPreparedSource } from "../../inventory-planning/inventory-availability-dispatch-source-command.port.api";
import { canonicalClaimDispatchSourceRequestSchema, assertCommittedPartitionSiblingDispatchPg } from "../../inventory-planning/inventory-availability-dispatch-source-command.api";
import { readHistoricalPostRefundSource, type ReviewedPostRefundCarrier } from "./reviewed-historical-post-refund-source";
import { readHistoricalShipStationClosedSource } from "./reviewed-historical-shipstation-closed-source";
import type { ReviewedShipStationClosedOrder } from "@shared/types/reviewed-shipstation-closed-order";
import { readHistoricalConfirmedProviderSource, type ReviewedConfirmedProviderCarrier } from "./reviewed-historical-confirmed-provider-source";
import type { ReviewedShipStationConfirmedSource } from "@shared/types/reviewed-shipstation-confirmed-source";

const id = z.number().int().positive().max(2_147_483_647);
const bigintId = z.string().regex(/^[1-9][0-9]{0,18}$/);
const orderSchema = z.object({ id, warehouse_id: id.nullable(), warehouse_status: z.enum(WMS_WAREHOUSE_STATUS_VALUES),
  on_hold: z.union([z.literal(0), z.literal(1)]), order_edit_operation_id: z.string().uuid().nullish(), cancelled: z.boolean() }).strict();
const itemSchema = z.object({ id, order_id: id, product_id: id.nullable(),
  status: z.enum(["pending", "in_progress", "short", "completed", "cancelled"]),
  on_hold: z.boolean(), requires_shipping: z.union([z.literal(0), z.literal(1)]) }).strict();
const headerSchema = z.object({ id, order_id: id.nullable(), status: z.string().nullable(), held: z.boolean(),
  requires_review: z.boolean(), shipment_purpose: z.string(), replaces_shipment_id: id.nullable(), cancelled: z.boolean(), voided: z.boolean() }).strict();
const sourceSchema = z.object({ id, shipment_id: id, order_item_id: id.nullable(), product_variant_id: id.nullable(),
  qty: z.number().int(), from_location_id: id.nullable(), shipment_item_purpose: z.string(),
  replacement_for_order_item_id: id.nullable(), correction_for_shipment_item_id: id.nullable(), provider_membership_state: z.string() }).strict();
const physicalIdentitySchema = z.object({ id: bigintId, physical_shipment_id: bigintId }).strict();
const physicalHeaderSchema = z.object({ id: bigintId, status: z.string() }).strict();
const physicalItemSchema = physicalIdentitySchema.extend({ legacy_wms_shipment_item_id: id.nullable(),
  wms_order_item_id: id.nullable(), product_variant_id: id.nullable(), quantity_shipped: z.number().int(),
  shipment_item_purpose: z.string(), replacement_for_order_item_id: id.nullable(),
  correction_for_physical_shipment_item_id: bigintId.nullable(), package_allocation_entry_id: bigintId.nullable() }).strict();

export class WmsCanonicalClaimDispatchSourceError extends Error {
  readonly classification = "permanent";
  constructor(readonly code: string, message: string, readonly context: Readonly<Record<string, unknown>> = {}) {
    super(message); this.name = "WmsCanonicalClaimDispatchSourceError";
  }
}
function requireFact(condition: boolean, code: string, message: string): asserts condition {
  if (!condition) throw new WmsCanonicalClaimDispatchSourceError(code, message);
}
function parse<T>(schema: z.ZodType<T>, value: unknown, entity: string): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new WmsCanonicalClaimDispatchSourceError("WMS_DISPATCH_EVIDENCE_INVALID",
    "WMS dispatch evidence is missing or violates its strict contract", { entity, issues: result.error.issues });
  return result.data;
}

/**
 * Locked WMS source facts, not caller-supplied dispatch authority. The caller owns
 * one SERIALIZABLE read-write transaction and must retry it in full on 40001.
 * Lock order: order -> item -> source header -> source item -> physical header
 * -> physical item. The only inventory read is the exact retired-work registry;
 * no balance, warehouse, catalog or OMS owner facts are inferred here.
 * Persisted source bin identity is mandatory; historical last-pick/primary-bin
 * fallbacks from the legacy ship path are deliberately not authorizing evidence.
 */
export class WmsCanonicalClaimDispatchSourceOwner implements CanonicalClaimDispatchSourceOwner, CanonicalClaimDispatchSourcePreparationOwner {
  /** Explicit repair mode never activates automatically in the shipment scheduler. */
  constructor(private readonly reviewedHistorical = false,
    private readonly allowHistoricalSiblingWait = false,
    private readonly allowHistoricalPartitionMember = false,
    private readonly allowHistoricalPostRefundCancelledSource = false,
    private readonly reviewedShipStationClosedOrder?: ReviewedShipStationClosedOrder,
    private readonly reviewedShipStationConfirmedSource?: ReviewedShipStationConfirmedSource,
    private readonly allowConfirmedCancelledProjection = false) {}

  async historicalProof(client: Parameters<CanonicalClaimDispatchSourceOwner["lockDispatchSource"]>[0]["client"],
    command: import("@shared/types/inventory-availability-dispatch").CanonicalClaimDispatchCommand, locked: boolean) {
    if (this.reviewedShipStationClosedOrder) {
      requireFact(this.reviewedHistorical && !this.allowHistoricalPostRefundCancelledSource && !this.allowHistoricalPartitionMember
        && command.physicalShipmentId === null && command.physicalShipmentItemId === null,
        "HISTORICAL_SHIPSTATION_CLOSED_SOURCE_UNPROVEN", "Provider closure must not be represented as a physical shipment");
      const shipStationClosedOrder=await readHistoricalShipStationClosedSource(client,command,this.reviewedShipStationClosedOrder,locked);
      return {shipStationClosedOrder,allocation:null,partition:null};
    }
    requireFact(this.reviewedHistorical && command.physicalShipmentId !== null && command.physicalShipmentItemId !== null,
      "HISTORICAL_DISPATCH_PHYSICAL_MISSING", "Reviewed historical dispatch requires exact physical identity");
    const ids = { sourceShipmentItemId: command.sourceShipmentItemId,
      orderItemId: command.orderItemId, productVariantId: command.productVariantId,
      physicalShipmentItemId: command.physicalShipmentItemId, physicalShipmentId: command.physicalShipmentId,
      quantity: Number(command.quantity) };
    if (this.allowHistoricalPostRefundCancelledSource) {
      const postRefundCancelledSource=await readHistoricalPostRefundSource(client,ids,locked);
      const proof=await assertWholeCarrierConfirmedPhysicalSource(client,ids,locked,true,false,postRefundCancelledSource.carrier);
      return {...proof,partition:null,shipmentReview:null,postRefundCancelledSource};
    }
    if (this.reviewedShipStationConfirmedSource) {
      requireFact(!this.allowHistoricalPartitionMember && !this.allowHistoricalPostRefundCancelledSource && !this.reviewedShipStationClosedOrder,
        "HISTORICAL_CONFIRMED_PROVIDER_SOURCE_UNPROVEN", "Physical provider review must be an explicit whole source");
      const shipStationConfirmedSource=await readHistoricalConfirmedProviderSource(client,ids,this.reviewedShipStationConfirmedSource,locked,this.allowConfirmedCancelledProjection);
      const proof=await assertWholeCarrierConfirmedPhysicalSource(client,ids,locked,true,false,undefined,shipStationConfirmedSource.carrier);
      const shipmentReview=await assertHistoricalShipmentReviewMapping(client,ids.sourceShipmentItemId,ids.physicalShipmentItemId);
      return {...proof,partition:null,shipmentReview,shipStationConfirmedSource};
    }
    if (this.allowHistoricalPartitionMember) {
      const proof = await readHistoricalPartitionMember(client, ids, locked);
      requireFact(proof.target.physicalShipmentItemId === command.physicalShipmentItemId && proof.target.physicalShipmentId === command.physicalShipmentId,
        "WMS_DISPATCH_SPLIT_IDENTITY_CHANGED", "Partition member no longer maps to the reviewed physical package");
      return { ...proof, allocation: proof.target.allocation, partition: proof.members,
        partitionMemberPolicy: "historical_partition_member_custody_v1" };
    }
    const children = await client.query("SELECT id FROM wms.outbound_shipment_items WHERE split_root_shipment_item_id=$1 AND id<>$1 LIMIT 1", [command.sourceShipmentItemId]);
    if (children.rows.length) {
      const proof = await readRootPartition(client, ids, locked, true);
      requireFact(proof.target.physicalShipmentItemId === command.physicalShipmentItemId && proof.target.physicalShipmentId === command.physicalShipmentId,
        "WMS_DISPATCH_SPLIT_IDENTITY_CHANGED", "Root source no longer maps to the reviewed physical package");
      return { ...proof, allocation: proof.target.allocation, partition: proof.members };
    }
    const proof = await assertWholeCarrierConfirmedPhysicalSource(client, ids, locked, true, this.allowHistoricalSiblingWait);
    const shipmentReview = await assertHistoricalShipmentReviewMapping(client, ids.sourceShipmentItemId, ids.physicalShipmentItemId);
    return { ...proof, partition: null, shipmentReview };
  }

  previewSourceForPreparation(input: Parameters<CanonicalClaimDispatchSourcePreparationOwner["lockSourceForPreparation"]>[0]):
    Promise<CanonicalClaimDispatchPreparedSource> {
    return this.readSourceForPreparation(input, false);
  }
  async lockDispatchSource(input: Parameters<CanonicalClaimDispatchSourceOwner["lockDispatchSource"]>[0]):
    Promise<Omit<CanonicalClaimDispatchEvidence["source"], "dispatchedQuantity">> {
    const command = parse(canonicalClaimDispatchCommandSchema, input.command, "command");
    const { orderId, orderItemId, outboundShipmentId, sourceShipmentItemId, productVariantId, quantity, actor, reason } = command;
    const source = await this.lockSourceForPreparation({ client: input.client,
      request: { orderId, orderItemId, outboundShipmentId, sourceShipmentItemId, productVariantId, quantity, actor, reason } });
    requireFact(source.warehouseId === command.warehouseId && source.warehouseLocationId === command.warehouseLocationId,
      "WMS_DISPATCH_IDENTITY_MISMATCH", "Order warehouse or persisted source bin differs from the exact command");
    requireFact(source.physicalShipmentId === command.physicalShipmentId && source.physicalShipmentItemId === command.physicalShipmentItemId,
      "WMS_DISPATCH_PHYSICAL_CONFLICT", "Existing physical shipment identity must be bound to the command");
    return { ...source, warehouseLocationId: command.warehouseLocationId };
  }

  async lockSourceForPreparation(input: Parameters<CanonicalClaimDispatchSourcePreparationOwner["lockSourceForPreparation"]>[0]):
    Promise<CanonicalClaimDispatchPreparedSource> {
    return this.readSourceForPreparation(input, true);
  }

  private async readSourceForPreparation(input: Parameters<CanonicalClaimDispatchSourcePreparationOwner["lockSourceForPreparation"]>[0],
    locked: boolean): Promise<CanonicalClaimDispatchPreparedSource> {
    const command = parse(canonicalClaimDispatchSourceRequestSchema, input.request, "sourceRequest");
    const { client } = input;
    const lock = locked ? " FOR UPDATE" : "";
    const settings = await client.query("SELECT current_setting('transaction_isolation') AS isolation, current_setting('transaction_read_only') AS read_only");
    requireFact(settings.rows.length === 1 && settings.rows[0].isolation === "serializable" && settings.rows[0].read_only === (locked ? "off" : "on"),
      "WMS_DISPATCH_TRANSACTION_REQUIRED", "Dispatch source requires the caller's matching SERIALIZABLE transaction");

    const order = parse(orderSchema, (await client.query(`SELECT id, warehouse_id, warehouse_status, on_hold, order_edit_operation_id,
      (cancelled_at IS NOT NULL) AS cancelled FROM wms.orders WHERE id=$1${lock}`, [command.orderId])).rows[0], "order");
    requireFact(order.id === command.orderId && order.warehouse_id !== null,
      "WMS_DISPATCH_IDENTITY_MISMATCH", "Order must belong to an explicit dispatch warehouse");
    requireFact(!order.cancelled && order.warehouse_status !== "cancelled", "WMS_DISPATCH_CANCELLED", "Cancelled orders cannot dispatch picked custody");
    requireFact(order.on_hold === 0 && order.order_edit_operation_id == null && order.warehouse_status !== "on_hold", "WMS_DISPATCH_HELD", "The order is held");
    requireFact(!["exception", "awaiting_3pl"].includes(order.warehouse_status), "WMS_DISPATCH_NOT_AUTHORIZED", "Order requires review or external custody authority");

    if (this.reviewedHistorical) requireFact(["shipped", "completed"].includes(order.warehouse_status),
      "HISTORICAL_DISPATCH_ORDER_NOT_TERMINAL", "Historical settlement cannot touch current warehouse work");

    const item = parse(itemSchema, (await client.query(`SELECT id, order_id, product_id, status, on_hold, requires_shipping
      FROM wms.order_items WHERE id=$1${lock}`, [command.orderItemId])).rows[0], "orderItem");
    // Legacy product_id may be a base-product ID, a variant ID, or null:
    // claim.repository.loadOrder resolves SKU and accepts both identities, while
    // persistCanonicalWmsPickProgress never rewrites this historical hint. The
    // exact variant is the source variant plus the caller's locked claim target.
    requireFact(item.id === command.orderItemId && item.order_id === command.orderId,
      "WMS_DISPATCH_IDENTITY_MISMATCH", "Order item does not belong to this exact order");
    requireFact(item.status !== "cancelled", "WMS_DISPATCH_CANCELLED", "Cancelled order items cannot dispatch picked custody");
    requireFact(!item.on_hold, "WMS_DISPATCH_HELD", "The order item is held");
    requireFact(item.requires_shipping === 1, "WMS_DISPATCH_NOT_AUTHORIZED", "Nonshipping items cannot dispatch physical custody");

    const header = parse(headerSchema, (await client.query(`SELECT id, order_id, status, held, requires_review, shipment_purpose,
      replaces_shipment_id, (cancelled_at IS NOT NULL) AS cancelled, (voided_at IS NOT NULL) AS voided
      FROM wms.outbound_shipments WHERE id=$1${lock}`, [command.outboundShipmentId])).rows[0], "shipment");
    requireFact(header.id === command.outboundShipmentId && header.order_id === command.orderId,
      "WMS_DISPATCH_IDENTITY_MISMATCH", "Source shipment belongs to another order");
    await assertShipmentNotRetiredPg(client, command.outboundShipmentId, command.sourceShipmentItemId);
    // Only the explicit historical cancelled-projection policy can preserve an
    // old pre-label hold. The exact owner proof below establishes chronology,
    // order/line authority and later physical custody without releasing the hold.
    requireFact(!header.held || (this.reviewedHistorical&&this.allowConfirmedCancelledProjection&&
      !!this.reviewedShipStationConfirmedSource&&header.status==="cancelled"),
      "WMS_DISPATCH_HELD", "The source shipment is held");
    const postRefundCancelled=this.reviewedHistorical&&this.allowHistoricalPostRefundCancelledSource&&
      !this.allowHistoricalPartitionMember&&header.status==="cancelled"&&header.cancelled&&!header.requires_review;
    requireFact(!this.allowHistoricalPostRefundCancelledSource||postRefundCancelled,"WMS_DISPATCH_NOT_AUTHORIZED",
      "Explicit post-refund repair requires the cancelled historical source");
    const providerClosed=this.reviewedHistorical&&this.reviewedShipStationClosedOrder!==undefined&&!this.allowHistoricalPartitionMember&&!this.allowHistoricalPostRefundCancelledSource&&header.status==="queued"&&!header.cancelled&&!header.requires_review;
    requireFact(!this.reviewedShipStationClosedOrder||providerClosed,"HISTORICAL_SHIPSTATION_CLOSED_SOURCE_UNPROVEN","Provider closure requires the sole queued legacy header");
    const confirmedCancelled=this.reviewedHistorical&&this.allowConfirmedCancelledProjection&&!!this.reviewedShipStationConfirmedSource&&
      header.status==="cancelled"&&header.cancelled&&!header.requires_review;
    requireFact(!this.reviewedShipStationConfirmedSource||(this.reviewedHistorical&&!this.allowHistoricalPartitionMember&&
      !this.allowHistoricalPostRefundCancelledSource&&!this.reviewedShipStationClosedOrder&&
      (this.allowConfirmedCancelledProjection?confirmedCancelled:header.status==="shipped")),
      "HISTORICAL_CONFIRMED_PROVIDER_SOURCE_UNPROVEN", "Confirmed provider review requires exact historical physical source state");
    requireFact((providerClosed||postRefundCancelled||confirmedCancelled||(header.status === "shipped" && !header.cancelled && (!header.requires_review || this.reviewedHistorical))) && !header.voided
      && header.shipment_purpose === "customer_fulfillment" && header.replaces_shipment_id === null,
    "WMS_DISPATCH_NOT_AUTHORIZED", "Dispatch requires an unheld, shipped customer source without cancellation, replacement or review");

    const source = parse(sourceSchema, (await client.query(`SELECT id, shipment_id, order_item_id, product_variant_id, qty,
      from_location_id, shipment_item_purpose, replacement_for_order_item_id, correction_for_shipment_item_id, provider_membership_state
      FROM wms.outbound_shipment_items WHERE id=$1${lock}`, [command.sourceShipmentItemId])).rows[0], "sourceItem");
    requireFact(source.id === command.sourceShipmentItemId && source.shipment_id === command.outboundShipmentId
      && source.order_item_id === command.orderItemId && source.product_variant_id === command.productVariantId,
    "WMS_DISPATCH_IDENTITY_MISMATCH", "Source identity differs from the exact command");
    requireFact(source.qty > 0 && String(source.qty) === command.quantity, "WMS_DISPATCH_QUANTITY_MISMATCH", "Dispatch must consume the complete positive source row quantity");
    requireFact(source.shipment_item_purpose === "customer_fulfillment" && source.replacement_for_order_item_id === null
      && source.correction_for_shipment_item_id === null && source.provider_membership_state === "authoritative",
    "WMS_DISPATCH_NOT_AUTHORIZED", "Source requires authoritative ordinary customer membership without replacement or correction");

    // Source FOR UPDATE fences direct physical source insertion. Allocated
    // physical rows use a different immutable FK, so resolve every provenance
    // type here and lock the selected current group before authorizing. Never
    // treat a NULL legacy pointer as absence of physical shipment evidence.
    const physicalRows = await client.query(`SELECT id::text, physical_shipment_id::text
        FROM (
          SELECT item.id,item.physical_shipment_id FROM wms.physical_shipment_items item WHERE item.legacy_wms_shipment_item_id=$1
          UNION ALL
          SELECT item.id,item.physical_shipment_id FROM wms.physical_shipment_items item WHERE item.label_replacement_source_item_id=$1
          UNION ALL
          SELECT item.id,item.physical_shipment_id FROM wms.package_allocation_source_lines allocation
          JOIN wms.package_allocation_group_source_lines membership ON membership.package_allocation_source_line_id=allocation.id
          JOIN wms.package_allocation_plans plan ON plan.package_allocation_group_id=membership.package_allocation_group_id
          JOIN wms.package_allocation_entries entry ON entry.package_allocation_plan_id=plan.id
            AND entry.package_allocation_source_line_id=allocation.id
          JOIN wms.physical_shipment_items item ON item.package_allocation_entry_id=entry.id
          WHERE allocation.source_wms_shipment_item_id=$1
        ) physical ORDER BY id LIMIT 2`, [source.id]);
    // Never choose the first physical row: the unposted retained root can be
    // the last package. The safe narrow normal and historical slice requires
    // an explicit partition and existing immutable receipts for all siblings.
    let partitioned = false;
    requireFact(!postRefundCancelled||physicalRows.rows.length===1,"WMS_DISPATCH_PHYSICAL_CONFLICT",
      "Post-refund repair cannot reconstruct split package custody");
    if (this.reviewedHistorical && this.allowHistoricalPartitionMember) {
      const partition = await readHistoricalPartitionMember(client, {
        sourceShipmentItemId:source.id,orderItemId:item.id,productVariantId:command.productVariantId,quantity:source.qty,
      },locked);
      // A child may have no direct physical pointer because the immutable
      // allocation belongs to its root. Any independent child pointer is
      // conflict evidence, not another candidate to choose from.
      requireFact(source.id===partition.rootId ? physicalRows.rows.length>1 : physicalRows.rows.length===0,
        "WMS_DISPATCH_SPLIT_IDENTITY_CHANGED", "Partition member has ambiguous independent physical ownership");
      physicalRows.rows=[{id:partition.target.physicalShipmentItemId,physical_shipment_id:partition.target.physicalShipmentId}];
      partitioned=true;
    } else if (physicalRows.rows.length > 1) {
      const partition = await readRootPartition(client, {
        sourceShipmentItemId: source.id, orderItemId: item.id, productVariantId: command.productVariantId, quantity: source.qty,
      }, locked, this.reviewedHistorical);
      if (!this.reviewedHistorical) {
        for (const member of partition.members) {
          if (member.sourceShipmentItemId === source.id) continue;
          await assertCommittedPartitionSiblingDispatchPg(client, {
            orderId: command.orderId, orderItemId: command.orderItemId, productVariantId: command.productVariantId,
            outboundShipmentId: member.outboundShipmentId, sourceShipmentItemId: member.sourceShipmentItemId,
            quantity: String(member.quantity), actor: command.actor, reason: command.reason,
          }, member, locked);
        }
      }
      physicalRows.rows = [{ id: partition.target.physicalShipmentItemId, physical_shipment_id: partition.target.physicalShipmentId }];
      partitioned = true;
    }
    requireFact(physicalRows.rows.length <= 1, "WMS_DISPATCH_PHYSICAL_CONFLICT", "Multiple physical items claim the same source; split-source partition requires review");
    requireFact(!this.reviewedShipStationConfirmedSource||(this.reviewedHistorical&&!partitioned&&!providerClosed&&!postRefundCancelled),
      "HISTORICAL_CONFIRMED_PROVIDER_SOURCE_UNPROVEN", "Confirmed provider review requires one whole, nonpartitioned physical source");
    if(providerClosed) {
      requireFact(physicalRows.rows.length===0&&source.from_location_id!==null,"HISTORICAL_SHIPSTATION_CLOSED_SOURCE_UNPROVEN","Provider closure cannot infer a source bin or bypass physical custody");
      await readHistoricalShipStationClosedSource(client,command,this.reviewedShipStationClosedOrder!,locked);
    } else if (this.reviewedHistorical) requireFact(physicalRows.rows.length === 1,
      "HISTORICAL_DISPATCH_PHYSICAL_MISSING", "Historical settlement requires one exact persisted physical item");
    let physicalQuantity: string | null = null;
    let physicalShipmentId: string | null = null;
    let physicalShipmentItemId: string | null = null;
    if (physicalRows.rows.length !== 0) {
      const identity = parse(physicalIdentitySchema, physicalRows.rows[0], "physicalIdentity");
      physicalShipmentId = identity.physical_shipment_id;
      physicalShipmentItemId = identity.id;
      const physicalHeader = parse(physicalHeaderSchema, (await client.query(`SELECT id::text AS id, status
        FROM wms.physical_shipments WHERE id=$1::bigint${lock}`, [identity.physical_shipment_id])).rows[0], "physicalShipment");
      const physicalItem = parse(physicalItemSchema, (await client.query(`SELECT id::text AS id, physical_shipment_id::text AS physical_shipment_id,
        legacy_wms_shipment_item_id, wms_order_item_id, product_variant_id, quantity_shipped, shipment_item_purpose,
        replacement_for_order_item_id, correction_for_physical_shipment_item_id::text AS correction_for_physical_shipment_item_id,
        package_allocation_entry_id::text AS package_allocation_entry_id
        FROM wms.physical_shipment_items WHERE id=$1::bigint${lock}`, [identity.id])).rows[0], "physicalItem");
      requireFact(physicalHeader.id === identity.physical_shipment_id && physicalHeader.status === "shipped"
        && physicalItem.id === identity.id && physicalItem.physical_shipment_id === physicalHeader.id
        && ((physicalItem.legacy_wms_shipment_item_id === source.id && physicalItem.package_allocation_entry_id === null)
          || (physicalItem.legacy_wms_shipment_item_id === null && physicalItem.package_allocation_entry_id !== null))
        && physicalItem.wms_order_item_id === item.id
        && physicalItem.product_variant_id === command.productVariantId && physicalItem.quantity_shipped === source.qty
        && physicalItem.shipment_item_purpose === "customer_fulfillment" && physicalItem.replacement_for_order_item_id === null
        && physicalItem.correction_for_physical_shipment_item_id === null,
      "WMS_DISPATCH_PHYSICAL_CONFLICT", "Physical source lineage, purpose, state or quantity does not match the complete outbound source");
      // Migration182's adjustment validator takes this same physical item lock.
      // Read after locking; do not use the positive-only effective view, which
      // hides fully corrected items. Correction reconciliation is a separate path.
      const adjustments = await client.query("SELECT physical_shipment_item_id FROM wms.physical_shipment_item_quantity_adjustments WHERE physical_shipment_item_id=$1::bigint LIMIT 1", [identity.id]);
      requireFact(adjustments.rows.length === 0, "WMS_DISPATCH_PHYSICAL_CORRECTION", "Corrected physical evidence needs explicit inventory reconciliation before dispatch");
      if (!partitioned && (this.reviewedHistorical || physicalItem.package_allocation_entry_id !== null)) {
        const ids={sourceShipmentItemId: source.id, orderItemId: item.id, productVariantId: command.productVariantId,
          physicalShipmentItemId: identity.id, physicalShipmentId: identity.physical_shipment_id, quantity: source.qty};
        const postRefundProof=postRefundCancelled?await readHistoricalPostRefundSource(client,ids,locked):undefined;
        const confirmedProof=this.reviewedShipStationConfirmedSource?await readHistoricalConfirmedProviderSource(client,ids,this.reviewedShipStationConfirmedSource,locked,this.allowConfirmedCancelledProjection):undefined;
        await assertWholeCarrierConfirmedPhysicalSource(client,ids,locked,this.reviewedHistorical,
          postRefundCancelled||confirmedProof?false:this.allowHistoricalSiblingWait,postRefundProof?.carrier,confirmedProof?.carrier);
      }
      // The ordinary header guard remains fail-closed. Historical mode may
      // settle only independently proven shipped custody, never clear a flag
      // or authorize a provider action. The partition path checks every member.
      if (header.requires_review && !partitioned) {
        await assertHistoricalShipmentReviewMapping(client, source.id, physicalItem.id);
      }
      physicalQuantity = String(physicalItem.quantity_shipped);
    }
    const preparedSourceSchema = canonicalClaimDispatchEvidenceSchema.shape.source.innerType().extend({ warehouseLocationId: id.nullable() })
      .superRefine((value, context) => {
        if ((value.physicalShipmentId === null) !== (value.physicalShipmentItemId === null)
          || (value.physicalShipmentItemId === null) !== (value.physicalShipmentItemQuantity === null)) {
          context.addIssue({ code: "custom", message: "Prepared physical source must carry an exact identity and quantity pair" });
        }
      });
    const result = parse(preparedSourceSchema, {
      orderId: order.id, orderItemId: item.id, warehouseId: order.warehouse_id, warehouseLocationId: source.from_location_id,
      productVariantId: source.product_variant_id, outboundShipmentId: header.id, sourceShipmentItemId: source.id,
      physicalShipmentId, physicalShipmentItemId,
      physicalShipmentItemQuantity: physicalQuantity, quantity: String(source.qty), dispatchedQuantity: "0",
      readiness: "authorized", orderStatus: order.warehouse_status,
    }, "sourceResult");
    const { dispatchedQuantity: _journalOwned, ...facts } = result;
    return facts;
  }

  async bindSourceLocation(input: Parameters<CanonicalClaimDispatchSourcePreparationOwner["bindSourceLocation"]>[0]): Promise<void> {
    const request = parse(canonicalClaimDispatchSourceRequestSchema, input.request, "sourceRequest");
    const locationId = parse(id, input.warehouseLocationId, "warehouseLocationId");
    const settings = (await input.client.query("SELECT current_setting('transaction_isolation') AS isolation, current_setting('transaction_read_only') AS read_only")).rows;
    requireFact(settings.length === 1 && settings[0].isolation === "serializable" && settings[0].read_only === "off",
      "WMS_DISPATCH_TRANSACTION_REQUIRED", "Source bin assignment requires the caller's SERIALIZABLE read-write transaction");
    // The preparation method already owns the order/header/source FOR UPDATE
    // locks. This conditional write can only fill missing evidence, never revise
    // a historical source bin. Its caller must roll back on any later failure.
    const result = await input.client.query(`UPDATE wms.outbound_shipment_items SET from_location_id=$1
      WHERE id=$2 AND shipment_id=$3 AND order_item_id=$4 AND product_variant_id=$5
        AND qty=$6 AND from_location_id IS NULL`,
    [locationId, request.sourceShipmentItemId, request.outboundShipmentId, request.orderItemId, request.productVariantId, request.quantity]);
    requireFact(result.rowCount === 1, "WMS_DISPATCH_SOURCE_BIN_CHANGED", "Exact source bin could not be assigned from proved claim custody");
  }
}
/** Historical read-only discovery and whole-source proof use the same evidence predicate.
 * Static SQL references only known aliases command and event; no runtime interpolation. */
export const reviewedHistoricalCarrierCommandPredicate = `(
  (command.status='succeeded' AND command.last_error_code IS DISTINCT FROM 'HISTORICAL_CUSTODY_EVIDENCE_ONLY')
  OR (command.status='review_required' AND command.lease_owner IS NULL AND command.lease_expires_at IS NULL
    AND (command.last_error_code='CARRIER_DISPATCH_APPLICATION_FAILED' OR (
      command.last_error_code='HISTORICAL_CUSTODY_EVIDENCE_ONLY'
      AND command.source='reviewed_historical_tracking'
      AND command.result_evidence->>'reviewPolicy'='historical_custody_evidence_v1'
      AND command.result_evidence->>'eventHash'=event.event_hash AND event.event_hash ~ '^[a-f0-9]{64}$'
      AND command.result_evidence->>'operator'=command.created_by AND BTRIM(command.created_by)<>''
      AND BTRIM(command.result_evidence->>'reason')<>'' AND command.next_attempt_at IS NULL
      AND command.succeeded_at IS NULL AND command.attempt_count=0 AND command.consecutive_failure_count=0)))
)`;
/**
 * Commercial-label materialization is NOT carrier possession. Only
 * an unadjusted, whole-source, current allocation with positive current carrier
 * evidence is eligible. Never post an aggregate or split source under a guessed
 * physical item identity. The same guard protects normal carrier dispatch and reviewed repair.
 */
export async function assertWholeCarrierConfirmedPhysicalSource(
  client: Parameters<CanonicalClaimDispatchSourceOwner["lockDispatchSource"]>[0]["client"],
  ids: { sourceShipmentItemId: number; orderItemId: number; productVariantId: number;
    physicalShipmentItemId: string; physicalShipmentId: string; quantity: number },
  locked: boolean, historical: boolean, allowHistoricalSiblingWait = false, postRefundCarrier?:ReviewedPostRefundCarrier,
  confirmedProviderCarrier?:ReviewedConfirmedProviderCarrier,
) {
  requireFact(!confirmedProviderCarrier||(historical&&!allowHistoricalSiblingWait&&!postRefundCarrier&&
    ["CARRIER_DISPATCH_PROVIDER_LOOKUP_FAILED","CARRIER_DISPATCH_APPLICATION_FAILED","CARRIER_DISPATCH_PACKAGE_NOT_RESOLVED"].includes(confirmedProviderCarrier.last_error_code)),
    "WMS_DISPATCH_NOT_AUTHORIZED", "Explicit confirmed provider source proof cannot change normal carrier authority");
  requireFact(!postRefundCarrier||(historical&&!allowHistoricalSiblingWait),"WMS_DISPATCH_NOT_AUTHORIZED",
    "The unresolved-package exception is only for explicitly reviewed post-refund history");
  const physical = (await client.query(`SELECT item.package_allocation_entry_id::text AS entry_id,
      item.label_replacement_source_item_id, item.legacy_wms_shipment_item_id, item.shipment_request_item_id::text,
      package.provider, package.provider_physical_shipment_id, package.tracking_number
    FROM wms.physical_shipment_items item JOIN wms.physical_shipments package ON package.id=item.physical_shipment_id
    WHERE item.id=$1 AND package.id=$2`, [ids.physicalShipmentItemId, ids.physicalShipmentId])).rows[0];
  requireFact(!!physical && physical.label_replacement_source_item_id === null,
    "WMS_DISPATCH_REPLACED_SOURCE", "Replacement lineage requires separate explicit reconciliation");
  let allocation: Record<string, unknown> | null = null;
  if (historical) {
    const correction = await client.query(`SELECT id FROM wms.physical_shipment_items
      WHERE correction_for_physical_shipment_item_id=$1 OR replacement_for_order_item_id=$2 LIMIT 1`,
      [ids.physicalShipmentItemId, ids.orderItemId]);
    requireFact(correction.rows.length === 0, "WMS_DISPATCH_PHYSICAL_CORRECTION",
      "Related replacement or correction requires explicit historical reconciliation");
  }
  if (physical.entry_id !== null) {
    const candidates = (await client.query(`SELECT entry.id::text, entry.package_allocation_plan_id::text AS plan_id, entry.quantity, entry.allocation_kind, entry.target_kind,
        source.source_wms_shipment_item_id, source.source_quantity, source.order_item_id, source.product_variant_id,
        source.shipment_item_purpose, source.replacement_for_order_item_id, source.correction_for_shipment_item_id,
        source.shipment_request_item_id::text, plan.outcome, plan.plan_version, grp.current_version,
        current_plan.id::text AS current_plan_id, current_entry.id::text AS current_entry_id,
        current_entry.shipping_provider_label_id::text AS current_label_id,
        binding.provider, binding.provider_physical_shipment_id, entry.shipping_provider_label_id::text,
        (SELECT count(*)::integer FROM wms.package_allocation_entries sibling
          WHERE sibling.package_allocation_plan_id=entry.package_allocation_plan_id
            AND sibling.package_allocation_source_line_id=entry.package_allocation_source_line_id) AS source_entry_count,
        (SELECT count(*)::integer FROM wms.package_allocation_entries current_sibling
          WHERE current_sibling.package_allocation_plan_id=current_plan.id
            AND current_sibling.package_allocation_source_line_id=entry.package_allocation_source_line_id) AS current_source_entry_count
      FROM wms.package_allocation_entries entry
      JOIN wms.package_allocation_source_lines source ON source.id=entry.package_allocation_source_line_id
      JOIN wms.package_allocation_plans plan ON plan.id=entry.package_allocation_plan_id
      JOIN wms.package_allocation_groups grp ON grp.id=entry.package_allocation_group_id
        AND grp.id=plan.package_allocation_group_id
      JOIN wms.package_allocation_plans current_plan ON current_plan.package_allocation_group_id=grp.id
        AND current_plan.plan_version=grp.current_version AND current_plan.outcome='proposed'
      -- Commercial materialization may retain an immutable originating entry
      -- after a carrier-only plan revision. Require exact stable-entry/binding
      -- conservation in the CURRENT plan, not rewriting the original FK.
      JOIN wms.package_allocation_entries current_entry ON current_entry.package_allocation_plan_id=current_plan.id
        AND current_entry.package_allocation_group_id=grp.id
        AND current_entry.package_allocation_source_line_id=entry.package_allocation_source_line_id
        AND current_entry.allocation_key=entry.allocation_key AND current_entry.entry_key=entry.entry_key
        AND current_entry.package_allocation_package_binding_id=entry.package_allocation_package_binding_id
        AND current_entry.quantity=entry.quantity AND current_entry.allocation_kind=entry.allocation_kind
        AND current_entry.target_kind=entry.target_kind
      JOIN wms.package_allocation_package_bindings binding ON binding.id=entry.package_allocation_package_binding_id
        AND binding.package_allocation_group_id=grp.id
      WHERE entry.id=$1 LIMIT 2${locked ? " FOR UPDATE OF grp" : ""}`, [physical.entry_id])).rows;
    allocation = candidates.length === 1 ? candidates[0] : null;
    requireFact(!!allocation && Number(allocation.plan_version) <= Number(allocation.current_version) && allocation.outcome === "proposed"
      && allocation.allocation_kind === "primary_transfer" && allocation.target_kind === "package"
      && allocation.source_entry_count === 1 && allocation.current_source_entry_count === 1 && allocation.quantity === ids.quantity && allocation.source_quantity === ids.quantity
      && allocation.source_wms_shipment_item_id === ids.sourceShipmentItemId && allocation.order_item_id === ids.orderItemId
      && allocation.product_variant_id === ids.productVariantId && allocation.shipment_item_purpose === "customer_fulfillment"
      && allocation.replacement_for_order_item_id === null && allocation.correction_for_shipment_item_id === null
      && (allocation.shipment_request_item_id === null || allocation.shipment_request_item_id === physical.shipment_request_item_id)
      && allocation.provider === physical.provider && allocation.provider_physical_shipment_id === physical.provider_physical_shipment_id,
    "WMS_DISPATCH_ALLOCATION_CONFLICT", "Only a current one-to-one complete primary allocation may settle a legacy source");
  } else requireFact(physical.legacy_wms_shipment_item_id === ids.sourceShipmentItemId,
    "HISTORICAL_DISPATCH_PHYSICAL_MISSING", "No exact direct or primary allocation source exists");

  // During normal dispatch the command is leased/processing, not yet succeeded.
  // A completed command can still provide current positive proof. Independently
  // reviewed history can also repair an unleased application-failed command:
  // its exact persisted carrier match proves possession despite the downstream
  // failure. Pending/running and provider lookup failure are not repair evidence.
  // Commercial label-only records do not authorize custody.
  // Lock the event to fence new FK matches, the label to fence void/supersession,
  // and the command to pin its status until the inventory transaction commits.
  // Only explicit custody-neutral whole-source history can use the confirmed
  // event of a command waiting on a different line. Normal dispatch, partitions
  // and historical header projection never use this admission path.
  const siblingWait = historical && allowHistoricalSiblingWait;
  const historicalPredicate = postRefundCarrier
    ? "(command.id=$4::bigint AND event.event_hash=$5 AND command.status='review_required' AND command.source='carrier_tracking_reconciler' AND command.last_error_code='CARRIER_DISPATCH_PACKAGE_NOT_RESOLVED' AND command.lease_owner IS NULL AND command.lease_expires_at IS NULL)"
    : confirmedProviderCarrier
    ? "(command.id=$4::bigint AND event.event_hash=$5 AND command.status='review_required' AND command.source='carrier_tracking_reconciler' AND command.last_error_code=$6 AND command.lease_owner IS NULL AND command.lease_expires_at IS NULL AND command.next_attempt_at IS NULL AND command.succeeded_at IS NULL)"
    : siblingWait
    ? `(${reviewedHistoricalCarrierCommandPredicate} OR (
        command.status='retry_scheduled' AND command.last_error_code='PICK_CORRECTION_REQUIRED'
        AND command.lease_owner IS NULL AND command.lease_expires_at IS NULL
        AND command.next_attempt_at IS NOT NULL AND command.succeeded_at IS NULL
        AND event.event_hash ~ '^[a-f0-9]{64}$' AND ${exactCarrierPickCorrectionWaitPredicate}))`
    : reviewedHistoricalCarrierCommandPredicate;
  const carrier = await client.query(`SELECT label.id::text AS label_id, event.id::text AS event_id, command.id::text AS command_id, command.status, command.last_error_code,
      ${siblingWait ? "CASE WHEN command.status='retry_scheduled' THEN event.event_hash END AS sibling_event_hash, CASE WHEN command.status='retry_scheduled' THEN matched.id::text END AS sibling_match_id," : ""}
      CASE WHEN command.last_error_code='HISTORICAL_CUSTODY_EVIDENCE_ONLY' THEN event.event_hash END AS reviewed_event_hash,
      CASE WHEN command.last_error_code='HISTORICAL_CUSTODY_EVIDENCE_ONLY' THEN command.result_evidence END AS reviewed_evidence
    FROM wms.shipping_provider_labels label
    JOIN wms.carrier_dispatch_commands command ON command.shipping_provider_label_id=label.id
    JOIN wms.carrier_tracking_events event ON event.id=command.carrier_tracking_event_id
    JOIN wms.carrier_tracking_event_matches matched ON matched.carrier_tracking_event_id=event.id
      AND matched.shipping_provider_label_id=label.id AND matched.match_status='matched'
    WHERE label.provider=$1 AND label.provider_label_id=$2 AND label.tracking_number=$3
      AND label.label_status='active' AND label.voided_at IS NULL AND label.label_direction='outbound'
      AND event.dispatch_evidence='confirmed'
      AND event.normalized_tracking_number=label.normalized_tracking_number
      AND ${historical ? historicalPredicate :
        "(command.status='succeeded' OR (command.status='processing' AND command.lease_expires_at>NOW())) AND command.last_error_code IS DISTINCT FROM 'HISTORICAL_CUSTODY_EVIDENCE_ONLY'"}
      AND matched.id=(SELECT current_match.id FROM wms.carrier_tracking_event_matches current_match
        WHERE current_match.carrier_tracking_event_id=event.id ORDER BY current_match.created_at DESC,current_match.id DESC LIMIT 1)
    ORDER BY event.id LIMIT 2${locked ? " FOR UPDATE OF label,event,command" : ""}`,
  [physical.provider, physical.provider_physical_shipment_id, physical.tracking_number,
    ...(postRefundCarrier?[postRefundCarrier.command_id,postRefundCarrier.event_hash]:confirmedProviderCarrier?
      [confirmedProviderCarrier.command_id,confirmedProviderCarrier.event_hash,confirmedProviderCarrier.last_error_code]:[])]);
  requireFact(carrier.rows.length === 1, "WMS_DISPATCH_CARRIER_PROOF_REQUIRED",
    "Commercial shipment or label is not enough: one exact current matched carrier possession event is required");
  requireFact(allocation === null || ((allocation.shipping_provider_label_id === null
    || allocation.shipping_provider_label_id === carrier.rows[0].label_id) &&
    (allocation.current_label_id === null || allocation.current_label_id === carrier.rows[0].label_id)),
  "WMS_DISPATCH_ALLOCATION_CONFLICT", "Allocated label and carrier proof differ");
  const { reviewed_event_hash, reviewed_evidence, sibling_event_hash, sibling_match_id, ...carrierIdentity } = carrier.rows[0];
  let siblingCorrectionEvidence: Record<string, unknown> | null = null;
  if (siblingWait && carrierIdentity.status === "retry_scheduled") {
    // Bind one open correction on a DIFFERENT ordinary line of this exact
    // package and WMS order. Lock the correction and member after the owning
    // order/package/command locks. Settlement never changes either of them.
    const blocked = await client.query(`SELECT correction.id AS correction_id, correction.revision, correction.state,
        correction.physical_shipment_id::text AS correction_package_id, correction.declared_quantity,
        sibling.id::text AS physical_item_id, sibling.wms_order_item_id AS order_item_id,
        sibling.quantity_shipped, sibling.product_variant_id, sibling.shipment_item_purpose,
        sibling.replacement_for_order_item_id, sibling.correction_for_physical_shipment_item_id::text,
        sibling.label_replacement_source_item_id, sibling_line.order_id AS sibling_order_id,
        target_line.order_id AS target_order_id,
        EXISTS(SELECT 1 FROM wms.physical_shipment_item_quantity_adjustments adj WHERE adj.physical_shipment_item_id=sibling.id) AS adjusted
      FROM wms.physical_shipment_items sibling
      JOIN wms.order_items sibling_line ON sibling_line.id=sibling.wms_order_item_id
      JOIN wms.order_items target_line ON target_line.id=$2
      JOIN wms.pick_corrections correction ON correction.order_item_id=sibling.wms_order_item_id
        AND correction.state<>'resolved'
      WHERE sibling.physical_shipment_id=$1
        AND NOT EXISTS(SELECT 1 FROM wms.physical_shipment_items other
          LEFT JOIN wms.order_items other_line ON other_line.id=other.wms_order_item_id
          WHERE other.physical_shipment_id=$1 AND other_line.order_id IS DISTINCT FROM target_line.order_id)
      ORDER BY sibling.id,correction.id LIMIT 2${locked ? " FOR UPDATE OF sibling,correction" : ""}`,
      [ids.physicalShipmentId,ids.orderItemId]);
    requireFact(!blocked.rows.some((row) => row.order_item_id === ids.orderItemId),
      "PICK_CORRECTION_REQUIRED", "The target line itself is waiting for a corrective pick");
    const sibling = blocked.rows[0];
    requireFact(blocked.rows.length === 1 && sibling.order_item_id !== ids.orderItemId
      && sibling.physical_item_id !== ids.physicalShipmentItemId
      && sibling.correction_package_id === ids.physicalShipmentId
      && sibling.sibling_order_id === sibling.target_order_id
      && ["confirmation_required","picking_required"].includes(sibling.state)
      && sibling.declared_quantity > 0 && sibling.quantity_shipped > 0
      && sibling.shipment_item_purpose === "customer_fulfillment"
      && sibling.replacement_for_order_item_id === null && sibling.correction_for_physical_shipment_item_id === null
      && sibling.label_replacement_source_item_id === null && !sibling.adjusted
      && typeof sibling_event_hash === "string" && /^[a-f0-9]{64}$/.test(sibling_event_hash) && typeof sibling_match_id === "string",
    "WMS_DISPATCH_SIBLING_CORRECTION_PROOF_REQUIRED", "Carrier retry is not independently proven to wait on exactly one other current line of this package and order");
    siblingCorrectionEvidence = { policy:"historical_custody_sibling_correction_wait_v1",
      eventHash:sibling_event_hash, matchId:sibling_match_id, sibling };
  }
  return { physical, allocation, carrier: carrierIdentity,
    ...(siblingCorrectionEvidence ? { siblingCorrectionEvidence } : {}),
    ...(reviewed_event_hash ? { reviewedCarrierEvidence: { eventHash: reviewed_event_hash, evidence: reviewed_evidence } } : {}) };
}

/**
 * A historical review flag is not proof that carrier custody is outstanding.
 * Admit only the three known historical provider/control-plane reasons and
 * require the exact repaired/current provider mapping of this shipped source.
 * Caller already locks WMS source/header and physical rows in dispatch order.
 * Carrier, current allocation, complete commercial line and inventory/cost
 * proof remain mandatory in the historical tool. This result is hash-bound.
 * No review flag, carrier command, shipment or provider state is changed.
 */
async function assertHistoricalShipmentReviewMapping(
  client: Parameters<CanonicalClaimDispatchSourceOwner["lockDispatchSource"]>[0]["client"],
  sourceId: number, physicalItemId: string,
) {
  const header = (await client.query(`SELECT header.id,header.requires_review
    FROM wms.outbound_shipment_items source
    JOIN wms.outbound_shipments header ON header.id=source.shipment_id
    WHERE source.id=$1`, [sourceId])).rows[0];
  requireFact(!!header, "WMS_DISPATCH_NOT_AUTHORIZED", "Historical review source header is missing");
  if (!header.requires_review) return null;
  const evidence = (await client.query(`SELECT header.id,header.review_reason,
      header.shipstation_order_id,header.engine_order_ref,
      source.id AS source_id,item.id::text AS physical_item_id,
      package.id::text AS physical_id,package.provider_physical_shipment_id
    FROM wms.outbound_shipment_items source
    JOIN wms.outbound_shipments header ON header.id=source.shipment_id
    JOIN wms.physical_shipment_items item ON item.id=$2::bigint
    JOIN wms.physical_shipments package ON package.id=item.physical_shipment_id
    WHERE source.id=$1 AND header.requires_review AND header.status='shipped'
      AND NOT header.held AND header.voided_at IS NULL AND header.cancelled_at IS NULL
      AND header.shipping_engine='shipstation' AND package.provider='shipstation'
      AND header.shipstation_order_id IS NOT NULL AND header.shipstation_order_id>0
      AND header.engine_order_ref=header.shipstation_order_id::text
      AND package.status='shipped' AND source.tracking_id=package.provider_physical_shipment_id
      AND header.external_fulfillment_id='shipstation_shipment:'||package.provider_physical_shipment_id
      AND BTRIM(header.tracking_number)<>'' AND BTRIM(header.tracking_number)=BTRIM(package.tracking_number)
      AND source.order_item_id=item.wms_order_item_id AND source.product_variant_id=item.product_variant_id
      AND source.qty=item.quantity_shipped AND source.qty>0`, [sourceId, physicalItemId])).rows;
  requireFact(evidence.length===1 && evidence[0].id===header.id
    && ["shipstation_duplicate_order_key_repaired","shipstation_push_retry_exhausted",
      'could not obtain lock on row in relation "cutover_admission_fence"'].includes(evidence[0].review_reason),
    "WMS_DISPATCH_HISTORICAL_REVIEW_UNPROVEN",
    "Flagged historical source requires a known review reason and exact current ShipStation order and physical-package mapping");
  return evidence[0];
}

type PartitionedHistoricalMember = {
  sourceShipmentItemId: number; outboundShipmentId: number; physicalShipmentItemId: string;
  physicalShipmentId: string; quantity: number;
  allocation: { plan_id: string; current_plan_id: string; entry_id: string; current_entry_id: string };
  carrier: { label_id: string; event_id: string; command_id: string; status: string; last_error_code: string | null };
  shipmentReview?: Record<string, unknown> | null;
};

/**
 * Narrow retained-ROOT split: immutable allocation source names the
 * original quantity, while exact WMS split mutation creates distinct current
 * source IDs. Map all those physical portions, never use an arbitrary first
 * allocation. The caller's inventory proof separately requires a committed
 * receipt for every other child and no duplicate inventory posting. At most 64
 * source portions may be examined in one transaction.
 */
type QueuedSplitProjectionContext = { headerId:number; labelId:string; physicalShipmentId:string; providerPhysicalId:string; trackingNumber:string };

async function readRootPartition(
  client: Parameters<CanonicalClaimDispatchSourceOwner["lockDispatchSource"]>[0]["client"],
  ids: { sourceShipmentItemId: number; orderItemId: number; productVariantId: number; quantity: number },
  locked: boolean, historical: boolean, historicalMemberId?: number, projection?:QueuedSplitProjectionContext,
) {
  const sources = (await client.query(`SELECT item.id, item.shipment_id, item.order_item_id, item.product_variant_id,
      item.qty, item.split_root_shipment_item_id, item.tracking_id, item.commercial_requested_qty,
      item.shipment_item_purpose, item.provider_membership_state, item.replacement_for_order_item_id, item.correction_for_shipment_item_id,
      header.order_id, header.status, header.held, header.requires_review, header.review_reason, header.cancelled_at, header.voided_at,
      header.shipment_purpose AS header_purpose, header.replaces_shipment_id, header.external_fulfillment_id, header.tracking_number
    FROM wms.outbound_shipment_items item JOIN wms.outbound_shipments header ON header.id=item.shipment_id
    WHERE item.id=$1 OR item.split_root_shipment_item_id=$1
    ORDER BY item.id LIMIT 65${locked ? " FOR UPDATE OF item,header" : ""}`, [ids.sourceShipmentItemId])).rows;
  const root = sources.find((item) => item.id === ids.sourceShipmentItemId);
  // Explicit status-only projection is limited to one queued child paired with
  // its already shipped, specifically repaired duplicate-order-key root.
  const projectedChild = (item:typeof sources[number]) => !!projection &&
    item.id===historicalMemberId && item.id!==root?.id &&
    item.shipment_id===projection.headerId && item.status==="queued" &&
    !item.requires_review && item.tracking_id===projection.providerPhysicalId &&
    (item.tracking_number===null || item.tracking_number===projection.trackingNumber);
  if(projection) requireFact(historical && historicalMemberId!==undefined &&
    sources.length===2 && !!root && root.status==="shipped" &&
    root.requires_review && root.review_reason==="shipstation_duplicate_order_key_repaired" &&
    sources.filter(projectedChild).length===1,
    "HISTORICAL_PROJECTION_SPLIT_UNPROVEN","Projection requires the exact queued child and its repaired shipped root");
  requireFact(sources.length >= 2 && sources.length <= 64 && !!root && root.qty === ids.quantity
    && (root.split_root_shipment_item_id === null || root.split_root_shipment_item_id === root.id)
    && sources.every((item) => (item.id === root.id || item.split_root_shipment_item_id === root.id)
      && item.order_id === root.order_id && item.order_item_id === ids.orderItemId && item.product_variant_id === ids.productVariantId
      && item.qty > 0 && (item.commercial_requested_qty === null || item.commercial_requested_qty === item.qty)
      && item.shipment_item_purpose === "customer_fulfillment" && item.provider_membership_state === "authoritative"
      && item.replacement_for_order_item_id === null && item.correction_for_shipment_item_id === null
      && (item.status === "shipped" || projectedChild(item)) && !item.held
      // Explicit historical partition repair may retain a duplicate-order-key
      // review ONLY on its root. The exact current ShipStation review mapping
      // is proved below for that root, even when a child is selected. Ordinary
      // dispatch and review-flagged children remain ineligible.
      && (!item.requires_review || (historical && (historicalMemberId===undefined
        || (item.id===root.id && item.review_reason==="shipstation_duplicate_order_key_repaired"))))
      && item.cancelled_at === null && item.voided_at === null
      && item.header_purpose === "customer_fulfillment" && item.replaces_shipment_id === null
      && typeof item.tracking_id === "string" && /^[1-9][0-9]*$/.test(item.tracking_id.trim())
      && item.external_fulfillment_id?.trim() === `shipstation_shipment:${item.tracking_id.trim()}`
      && (projectedChild(item) || (typeof item.tracking_number === "string" && item.tracking_number.trim() !== ""))),
  "WMS_DISPATCH_SPLIT_SOURCE_CONFLICT", "Retained root and every child need complete authoritative shipped provider identity and matching order/variant/quantity");
  requireFact(new Set(sources.map((source) => source.tracking_id.trim())).size === sources.length
    && new Set(sources.map((source) => source.shipment_id)).size === sources.length,
  "WMS_DISPATCH_SPLIT_SOURCE_CONFLICT", "Split sources must have distinct exact provider and shipment identities");
  for (const source of sources) await assertShipmentNotRetiredPg(client, source.shipment_id, source.id);
  if (historicalMemberId!==undefined) {
    const competing=await client.query(`SELECT item.id FROM wms.physical_shipment_items item
      LEFT JOIN wms.package_allocation_entries other_entry ON other_entry.id=item.package_allocation_entry_id
      LEFT JOIN wms.package_allocation_source_lines other_source ON other_source.id=other_entry.package_allocation_source_line_id
      WHERE item.legacy_wms_shipment_item_id=ANY($1::int[]) OR item.label_replacement_source_item_id=ANY($1::int[])
         OR other_source.source_wms_shipment_item_id=ANY($2::int[]) LIMIT 1`,
      [sources.map(source=>source.id),sources.filter(source=>source.id!==root.id).map(source=>source.id)]);
    requireFact(competing.rows.length===0,"WMS_DISPATCH_SPLIT_IDENTITY_CHANGED","Partition member has competing direct, replacement or independently allocated physical ownership");
  }

  const physical = (await client.query(`SELECT item.id::text AS item_id, package.id::text AS package_id,
      package.provider, package.provider_physical_shipment_id, package.tracking_number, package.status,
      item.wms_order_item_id, item.product_variant_id, item.quantity_shipped,
      item.shipment_item_purpose, item.replacement_for_order_item_id, item.correction_for_physical_shipment_item_id::text,
      item.label_replacement_source_item_id, item.legacy_wms_shipment_item_id, item.shipment_request_item_id::text,
      origin.id::text AS entry_id, origin.package_allocation_plan_id::text AS origin_plan_id,
      origin.allocation_kind, origin.target_kind, origin.quantity AS origin_qty, origin.allocation_key, origin.entry_key,
      binding.id::text AS binding_id, binding.provider AS binding_provider, binding.provider_physical_shipment_id AS binding_provider_id,
      origin.shipping_provider_label_id::text AS original_label_id,
      allocation.id::text AS allocation_source_id, allocation.source_quantity, allocation.order_item_id,
      allocation.product_variant_id AS allocation_variant_id, allocation.shipment_item_purpose AS allocation_purpose,
      allocation.replacement_for_order_item_id AS allocation_replacement, allocation.correction_for_shipment_item_id AS allocation_correction,
      allocation.shipment_request_item_id::text AS allocation_request_id,
      membership.package_allocation_group_id::text AS group_id
    FROM wms.package_allocation_source_lines allocation
    JOIN wms.package_allocation_group_source_lines membership ON membership.package_allocation_source_line_id=allocation.id
    JOIN wms.package_allocation_plans plan ON plan.package_allocation_group_id=membership.package_allocation_group_id AND plan.outcome='proposed'
    JOIN wms.package_allocation_entries origin ON origin.package_allocation_plan_id=plan.id
      AND origin.package_allocation_group_id=membership.package_allocation_group_id AND origin.package_allocation_source_line_id=allocation.id
    JOIN wms.package_allocation_package_bindings binding ON binding.id=origin.package_allocation_package_binding_id
      AND binding.package_allocation_group_id=membership.package_allocation_group_id
    JOIN wms.physical_shipment_items item ON item.package_allocation_entry_id=origin.id
    JOIN wms.physical_shipments package ON package.id=item.physical_shipment_id
    WHERE allocation.source_wms_shipment_item_id=$1
    ORDER BY item.id LIMIT 65${locked ? " FOR UPDATE OF item,package" : ""}`, [root.id])).rows;
  const expected = sources.reduce((sum, item) => sum + item.qty, 0);
  requireFact(Number.isSafeInteger(expected) && physical.length === sources.length && physical.every((item) =>
      item.source_quantity === expected && item.order_item_id === ids.orderItemId && item.allocation_variant_id === ids.productVariantId
      && item.allocation_purpose === "customer_fulfillment" && item.allocation_replacement === null && item.allocation_correction === null
      && item.status === "shipped" && item.provider === "shipstation" && item.binding_provider === item.provider
      && item.binding_provider_id === item.provider_physical_shipment_id
      && item.wms_order_item_id === ids.orderItemId && item.product_variant_id === ids.productVariantId
      && item.shipment_item_purpose === "customer_fulfillment" && item.replacement_for_order_item_id === null
      && item.correction_for_physical_shipment_item_id === null && item.label_replacement_source_item_id === null
      && item.legacy_wms_shipment_item_id === null && (item.allocation_request_id === null || item.allocation_request_id === item.shipment_request_item_id)
      && item.allocation_kind === "primary_transfer" && item.target_kind === "package" && item.origin_qty === item.quantity_shipped),
    "WMS_DISPATCH_SPLIT_ALLOCATION_CONFLICT", "Complete physical primary allocations must match immutable original source quantity and exact line");
  requireFact(new Set(physical.map((item) => item.group_id)).size === 1
    && new Set(physical.map((item) => item.allocation_source_id)).size === 1
    && new Set(physical.map((item) => item.provider_physical_shipment_id)).size === physical.length
    && physical.reduce((sum, item) => sum + item.quantity_shipped, 0) === expected,
  "WMS_DISPATCH_SPLIT_ALLOCATION_CONFLICT", "Allocated physical packages do not uniquely conserve full original quantity");

  // Pin group after locking all physical items and their headers, matching
  // ordinary allocated-source lock order. Every immutable originating entry
  // must be retained exactly in one current proposed plan; no additional
  // consumption or awaiting-relabel residue may be hidden by the old entries.
  const current = (await client.query(`SELECT plan.id::text AS plan_id, entry.id::text AS entry_id,
      entry.entry_key, entry.allocation_key, entry.quantity, entry.allocation_kind, entry.target_kind,
      entry.package_allocation_package_binding_id::text AS binding_id, entry.shipping_provider_label_id::text AS label_id
    FROM wms.package_allocation_groups grp
    JOIN wms.package_allocation_plans plan ON plan.package_allocation_group_id=grp.id
      AND plan.plan_version=grp.current_version AND plan.outcome='proposed'
    JOIN wms.package_allocation_entries entry ON entry.package_allocation_plan_id=plan.id
      AND entry.package_allocation_group_id=grp.id
    WHERE grp.id=$1 AND entry.package_allocation_source_line_id=$2
    ORDER BY entry.id LIMIT 65${locked ? " FOR UPDATE OF grp" : ""}`,
  [physical[0].group_id,physical[0].allocation_source_id])).rows;
  requireFact(current.length === physical.length && current.every((item) => item.allocation_kind === "primary_transfer" && item.target_kind === "package"),
    "WMS_DISPATCH_SPLIT_ALLOCATION_CONFLICT", "Current plan cannot contain a different, partial, or additional physical allocation set");
  const members: PartitionedHistoricalMember[] = [];
  for (const source of sources) {
    const mapped = physical.filter((item) => item.provider_physical_shipment_id === source.tracking_id.trim()
      && item.tracking_number?.trim() === (projectedChild(source) ? projection!.trackingNumber : source.tracking_number.trim()) && item.quantity_shipped === source.qty);
    requireFact(mapped.length === 1, "WMS_DISPATCH_SPLIT_IDENTITY_CHANGED",
      "Each retained/child source must map to exactly one physical provider identity and quantity");
    const item = mapped[0];
    const retained = current.filter((entry) => entry.entry_key === item.entry_key && entry.allocation_key === item.allocation_key
      && entry.binding_id === item.binding_id && entry.quantity === item.quantity_shipped);
    requireFact(retained.length === 1, "WMS_DISPATCH_SPLIT_ALLOCATION_CONFLICT",
      "Current plan does not retain the exact originating physical allocation");
    const adjusted = await client.query(`SELECT 1 FROM wms.physical_shipment_item_quantity_adjustments WHERE physical_shipment_item_id=$1
      UNION ALL SELECT 1 FROM wms.physical_shipment_items WHERE correction_for_physical_shipment_item_id=$1
        OR replacement_for_order_item_id=$2 LIMIT 1`, [item.item_id, ids.orderItemId]);
    requireFact(adjusted.rows.length === 0,"WMS_DISPATCH_PHYSICAL_CORRECTION","Split has adjustment, correction or replacement evidence");
    const carrier = await client.query(`SELECT label.id::text AS label_id,event.id::text AS event_id,command.id::text AS command_id,
        command.status,command.last_error_code
        ${historicalMemberId!==undefined ? ",event.event_hash AS event_hash,matched.id::text AS match_id" : ""}
      FROM wms.shipping_provider_labels label
      JOIN wms.carrier_dispatch_commands command ON command.shipping_provider_label_id=label.id
        AND ((command.status='succeeded' AND command.last_error_code IS DISTINCT FROM 'HISTORICAL_CUSTODY_EVIDENCE_ONLY') OR (($4::boolean OR $6::boolean) AND (
          ($5::boolean AND command.status='review_required'
            AND command.last_error_code='CARRIER_DISPATCH_APPLICATION_FAILED' AND command.lease_owner IS NULL AND command.lease_expires_at IS NULL)
          OR (NOT $5::boolean AND command.status='processing' AND command.last_error_code IS DISTINCT FROM 'HISTORICAL_CUSTODY_EVIDENCE_ONLY' AND command.lease_expires_at>NOW()))))
      JOIN wms.carrier_tracking_events event ON event.id=command.carrier_tracking_event_id
      JOIN wms.carrier_tracking_event_matches matched ON matched.carrier_tracking_event_id=event.id
        AND matched.shipping_provider_label_id=label.id AND matched.match_status='matched'
      WHERE label.provider='shipstation' AND label.provider_label_id=$1 AND label.tracking_number=$2
        -- The root may lack the legacy link after a failed apply. Its own exact
        -- tracking_id, provider physical identity and header tracking are
        -- independently pinned above. Sibling receipts still require the link.
        AND ($4::boolean OR EXISTS (SELECT 1 FROM wms.shipping_provider_label_links link
          WHERE link.shipping_provider_label_id=label.id AND link.legacy_wms_shipment_id=$3 AND link.source='legacy_provider_physical_identity'))
        AND label.label_status='active' AND label.voided_at IS NULL AND label.label_direction='outbound'
        AND event.dispatch_evidence='confirmed' AND event.normalized_tracking_number=label.normalized_tracking_number
        AND (NOT $6::boolean OR event.event_hash ~ '^[a-f0-9]{64}$')
        AND matched.id=(SELECT latest.id FROM wms.carrier_tracking_event_matches latest
           WHERE latest.carrier_tracking_event_id=event.id ORDER BY latest.created_at DESC,latest.id DESC LIMIT 1)
      ORDER BY event.id LIMIT 2${locked ? " FOR UPDATE OF label,event,command" : ""}`,
    [item.provider_physical_shipment_id,item.tracking_number,source.shipment_id,source.id===root.id,historical,historical && historicalMemberId!==undefined]);
    requireFact(carrier.rows.length === 1 && (item.original_label_id === null || item.original_label_id === carrier.rows[0].label_id)
      && (retained[0].label_id === null || retained[0].label_id === carrier.rows[0].label_id),
    "WMS_DISPATCH_SPLIT_CARRIER_PROOF_REQUIRED", "Every split portion needs exact current carrier proof; siblings also require their legacy provider-label linkage");
    members.push({ sourceShipmentItemId:source.id,outboundShipmentId:source.shipment_id,
      physicalShipmentItemId:item.item_id,physicalShipmentId:item.package_id,quantity:source.qty,
      allocation:{plan_id:item.origin_plan_id,current_plan_id:retained[0].plan_id,entry_id:item.entry_id,current_entry_id:retained[0].entry_id},
      carrier:carrier.rows[0],
      ...(historical ? { shipmentReview: source.requires_review
        ? await assertHistoricalShipmentReviewMapping(client, source.id, item.item_id) : null } : {}) });
  }
  requireFact(new Set(members.map((member)=>member.physicalShipmentItemId)).size===members.length
    && new Set(members.map((member)=>member.allocation.current_entry_id)).size===members.length,
  "WMS_DISPATCH_SPLIT_IDENTITY_CHANGED","Current and originating split portions must be uniquely partitioned");
  const target=members.find((member)=>member.sourceShipmentItemId===(historicalMemberId ?? root.id));
  requireFact(!!target,"WMS_DISPATCH_SPLIT_IDENTITY_CHANGED","Selected member does not belong to the current partition");
  if(projection) requireFact(target.physicalShipmentId===projection.physicalShipmentId &&
    target.carrier.label_id===projection.labelId,
    "HISTORICAL_PROJECTION_SPLIT_UNPROVEN","Projected child must bind the exact current label and physical package");
  return { members, target, ...(historicalMemberId!==undefined ? {rootId:root.id} : {}) };
}

/** The explicit historical partition-member policy may address an exact child
 * without rewriting its immutable allocation root. Every shipped member is
 * independently proved before one source can settle. */
async function readHistoricalPartitionMember(
  client: Parameters<CanonicalClaimDispatchSourceOwner["lockDispatchSource"]>[0]["client"],
  ids: {sourceShipmentItemId:number;orderItemId:number;productVariantId:number;quantity:number},locked:boolean,projection?:QueuedSplitProjectionContext,
) {
  const row=(await client.query(`SELECT member.id,member.qty,root.id AS root_id,root.qty AS root_qty
    FROM wms.outbound_shipment_items member
    JOIN wms.outbound_shipment_items root ON root.id=COALESCE(member.split_root_shipment_item_id,member.id)
    WHERE member.id=$1 AND member.order_item_id=$2 AND member.product_variant_id=$3`,
    [ids.sourceShipmentItemId,ids.orderItemId,ids.productVariantId])).rows[0];
  requireFact(!!row&&row.qty===ids.quantity,
    "WMS_DISPATCH_SPLIT_SOURCE_CONFLICT","An exact selected root/child source is required");
  const proof=await readRootPartition(client,{...ids,sourceShipmentItemId:row.root_id,quantity:row.root_qty},locked,true,ids.sourceShipmentItemId,projection);
  requireFact(proof.target.quantity===ids.quantity&&proof.rootId===row.root_id,
    "WMS_DISPATCH_SPLIT_IDENTITY_CHANGED","Selected member quantity or root changed");
  return {...proof,rootId:row.root_id};
}

/** Only the explicit historical header projection owner can use this proof;
 * it authorizes no inventory or provider operation. Ordinary dispatch keeps
 * its shipped-header requirement. */
export async function assertQueuedSplitProjectionMember(
  client: Parameters<CanonicalClaimDispatchSourceOwner["lockDispatchSource"]>[0]["client"],
  ids: {sourceShipmentItemId:number;orderItemId:number;productVariantId:number;quantity:number},
  locked:boolean,projection:QueuedSplitProjectionContext,
) {
  return readHistoricalPartitionMember(client,ids,locked,projection);
}
