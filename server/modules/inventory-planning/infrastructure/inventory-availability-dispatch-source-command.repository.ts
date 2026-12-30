import { createHash } from "node:crypto";
import { z } from "zod";
import { canonicalJson } from "@shared/utils/canonical-json";
import { canonicalClaimDispatchCommandSchema, type CanonicalClaimDispatchCommand } from "@shared/types/inventory-availability-dispatch";
import type { CanonicalClaimTransactionClient } from "../application/canonical-claim-inventory.port";
import type { CanonicalClaimDispatchSourceCommandResolver, CanonicalClaimDispatchSourcePreparationOwner,
  CanonicalClaimDispatchSourceRequest, CanonicalClaimDispatchPreparedSource } from "../application/inventory-availability-dispatch-source-command.port";
import { canonicalClaimDispatchCommandHash, validateCanonicalClaimDispatchReplay } from "../domain/inventory-availability-dispatch";
import { assertCanonicalClaimDispatchSourceIdentity, canonicalClaimDispatchSourceKey, canonicalClaimDispatchSourceRequestSchema,
  CanonicalClaimDispatchSourceCommandError, selectCanonicalClaimDispatchPickedOwner } from "../domain/inventory-availability-dispatch-source-command";

const MAX_CLAIMS = 1_000;
const MAX_ROWS = 10_000;
const bigintId = z.string().regex(/^[1-9][0-9]{0,18}$/);
const id = z.number().int().positive().max(2_147_483_647);
const replaySchema = z.object({ id: bigintId, claim_id: bigintId, order_id: id, command_type: z.string(),
  idempotency_key: z.string(), request_hash: z.string(), result_hash: z.string(),
  request_payload: z.unknown(), result_payload: z.unknown() }).strict();
const receiptIdentitySchema = z.object({ command_id: bigintId, claim_id: bigintId, claim_line_id: bigintId,
  order_id: id, order_item_id: id, warehouse_id: id, warehouse_location_id: id, product_variant_id: id,
  outbound_shipment_id: id, source_shipment_item_id: id, physical_shipment_id: bigintId.nullable(),
  physical_shipment_item_id: bigintId.nullable(), quantity: bigintId }).strict();

function fail(code: string, message: string): never { throw new CanonicalClaimDispatchSourceCommandError(code, message); }
function digest(value: unknown): string { return createHash("sha256").update(canonicalJson(value)).digest("hex"); }
function bounded(rows: unknown[], maximum = MAX_ROWS): unknown[] {
  if (rows.length > maximum) fail("CLAIM_DISPATCH_SOURCE_EVIDENCE_LIMIT", "Complete source ownership evidence exceeds its safe bound");
  return rows;
}
function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new CanonicalClaimDispatchSourceCommandError("CLAIM_DISPATCH_SOURCE_EVIDENCE_INVALID",
    "Source command evidence violates its strict contract", { issues: result.error.issues });
  return result.data;
}

/**
 * Transaction-scoped resolution, never a new transaction or shipment writer.
 * Committed replay precedes authority/current source reads. New commands pin
 * authority -> WMS source/physical -> all owning claims/lines/resources -> lots
 * -> original picks. Dispatch must run on this same client before commit.
 */
export class PostgresCanonicalClaimDispatchSourceCommandResolver implements CanonicalClaimDispatchSourceCommandResolver {
  constructor(private readonly sourceOwner: CanonicalClaimDispatchSourcePreparationOwner) {}

  async resolve(client: CanonicalClaimTransactionClient, rawRequest: CanonicalClaimDispatchSourceRequest): Promise<CanonicalClaimDispatchCommand> {
    return (await this.resolveSource(client, rawRequest, true)).command;
  }

  /** Read-only plan preparation uses the same source and picked-lineage predicates. */
  async preview(client: CanonicalClaimTransactionClient, rawRequest: CanonicalClaimDispatchSourceRequest):
    Promise<{ command: CanonicalClaimDispatchCommand; source: Omit<import("@shared/types/inventory-availability-dispatch").CanonicalClaimDispatchEvidence["source"], "dispatchedQuantity"> | null }> {
    const result = await this.resolveSource(client, rawRequest, false);
    return { command: result.command, source: result.source ? { ...result.source, warehouseLocationId: result.command.warehouseLocationId } : null };
  }

  private async resolveSource(client: CanonicalClaimTransactionClient, rawRequest: CanonicalClaimDispatchSourceRequest, locked: boolean):
    Promise<{ command: CanonicalClaimDispatchCommand; source: CanonicalClaimDispatchPreparedSource | null }> {
    const request = parse(canonicalClaimDispatchSourceRequestSchema, rawRequest);
    const settings = (await client.query("SELECT current_setting('transaction_isolation') AS isolation, current_setting('transaction_read_only') AS read_only")).rows;
    if (settings.length !== 1 || settings[0].isolation !== "serializable" || settings[0].read_only !== (locked ? "off" : "on")) {
      fail("CLAIM_DISPATCH_SOURCE_TRANSACTION_REQUIRED", "Source preparation requires the caller's matching SERIALIZABLE transaction");
    }
    const replay = await resolveReplay(client, request, locked);
    if (replay) return { command: replay, source: null };

    const authority = (await client.query(`SELECT authority, activation_run_id::text, revision::text
      FROM inventory.availability_runtime_authority WHERE singleton_key=true${locked ? " FOR SHARE" : ""}`)).rows[0];
    if (!authority || authority.authority !== "canonical" || !bigintId.safeParse(authority.activation_run_id).success
      || !bigintId.safeParse(authority.revision).success) {
      fail("CANONICAL_AUTHORITY_NOT_ACTIVE", "New source dispatch requires committed canonical authority");
    }
    if (!locked && !this.sourceOwner.previewSourceForPreparation) fail("CLAIM_DISPATCH_PREVIEW_UNAVAILABLE", "The source owner cannot provide read-only evidence");
    const source = locked ? await this.sourceOwner.lockSourceForPreparation({ client, request })
      : await this.sourceOwner.previewSourceForPreparation!({ client, request });
    await assertNoOpenPickCorrectionPg(client, request.orderItemId);
    const picked = selectCanonicalClaimDispatchPickedOwner(request, source, await loadPickedOwnership(client, request, locked));
    if (locked && source.warehouseLocationId === null) {
      await this.sourceOwner.bindSourceLocation({ client, request, warehouseLocationId: picked.warehouseLocationId });
    }
    return { source, command: parse(canonicalClaimDispatchCommandSchema, { ...request,
      claimId: picked.claimId, warehouseId: picked.warehouseId, warehouseLocationId: picked.warehouseLocationId,
      physicalShipmentId: source.physicalShipmentId, physicalShipmentItemId: source.physicalShipmentItemId,
      idempotencyKey: canonicalClaimDispatchSourceKey(request.sourceShipmentItemId) }) };
  }
}

async function resolveReplay(client: CanonicalClaimTransactionClient, request: CanonicalClaimDispatchSourceRequest, locked: boolean): Promise<CanonicalClaimDispatchCommand | null> {
  // The source lookup also recovers a dispatch made through an older exact-command
  // caller with a different key. It never creates a second command for that source.
  const rows = (await client.query(`SELECT command.id::text, command.claim_id::text, command.order_id, command.command_type,
      command.idempotency_key, command.request_hash, command.result_hash, command.request_payload, command.result_payload
    FROM inventory.availability_claim_commands command
    WHERE command.idempotency_key=$1 OR EXISTS (
      SELECT 1 FROM inventory.availability_claim_dispatch_receipts receipt
      WHERE receipt.command_id=command.id AND receipt.source_shipment_item_id=$2)
    ORDER BY command.id LIMIT 2${locked ? " FOR SHARE OF command" : ""}`,
  [canonicalClaimDispatchSourceKey(request.sourceShipmentItemId), request.sourceShipmentItemId])).rows;
  if (rows.length === 0) return null;
  if (rows.length !== 1) fail("CLAIM_DISPATCH_SOURCE_REPLAY_CONFLICT", "Source identity and stable key resolve to different commands");
  const row = parse(replaySchema, rows[0]);
  const command = parse(canonicalClaimDispatchCommandSchema, row.request_payload);
  assertCanonicalClaimDispatchSourceIdentity(request, command);
  if (row.command_type !== "dispatch" || row.claim_id !== command.claimId || row.order_id !== command.orderId
    || row.idempotency_key !== command.idempotencyKey || row.request_hash !== canonicalClaimDispatchCommandHash(command)
    || row.result_hash !== digest(row.result_payload)) {
    fail("CLAIM_DISPATCH_SOURCE_REPLAY_INVALID", "Committed source command identity or hashes do not match its immutable payload");
  }
  const receipt = validateCanonicalClaimDispatchReplay(command, row.result_payload);
  if (!receipt) fail("CLAIM_DISPATCH_SOURCE_REPLAY_INVALID", "Committed source command has no dispatch result");
  const receipts = (await client.query(`SELECT command_id::text, claim_id::text, claim_line_id::text, order_id, order_item_id,
      warehouse_id, warehouse_location_id, product_variant_id, outbound_shipment_id, source_shipment_item_id,
      physical_shipment_id::text, physical_shipment_item_id::text, quantity::text
    FROM inventory.availability_claim_dispatch_receipts WHERE command_id=$1 ORDER BY id LIMIT 2`, [row.id])).rows;
  if (receipts.length !== 1) fail("CLAIM_DISPATCH_SOURCE_REPLAY_INVALID", "Committed source command must have one exact custody receipt");
  const identity = parse(receiptIdentitySchema, receipts[0]);
  const expected = { command_id: row.id, claim_id: command.claimId, claim_line_id: receipt.plan.claimLineId,
    order_id: command.orderId, order_item_id: command.orderItemId, warehouse_id: command.warehouseId,
    warehouse_location_id: command.warehouseLocationId, product_variant_id: command.productVariantId,
    outbound_shipment_id: command.outboundShipmentId, source_shipment_item_id: command.sourceShipmentItemId,
    physical_shipment_id: command.physicalShipmentId, physical_shipment_item_id: command.physicalShipmentItemId, quantity: command.quantity };
  if (canonicalJson(identity) !== canonicalJson(expected)) fail("CLAIM_DISPATCH_SOURCE_REPLAY_INVALID", "Source custody receipt differs from the original command");
  return command;
}

/**
 * Read-only inventory-planning proof for the WMS exact retained-root split
 * admission. A child receipt may predate physical materialization and retain a
 * NULL physical pointer, but its immutable command/source identity, original
 * pick movement receipt and zero-delta inventory journal must already exist.
 * Never generate or replay a new child command from this evidence port.
 */
export async function assertCommittedPartitionSiblingDispatchPg(
  client: CanonicalClaimTransactionClient,
  request: CanonicalClaimDispatchSourceRequest,
  physical: { physicalShipmentId: string; physicalShipmentItemId: string },
  locked: boolean,
): Promise<CanonicalClaimDispatchCommand> {
  const committed = await resolveReplay(client, request, locked);
  if (!committed) fail("WMS_DISPATCH_SPLIT_SIBLING_PENDING", "Retained root must wait for its exact split-child shipment receipt");
  if (committed.physicalShipmentItemId !== null && (committed.physicalShipmentItemId !== physical.physicalShipmentItemId
    || committed.physicalShipmentId !== physical.physicalShipmentId)) {
    fail("WMS_DISPATCH_SPLIT_RECEIPT_CONFLICT", "Existing split-child receipt belongs to a different physical shipment");
  }
  const journals = (await client.query(`SELECT txn.id
    FROM inventory.availability_claim_dispatch_receipts receipt
    JOIN inventory.inventory_transactions txn ON txn.id=receipt.inventory_transaction_id
    WHERE receipt.source_shipment_item_id=$1 AND receipt.outbound_shipment_id=$2
      AND receipt.order_id=$3 AND receipt.order_item_id=$4 AND receipt.product_variant_id=$5 AND receipt.quantity=$6
      AND txn.voided_at IS NULL AND txn.transaction_type='ship' AND txn.reference_type='availability_claim_dispatch'
      AND txn.source_state='picked' AND txn.target_state='shipped' AND txn.variant_qty_delta=0 AND txn.reserved_qty_delta=0
      AND txn.order_id=receipt.order_id AND txn.order_item_id=receipt.order_item_id
      AND txn.product_variant_id=receipt.product_variant_id AND txn.from_location_id=receipt.warehouse_location_id
      AND txn.shipment_id=receipt.outbound_shipment_id AND txn.shipment_item_id=receipt.source_shipment_item_id
      AND (SELECT COALESCE(sum(movement.quantity),0) FROM inventory.availability_claim_dispatch_movements movement
        WHERE movement.receipt_id=receipt.id)=receipt.quantity
    LIMIT 2${locked ? " FOR SHARE OF txn" : ""}`,
  [request.sourceShipmentItemId,request.outboundShipmentId,request.orderId,request.orderItemId,request.productVariantId,request.quantity])).rows;
  if (journals.length !== 1) fail("WMS_DISPATCH_SPLIT_RECEIPT_CONFLICT", "Split-child receipt has no exact nonvoided zero-delta shipment journal and pick movement total");
  return committed;
}

async function loadPickedOwnership(client: CanonicalClaimTransactionClient, request: CanonicalClaimDispatchSourceRequest, locked: boolean): Promise<unknown> {
  const claims = bounded((await client.query(`SELECT id::text, order_id AS "orderId", status
    FROM inventory.availability_claims WHERE order_id=$1 ORDER BY id LIMIT $2${locked ? " FOR UPDATE" : ""}`,
  [request.orderId, MAX_CLAIMS + 1])).rows, MAX_CLAIMS);
  const claimIds = claims.map((row) => parse(z.object({ id: bigintId }).passthrough(), row).id);
  const lines = bounded((await client.query(`SELECT id::text, claim_id::text AS "claimId", order_item_id AS "orderItemId",
      target_variant_id AS "targetVariantId", picked_target_qty::text AS "pickedQty"
    FROM inventory.availability_claim_lines WHERE claim_id=ANY($1::bigint[]) AND order_item_id=$2
    ORDER BY claim_id,id LIMIT $3${locked ? " FOR UPDATE" : ""}`, [claimIds, request.orderItemId, MAX_ROWS + 1])).rows);
  const lineIds = lines.map((row) => parse(z.object({ id: bigintId }).passthrough(), row).id);
  const resources = bounded((await client.query(`SELECT id::text, claim_id::text AS "claimId", claim_line_id::text AS "claimLineId",
      warehouse_id AS "warehouseId", warehouse_location_id AS "warehouseLocationId", source_variant_id AS "sourceVariantId",
      picked_qty::text AS "pickedQty"
    FROM inventory.availability_claim_resources WHERE claim_line_id=ANY($1::bigint[]) AND consumer_operation_key IS NULL
    ORDER BY id LIMIT $2${locked ? " FOR UPDATE" : ""}`, [lineIds, MAX_ROWS + 1])).rows);
  const resourceIds = resources.map((row) => parse(z.object({ id: bigintId }).passthrough(), row).id);
  const lots = bounded((await client.query(`SELECT id::text, claim_id::text AS "claimId", claim_resource_id::text AS "claimResourceId",
      picked_qty::text AS "pickedQty"
    FROM inventory.availability_claim_lot_allocations WHERE claim_resource_id=ANY($1::bigint[])
    ORDER BY id LIMIT $2${locked ? " FOR UPDATE" : ""}`, [resourceIds, MAX_ROWS + 1])).rows);
  const picks = bounded((await client.query(`SELECT pick.id::text, pick.claim_id::text AS "claimId", pick.claim_line_id::text AS "claimLineId",
      pick.claim_resource_id::text AS "claimResourceId", pick.claim_lot_allocation_id::text AS "claimLotAllocationId", pick.quantity::text,
      COALESCE((SELECT sum(reversal.quantity) FROM inventory.availability_claim_pick_movements reversal
        WHERE reversal.reverses_pick_movement_id=pick.id AND reversal.movement_type='unpick'),0)::text AS "reversedQuantity",
      COALESCE((SELECT sum(dispatch.quantity) FROM inventory.availability_claim_dispatch_movements dispatch
        WHERE dispatch.pick_movement_id=pick.id),0)::text AS "dispatchedQuantity"
    FROM inventory.availability_claim_pick_movements pick WHERE pick.claim_resource_id=ANY($1::bigint[]) AND pick.movement_type='pick'
    ORDER BY pick.id LIMIT $2${locked ? " FOR UPDATE OF pick" : ""}`, [resourceIds, MAX_ROWS + 1])).rows);
  return { claims, lines, resources, lots, picks };
}
import { assertNoOpenPickCorrectionPg } from "../../wms/pick-corrections-and-holds.api";
