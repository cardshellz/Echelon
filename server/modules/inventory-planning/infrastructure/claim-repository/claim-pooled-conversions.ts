import type { PoolClient } from "pg";

import {
  canonicalAvailabilityClaimOperationExecutionCommandSchema,
  canonicalAvailabilityClaimReplacementCommandSchema,
  type CanonicalAvailabilityClaimPickCommand,
} from "@shared/types/inventory-availability-claims";
import { isClaimPickRepackaging } from "../../domain/claim-pick-package-conversions";
import { planCanonicalClaim } from "../../domain/inventory-availability-planner";
import { readClaimPickPackagingPath } from "../claim-pick-packaging-path.reader";
import { captureActiveClaimSupplySnapshotInsideTransaction } from "../inventory-availability-shadow.repository";
import {
  buildPlanRequest,
  loadActiveClaim,
  loadActiveClaimById,
  loadClaimLineBalances,
  loadOrder,
  lockSnapshotResources,
  nextClaimRevision,
  orderClaimable,
  requirePickableLocation,
} from "./claim-order-and-locks";
import {
  cancelOpenBuildHandoffs,
  insertClaimHeader,
  insertClaimLines,
  insertClaimOperations,
  persistReplacementCommandAndEvents,
  releaseClaimResources,
  reserveClaimResources,
} from "./claim-persistence";
import { loadFulfillmentClaimLine, pickTargetStockShortfall, reconcilePickLocation } from "./claim-pick-reconciliation";
import {
  hash,
  InventoryAvailabilityClaimRepositoryError,
  openResourceQty,
  positiveBigInt,
  positiveInteger,
  replacementResult,
  rows,
  uniqueSorted,
  type ClaimRepositoryDependencies,
  type FulfillmentClaim,
  type FulfillmentClaimLine,
  type LockedOrder,
  type PersistedClaim,
  type RuntimeAuthority,
} from "./claim-primitives";

export function claimHasShareableConversionSurplus(claim: PersistedClaim): boolean {
  return claim.plan.operations.some(
    (op) =>
      op.operationType !== "component_build"
      && op.parentOperationKey === null
      && BigInt(op.outputQty) > BigInt(op.committedOutputQty),
  );
}

/**
 * Re-plans active unpicked follower claims that pooled onto `donorClaim` inside
 * the caller's SERIALIZABLE transaction.
 *
 * - When `donorClaim` was cancelled or replaced, Follower #1 automatically claims
 *   the freed case as the new donor, and remaining followers pool onto Follower #1.
 * - When `donorClaim` executed its case-break into the pick bin, followers
 *   immediately supersede onto direct reservations of the newly created loose packs.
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
  if (!claimHasShareableConversionSurplus(input.donorClaim)) return;

  const donorClaimIdText = input.donorClaim.id.toString();
  const followerRows = rows(await client.query(
    `SELECT fc.id, fc.order_id, fc.plan_payload
     FROM inventory.availability_claims AS fc
     JOIN wms.orders AS fo
       ON fo.id = fc.order_id
      AND COALESCE(fo.warehouse_status, '') NOT IN ('shipped', 'cancelled', 'completed')
     WHERE fc.status = 'active'
       AND fc.id <> $1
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
  if (followerRows.length === 0) return;

  const followerOrderIds = uniqueSorted(
    followerRows.map((row) => positiveInteger(row.order_id, "pooledFollower.orderId")),
  );
  const lockedOrders = new Map<number, LockedOrder>();
  for (const orderId of followerOrderIds) {
    lockedOrders.set(orderId, await loadOrder(client, orderId, true));
  }

  const eligibleFollowers: Array<{
    order: LockedOrder;
    claim: PersistedClaim;
    commandKey: string;
  }> = [];
  for (const row of followerRows) {
    const claimId = positiveBigInt(row.id, "pooledFollower.claimId");
    const orderId = positiveInteger(row.order_id, "pooledFollower.orderId");
    const order = lockedOrders.get(orderId)!;
    if (!orderClaimable(order, false)) continue;
    const followerClaim = await loadActiveClaimById(client, claimId, true);
    if (!followerClaim || followerClaim.orderId !== orderId) continue;
    const balances = await loadClaimLineBalances(client, followerClaim);
    if (balances.some((line) => line.pickedTargetQty > BigInt(0) && line.remainingRequestedQty > BigInt(0))) {
      continue;
    }
    const commandKey = `pooled-replan:${hash({
      prefix: input.idempotencyPrefix,
      donorClaimId: input.donorClaim.id.toString(),
      followerClaimId: followerClaim.id.toString(),
    })}`;
    eligibleFollowers.push({ order, claim: followerClaim, commandKey });
  }
  if (eligibleFollowers.length === 0) return;

  const releasedByFollower = new Map<string, { releasedResourceQty: bigint; releasedLotQty: bigint }>();
  for (const follower of eligibleFollowers) {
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

  for (const follower of eligibleFollowers) {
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
  }
}

async function supersedeSingleFollowerOntoAvailableStock(
  deps: ClaimRepositoryDependencies,
  client: PoolClient,
  input: {
    order: LockedOrder;
    claim: PersistedClaim;
    authority: RuntimeAuthority;
    actor: string;
    reason: string;
    idempotencyKey: string;
    occurredAt: Date;
  },
): Promise<PersistedClaim> {
  const commandKey = `pooled-pick-bind:${hash({
    pickKey: input.idempotencyKey,
    claimId: input.claim.id.toString(),
  })}`;
  const released = await releaseClaimResources(client, {
    inventoryWriter: deps.inventoryWriter,
    commandKey: `canonical:pooled-pick-release:${commandKey}`,
    claim: input.claim,
    orderId: input.order.orderId,
    actor: input.actor,
    reason: input.reason,
    disposition: "supersede",
    occurredAt: input.occurredAt,
  });
  const snapshot = await captureActiveClaimSupplySnapshotInsideTransaction(
    client,
    input.order.lines.map((line) => line.targetVariantId),
  );
  await lockSnapshotResources(client, snapshot);
  const revision = await nextClaimRevision(client, input.order.orderId);
  const request = buildPlanRequest(input.order, revision);
  const plan = planCanonicalClaim(snapshot, request);
  if (plan.status === "blocked") {
    throw new InventoryAvailabilityClaimRepositoryError(
      "CANONICAL_CLAIM_REPLACEMENT_BLOCKED",
      "The canonical planner blocked binding a pooled claim at pick.",
      { orderId: input.order.orderId, blockers: plan.blockers },
    );
  }
  const replacementCommand = canonicalAvailabilityClaimReplacementCommandSchema.parse({
    orderId: input.order.orderId,
    expectedClaimId: input.claim.id.toString(),
    idempotencyKey: commandKey,
    actor: input.actor,
    reason: input.reason,
  });
  const replacementClaimId = await insertClaimHeader(client, {
    order: input.order,
    revision,
    authority: input.authority,
    request,
    plan,
    command: replacementCommand,
    supersedesClaimId: input.claim.id,
    occurredAt: input.occurredAt,
  });
  const lineIds = await insertClaimLines(client, replacementClaimId, input.order, plan);
  await insertClaimOperations(client, replacementClaimId, lineIds, plan);
  await reserveClaimResources(
    client,
    deps.inventoryWriter,
    replacementClaimId,
    input.order,
    lineIds,
    plan,
    input.actor,
    input.occurredAt,
  );
  const replacementClaim: PersistedClaim = {
    id: replacementClaimId,
    claimKey: request.requestKey,
    orderId: input.order.orderId,
    revision,
    runtimeAuthorityRevision: input.authority.revision,
    planHash: hash(plan),
    plan,
  };
  const result = replacementResult(input.claim, replacementClaim, released, false);
  await persistReplacementCommandAndEvents(client, {
    supersededClaim: input.claim,
    replacementClaimId,
    command: replacementCommand,
    requestHash: hash(replacementCommand),
    result,
    occurredAt: input.occurredAt,
  });
  return replacementClaim;
}

/** Operation states from which a package conversion can still be executed. */
const EXECUTABLE_CONVERSION_STATUSES: readonly string[] = ["pending", "ready"];

/**
 * Whether a donor's conversion can still run. Mirrors the executable check in
 * claim-operation-lineage.ts so a follower never asks to execute a conversion
 * that check would refuse.
 */
async function donorConversionIsExecutable(
  client: PoolClient,
  donorClaimId: bigint,
  operationKey: string,
): Promise<boolean> {
  const operation = rows(await client.query(
    `SELECT status, executed_executions, released_executions
     FROM inventory.availability_claim_operations
     WHERE claim_id = $1 AND operation_key = $2`,
    [donorClaimId.toString(), operationKey],
  ))[0];
  return Boolean(operation)
    && EXECUTABLE_CONVERSION_STATUSES.includes(String(operation.status))
    && BigInt(String(operation.executed_executions)) === BigInt(0)
    && BigInt(String(operation.released_executions)) === BigInt(0);
}

/**
 * Resolves a pooled follower line at pick time:
 * - If loose finished stock is already free at the pick bin, binds directly onto it.
 * - Otherwise executes the donor claim's package conversion (which atomically binds
 *   all pooled followers onto the newly created loose packs in the pick bin).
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
    confirmedShipment: boolean;
    executeDonorOperation: (donorInput: {
      donorClaim: PersistedClaim;
      executionCommand: ReturnType<typeof canonicalAvailabilityClaimOperationExecutionCommandSchema.parse>;
      relocatedTarget?: { warehouseId: number; outputLocationId: number };
    }) => Promise<void>;
  },
): Promise<{ claim: FulfillmentClaim; line: FulfillmentClaimLine } | null> {
  const lineKey = `order-item:${input.line.orderItemId}`;
  const pooledOps = (input.claim.plan.pooledOperations ?? []).filter(
    (op) => op.lineKey === lineKey && op.destinationVariantId === input.line.targetVariantId,
  );
  if (pooledOps.length === 0) return null;

  const readyQty = input.line.resources
    .filter((resource) => resource.warehouseId === input.pickWarehouseId)
    .reduce((total, resource) => total + openResourceQty(resource), BigInt(0));
  if (readyQty >= input.quantity) return null;
  const neededQty = input.quantity - readyQty;

  const levelRow = rows(await client.query(
    `SELECT variant_qty, reserved_qty
     FROM inventory.inventory_levels
     WHERE warehouse_location_id = $1 AND product_variant_id = $2`,
    [input.command.warehouseLocationId, input.line.targetVariantId],
  ))[0];
  const freeAtPickBin = levelRow
    ? BigInt(Number(levelRow.variant_qty)) - BigInt(Number(levelRow.reserved_qty))
    : BigInt(0);

  if (freeAtPickBin >= neededQty) {
    const selectedBin = input.command.warehouseLocationId;
    const directStockElsewhere = input.line.resources.some(resource =>
      resource.warehouseLocationId !== selectedBin && openResourceQty(resource) > BigInt(0));
    const selectedOpen = input.line.resources.filter(resource => resource.warehouseLocationId === selectedBin)
      .reduce((sum, resource) => sum + openResourceQty(resource), BigInt(0));
    const missingInBin = input.quantity - selectedOpen;
    const pooledHere = pooledOps.filter(op => op.warehouseId === input.pickWarehouseId)
      .reduce((sum, op) => sum + BigInt(op.committedOutputQty), BigInt(0));
    if (!directStockElsewhere && freeAtPickBin >= missingInBin && pooledHere >= missingInBin
      && !input.claim.plan.operations.some(op => op.lineKey === lineKey)) {
      // If stock arrived after the gun read its queue, use the same safe
      // line-local path as a recorded-stock pick. Never replace already-picked
      // sibling lines merely to bind this pack.
      await reconcilePickLocation(client, deps.inventoryWriter, {
        commandKey: `canonical:pooled-pick-rebind:${input.command.idempotencyKey}`,
        claim: input.claim, line: input.line, orderWarehouseId: input.order.warehouseId,
        warehouseLocationId: selectedBin, quantity: missingInBin,
        allowSameWarehouseConversionReplacement: true,
        actor: input.command.actor, reason: input.command.reason, occurredAt: input.occurredAt,
      });
      return { claim: input.claim, line: await loadFulfillmentClaimLine(client, input.claim.id, input.command.orderItemId) };
    }
    const rebound = await supersedeSingleFollowerOntoAvailableStock(deps, client, {
      order: input.order,
      claim: input.claim,
      authority: input.authority,
      actor: input.command.actor,
      reason: input.command.reason,
      idempotencyKey: input.command.idempotencyKey,
      occurredAt: input.occurredAt,
    });
    return {
      claim: { ...rebound, status: "active" },
      line: await loadFulfillmentClaimLine(client, rebound.id, input.command.orderItemId),
    };
  }

  let covered = readyQty;
  let executedDonorConversion = false;
  const seenDonorOps = new Set<string>();
  for (const pooledOp of pooledOps) {
    if (covered >= input.quantity) break;
    const key = `${pooledOp.donorClaimId}:${pooledOp.donorOperationKey}`;
    if (seenDonorOps.has(key)) continue;
    seenDonorOps.add(key);

    const donorClaim = await loadActiveClaimById(client, BigInt(pooledOp.donorClaimId), true);
    if (!donorClaim) continue;
    const donorPlannedOp = donorClaim.plan.operations.find(
      (op) => op.operationKey === pooledOp.donorOperationKey,
    );
    if (!donorPlannedOp) continue;
    // The donor's frozen plan still lists a conversion it has since executed
    // or released (it picked loose stock instead). Such a conversion can never
    // supply this follower; executing it fails with CLAIM_OPERATION_NOT_EXECUTABLE.
    if (!await donorConversionIsExecutable(client, donorClaim.id, donorPlannedOp.operationKey)) continue;

    if (donorPlannedOp.operationType !== "break_pack"
      && !isClaimPickRepackaging(donorPlannedOp, await readClaimPickPackagingPath(client, donorPlannedOp.authorityId))) {
      throw new InventoryAvailabilityClaimRepositoryError(
        "CLAIM_PICK_OPERATION_REQUIRES_WORK",
        "This transformation requires explicit warehouse work; it is not same-product package conversion.",
        { claimId: donorClaim.id.toString(), operationKey: donorPlannedOp.operationKey },
      );
    }
    if (!input.confirmedShipment && !await deps.isPackageConversionInline(client, {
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

    const effectiveOutputLocationId = donorPlannedOp.outputLocationId ?? input.command.warehouseLocationId;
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
    covered += BigInt(pooledOp.committedOutputQty);
  }

  if (!executedDonorConversion && covered < input.quantity
    && input.command.locationStrategy === "reconcile_recorded_stock") {
    // No donor can still supply this line and the pick bin has too little free
    // stock to bind. Say so in the words the picker can act on. A strict pick
    // is left to fail its location check first, so the caller's existing
    // strict -> recorded-stock sequence (and confirmed-shipment displacement,
    // which answers this error code) is unchanged.
    throw await pickTargetStockShortfall(client, {
      line: input.line,
      warehouseLocationId: input.command.warehouseLocationId,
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
