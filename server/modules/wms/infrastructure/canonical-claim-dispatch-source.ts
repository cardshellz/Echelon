import { z } from "zod";
import { assertShipmentNotRetiredPg } from "../../inventory-planning/cutover-retired-work.api";
import { WMS_WAREHOUSE_STATUS_VALUES } from "@shared/enums/order-status";
import { canonicalClaimDispatchCommandSchema, canonicalClaimDispatchEvidenceSchema, type CanonicalClaimDispatchEvidence } from "@shared/types/inventory-availability-dispatch";
import type { CanonicalClaimDispatchSourceOwner } from "../../inventory-planning/inventory-availability-dispatch.port.api";
import type { CanonicalClaimDispatchSourcePreparationOwner, CanonicalClaimDispatchPreparedSource } from "../../inventory-planning/inventory-availability-dispatch-source-command.port.api";
import { canonicalClaimDispatchSourceRequestSchema } from "../../inventory-planning/inventory-availability-dispatch-source-command.api";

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
  constructor(private readonly reviewedHistorical = false) {}

  async historicalProof(client: Parameters<CanonicalClaimDispatchSourceOwner["lockDispatchSource"]>[0]["client"],
    command: import("@shared/types/inventory-availability-dispatch").CanonicalClaimDispatchCommand, locked: boolean) {
    requireFact(this.reviewedHistorical && command.physicalShipmentId !== null && command.physicalShipmentItemId !== null,
      "HISTORICAL_DISPATCH_PHYSICAL_MISSING", "Reviewed historical dispatch requires exact physical identity");
    return assertWholeCarrierConfirmedPhysicalSource(client, { sourceShipmentItemId: command.sourceShipmentItemId,
      orderItemId: command.orderItemId, productVariantId: command.productVariantId,
      physicalShipmentItemId: command.physicalShipmentItemId, physicalShipmentId: command.physicalShipmentId,
      quantity: Number(command.quantity) }, locked, true);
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
    requireFact(!header.held, "WMS_DISPATCH_HELD", "The source shipment is held");
    requireFact(header.status === "shipped" && !header.cancelled && !header.voided && !header.requires_review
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
    requireFact(physicalRows.rows.length <= 1, "WMS_DISPATCH_PHYSICAL_CONFLICT", "Multiple physical items claim the same source");
    if (this.reviewedHistorical) requireFact(physicalRows.rows.length === 1,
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
      if (this.reviewedHistorical || physicalItem.package_allocation_entry_id !== null) await assertWholeCarrierConfirmedPhysicalSource(client, {
        sourceShipmentItemId: source.id, orderItemId: item.id, productVariantId: command.productVariantId,
        physicalShipmentItemId: identity.id, physicalShipmentId: identity.physical_shipment_id, quantity: source.qty,
      }, locked, this.reviewedHistorical);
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
/**
 * Commercial-label materialization is NOT carrier possession. Only
 * an unadjusted, whole-source, current allocation with positive current carrier
 * evidence is eligible. Never post an aggregate or split source under a guessed
 * physical item identity. The same guard protects normal carrier dispatch and reviewed repair.
 */
async function assertWholeCarrierConfirmedPhysicalSource(
  client: Parameters<CanonicalClaimDispatchSourceOwner["lockDispatchSource"]>[0]["client"],
  ids: { sourceShipmentItemId: number; orderItemId: number; productVariantId: number;
    physicalShipmentItemId: string; physicalShipmentId: string; quantity: number },
  locked: boolean, historical: boolean,
) {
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
  // A completed command can still provide current positive proof. Reviewed
  // history requires a completed command so it never competes with a pending
  // provider replay. Commercial label-only records do not authorize custody.
  // Lock the event to fence new FK matches, the label to fence void/supersession,
  // and the command to pin its status until the inventory transaction commits.
  const carrier = await client.query(`SELECT label.id::text AS label_id, event.id::text AS event_id, command.id::text AS command_id
    FROM wms.shipping_provider_labels label
    JOIN wms.carrier_dispatch_commands command ON command.shipping_provider_label_id=label.id
    JOIN wms.carrier_tracking_events event ON event.id=command.carrier_tracking_event_id
    JOIN wms.carrier_tracking_event_matches matched ON matched.carrier_tracking_event_id=event.id
      AND matched.shipping_provider_label_id=label.id AND matched.match_status='matched'
    WHERE label.provider=$1 AND label.provider_label_id=$2 AND label.tracking_number=$3
      AND label.label_status='active' AND label.voided_at IS NULL AND label.label_direction='outbound'
      AND event.dispatch_evidence='confirmed'
      AND event.normalized_tracking_number=label.normalized_tracking_number
      AND (command.status='succeeded' OR (${historical ? "FALSE" : "command.status='processing' AND command.lease_expires_at>NOW()"}))
      AND matched.id=(SELECT current_match.id FROM wms.carrier_tracking_event_matches current_match
        WHERE current_match.carrier_tracking_event_id=event.id ORDER BY current_match.created_at DESC,current_match.id DESC LIMIT 1)
    ORDER BY event.id LIMIT 2${locked ? " FOR UPDATE OF label,event,command" : ""}`,
  [physical.provider, physical.provider_physical_shipment_id, physical.tracking_number]);
  requireFact(carrier.rows.length === 1, "WMS_DISPATCH_CARRIER_PROOF_REQUIRED",
    "Commercial shipment or label is not enough: one exact current matched carrier possession event is required");
  requireFact(allocation === null || ((allocation.shipping_provider_label_id === null
    || allocation.shipping_provider_label_id === carrier.rows[0].label_id) &&
    (allocation.current_label_id === null || allocation.current_label_id === carrier.rows[0].label_id)),
  "WMS_DISPATCH_ALLOCATION_CONFLICT", "Allocated label and carrier proof differ");
  return { physical, allocation, carrier: carrier.rows[0] };
}
