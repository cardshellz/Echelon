import { AppError, ValidationError } from "@shared/errors";
import {
  canReviewHolds,
  holdDetailSchema,
  holdPageSchema,
  holdResultSchema,
  HOLD_PAGE_SIZE,
  holdId,
  placeHoldSchema,
  reviewHoldSchema,
  type HoldRecord,
  type HoldResult,
} from "@shared/types/warehouse-holds";
import type { DrizzleDb } from "../../../db";
import { readCommandAuthorityActor, readCommandActorName } from "../../identity/command-authority.api";
import { readStaffSystemRoleAuthority } from "../../identity/staff-authority.api";
import { insertWmsPickingLogEventInTx } from "../../wms/picking-logs.api";
import { updateWmsOrderByIdInWms } from "../../wms/wms-order-mutations.api";
import { holdLineItemWithSplit, releaseLineHoldInTransaction } from "../../wms/pick-corrections-and-holds.api";
import { queueWarehouseHoldWork } from "../../oms/warehouse-hold-sync.api";
import { computeSortRank } from "../domain/sort-rank";
import {
  holdConflict,
  placeHold,
  reviewHold,
  versionOf,
  holdStateSchema,
  type HoldCommand,
} from "../domain/warehouse-holds";
import {
  listWarehouseHoldEvidence,
  readHoldEvidence,
  readHoldJobs,
  readHoldReplay,
} from "../infrastructure/warehouse-holds.repository";

import { auditSchema, describeEvidence, matchesWholeLine } from "../domain/warehouse-hold-evidence";

type DB = Pick<DrizzleDb, "transaction">;
type Tx = Parameters<Parameters<DB["transaction"]>[0]>[0];
type Evidence = Awaited<ReturnType<typeof readHoldEvidence>>;
const requestSchema = placeHoldSchema.or(reviewHoldSchema);
type Change = { orderId: number; itemId: number | null; actorId: string; input: HoldCommand };

function denied(): never {
  throw new AppError("You do not have permission to make this hold decision.", "HOLD_FORBIDDEN", 403);
}

async function changeWholeOrder(tx: Tx, data: Evidence, holding: boolean, now: Date) {
  const { order, shipments } = data;
  const onHold = holding ? 1 : 0;
  const sortRank = computeSortRank({
    priority: order.priority,
    slaDueAt: order.sla,
    orderPlacedAt: order.ordered,
    onHold,
    now,
  });
  await updateWmsOrderByIdInWms(tx, order.id, { onHold, heldAt: holding ? now : null, sortRank });
  const jobs: number[] = [];
  const wmsOrderId = order.id;
  // The worker can recover a missing provider pointer. Holding just a pre-push
  // shipment must still check the provider, even when the stored ref is absent.
  if (
    shipments.some((s) => (holding ? !s.held || s.ref : !s.held && !s.review && (s.ref || s.status === "queued")))
  ) {
    jobs.push(
      await queueWarehouseHoldWork(
        tx,
        { topic: "shipstation_hold_sync", wmsOrderId, requestedMode: holding ? "hold" : "release" },
        now,
      ),
    );
    await queueWarehouseHoldWork(tx, { topic: "shipstation_sort_rank_sync", wmsOrderId }, now);
  }
  if (!holding && order.status !== "exception") {
    for (const s of shipments) {
      if (!s.ref && !s.held && !s.review && ["planned", "queued"].includes(s.status) && s.contents.length) {
        jobs.push(await queueWarehouseHoldWork(tx, { topic: "shipstation_shipment_push", shipmentId: s.id }, now));
      }
    }
  }
  return jobs;
}

async function changeLine(
  tx: Tx,
  data: Evidence,
  orderItemId: number,
  holding: boolean,
  reason: string,
  now: Date,
) {
  const args = { wmsOrderId: data.order.id, orderItemId, now };
  const jobs: number[] = [];
  if (holding) {
    const split = await holdLineItemWithSplit(tx, { ...args, reason });
    if (split.providerSyncStatus === "review_required_labeled")
      holdConflict("A label already exists. Review the shipment.");
    if (
      split.mainShipmentId &&
      (split.providerSyncStatus === "queued_cancel" || split.providerSyncStatus === "queued_repush")
    ) {
      jobs.push(
        await queueWarehouseHoldWork(
          tx,
          {
            shipmentId: split.mainShipmentId,
            topic:
              split.providerSyncStatus === "queued_cancel"
                ? "shipstation_shipment_cancel"
                : "shipstation_shipment_push",
          },
          now,
        ),
      );
    }
  } else {
    const line = data.items.find((i) => i.id === orderItemId);
    if (!line || line.fulfilled > 0 || line.picked > 0)
      holdConflict("This line has physical activity. Review the shipment first.");
    const packages = data.shipments.filter((s) =>
      s.contents.some((c) => c.lineId === orderItemId || c.replacementFor === orderItemId),
    );
    if (
      packages.length > 1 ||
      packages.some(
        (s) =>
          s.source !== "line_item_hold" ||
          !s.held ||
          !matchesWholeLine(s, line) ||
          s.contents.some((c) => c.lineId !== orderItemId) ||
          s.ref ||
          s.review ||
          s.status !== "planned",
      )
    ) {
      holdConflict("Line shipment ownership changed. Review the shipment first.");
    }
    const released = await releaseLineHoldInTransaction(tx, { ...args, manualOnly: true });
    if (released.heldShipmentId !== (packages[0]?.id ?? null))
      holdConflict("The line's held package changed. Refresh and review it.");
    if (released.action === "review_partially_shipped")
      holdConflict("This line has partially shipped. Review the remaining quantity.");
    if (released.heldShipmentId && !data.order.held && data.order.status !== "exception") {
      jobs.push(
        await queueWarehouseHoldWork(
          tx,
          { topic: "shipstation_shipment_push", shipmentId: released.heldShipmentId },
          now,
        ),
      );
    }
  }
  return jobs;
}

function previousState(record: HoldRecord, event: Evidence["events"][number] | undefined) {
  const audit = auditSchema.safeParse(event?.metadata);
  if (audit.success && audit.data.after && audit.data.after.placedAt === record.placedAt) return audit.data.after;
  return holdStateSchema.parse({ ...record, owner: "warehouse" });
}

async function applyChange(tx: Tx, command: Change, data: Evidence, name: string, now: Date) {
  const { orderId, itemId, actorId, input } = command;
  const operationKey = "warehouse-hold:" + input.commandId;
  const fingerprint = versionOf({ orderId, itemId, actorId, input });
  const saved = await readHoldReplay(tx, operationKey);
  if (saved) {
    if (saved.fingerprint !== fingerprint) holdConflict("This request ID belongs to a different decision.");
    return { ...saved.result, replayed: true };
  }
  const jobs = await readHoldJobs(tx, [data]);
  const detail = describeEvidence(data, jobs, now);
  if (input.version !== detail.version)
    holdConflict("This order changed. Refresh and review the current items and holds.");
  if (detail.blocked) holdConflict(detail.blocked);
  const target = detail.items.find((item) => item.id === itemId);
  if (itemId !== null && !target) holdConflict("This line is no longer on this order.");
  const record = detail.holds.find((h) => h.itemId === itemId && h.kind !== "system");
  const event = data.events.find((e) => e.itemId === itemId);
  const before = record ? previousState(record, event) : null;
  const { order } = data;
  if ("reason" in input) {
    if (itemId === null ? order.held : !target?.eligible)
      holdConflict("This scope is already held, being fulfilled, or protected.");
    if (order.status === "exception" && itemId !== null)
      holdConflict("Resolve the picking exception before splitting this shipment.");
  } else if (!before)
    holdConflict("There is no matching manual hold. System holds belong to their originating workflow.");
  const after =
    "reason" in input ? placeHold(input, itemId !== null, name, now) : reviewHold(before!, input, name, now);
  const action = "reason" in input ? "place" : input.action;
  const changingFlag = !before || !after;
  const priorAudit = auditSchema.safeParse(event?.metadata);
  let work = priorAudit.success ? priorAudit.data.jobs : [];
  if (changingFlag) {
    if (
      before &&
      record &&
      (record.sync === "queued" ||
        record.sync === "failed" ||
        (record.kind === "manual" && record.sync === "unknown"))
    ) {
      holdConflict("The earlier shipping change is still pending or needs review. Verify it before release.");
    }
    work =
      itemId === null
        ? await changeWholeOrder(tx, data, !!after, now)
        : await changeLine(tx, data, itemId, !!after, after?.reason ?? "", now);
  }
  const result: HoldResult = {
    orderId,
    itemId,
    action,
    replayed: false,
    sync: changingFlag ? (work.length ? "queued" : "none") : record!.sync,
  };
  const actionType =
    action === "extend"
      ? "hold_extended"
      : action === "assign"
        ? "hold_assigned"
        : itemId === null
          ? after
            ? "order_held"
            : "order_unhold"
          : after
            ? "line_item_held"
            : "line_item_released";
  const metadata = {
    workflow: "warehouse_hold_v1",
    fingerprint,
    result,
    before,
    after,
    jobs: work,
    affected: detail.items
      .filter((i) => itemId === null || i.id === itemId)
      .map(({ id, sku, quantity }) => ({ id, sku, quantity })),
    version: detail.version,
    decision: input,
  };
  await insertWmsPickingLogEventInTx(tx, {
    operationKey,
    timestamp: now,
    actionType,
    pickerId: actorId,
    pickerName: name.slice(0, 100),
    orderId,
    orderItemId: itemId,
    orderNumber: order.number,
    sku: target?.sku,
    orderStatusBefore: order.status,
    orderStatusAfter: order.status,
    reason: "reason" in input ? after!.reason : input.note,
    notes: input.note ?? null,
    metadata,
  });
  return holdResultSchema.parse(result);
}

export function warehouseHolds(db: DB, clock: () => Date) {
  return {
    async detail(orderId: number, permissions: readonly string[], authority: "admin" | "lead" | null) {
      return db.transaction(
        async (tx) => {
          const data = await readHoldEvidence(tx, orderId);
          const detail = describeEvidence(data, await readHoldJobs(tx, [data]), clock());
          const canReview = !!authority && canReviewHolds(permissions);
          return holdDetailSchema.parse({ ...detail, canReview, canOverride: canReview && authority === "admin" });
        },
        { isolationLevel: "repeatable read", accessMode: "read only" },
      );
    },
    async page(page: number, summary: boolean) {
      return db.transaction(
        async (tx) => {
          const { rows: orders, jobs } = await listWarehouseHoldEvidence(tx);
          const now = clock();
          const rows = orders.flatMap((data) => describeEvidence(data, jobs, now, true).holds);
          rows.sort(
            (a, b) =>
              Number(b.overdue) - Number(a.overdue) ||
              (a.reviewAt ?? (a.overdue ? "" : "~")).localeCompare(b.reviewAt ?? (b.overdue ? "" : "~")) ||
              a.orderId - b.orderId,
          );
          return holdPageSchema.parse({
            total: rows.length,
            overdue: rows.filter((h) => h.overdue).length,
            rows: summary ? [] : rows.slice(page * HOLD_PAGE_SIZE, (page + 1) * HOLD_PAGE_SIZE),
          });
        },
        { isolationLevel: "repeatable read", accessMode: "read only" },
      );
    },
    async change(command: Change) {
      const input = requestSchema.safeParse(command.input);
      if (
        !input.success ||
        !holdId.safeParse(command.orderId).success ||
        !holdId.nullable().safeParse(command.itemId).success
      ) {
        throw new ValidationError("Invalid hold request. Review the order and decision.");
      }
      return db.transaction(async (tx) => {
        const actor = await readCommandAuthorityActor(tx, command.actorId);
        if (!actor.active || !actor.permissions.includes("orders:hold")) denied();
        if ("action" in input.data) {
          if (!canReviewHolds(actor.permissions)) denied();
          const { roles } = await readStaffSystemRoleAuthority(tx, actor.userId);
          if (!roles.includes("admin") && (!roles.includes("lead") || input.data.action === "override")) denied();
        }
        const name = await readCommandActorName(tx, actor.userId);
        const data = await readHoldEvidence(tx, command.orderId, true);
        return applyChange(tx, { ...command, input: input.data }, data, name, clock());
      });
    },
  };
}
