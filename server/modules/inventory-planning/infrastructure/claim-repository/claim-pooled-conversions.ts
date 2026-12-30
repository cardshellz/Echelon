import type { PoolClient } from "pg";

import {
  canonicalAvailabilityClaimOperationExecutionCommandSchema,
  canonicalAvailabilityClaimReplacementCommandSchema,
  type CanonicalAvailabilityClaimPickCommand,
} from "@shared/types/inventory-availability-claims";
import {
  claimPlanSchema,
  type ClaimPlanDto,
} from "@shared/types/inventory-availability-planner";
import { isClaimPickRepackaging, type ClaimPickPackagingPath } from "../../domain/claim-pick-package-conversions";
import { planCanonicalClaim } from "../../domain/inventory-availability-planner";
import { readClaimPickPackagingPath } from "../claim-pick-packaging-path.reader";
import { captureActiveClaimSupplySnapshotInsideTransaction } from "../inventory-availability-shadow.repository";
import {
  assertNoMissingPickClaimMutation,
  buildPlanRequest,
  discoverActiveGraphProducts,
  loadActiveClaim,
  loadActiveClaimById,
  loadClaimLineBalances,
  loadClaimProductIds,
  loadOrder,
  lockGraphProducts,
  lockPlanningPolicyHeads,
  lockSnapshotResources,
  nextClaimRevision,
  orderClaimable,
  requireCanonicalAuthority,
  requirePickableLocation,
} from "./claim-order-and-locks";
import {
  cancelOpenBuildHandoffs,
  insertClaimHeader,
  insertClaimLines,
  insertClaimOperations,
  persistReplacementCommandAndEvents,
  pooledSharesRelationExists,
  releaseClaimResources,
  reserveClaimResources,
} from "./claim-persistence";
import { loadFulfillmentClaimLine, pickTargetStockShortfall } from "./claim-pick-reconciliation";
import {
  hash,
  InventoryAvailabilityClaimRepositoryError,
  isRetryableTransactionError,
  MAX_GRAPH_PRODUCTS,
  MAX_SERIALIZATION_ATTEMPTS,
  nonnegativeBigInt,
  openResourceQty,
  positiveBigInt,
  positiveInteger,
  replacementResult,
  rollback,
  rows,
  uniqueSorted,
  type ClaimRepositoryDependencies,
  type FulfillmentClaim,
  type FulfillmentClaimLine,
  type LockedOrder,
  type PersistedClaim,
  type RuntimeAuthority,
} from "./claim-primitives";

/** Operation states from which a package conversion can still be executed. */
const EXECUTABLE_CONVERSION_STATUSES: readonly string[] = ["pending", "ready"];

/** Bounds BFS iterations so malformed historical cycles can never spin forever. */
const MAX_POOLED_CASCADE_DONORS = 250;

export function claimHasShareableConversionSurplus(claim: PersistedClaim): boolean {
  return claim.plan.operations.some(
    (op) =>
      op.operationType !== "component_build"
      && op.parentOperationKey === null
      && BigInt(op.outputQty) > BigInt(op.committedOutputQty),
  );
}

type ActivePooledShareRecord = {
  id: bigint | null;
  followerClaimId: bigint;
  followerClaimLineId: bigint;
  lineKey: string;
  donorClaimId: bigint;
  donorOperationKey: string;
  warehouseId: number;
  operationType: "break_pack" | "assemble_pack" | "directed_conversion";
  authorityId: number;
  sourceVariantId: number;
  destinationVariantId: number;
  outputLocationId: number | null;
  openShareQty: bigint;
};

/**
 * Whether a donor's conversion can still run on an active donor claim.
 * Mirrors the executable check in claim-operation-lineage.ts and verifies
 * that the donor claim itself is still active.
 */
export async function donorConversionIsExecutable(
  client: PoolClient,
  donorClaimId: bigint,
  operationKey: string,
): Promise<boolean> {
  const operation = rows(await client.query(
    `SELECT co.status, co.executed_executions, co.released_executions, c.status AS claim_status
     FROM inventory.availability_claim_operations AS co
     JOIN inventory.availability_claims AS c
       ON c.id = co.claim_id
     WHERE co.claim_id = $1 AND co.operation_key = $2`,
    [donorClaimId.toString(), operationKey],
  ))[0];
  return Boolean(operation)
    && String(operation.claim_status) === "active"
    && EXECUTABLE_CONVERSION_STATUSES.includes(String(operation.status))
    && BigInt(String(operation.executed_executions)) === BigInt(0)
    && BigInt(String(operation.released_executions)) === BigInt(0);
}

/**
 * Ensures any legacy or raw-seeded active claim with `plan_payload.pooledOperations`
 * has corresponding relational rows in `inventory.availability_claim_pooled_shares`
 * whenever its referenced donor operation exists.
 */
async function ensureClaimLinePooledSharesHydrated(
  client: PoolClient,
  claim: PersistedClaim,
  line: { id: bigint; orderItemId: number; targetVariantId: number; plannedQty: bigint; releasedTargetQty: bigint },
): Promise<ActivePooledShareRecord[]> {
  const lineKey = `order-item:${line.orderItemId}`;
  const planPooledOps = (claim.plan.pooledOperations ?? []).filter(
    (op) => op.lineKey === lineKey && op.destinationVariantId === line.targetVariantId,
  );
  if (planPooledOps.length === 0) return [];
  const hasRelation = await pooledSharesRelationExists(client);
  if (hasRelation) {
    const existingRows = rows(await client.query(
      `SELECT id, follower_claim_id, follower_claim_line_id, line_key,
              donor_claim_id, donor_operation_key, warehouse_id,
              operation_type, authority_id, source_variant_id,
              destination_variant_id, output_location_id,
              shared_output_qty, materialized_qty, released_qty, status
       FROM inventory.availability_claim_pooled_shares
       WHERE follower_claim_id = $1 AND follower_claim_line_id = $2
       ORDER BY id ASC
       FOR UPDATE`,
      [claim.id.toString(), line.id.toString()],
    ));
    if (existingRows.length > 0) {
      return existingRows
        .filter((row) => String(row.status) === "active")
        .map((row) => ({
          id: positiveBigInt(row.id, "pooledShare.id"),
          followerClaimId: positiveBigInt(row.follower_claim_id, "pooledShare.followerClaimId"),
          followerClaimLineId: positiveBigInt(row.follower_claim_line_id, "pooledShare.followerClaimLineId"),
          lineKey: String(row.line_key),
          donorClaimId: positiveBigInt(row.donor_claim_id, "pooledShare.donorClaimId"),
          donorOperationKey: String(row.donor_operation_key),
          warehouseId: positiveInteger(row.warehouse_id, "pooledShare.warehouseId"),
          operationType: row.operation_type,
          authorityId: positiveInteger(row.authority_id, "pooledShare.authorityId"),
          sourceVariantId: positiveInteger(row.source_variant_id, "pooledShare.sourceVariantId"),
          destinationVariantId: positiveInteger(row.destination_variant_id, "pooledShare.destinationVariantId"),
          outputLocationId: row.output_location_id == null
            ? null
            : positiveInteger(row.output_location_id, "pooledShare.outputLocationId"),
          openShareQty: positiveBigInt(row.shared_output_qty, "pooledShare.sharedOutputQty")
            - nonnegativeBigInt(row.materialized_qty, "pooledShare.materializedQty")
            - nonnegativeBigInt(row.released_qty, "pooledShare.releasedQty"),
        }))
        .filter((record) => record.openShareQty > BigInt(0));
    }

    if (planPooledOps.length > 0) {
      const selfBacked = await loadLineSelfBackedQty(client, claim.id, line.id);
      let remainingUnbacked = line.plannedQty - line.releasedTargetQty - selfBacked;
      if (remainingUnbacked < BigInt(0)) remainingUnbacked = BigInt(0);

      const grouped = new Map<string, (typeof planPooledOps)[number] & { totalQty: bigint }>();
      for (const op of planPooledOps) {
        const key = `${op.donorClaimId}:${op.donorOperationKey}`;
        const prev = grouped.get(key);
        if (prev) {
          prev.totalQty += BigInt(op.committedOutputQty);
        } else {
          grouped.set(key, { ...op, totalQty: BigInt(op.committedOutputQty) });
        }
      }

      for (const entry of grouped.values()) {
        if (BigInt(entry.donorClaimId) === claim.id || entry.totalQty <= BigInt(0)) continue;
        const openForEntry = remainingUnbacked < entry.totalQty ? remainingUnbacked : entry.totalQty;
        remainingUnbacked -= openForEntry;
        const materializedQty = entry.totalQty - openForEntry;
        const status = openForEntry === BigInt(0) ? "materialized" : "active";
        await client.query(
          `INSERT INTO inventory.availability_claim_pooled_shares (
             follower_claim_id, follower_claim_line_id, line_key,
             donor_claim_id, donor_operation_key, warehouse_id,
             operation_type, authority_id, source_variant_id,
             destination_variant_id, output_location_id,
             shared_output_qty, materialized_qty, released_qty, status
           )
           SELECT $1::bigint, $2::bigint, $3::text, $4::bigint, $5::text, $6::integer,
                  $7::text, $8::integer, $9::integer, $10::integer, $11::integer,
                  $12::bigint, $13::bigint, 0, $14::text
           WHERE EXISTS (
             SELECT 1 FROM inventory.availability_claim_operations AS dco
             WHERE dco.claim_id = $4::bigint AND dco.operation_key = $5::text
           )
           ON CONFLICT (follower_claim_id, follower_claim_line_id, donor_claim_id, donor_operation_key)
           DO NOTHING`,
          [
            claim.id.toString(),
            line.id.toString(),
            lineKey,
            entry.donorClaimId,
            entry.donorOperationKey,
            entry.warehouseId,
            entry.operationType,
            entry.authorityId,
            entry.sourceVariantId,
            entry.destinationVariantId,
            entry.outputLocationId,
            entry.totalQty.toString(),
            materializedQty.toString(),
            status,
          ],
        );
      }

      const hydratedRows = rows(await client.query(
        `SELECT id, follower_claim_id, follower_claim_line_id, line_key,
                donor_claim_id, donor_operation_key, warehouse_id,
                operation_type, authority_id, source_variant_id,
                destination_variant_id, output_location_id,
                shared_output_qty, materialized_qty, released_qty
         FROM inventory.availability_claim_pooled_shares
         WHERE follower_claim_id = $1 AND follower_claim_line_id = $2 AND status = 'active'
         ORDER BY id ASC
         FOR UPDATE`,
        [claim.id.toString(), line.id.toString()],
      ));
      if (hydratedRows.length > 0) {
        return hydratedRows.map((row) => ({
          id: positiveBigInt(row.id, "pooledShare.id"),
          followerClaimId: positiveBigInt(row.follower_claim_id, "pooledShare.followerClaimId"),
          followerClaimLineId: positiveBigInt(row.follower_claim_line_id, "pooledShare.followerClaimLineId"),
          lineKey: String(row.line_key),
          donorClaimId: positiveBigInt(row.donor_claim_id, "pooledShare.donorClaimId"),
          donorOperationKey: String(row.donor_operation_key),
          warehouseId: positiveInteger(row.warehouse_id, "pooledShare.warehouseId"),
          operationType: row.operation_type,
          authorityId: positiveInteger(row.authority_id, "pooledShare.authorityId"),
          sourceVariantId: positiveInteger(row.source_variant_id, "pooledShare.sourceVariantId"),
          destinationVariantId: positiveInteger(row.destination_variant_id, "pooledShare.destinationVariantId"),
          outputLocationId: row.output_location_id == null
            ? null
            : positiveInteger(row.output_location_id, "pooledShare.outputLocationId"),
          openShareQty: positiveBigInt(row.shared_output_qty, "pooledShare.sharedOutputQty")
            - nonnegativeBigInt(row.materialized_qty, "pooledShare.materializedQty")
            - nonnegativeBigInt(row.released_qty, "pooledShare.releasedQty"),
        }));
      }
    }
  }

  if (planPooledOps.length === 0) return [];
  const selfBacked = await loadLineSelfBackedQty(client, claim.id, line.id);
  let remainingUnbacked = line.plannedQty - line.releasedTargetQty - selfBacked;
  if (remainingUnbacked < BigInt(0)) remainingUnbacked = BigInt(0);
  const fallback: ActivePooledShareRecord[] = [];
  for (const op of planPooledOps) {
    if (remainingUnbacked <= BigInt(0)) break;
    const opQty = BigInt(op.committedOutputQty);
    const openQty = remainingUnbacked < opQty ? remainingUnbacked : opQty;
    remainingUnbacked -= openQty;
    if (openQty > BigInt(0)) {
      fallback.push({
        id: null,
        followerClaimId: claim.id,
        followerClaimLineId: line.id,
        lineKey,
        donorClaimId: BigInt(op.donorClaimId),
        donorOperationKey: op.donorOperationKey,
        warehouseId: op.warehouseId,
        operationType: op.operationType,
        authorityId: op.authorityId,
        sourceVariantId: op.sourceVariantId,
        destinationVariantId: op.destinationVariantId,
        outputLocationId: op.outputLocationId,
        openShareQty: openQty,
      });
    }
  }
  return fallback;
}

async function loadLineSelfBackedQty(
  client: PoolClient,
  claimId: bigint,
  claimLineId: bigint,
): Promise<bigint> {
  const row = rows(await client.query(
    `SELECT
       COALESCE((
         SELECT SUM(GREATEST(cr.claimed_qty - cr.released_qty, 0))
         FROM inventory.availability_claim_resources AS cr
         WHERE cr.claim_id = $1
           AND cr.claim_line_id = $2
           AND cr.consumer_operation_key IS NULL
           AND cr.producer_operation_key IS NULL
       ), 0)::text AS direct_qty,
       COALESCE((
         SELECT SUM(COALESCE(co.committed_output_qty, 0))
         FROM inventory.availability_claim_operations AS co
         WHERE co.claim_id = $1
           AND co.claim_line_id = $2
           AND co.parent_operation_key IS NULL
           AND co.status NOT IN ('released', 'failed')
       ), 0)::text AS own_op_qty`,
    [claimId.toString(), claimLineId.toString()],
  ))[0];
  return nonnegativeBigInt(row?.direct_qty ?? 0, "lineSelfBacked.directQty")
    + nonnegativeBigInt(row?.own_op_qty ?? 0, "lineSelfBacked.ownOpQty");
}

async function discoverFollowerClaimRows(
  client: PoolClient,
  donorClaimId: bigint,
): Promise<Array<{ id: string; order_id: number }>> {
  const donorClaimIdText = donorClaimId.toString();
  const hasRelation = await pooledSharesRelationExists(client);
  if (hasRelation) {
    return rows(await client.query(
      `SELECT DISTINCT fc.id::text AS id, fc.order_id
       FROM inventory.availability_claims AS fc
       JOIN wms.orders AS fo
         ON fo.id = fc.order_id
         WHERE fc.status = 'active'
         AND fc.id <> ($1::text)::bigint
         AND (
           EXISTS (
             SELECT 1
             FROM inventory.availability_claim_pooled_shares AS ps
             WHERE ps.follower_claim_id = fc.id
               AND ps.donor_claim_id = ($1::text)::bigint
               AND ps.status = 'active'
           )
           OR (
             jsonb_typeof(fc.plan_payload->'pooledOperations') = 'array'
             AND EXISTS (
               SELECT 1
               FROM jsonb_array_elements(fc.plan_payload->'pooledOperations') AS elem
               WHERE elem->>'donorClaimId' = $1::text
             )
             AND NOT EXISTS (
               SELECT 1
               FROM inventory.availability_claim_pooled_shares AS ps0
               WHERE ps0.follower_claim_id = fc.id
                 AND ps0.donor_claim_id = ($1::text)::bigint
             )
           )
         )
       ORDER BY fc.order_id ASC, id ASC`,
      [donorClaimIdText],
    ));
  }

  return rows(await client.query(
    `SELECT fc.id::text AS id, fc.order_id, fc.plan_payload
     FROM inventory.availability_claims AS fc
     JOIN wms.orders AS fo
       ON fo.id = fc.order_id
     WHERE fc.status = 'active'
       AND fc.id <> ($1::text)::bigint
       AND jsonb_typeof(fc.plan_payload->'pooledOperations') = 'array'
       AND EXISTS (
         SELECT 1
         FROM jsonb_array_elements(fc.plan_payload->'pooledOperations') AS elem
         WHERE elem->>'donorClaimId' = $1::text
       )
     ORDER BY fc.order_id ASC, fc.id ASC`,
    [donorClaimIdText],
  )).filter((row) =>
    String(row.id) !== donorClaimIdText
    && Array.isArray((row.plan_payload as { pooledOperations?: unknown })?.pooledOperations)
    && ((row.plan_payload as { pooledOperations: Array<{ donorClaimId?: unknown }> }).pooledOperations)
      .some((elem) => String(elem?.donorClaimId ?? "") === donorClaimIdText));
}

async function advancePooledShareMaterialization(
  client: PoolClient,
  shares: readonly ActivePooledShareRecord[],
  materializedAmount: bigint,
  disposition: { kind: "materialized" } | { kind: "promoted"; promotedOperationKey: string },
  occurredAt: Date,
): Promise<Array<{ donorClaimId: string; donorOperationKey: string; lineKey: string; delta: bigint }>> {
  let remaining = materializedAmount;
  const deltas: Array<{ donorClaimId: string; donorOperationKey: string; lineKey: string; delta: bigint }> = [];
  for (const share of shares) {
    if (remaining <= BigInt(0)) break;
    if (share.openShareQty <= BigInt(0)) continue;
    const take = share.openShareQty < remaining ? share.openShareQty : remaining;
    remaining -= take;
    deltas.push({
      donorClaimId: share.donorClaimId.toString(),
      donorOperationKey: share.donorOperationKey,
      lineKey: share.lineKey,
      delta: take,
    });
    if (share.id != null) {
      const exhaustsShare = take === share.openShareQty;
      const nextStatus = !exhaustsShare
        ? "active"
        : disposition.kind === "promoted"
          ? "promoted"
          : "materialized";
      const promotedKey = exhaustsShare && disposition.kind === "promoted"
        ? disposition.promotedOperationKey
        : null;
      await client.query(
        `UPDATE inventory.availability_claim_pooled_shares
         SET materialized_qty = materialized_qty + $1,
             status = $2,
             promoted_operation_key = COALESCE($3, promoted_operation_key),
             updated_at = $4
         WHERE id = $5 AND status = 'active'`,
        [take.toString(), nextStatus, promotedKey, occurredAt, share.id.toString()],
      );
    }
    share.openShareQty -= take;
  }
  return deltas;
}

async function persistInPlaceClaimPlanUpdate(
  client: PoolClient,
  claim: PersistedClaim,
  mutation: {
    addedResources?: ClaimPlanDto["resourceClaims"];
    addedOperation?: ClaimPlanDto["operations"][number];
    consumedPooledDeltas: ReadonlyArray<{
      donorClaimId: string;
      donorOperationKey: string;
      lineKey: string;
      delta: bigint;
    }>;
  },
  occurredAt: Date,
): Promise<PersistedClaim> {
  const nextResources = [...claim.plan.resourceClaims];
  for (const added of mutation.addedResources ?? []) {
    const matchIndex = nextResources.findIndex(
      (res) =>
        res.lineKey === added.lineKey
        && (res.consumerOperationKey ?? null) === (added.consumerOperationKey ?? null)
        && res.warehouseId === added.warehouseId
        && res.warehouseLocationId === added.warehouseLocationId
        && res.inventoryLevelId === added.inventoryLevelId
        && res.sourceVariantId === added.sourceVariantId,
    );
    if (matchIndex >= 0) {
      const prev = nextResources[matchIndex];
      nextResources[matchIndex] = {
        ...prev,
        claimedQty: (BigInt(prev.claimedQty) + BigInt(added.claimedQty)).toString(),
      };
    } else {
      nextResources.push(added);
    }
  }

  const nextOperations = mutation.addedOperation
    ? [...claim.plan.operations, mutation.addedOperation]
    : [...claim.plan.operations];

  const remainingDeltaByKey = new Map<string, bigint>();
  for (const item of mutation.consumedPooledDeltas) {
    const k = `${item.lineKey}|${item.donorClaimId}|${item.donorOperationKey}`;
    remainingDeltaByKey.set(k, (remainingDeltaByKey.get(k) ?? BigInt(0)) + item.delta);
  }

  const nextPooled: NonNullable<ClaimPlanDto["pooledOperations"]> = [];
  for (const op of claim.plan.pooledOperations ?? []) {
    const k = `${op.lineKey}|${op.donorClaimId}|${op.donorOperationKey}`;
    const toConsume = remainingDeltaByKey.get(k) ?? BigInt(0);
    const currentQty = BigInt(op.committedOutputQty);
    if (toConsume <= BigInt(0)) {
      nextPooled.push(op);
      continue;
    }
    if (toConsume >= currentQty) {
      remainingDeltaByKey.set(k, toConsume - currentQty);
    } else {
      remainingDeltaByKey.set(k, BigInt(0));
      nextPooled.push({
        ...op,
        committedOutputQty: (currentQty - toConsume).toString(),
      });
    }
  }

  const rawNextPlan: ClaimPlanDto = {
    ...claim.plan,
    resourceClaims: nextResources,
    operations: nextOperations,
  };
  if (nextPooled.length > 0) {
    rawNextPlan.pooledOperations = nextPooled;
  } else {
    delete rawNextPlan.pooledOperations;
  }

  const nextPlan = claimPlanSchema.parse(rawNextPlan);
  const nextPlanHash = hash(nextPlan);
  const updated = await client.query(
    `UPDATE inventory.availability_claims
     SET plan_payload = $2::jsonb,
         plan_hash = $3,
         updated_at = $4
     WHERE id = $1 AND status = 'active'`,
    [claim.id.toString(), JSON.stringify(nextPlan), nextPlanHash, occurredAt],
  );
  if (updated.rowCount !== 1) {
    throw new InventoryAvailabilityClaimRepositoryError(
      "ACTIVE_CLAIM_STATE_CHANGED",
      "The active canonical claim changed while materializing its pooled share in-place.",
      { claimId: claim.id.toString() },
    );
  }
  return {
    ...claim,
    plan: nextPlan,
    planHash: nextPlanHash,
  };
}

async function bindDirectPickBinStockInPlace<TClaim extends PersistedClaim>(
  deps: ClaimRepositoryDependencies,
  client: PoolClient,
  input: {
    claim: TClaim;
    lineId: bigint;
    orderItemId: number;
    targetVariantId: number;
    warehouseId: number;
    warehouseLocationId: number;
    maxDesiredQty: bigint;
    shares: ActivePooledShareRecord[];
    commandKey: string;
    actor: string;
    reason: string;
    occurredAt: Date;
  },
): Promise<{ claim: TClaim; boundQty: bigint }> {
  if (input.maxDesiredQty <= BigInt(0) || input.shares.length === 0) {
    return { claim: input.claim, boundQty: BigInt(0) };
  }
  const totalShareOpen = input.shares.reduce((sum, s) => sum + s.openShareQty, BigInt(0));
  const cap = input.maxDesiredQty < totalShareOpen ? input.maxDesiredQty : totalShareOpen;
  if (cap <= BigInt(0)) {
    return { claim: input.claim, boundQty: BigInt(0) };
  }

  const levelRow = rows(await client.query(
    `SELECT id, variant_qty, reserved_qty
     FROM inventory.inventory_levels
     WHERE warehouse_location_id = $1 AND product_variant_id = $2
     FOR UPDATE`,
    [input.warehouseLocationId, input.targetVariantId],
  ))[0];
  if (!levelRow || levelRow.id == null) {
    return { claim: input.claim, boundQty: BigInt(0) };
  }
  const freeQty = BigInt(Number(levelRow.variant_qty)) - BigInt(Number(levelRow.reserved_qty));
  if (freeQty <= BigInt(0)) {
    return { claim: input.claim, boundQty: BigInt(0) };
  }
  const bindQty = freeQty < cap ? freeQty : cap;
  const inventoryLevelId = positiveInteger(levelRow.id, "inventoryLevel.id");

  await client.query(
    `SELECT id
     FROM inventory.inventory_lots
     WHERE product_variant_id = $1 AND warehouse_location_id = $2 AND status = 'active'
     ORDER BY warehouse_location_id, product_variant_id, received_at, id
     FOR UPDATE`,
    [input.targetVariantId, input.warehouseLocationId],
  );

  const targetResourceRow = rows(await client.query(
    `INSERT INTO inventory.availability_claim_resources (
       claim_id, claim_line_id, consumer_operation_key, producer_operation_key,
       warehouse_id, warehouse_location_id, inventory_level_id, source_variant_id, claimed_qty
     ) VALUES ($1, $2, NULL, NULL, $3, $4, $5, $6, $7)
     ON CONFLICT (
       claim_line_id, warehouse_id, warehouse_location_id, inventory_level_id,
       source_variant_id, COALESCE(consumer_operation_key, ''), COALESCE(producer_operation_key, '')
     ) DO UPDATE
       SET claimed_qty = inventory.availability_claim_resources.claimed_qty + EXCLUDED.claimed_qty,
           updated_at = $8
     RETURNING id`,
    [
      input.claim.id.toString(),
      input.lineId.toString(),
      input.warehouseId,
      input.warehouseLocationId,
      inventoryLevelId,
      input.targetVariantId,
      bindQty.toString(),
      input.occurredAt,
    ],
  ))[0];
  const targetResourceId = positiveBigInt(targetResourceRow?.id, "targetClaimResource.id");

  const allocations = await deps.inventoryWriter.reserveResource({
    client,
    commandKey: input.commandKey,
    claimId: input.claim.id,
    claimResourceId: targetResourceId,
    inventoryLevelId,
    warehouseLocationId: input.warehouseLocationId,
    sourceVariantId: input.targetVariantId,
    claimedQty: positiveInteger(Number(bindQty), "pooledInPlaceBind.bindQty"),
    orderId: input.claim.orderId,
    orderItemId: input.orderItemId,
    consumerOperationKey: null,
    actor: input.actor,
    occurredAt: input.occurredAt,
  });

  for (const allocation of allocations) {
    const inserted = await client.query(
      `INSERT INTO inventory.availability_claim_lot_allocations (
         claim_id, claim_resource_id, inventory_lot_id, claimed_qty, unit_cost_mills,
         po_unit_cost_mills, packaging_unit_cost_mills, landed_unit_cost_mills
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (claim_resource_id, inventory_lot_id) DO UPDATE
         SET claimed_qty = inventory.availability_claim_lot_allocations.claimed_qty + EXCLUDED.claimed_qty,
             updated_at = $9
         WHERE inventory.availability_claim_lot_allocations.unit_cost_mills = EXCLUDED.unit_cost_mills
           AND inventory.availability_claim_lot_allocations.po_unit_cost_mills = EXCLUDED.po_unit_cost_mills
           AND inventory.availability_claim_lot_allocations.packaging_unit_cost_mills = EXCLUDED.packaging_unit_cost_mills
           AND inventory.availability_claim_lot_allocations.landed_unit_cost_mills = EXCLUDED.landed_unit_cost_mills
       RETURNING id`,
      [
        input.claim.id.toString(),
        targetResourceId.toString(),
        allocation.inventoryLotId,
        allocation.qty,
        allocation.unitCostMills.toString(),
        allocation.poUnitCostMills.toString(),
        allocation.packagingUnitCostMills.toString(),
        allocation.landedUnitCostMills.toString(),
        input.occurredAt,
      ],
    );
    if (inserted.rowCount !== 1) {
      throw new InventoryAvailabilityClaimRepositoryError(
        "CLAIM_RECONCILIATION_COST_CHANGED",
        "The target FIFO lot cost no longer matches existing claim lineage.",
        { inventoryLotId: allocation.inventoryLotId },
      );
    }
  }

  const deltas = await advancePooledShareMaterialization(
    client,
    input.shares,
    bindQty,
    { kind: "materialized" },
    input.occurredAt,
  );
  const lineKey = `order-item:${input.orderItemId}`;
  const updatedBase = await persistInPlaceClaimPlanUpdate(
    client,
    input.claim,
    {
      addedResources: [{
        lineKey,
        consumerOperationKey: null,
        warehouseId: input.warehouseId,
        warehouseLocationId: input.warehouseLocationId,
        inventoryLevelId,
        sourceVariantId: input.targetVariantId,
        claimedQty: bindQty.toString(),
      }],
      consumedPooledDeltas: deltas,
    },
    input.occurredAt,
  );

  const evidence = {
    schemaVersion: "inventory_availability_claim_remote_conversion_replacement_event_v1",
    eventType: "claim_remote_conversion_replaced",
    claimId: input.claim.id.toString(),
    claimLineId: input.lineId.toString(),
    orderItemId: input.orderItemId,
    pickWarehouseId: input.warehouseId,
    targetWarehouseLocationId: input.warehouseLocationId,
    targetClaimResourceId: targetResourceId.toString(),
    requestedPickQty: bindQty.toString(),
    replacedTargetQty: bindQty.toString(),
    replacedPooledFollowerQty: bindQty.toString(),
    releasedOperations: [],
    releasedClaimResources: [],
  };
  await client.query(
    `INSERT INTO inventory.availability_claim_events (
       claim_id, event_type, from_status, to_status, evidence_payload,
       evidence_hash, actor, reason, occurred_at
     ) VALUES ($1, 'claim_remote_conversion_replaced', 'active', 'active', $2::jsonb, $3, $4, $5, $6)`,
    [
      input.claim.id.toString(),
      JSON.stringify(evidence),
      hash(evidence),
      input.actor,
      input.reason,
      input.occurredAt,
    ],
  );

  return {
    claim: { ...input.claim, ...updatedBase },
    boundQty: bindQty,
  };
}

async function resolveAuthorizedPromotionPath(
  client: PoolClient,
  share: ActivePooledShareRecord,
): Promise<ClaimPickPackagingPath | null> {
  const directPath = await readClaimPickPackagingPath(client, share.authorityId);
  if (
    directPath
    && directPath.authorityState === "allowed"
    && directPath.validationState === "valid"
    && directPath.sourceVariantId === share.sourceVariantId
    && directPath.destinationVariantId === share.destinationVariantId
    && directPath.operationType === share.operationType
  ) {
    return directPath;
  }

  const fallbackRow = rows(await client.query(
    `SELECT path.id
     FROM catalog.product_variants AS dest
     JOIN inventory.transformation_model_heads AS head
       ON head.product_id = dest.product_id
     JOIN inventory.transformation_model_paths AS path
       ON path.model_id = head.active_model_id
     WHERE dest.id = $1::integer
       AND path.source_variant_id = $2::integer
       AND path.destination_variant_id = $1::integer
       AND path.operation_type = $3::text
       AND path.authority_state = 'allowed'
       AND path.validation_state = 'valid'
     ORDER BY path.id ASC
     LIMIT 1`,
    [share.destinationVariantId, share.sourceVariantId, share.operationType],
  ))[0];
  if (!fallbackRow?.id) return null;
  const activePath = await readClaimPickPackagingPath(
    client,
    positiveInteger(fallbackRow.id, "transformationPath.id"),
  );
  if (
    !activePath
    || activePath.authorityState !== "allowed"
    || activePath.validationState !== "valid"
  ) {
    return null;
  }
  return activePath;
}

async function selectAndLockPromotionSourceLevels(
  client: PoolClient,
  input: {
    warehouseId: number;
    sourceVariantId: number;
    requiredSourceQty: bigint;
    preferredSourceLocationId?: number;
  },
): Promise<Array<{ inventoryLevelId: number; warehouseLocationId: number; takeQty: bigint }> | null> {
  const candidates = rows(await client.query(
    `SELECT level.id AS inventory_level_id,
            level.warehouse_location_id,
            (level.variant_qty - level.reserved_qty) AS free_qty,
            (SELECT MIN(lot.received_at)
             FROM inventory.inventory_lots AS lot
             WHERE lot.product_variant_id = level.product_variant_id
               AND lot.warehouse_location_id = level.warehouse_location_id
               AND lot.status = 'active'
               AND (lot.qty_on_hand - lot.qty_reserved) > 0) AS oldest_lot_at
     FROM inventory.inventory_levels AS level
     JOIN warehouse.warehouse_locations AS loc
       ON loc.id = level.warehouse_location_id
     WHERE level.product_variant_id = $1
       AND loc.warehouse_id = $2
       AND loc.is_active = 1
       AND loc.cycle_count_freeze_id IS NULL
       AND (level.variant_qty - level.reserved_qty) > 0`,
    [input.sourceVariantId, input.warehouseId],
  ));
  const unavailable = () => {
    if (input.preferredSourceLocationId != null) throw new InventoryAvailabilityClaimRepositoryError("CLAIM_PICK_REPLEN_SOURCE_CHANGED", "The designated replenishment bin cannot supply the conversion. Refresh the order before picking.", {expectedLocationId:input.preferredSourceLocationId});
    return null;
  };
  if (candidates.length === 0) return unavailable();

  const sorted = candidates.filter(row => input.preferredSourceLocationId == null || Number(row.warehouse_location_id) === input.preferredSourceLocationId).sort((left, right) => {
    const leftPreferred = input.preferredSourceLocationId != null
      && Number(left.warehouse_location_id) === input.preferredSourceLocationId ? 0 : 1;
    const rightPreferred = input.preferredSourceLocationId != null
      && Number(right.warehouse_location_id) === input.preferredSourceLocationId ? 0 : 1;
    if (leftPreferred !== rightPreferred) return leftPreferred - rightPreferred;
    const leftOldest = left.oldest_lot_at ? new Date(String(left.oldest_lot_at)).getTime() : Number.MAX_SAFE_INTEGER;
    const rightOldest = right.oldest_lot_at ? new Date(String(right.oldest_lot_at)).getTime() : Number.MAX_SAFE_INTEGER;
    if (leftOldest !== rightOldest) return leftOldest - rightOldest;
    const freeDiff = Number(right.free_qty) - Number(left.free_qty);
    if (freeDiff !== 0) return freeDiff;
    return Number(left.warehouse_location_id) - Number(right.warehouse_location_id)
      || Number(left.inventory_level_id) - Number(right.inventory_level_id);
  });

  let remaining = input.requiredSourceQty;
  const selected: Array<{ inventoryLevelId: number; warehouseLocationId: number; takeQty: bigint }> = [];
  for (const row of sorted) {
    if (remaining <= BigInt(0)) break;
    const free = BigInt(Math.max(0, Number(row.free_qty)));
    if (free <= BigInt(0)) continue;
    const take = free < remaining ? free : remaining;
    selected.push({
      inventoryLevelId: positiveInteger(row.inventory_level_id, "sourceLevel.id"),
      warehouseLocationId: positiveInteger(row.warehouse_location_id, "sourceLevel.warehouseLocationId"),
      takeQty: take,
    });
    remaining -= take;
  }
  if (remaining > BigInt(0)) return unavailable();

  const lockedRows = rows(await client.query(
    `SELECT id, warehouse_location_id, variant_qty, reserved_qty
     FROM inventory.inventory_levels
     WHERE id = ANY($1::integer[])
     ORDER BY warehouse_location_id, product_variant_id, id
     FOR UPDATE`,
    [selected.map((s) => s.inventoryLevelId)],
  ));
  const lockedById = new Map(lockedRows.map((row) => [Number(row.id), row]));
  for (const item of selected) {
    const locked = lockedById.get(item.inventoryLevelId);
    if (!locked) return unavailable();
    const freeUnderLock = BigInt(Number(locked.variant_qty)) - BigInt(Number(locked.reserved_qty));
    if (freeUnderLock < item.takeQty) return unavailable();
  }
  return [...selected].sort(
    (a, b) => a.warehouseLocationId - b.warehouseLocationId || a.inventoryLevelId - b.inventoryLevelId,
  );
}

/**
 * Promotes an unbacked pooled conversion share directly onto the active follower
 * claim as a self-owned `availability_claim_operations` row + reserved source
 * `availability_claim_resources` row inside the caller's SERIALIZABLE transaction.
 *
 * Works safely even when the follower claim has already-picked units on the same
 * line or sibling lines (`picked_target_qty > 0`), without superseding `claim.id`.
 */
async function promotePooledConversionInPlace<TClaim extends PersistedClaim>(
  deps: ClaimRepositoryDependencies,
  client: PoolClient,
  input: {
    claim: TClaim;
    lineId: bigint;
    orderItemId: number;
    targetVariantId: number;
    warehouseId: number;
    outputLocationId: number | null;
    neededOutputQty: bigint;
    shares: ActivePooledShareRecord[];
    requireInlineAtPick: boolean;
    preferredSourceLocationId?: number;
    commandKeyPrefix: string;
    actor: string;
    reason: string;
    occurredAt: Date;
  },
): Promise<{ claim: TClaim; promotedOperationKey: string; plannedOperation: ClaimPlanDto["operations"][number] } | null> {
  if (input.neededOutputQty <= BigInt(0) || input.shares.length === 0) return null;
  const templateShare = input.shares[0];
  const path = await resolveAuthorizedPromotionPath(client, templateShare);
  if (!path) return null;

  const pathInputQty = BigInt(path.inputQty);
  const pathOutputQty = BigInt(path.outputQty);
  const plannedExecutions = (input.neededOutputQty + pathOutputQty - BigInt(1)) / pathOutputQty;
  const requiredSourceQty = plannedExecutions * pathInputQty;
  const totalOutputQty = plannedExecutions * pathOutputQty;
  const committedOutputQty = input.neededOutputQty;
  const lineKey = `order-item:${input.orderItemId}`;
  const promotionTag = hash({
    prefix: input.commandKeyPrefix,
    claimId: input.claim.id.toString(),
    lineId: input.lineId.toString(),
    existingOps: input.claim.plan.operations.length,
  }).slice(0, 12);
  const operationKey = `${lineKey}:warehouse:${input.warehouseId}:path:${path.id}:promoted:${promotionTag}`;

  const plannedOperation: ClaimPlanDto["operations"][number] = {
    lineKey,
    warehouseId: input.warehouseId,
    operationKey,
    parentOperationKey: null,
    operationType: templateShare.operationType,
    authorityId: path.id,
    sourceVariantIds: [path.sourceVariantId],
    inputs: [{ sourceVariantId: path.sourceVariantId, requiredQty: requiredSourceQty.toString() }],
    destinationVariantId: path.destinationVariantId,
    plannedExecutions: plannedExecutions.toString(),
    outputQty: totalOutputQty.toString(),
    committedOutputQty: committedOutputQty.toString(),
    outputLocationId: input.outputLocationId,
  };

  if (path.operationType !== "break_pack" && !isClaimPickRepackaging(plannedOperation, path)) {
    if (input.requireInlineAtPick) {
      throw new InventoryAvailabilityClaimRepositoryError(
        "CLAIM_PICK_OPERATION_REQUIRES_WORK",
        "This transformation requires explicit warehouse work; it is not same-product package conversion.",
        { claimId: input.claim.id.toString(), operationKey },
      );
    }
    return null;
  }

  const selectedSources = await selectAndLockPromotionSourceLevels(client, {
    warehouseId: input.warehouseId,
    sourceVariantId: path.sourceVariantId,
    requiredSourceQty,
    preferredSourceLocationId: input.preferredSourceLocationId,
  });
  if (!selectedSources) return null;

  if (input.requireInlineAtPick) {
    const inlineAllowed = await deps.isPackageConversionInline(client, {
      destinationVariantId: path.destinationVariantId,
      warehouseId: input.warehouseId,
      outputQty: totalOutputQty,
      method: path.operationType === "break_pack" ? "case_break" : "package_conversion",
    });
    if (!inlineAllowed) {
      throw new InventoryAvailabilityClaimRepositoryError(
        "CLAIM_PICK_REPLENISHMENT_REQUIRED",
        "This package conversion is configured for queued warehouse work, not inline picking.",
        { claimId: input.claim.id.toString(), operationKey },
      );
    }
  }

  const insertedOp = rows(await client.query(
    `INSERT INTO inventory.availability_claim_operations (
       claim_id, claim_line_id, operation_key, parent_operation_key, warehouse_id,
       operation_type, authority_id, destination_variant_id, planned_executions,
       output_qty, committed_output_qty, output_location_id
     ) VALUES ($1, $2, $3, NULL, $4, $5, $6, $7, $8, $9, $10, $11)
     RETURNING id`,
    [
      input.claim.id.toString(),
      input.lineId.toString(),
      operationKey,
      input.warehouseId,
      path.operationType,
      path.id,
      path.destinationVariantId,
      plannedExecutions.toString(),
      totalOutputQty.toString(),
      committedOutputQty.toString(),
      input.outputLocationId,
    ],
  ))[0];
  const claimOperationId = positiveBigInt(insertedOp?.id, "promotedClaimOperation.id");
  await client.query(
    `INSERT INTO inventory.availability_claim_operation_inputs (
       claim_operation_id, claim_id, source_variant_id, required_qty, input_ordinal
     ) VALUES ($1, $2, $3, $4, 0)`,
    [claimOperationId.toString(), input.claim.id.toString(), path.sourceVariantId, requiredSourceQty.toString()],
  );

  const addedResources: ClaimPlanDto["resourceClaims"] = [];
  for (const source of selectedSources) {
    const insertedRes = rows(await client.query(
      `INSERT INTO inventory.availability_claim_resources (
         claim_id, claim_line_id, consumer_operation_key, producer_operation_key,
         warehouse_id, warehouse_location_id, inventory_level_id, source_variant_id, claimed_qty
       ) VALUES ($1, $2, $3, NULL, $4, $5, $6, $7, $8)
       RETURNING id`,
      [
        input.claim.id.toString(),
        input.lineId.toString(),
        operationKey,
        input.warehouseId,
        source.warehouseLocationId,
        source.inventoryLevelId,
        path.sourceVariantId,
        source.takeQty.toString(),
      ],
    ))[0];
    const claimResourceId = positiveBigInt(insertedRes?.id, "promotedSourceClaimResource.id");
    const lotAllocations = await deps.inventoryWriter.reserveResource({
      client,
      commandKey: `${input.commandKeyPrefix}:promote-reserve:${claimResourceId}`,
      claimId: input.claim.id,
      claimResourceId,
      inventoryLevelId: source.inventoryLevelId,
      warehouseLocationId: source.warehouseLocationId,
      sourceVariantId: path.sourceVariantId,
      claimedQty: positiveInteger(Number(source.takeQty), "promotedSource.takeQty"),
      orderId: input.claim.orderId,
      orderItemId: input.orderItemId,
      consumerOperationKey: operationKey,
      actor: input.actor,
      occurredAt: input.occurredAt,
    });
    for (const allocation of lotAllocations) {
      await client.query(
        `INSERT INTO inventory.availability_claim_lot_allocations (
           claim_id, claim_resource_id, inventory_lot_id, claimed_qty, unit_cost_mills,
           po_unit_cost_mills, packaging_unit_cost_mills, landed_unit_cost_mills
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          input.claim.id.toString(),
          claimResourceId.toString(),
          allocation.inventoryLotId,
          allocation.qty,
          allocation.unitCostMills.toString(),
          allocation.poUnitCostMills.toString(),
          allocation.packagingUnitCostMills.toString(),
          allocation.landedUnitCostMills.toString(),
        ],
      );
    }
    addedResources.push({
      lineKey,
      consumerOperationKey: operationKey,
      warehouseId: input.warehouseId,
      warehouseLocationId: source.warehouseLocationId,
      inventoryLevelId: source.inventoryLevelId,
      sourceVariantId: path.sourceVariantId,
      claimedQty: source.takeQty.toString(),
    });
  }

  const deltas = await advancePooledShareMaterialization(
    client,
    input.shares,
    committedOutputQty,
    { kind: "promoted", promotedOperationKey: operationKey },
    input.occurredAt,
  );
  const updatedBase = await persistInPlaceClaimPlanUpdate(
    client,
    input.claim,
    {
      addedResources,
      addedOperation: plannedOperation,
      consumedPooledDeltas: deltas,
    },
    input.occurredAt,
  );

  const evidence = {
    schemaVersion: "inventory_availability_claim_pooled_promotion_event_v1",
    eventType: "claim_pooled_conversion_promoted",
    claimId: input.claim.id.toString(),
    claimLineId: input.lineId.toString(),
    orderItemId: input.orderItemId,
    promotedOperationKey: operationKey,
    authorityId: path.id,
    sourceVariantId: path.sourceVariantId,
    destinationVariantId: path.destinationVariantId,
    requiredSourceQty: requiredSourceQty.toString(),
    outputQty: totalOutputQty.toString(),
    committedOutputQty: committedOutputQty.toString(),
    outputLocationId: input.outputLocationId,
  };
  await client.query(
    `INSERT INTO inventory.availability_claim_events (
       claim_id, event_type, from_status, to_status, evidence_payload,
       evidence_hash, actor, reason, occurred_at
     ) VALUES ($1, 'claim_pooled_conversion_promoted', 'active', 'active', $2::jsonb, $3, $4, $5, $6)`,
    [
      input.claim.id.toString(),
      JSON.stringify(evidence),
      hash(evidence),
      input.actor,
      input.reason,
      input.occurredAt,
    ],
  );

  return {
    claim: { ...input.claim, ...updatedBase },
    promotedOperationKey: operationKey,
    plannedOperation,
  };
}

async function resolveDefaultPickLocationForLine(
  client: PoolClient,
  warehouseId: number,
  targetVariantId: number,
  fallbackLocationId: number | null,
): Promise<number | null> {
  if (fallbackLocationId != null) {
    const validRow = rows(await client.query(
      `SELECT id
       FROM warehouse.warehouse_locations
       WHERE id = $1
         AND warehouse_id = $2
         AND is_active = 1
         AND is_pickable = 1
         AND cycle_count_freeze_id IS NULL`,
      [fallbackLocationId, warehouseId],
    ))[0];
    if (validRow?.id != null) return positiveInteger(validRow.id, "outputLocation.id");
  }
  const slottedRow = rows(await client.query(
    `SELECT wl.id
     FROM warehouse.product_locations AS pl
     JOIN warehouse.warehouse_locations AS wl
       ON wl.id = pl.warehouse_location_id
     WHERE pl.product_variant_id = $1
       AND pl.status = 'active'
       AND wl.warehouse_id = $2
       AND wl.is_active = 1
       AND wl.is_pickable = 1
       AND wl.cycle_count_freeze_id IS NULL
     ORDER BY pl.is_primary DESC, pl.id ASC
     LIMIT 1`,
    [targetVariantId, warehouseId],
  ))[0];
  return slottedRow?.id != null ? positiveInteger(slottedRow.id, "slottedLocation.id") : null;
}

/**
 * Heals any stranded pooled lines on a claim that cannot be whole-claim superseded
 * because one or more lines already hold partially picked custody (`picked_target_qty > 0`).
 */
export async function healPartiallyPickedFollowerClaimInPlace(
  deps: ClaimRepositoryDependencies,
  client: PoolClient,
  input: {
    claim: PersistedClaim;
    actor: string;
    reason: string;
    idempotencyPrefix: string;
    occurredAt: Date;
  },
): Promise<{ claim: PersistedClaim; healedLineCount: number }> {
  let currentClaim = input.claim;
  let healedLineCount = 0;
  const lineRows = rows(await client.query(
    `SELECT id, order_item_id, target_variant_id, planned_qty,
            released_target_qty, consumed_target_qty, picked_target_qty
     FROM inventory.availability_claim_lines
     WHERE claim_id = $1
     ORDER BY id ASC
     FOR UPDATE`,
    [currentClaim.id.toString()],
  ));

  for (const row of lineRows) {
    const lineId = positiveBigInt(row.id, "claimLine.id");
    const orderItemId = positiveInteger(row.order_item_id, "claimLine.orderItemId");
    const targetVariantId = positiveInteger(row.target_variant_id, "claimLine.targetVariantId");
    const plannedQty = nonnegativeBigInt(row.planned_qty, "claimLine.plannedQty");
    const releasedTargetQty = nonnegativeBigInt(row.released_target_qty, "claimLine.releasedTargetQty");
    const consumedTargetQty = nonnegativeBigInt(row.consumed_target_qty, "claimLine.consumedTargetQty");
    const pickedTargetQty = nonnegativeBigInt(row.picked_target_qty, "claimLine.pickedTargetQty");
    const lineOpenTarget = plannedQty - releasedTargetQty - consumedTargetQty - pickedTargetQty;
    if (lineOpenTarget <= BigInt(0)) continue;

    const shares = await ensureClaimLinePooledSharesHydrated(client, currentClaim, {
      id: lineId,
      orderItemId,
      targetVariantId,
      plannedQty,
      releasedTargetQty,
    });
    if (shares.length === 0) continue;

    const strandedShares: ActivePooledShareRecord[] = [];
    for (const share of shares) {
      if (!await donorConversionIsExecutable(client, share.donorClaimId, share.donorOperationKey)) {
        strandedShares.push(share);
      }
    }
    if (strandedShares.length === 0) continue;

    const selfBackedTotal = await loadLineSelfBackedQty(client, currentClaim.id, lineId);
    const selfOpen = selfBackedTotal > (consumedTargetQty + pickedTargetQty)
      ? selfBackedTotal - (consumedTargetQty + pickedTargetQty)
      : BigInt(0);
    const unbackedOpen = lineOpenTarget > selfOpen ? lineOpenTarget - selfOpen : BigInt(0);
    if (unbackedOpen <= BigInt(0)) continue;

    const strandedTotal = strandedShares.reduce((sum, s) => sum + s.openShareQty, BigInt(0));
    let remainingNeed = unbackedOpen < strandedTotal ? unbackedOpen : strandedTotal;
    if (remainingNeed <= BigInt(0)) continue;

    const warehouseId = strandedShares[0].warehouseId;
    const outputLocationId = await resolveDefaultPickLocationForLine(
      client,
      warehouseId,
      targetVariantId,
      strandedShares[0].outputLocationId,
    );
    const linePrefix = `canonical:pooled-heal:${hash({
      prefix: input.idempotencyPrefix,
      claimId: currentClaim.id.toString(),
      lineId: lineId.toString(),
    })}`;

    let lineChanged = false;
    if (outputLocationId != null) {
      const bound = await bindDirectPickBinStockInPlace(deps, client, {
        claim: currentClaim,
        lineId,
        orderItemId,
        targetVariantId,
        warehouseId,
        warehouseLocationId: outputLocationId,
        maxDesiredQty: remainingNeed,
        shares: strandedShares,
        commandKey: `${linePrefix}:direct-bind`,
        actor: input.actor,
        reason: input.reason,
        occurredAt: input.occurredAt,
      });
      currentClaim = bound.claim;
      remainingNeed -= bound.boundQty;
      if (bound.boundQty > BigInt(0)) lineChanged = true;
    }

    if (remainingNeed > BigInt(0)) {
      const activeStranded = strandedShares.filter((s) => s.openShareQty > BigInt(0));
      const promoted = await promotePooledConversionInPlace(deps, client, {
        claim: currentClaim,
        lineId,
        orderItemId,
        targetVariantId,
        warehouseId,
        outputLocationId,
        neededOutputQty: remainingNeed,
        shares: activeStranded,
        requireInlineAtPick: false,
        commandKeyPrefix: linePrefix,
        actor: input.actor,
        reason: input.reason,
        occurredAt: input.occurredAt,
      });
      if (promoted) {
        currentClaim = promoted.claim;
        lineChanged = true;
      }
    }
    if (lineChanged) healedLineCount += 1;
  }

  return { claim: currentClaim, healedLineCount };
}

/**
 * Re-plans active follower claims that pooled onto `donorClaim` (and transitively
 * any superseded follower that was itself a donor on another line) inside the
 * caller's SERIALIZABLE transaction.
 *
 * - Unpicked followers (or followers whose picked lines are already fully picked)
 *   are re-planned via whole-claim replacement so Follower #1 becomes the new
 *   donor and subsequent followers pool onto Follower #1.
 * - Partially picked followers (`picked_target_qty > 0 && remainingRequestedQty > 0`)
 *   are healed in-place on their active claim by binding free pick-bin stock and/or
 *   promoting a self-owned canonical conversion operation so they are never orphaned.
 */
export async function replanPooledFollowerClaims(
  deps: ClaimRepositoryDependencies,
  client: PoolClient,
  input: {
    donorClaim: PersistedClaim;
    authority: RuntimeAuthority;
    actor: string;
    reason: string;
    idempotencyPrefix: string;
    occurredAt: Date;
  },
): Promise<void> {
  const donorWorklist: PersistedClaim[] = [input.donorClaim];
  const visitedDonorIds = new Set<string>();

  while (donorWorklist.length > 0 && visitedDonorIds.size < MAX_POOLED_CASCADE_DONORS) {
    const currentDonor = donorWorklist.shift()!;
    const donorIdText = currentDonor.id.toString();
    if (visitedDonorIds.has(donorIdText)) continue;
    visitedDonorIds.add(donorIdText);

    if (!claimHasShareableConversionSurplus(currentDonor)) {
      continue;
    }

    const followerRows = await discoverFollowerClaimRows(client, currentDonor.id);
    if (followerRows.length === 0) continue;

    const followerOrderIds = uniqueSorted(
      followerRows.map((row) => positiveInteger(row.order_id, "pooledFollower.orderId")),
    );
    const lockedOrders = new Map<number, LockedOrder>();
    for (const orderId of followerOrderIds) {
      lockedOrders.set(orderId, await loadOrder(client, orderId, true));
    }

    const wholeOrderFollowers: Array<{
      order: LockedOrder;
      claim: PersistedClaim;
      commandKey: string;
    }> = [];
    const partiallyPickedFollowers: Array<{
      order: LockedOrder;
      claim: PersistedClaim;
    }> = [];

    for (const row of followerRows) {
      const claimId = positiveBigInt(row.id, "pooledFollower.claimId");
      const orderId = positiveInteger(row.order_id, "pooledFollower.orderId");
      const order = lockedOrders.get(orderId)!;
      // A fulfilled follower with missing pick debt may still rely on this
      // donor. Do not silently skip it or replan its old debt as fresh demand;
      // abort the enclosing owner transaction before orphaning its share.
      const followerClaim = await loadActiveClaimById(client, claimId, true);
      if (!followerClaim || followerClaim.orderId !== orderId) continue;
      assertNoMissingPickClaimMutation(order, followerClaim);
      if (!orderClaimable(order, false)) {
        throw new InventoryAvailabilityClaimRepositoryError(
          "POOLED_FOLLOWER_TERMINAL_REVIEW_REQUIRED",
          "A terminal or otherwise demandless follower still has a live pooled conversion share. Reconcile its exact claim before removing its donor.",
          { orderId, claimId: followerClaim.id.toString(), donorClaimId: donorIdText },
        );
      }
      const balances = await loadClaimLineBalances(client, followerClaim);
      if (balances.some((line) => line.pickedTargetQty > BigInt(0) && line.remainingRequestedQty > BigInt(0))) {
        partiallyPickedFollowers.push({ order, claim: followerClaim });
        continue;
      }
      const commandKey = `pooled-replan:${hash({
        prefix: input.idempotencyPrefix,
        donorClaimId: donorIdText,
        followerClaimId: followerClaim.id.toString(),
      })}`;
      wholeOrderFollowers.push({ order, claim: followerClaim, commandKey });
    }

    // First heal any partially picked followers in-place so their remaining open
    // units secure direct bin stock or a promoted self-owned conversion before
    // unstarted orders re-plan.
    for (const partial of partiallyPickedFollowers) {
      await healPartiallyPickedFollowerClaimInPlace(deps, client, {
        claim: partial.claim,
        actor: input.actor,
        reason: `Re-bound partially picked pooled share: ${input.reason}`.slice(0, 1000),
        idempotencyPrefix: `${input.idempotencyPrefix}:partial:${donorIdText}:${partial.claim.id}`,
        occurredAt: input.occurredAt,
      });
    }

    if (wholeOrderFollowers.length === 0) continue;

    const releasedByFollower = new Map<string, { releasedResourceQty: bigint; releasedLotQty: bigint }>();
    for (const follower of wholeOrderFollowers) {
      const lifecycleCommand = {
        idempotencyKey: follower.commandKey,
        actor: input.actor,
        reason: input.reason,
        disposition: "supersede" as const,
      };
      await cancelOpenBuildHandoffs(
        client,
        deps.buildWriter,
        follower.claim,
        lifecycleCommand,
        input.occurredAt,
        deps.workOwner,
      );
      releasedByFollower.set(
        follower.claim.id.toString(),
        await releaseClaimResources(client, {
          inventoryWriter: deps.inventoryWriter,
          commandKey: `canonical:pooled-release:${follower.commandKey}`,
          claim: follower.claim,
          orderId: follower.order.orderId,
          actor: input.actor,
          reason: input.reason,
          disposition: "supersede",
          occurredAt: input.occurredAt,
        }),
      );
    }

    for (const follower of wholeOrderFollowers) {
      const snapshot = await captureActiveClaimSupplySnapshotInsideTransaction(
        client,
        follower.order.lines.map((line) => line.targetVariantId),
      );
      await lockSnapshotResources(client, snapshot);
      const revision = await nextClaimRevision(client, follower.order.orderId);
      const request = buildPlanRequest(follower.order, revision);
      const plan = planCanonicalClaim(snapshot, request);
      if (plan.status === "blocked") {
        throw new InventoryAvailabilityClaimRepositoryError(
          "CANONICAL_CLAIM_REPLACEMENT_BLOCKED",
          "The canonical planner blocked a pooled follower claim replacement.",
          { orderId: follower.order.orderId, blockers: plan.blockers },
        );
      }
      const replacementCommand = canonicalAvailabilityClaimReplacementCommandSchema.parse({
        orderId: follower.order.orderId,
        expectedClaimId: follower.claim.id.toString(),
        idempotencyKey: follower.commandKey,
        actor: input.actor,
        reason: `Re-bound pooled conversion share: ${input.reason}`.slice(0, 1000),
      });
      const replacementClaimId = await insertClaimHeader(client, {
        order: follower.order,
        revision,
        authority: input.authority,
        request,
        plan,
        command: replacementCommand,
        supersedesClaimId: follower.claim.id,
        occurredAt: input.occurredAt,
      });
      const lineIds = await insertClaimLines(client, replacementClaimId, follower.order, plan);
      await insertClaimOperations(client, replacementClaimId, lineIds, plan);
      await reserveClaimResources(
        client,
        deps.inventoryWriter,
        replacementClaimId,
        follower.order,
        lineIds,
        plan,
        input.actor,
        input.occurredAt,
      );
      const replacementClaim: PersistedClaim = {
        id: replacementClaimId,
        claimKey: request.requestKey,
        orderId: follower.order.orderId,
        revision,
        runtimeAuthorityRevision: input.authority.revision,
        planHash: hash(plan),
        plan,
      };
      const result = replacementResult(
        follower.claim,
        replacementClaim,
        releasedByFollower.get(follower.claim.id.toString())!,
        false,
      );
      await persistReplacementCommandAndEvents(client, {
        supersededClaim: follower.claim,
        replacementClaimId,
        command: replacementCommand,
        requestHash: hash(replacementCommand),
        result,
        occurredAt: input.occurredAt,
      });

      // Transitive cascade: if this superseded follower claim was itself a donor
      // on another line/SKU for downstream orders (#66614), re-plan its followers too.
      donorWorklist.push(follower.claim);
    }
  }
}

/**
 * Resolves a pooled follower line at pick time:
 * 1. If loose finished stock is free at the pick bin, binds in-place up to the
 *    line's ENTIRE remaining unmaterialized open demand (never leaving remaining
 *    units of a multi-unit line unreserved between scans, and never superseding
 *    a claim that holds picked custody).
 * 2. Otherwise, if an active donor's conversion is still executable, executes it
 *    (which breaks the case into the pick bin and binds all pooled followers,
 *    including partially picked ones).
 * 3. Otherwise (the donor's conversion was already released/superseded/drained),
 *    binds any available partial loose stock at the pick bin in-place, promotes
 *    a self-owned canonical conversion operation + source reservation onto this
 *    active claim in-place, and executes it atomically in the same SERIALIZABLE
 *    transaction.
 */
export async function materializePooledFollowerPick(
  deps: ClaimRepositoryDependencies,
  client: PoolClient,
  input: {
    claim: FulfillmentClaim;
    order: LockedOrder;
    line: FulfillmentClaimLine;
    command: CanonicalAvailabilityClaimPickCommand;
    quantity: bigint;
    pickWarehouseId: number;
    authority: RuntimeAuthority;
    occurredAt: Date;
    executeDonorOperation: (donorInput: {
      donorClaim: PersistedClaim;
      executionCommand: ReturnType<typeof canonicalAvailabilityClaimOperationExecutionCommandSchema.parse>;
      relocatedTarget?: { warehouseId: number; outputLocationId: number };
    }) => Promise<void>;
  },
): Promise<{ claim: FulfillmentClaim; line: FulfillmentClaimLine } | null> {
  const shares = await ensureClaimLinePooledSharesHydrated(client, input.claim, {
    id: input.line.id,
    orderItemId: input.line.orderItemId,
    targetVariantId: input.line.targetVariantId,
    plannedQty: input.line.plannedQty,
    releasedTargetQty: input.line.releasedTargetQty,
  });
  if (shares.length === 0) return null;

  const selectedBin = input.command.warehouseLocationId;
  const selectedOpen = input.line.resources
    .filter((resource) => resource.warehouseLocationId === selectedBin)
    .reduce((total, resource) => total + openResourceQty(resource), BigInt(0));
  const readyInWarehouse = input.line.resources
    .filter((resource) => resource.warehouseId === input.pickWarehouseId)
    .reduce((total, resource) => total + openResourceQty(resource), BigInt(0));
  if (readyInWarehouse >= input.quantity) return null;
  const neededQty = input.quantity - selectedOpen;

  const lineOpenTarget = input.line.plannedQty
    - input.line.releasedTargetQty
    - input.line.consumedTargetQty
    - input.line.pickedTargetQty;
  const selfBackedTotal = await loadLineSelfBackedQty(client, input.claim.id, input.line.id);
  const selfOpen = selfBackedTotal > (input.line.consumedTargetQty + input.line.pickedTargetQty)
    ? selfBackedTotal - (input.line.consumedTargetQty + input.line.pickedTargetQty)
    : BigInt(0);
  const unbackedOpenQty = lineOpenTarget > selfOpen ? lineOpenTarget - selfOpen : BigInt(0);
  const fullLineBindTarget = neededQty > unbackedOpenQty ? neededQty : unbackedOpenQty;

  const levelRow = rows(await client.query(
    `SELECT variant_qty, reserved_qty
     FROM inventory.inventory_levels
     WHERE warehouse_location_id = $1 AND product_variant_id = $2`,
    [selectedBin, input.line.targetVariantId],
  ))[0];
  const freeAtPickBin = levelRow
    ? BigInt(Number(levelRow.variant_qty)) - BigInt(Number(levelRow.reserved_qty))
    : BigInt(0);

  let currentClaim = input.claim;
  let currentLine = input.line;

  if (freeAtPickBin >= neededQty) {
    const bound = await bindDirectPickBinStockInPlace(deps, client, {
      claim: currentClaim,
      lineId: currentLine.id,
      orderItemId: currentLine.orderItemId,
      targetVariantId: currentLine.targetVariantId,
      warehouseId: input.pickWarehouseId,
      warehouseLocationId: selectedBin,
      maxDesiredQty: fullLineBindTarget,
      shares,
      commandKey: `canonical:pooled-pick-rebind:${input.command.idempotencyKey}`,
      actor: input.command.actor,
      reason: input.command.reason,
      occurredAt: input.occurredAt,
    });
    if (bound.boundQty >= neededQty) {
      return {
        claim: bound.claim,
        line: await loadFulfillmentClaimLine(client, bound.claim.id, input.command.orderItemId),
      };
    }
    currentClaim = bound.claim;
    currentLine = await loadFulfillmentClaimLine(client, currentClaim.id, input.command.orderItemId);
  }

  let covered = currentLine.resources
    .filter((resource) => resource.warehouseLocationId === selectedBin)
    .reduce((total, resource) => total + openResourceQty(resource), BigInt(0));
  let executedDonorConversion = false;
  const seenDonorOps = new Set<string>();

  for (const share of shares) {
    if (covered >= input.quantity) break;
    if (share.openShareQty <= BigInt(0)) continue;
    const key = `${share.donorClaimId}:${share.donorOperationKey}`;
    if (seenDonorOps.has(key)) continue;
    seenDonorOps.add(key);

    const donorClaim = await loadActiveClaimById(client, share.donorClaimId, true);
    if (!donorClaim) continue;
    const donorPlannedOp = donorClaim.plan.operations.find(
      (op) => op.operationKey === share.donorOperationKey,
    );
    if (!donorPlannedOp) continue;
    if (!await donorConversionIsExecutable(client, donorClaim.id, donorPlannedOp.operationKey)) continue;

    if (
      donorPlannedOp.operationType !== "break_pack"
      && !isClaimPickRepackaging(donorPlannedOp, await readClaimPickPackagingPath(client, donorPlannedOp.authorityId))
    ) {
      throw new InventoryAvailabilityClaimRepositoryError(
        "CLAIM_PICK_OPERATION_REQUIRES_WORK",
        "This transformation requires explicit warehouse work; it is not same-product package conversion.",
        { claimId: donorClaim.id.toString(), operationKey: donorPlannedOp.operationKey },
      );
    }
    if (!await deps.isPackageConversionInline(client, {
      destinationVariantId: donorPlannedOp.destinationVariantId,
      warehouseId: input.pickWarehouseId,
      outputQty: BigInt(donorPlannedOp.outputQty),
      method: donorPlannedOp.operationType === "break_pack" ? "case_break" : "package_conversion",
    })) {
      throw new InventoryAvailabilityClaimRepositoryError(
        "CLAIM_PICK_REPLENISHMENT_REQUIRED",
        "This package conversion is configured for queued warehouse work, not inline picking.",
        { claimId: donorClaim.id.toString(), operationKey: donorPlannedOp.operationKey },
      );
    }

    const effectiveOutputLocationId = donorPlannedOp.outputLocationId ?? selectedBin;
    await requirePickableLocation(client, effectiveOutputLocationId, input.pickWarehouseId);
    const pickOperationIdentity = hash({
      pick: input.command.idempotencyKey,
      donorClaimId: donorClaim.id.toString(),
      operation: donorPlannedOp.operationKey,
    });
    const executionCommand = canonicalAvailabilityClaimOperationExecutionCommandSchema.parse({
      claimId: donorClaim.id.toString(),
      operationKey: donorPlannedOp.operationKey,
      idempotencyKey: `${donorPlannedOp.operationType === "break_pack" ? "pick-case-break" : "pick-package-conversion"}:${pickOperationIdentity}`,
      actor: input.command.actor,
      reason: input.command.reason,
    });
    const needsRelocatedTarget = donorPlannedOp.warehouseId !== input.pickWarehouseId
      || donorPlannedOp.outputLocationId === null;
    await input.executeDonorOperation({
      donorClaim,
      executionCommand,
      relocatedTarget: needsRelocatedTarget
        ? { warehouseId: input.pickWarehouseId, outputLocationId: effectiveOutputLocationId }
        : undefined,
    });
    executedDonorConversion = true;
    covered += share.openShareQty;
  }

  // If the donor conversion was already released/superseded/drained and the pick
  // bin lacks free loose stock, promote a self-owned canonical conversion onto
  // this active claim in-place and execute it atomically inside this transaction.
  if (!executedDonorConversion && covered < input.quantity) {
    let remainingShares = shares.filter((s) => s.openShareQty > BigInt(0));
    if (remainingShares.length > 0) {
      // First verify whether a valid authorized transformation path and free
      // source stock exist before touching partial pick-bin loose stock, so a
      // genuine warehouse stockout rolls back / rejects with zero mutations.
      const probePath = await resolveAuthorizedPromotionPath(client, remainingShares[0]);
      if (probePath) {
        const postPartialNeed = (fullLineBindTarget > (input.quantity - covered)
          ? fullLineBindTarget
          : (input.quantity - covered))
          - (freeAtPickBin > BigInt(0) ? freeAtPickBin : BigInt(0));
        const effectiveConvertNeed = postPartialNeed > BigInt(0) ? postPartialNeed : (input.quantity - covered);
        const probeExecutions = (effectiveConvertNeed + BigInt(probePath.outputQty) - BigInt(1)) / BigInt(probePath.outputQty);
        const probeSourceCheck = await selectAndLockPromotionSourceLevels(client, {
          warehouseId: input.pickWarehouseId,
          sourceVariantId: probePath.sourceVariantId,
          requiredSourceQty: probeExecutions * BigInt(probePath.inputQty),
          preferredSourceLocationId: input.command.preferredConversionSourceLocationId,
        });

        if (probeSourceCheck) {
          if (freeAtPickBin > BigInt(0)) {
            const partialBound = await bindDirectPickBinStockInPlace(deps, client, {
              claim: currentClaim,
              lineId: currentLine.id,
              orderItemId: currentLine.orderItemId,
              targetVariantId: currentLine.targetVariantId,
              warehouseId: input.pickWarehouseId,
              warehouseLocationId: selectedBin,
              maxDesiredQty: fullLineBindTarget,
              shares: remainingShares,
              commandKey: `canonical:pooled-pick-partial:${input.command.idempotencyKey}`,
              actor: input.command.actor,
              reason: input.command.reason,
              occurredAt: input.occurredAt,
            });
            currentClaim = partialBound.claim;
            covered += partialBound.boundQty;
            remainingShares = shares.filter((s) => s.openShareQty > BigInt(0));
          }

          const remainingLineNeed = fullLineBindTarget > covered
            ? fullLineBindTarget - covered
            : input.quantity - covered;
          const totalRemainingShareOpen = remainingShares.reduce((sum, s) => sum + s.openShareQty, BigInt(0));
          const promoteQty = remainingLineNeed < totalRemainingShareOpen
            ? remainingLineNeed
            : totalRemainingShareOpen;

          if (promoteQty > BigInt(0) && covered < input.quantity) {
            await requirePickableLocation(client, selectedBin, input.pickWarehouseId);
            const promoted = await promotePooledConversionInPlace(deps, client, {
              claim: currentClaim,
              lineId: currentLine.id,
              orderItemId: currentLine.orderItemId,
              targetVariantId: currentLine.targetVariantId,
              warehouseId: input.pickWarehouseId,
              outputLocationId: selectedBin,
              neededOutputQty: promoteQty,
              shares: remainingShares,
              requireInlineAtPick: true,
              preferredSourceLocationId: input.command.preferredConversionSourceLocationId,
              commandKeyPrefix: `canonical:pooled-pick-promote:${input.command.idempotencyKey}`,
              actor: input.command.actor,
              reason: input.command.reason,
              occurredAt: input.occurredAt,
            });

            if (promoted) {
              currentClaim = promoted.claim;
              const pickOperationIdentity = hash({
                pick: input.command.idempotencyKey,
                promotedClaimId: currentClaim.id.toString(),
                operation: promoted.promotedOperationKey,
              });
              const executionCommand = canonicalAvailabilityClaimOperationExecutionCommandSchema.parse({
                claimId: currentClaim.id.toString(),
                operationKey: promoted.promotedOperationKey,
                idempotencyKey: `${promoted.plannedOperation.operationType === "break_pack" ? "pick-case-break" : "pick-package-conversion"}:${pickOperationIdentity}`,
                actor: input.command.actor,
                reason: input.command.reason,
              });
              await input.executeDonorOperation({
                donorClaim: currentClaim,
                executionCommand,
              });
              executedDonorConversion = true;
              covered += promoteQty;
            }
          }
        }
      }
    }
  }

  if (
    !executedDonorConversion
    && covered < input.quantity
    && input.command.locationStrategy === "reconcile_recorded_stock"
  ) {
    throw await pickTargetStockShortfall(client, {
      line: currentLine,
      warehouseLocationId: selectedBin,
      freeQty: freeAtPickBin,
      requiredQty: neededQty,
    });
  }

  const latestActiveClaim = await loadActiveClaim(client, input.order.orderId, true);
  if (!latestActiveClaim) {
    throw new InventoryAvailabilityClaimRepositoryError(
      "ACTIVE_CLAIM_NOT_FOUND",
      "The pooled claim disappeared while materializing its conversion at pick.",
      { orderId: input.order.orderId },
    );
  }
  return {
    claim: { ...latestActiveClaim, status: "active" },
    line: await loadFulfillmentClaimLine(client, latestActiveClaim.id, input.command.orderItemId),
  };
}

export type StrandedPooledClaimRepairEntry = {
  orderId: number;
  previousClaimId: string;
  activeClaimId: string;
  strategy: "in_place_line_promotion" | "whole_claim_replan";
};

/**
 * Canonical self-healing repair pass for active claims whose pooled conversion
 * shares point at released/completed donor operations or non-active donor claims
 * (e.g. #66505 partially picked on released donor 2886, or #66614 unpicked on
 * superseded donor 3171).
 */
export async function executeRepairStrandedPooledClaims(
  deps: ClaimRepositoryDependencies,
  input: {
    actor: string;
    reason: string;
    orderIds?: readonly number[];
  },
): Promise<{ repaired: StrandedPooledClaimRepairEntry[] }> {
  const probeClient = await deps.connectionPool.connect();
  let candidateOrderIds: number[] = [];
  try {
    const orderFilter = input.orderIds && input.orderIds.length > 0
      ? `AND fc.order_id = ANY($1::integer[])`
      : "";
    const params = input.orderIds && input.orderIds.length > 0 ? [uniqueSorted(input.orderIds)] : [];
    const candidateRows = rows(await probeClient.query(
      `SELECT DISTINCT fc.order_id
       FROM inventory.availability_claims AS fc
       JOIN wms.orders AS fo
         ON fo.id = fc.order_id
        AND COALESCE(fo.warehouse_status, '') NOT IN ('shipped', 'cancelled', 'completed')
       WHERE fc.status = 'active'
         ${orderFilter}
         AND jsonb_typeof(fc.plan_payload->'pooledOperations') = 'array'
         AND EXISTS (
           SELECT 1
           FROM jsonb_array_elements(fc.plan_payload->'pooledOperations') AS elem
           LEFT JOIN inventory.availability_claims AS dc
             ON dc.id = (elem->>'donorClaimId')::bigint
           LEFT JOIN inventory.availability_claim_operations AS dco
             ON dco.claim_id = dc.id
            AND dco.operation_key = (elem->>'donorOperationKey')
           WHERE dc.id IS NULL
              OR dc.status <> 'active'
              OR dco.id IS NULL
              OR dco.status NOT IN ('pending', 'ready')
              OR dco.executed_executions > 0
              OR dco.released_executions > 0
         )
       ORDER BY fc.order_id ASC`,
      params,
    ));
    candidateOrderIds = candidateRows.map((row) => positiveInteger(row.order_id, "strandedCandidate.orderId"));
  } finally {
    probeClient.release();
  }

  const repaired: StrandedPooledClaimRepairEntry[] = [];
  for (const orderId of candidateOrderIds) {
    let lastRetryableError: unknown;
    for (let attempt = 1; attempt <= MAX_SERIALIZATION_ATTEMPTS; attempt += 1) {
      const client = await deps.connectionPool.connect();
      try {
        await client.query("BEGIN TRANSACTION ISOLATION LEVEL SERIALIZABLE");
        await deps.lockCostGraph(client);
        const authority = await requireCanonicalAuthority(client);
        const preliminaryClaim = await loadActiveClaim(client, orderId, false);
        const preliminaryOrder = await loadOrder(client, orderId, false);
        if (!preliminaryClaim || !orderClaimable(preliminaryOrder, false)) {
          await client.query("ROLLBACK");
          break;
        }
        const claimProducts = await loadClaimProductIds(client, preliminaryClaim);
        const orderProducts = await discoverActiveGraphProducts(
          client,
          preliminaryOrder.lines.map((l) => l.rootProductId),
        );
        const graphProducts = uniqueSorted([...claimProducts, ...orderProducts]);
        if (graphProducts.length === 0 || graphProducts.length > MAX_GRAPH_PRODUCTS) {
          await client.query("ROLLBACK");
          break;
        }
        await lockGraphProducts(client, graphProducts);
        const preliminarySnapshot = await captureActiveClaimSupplySnapshotInsideTransaction(
          client,
          uniqueSorted([
            ...preliminaryClaim.plan.lines.map((l) => l.targetVariantId),
            ...preliminaryOrder.lines.map((l) => l.targetVariantId),
          ]),
        );
        await lockPlanningPolicyHeads(client, preliminarySnapshot);

        const order = await loadOrder(client, orderId, true);
        const claim = await loadActiveClaim(client, orderId, true);
        if (!claim || claim.id !== preliminaryClaim.id || !orderClaimable(order, false)) {
          await client.query("ROLLBACK");
          break;
        }
        assertNoMissingPickClaimMutation(order, claim);

        const occurredAt = deps.clock();
        const balances = await loadClaimLineBalances(client, claim);
        const isPartiallyPicked = balances.some(
          (line) => line.pickedTargetQty > BigInt(0) && line.remainingRequestedQty > BigInt(0),
        );

        if (isPartiallyPicked) {
          const healed = await healPartiallyPickedFollowerClaimInPlace(deps, client, {
            claim,
            actor: input.actor,
            reason: input.reason,
            idempotencyPrefix: `stranded-repair:${claim.id}`,
            occurredAt,
          });
          if (healed.healedLineCount > 0) {
            await client.query("COMMIT");
            repaired.push({
              orderId,
              previousClaimId: claim.id.toString(),
              activeClaimId: healed.claim.id.toString(),
              strategy: "in_place_line_promotion",
            });
          } else {
            await client.query("ROLLBACK");
          }
          break;
        }

        // Unpicked follower pointing to a dead donor: whole-claim replan + transitive cascade.
        await lockSnapshotResources(client, preliminarySnapshot);
        const commandKey = `stranded-replan:${hash({ claimId: claim.id.toString(), revision: claim.revision })}`;
        await cancelOpenBuildHandoffs(
          client,
          deps.buildWriter,
          claim,
          { idempotencyKey: commandKey, actor: input.actor, reason: input.reason, disposition: "supersede" },
          occurredAt,
          deps.workOwner,
        );
        const released = await releaseClaimResources(client, {
          inventoryWriter: deps.inventoryWriter,
          commandKey: `canonical:stranded-release:${commandKey}`,
          claim,
          orderId,
          actor: input.actor,
          reason: input.reason,
          disposition: "supersede",
          occurredAt,
        });
        const snapshot = await captureActiveClaimSupplySnapshotInsideTransaction(
          client,
          order.lines.map((line) => line.targetVariantId),
        );
        await lockSnapshotResources(client, snapshot);
        const revision = await nextClaimRevision(client, orderId);
        const request = buildPlanRequest(order, revision);
        const plan = planCanonicalClaim(snapshot, request);
        if (plan.status === "blocked") {
          await client.query("ROLLBACK");
          break;
        }
        const replacementCommand = canonicalAvailabilityClaimReplacementCommandSchema.parse({
          orderId,
          expectedClaimId: claim.id.toString(),
          idempotencyKey: commandKey,
          actor: input.actor,
          reason: input.reason.slice(0, 1000),
        });
        const replacementClaimId = await insertClaimHeader(client, {
          order,
          revision,
          authority,
          request,
          plan,
          command: replacementCommand,
          supersedesClaimId: claim.id,
          occurredAt,
        });
        const lineIds = await insertClaimLines(client, replacementClaimId, order, plan);
        await insertClaimOperations(client, replacementClaimId, lineIds, plan);
        await reserveClaimResources(
          client,
          deps.inventoryWriter,
          replacementClaimId,
          order,
          lineIds,
          plan,
          input.actor,
          occurredAt,
        );
        const replacementClaim: PersistedClaim = {
          id: replacementClaimId,
          claimKey: request.requestKey,
          orderId,
          revision,
          runtimeAuthorityRevision: authority.revision,
          planHash: hash(plan),
          plan,
        };
        const result = replacementResult(claim, replacementClaim, released, false);
        await persistReplacementCommandAndEvents(client, {
          supersededClaim: claim,
          replacementClaimId,
          command: replacementCommand,
          requestHash: hash(replacementCommand),
          result,
          occurredAt,
        });
        await replanPooledFollowerClaims(deps, client, {
          donorClaim: claim,
          authority,
          actor: input.actor,
          reason: input.reason,
          idempotencyPrefix: `stranded-cascade:${commandKey}`,
          occurredAt,
        });
        await client.query("COMMIT");
        repaired.push({
          orderId,
          previousClaimId: claim.id.toString(),
          activeClaimId: replacementClaimId.toString(),
          strategy: "whole_claim_replan",
        });
        break;
      } catch (error) {
        try {
          await rollback(client, error);
        } catch (rolledBackError) {
          if (isRetryableTransactionError(rolledBackError) && attempt < MAX_SERIALIZATION_ATTEMPTS) {
            lastRetryableError = rolledBackError;
            continue;
          }
          if (isRetryableTransactionError(rolledBackError)) {
            lastRetryableError = rolledBackError;
            break;
          }
          throw rolledBackError;
        }
      } finally {
        client.release();
      }
    }
    if (lastRetryableError) {
      throw lastRetryableError;
    }
  }

  return { repaired };
}
