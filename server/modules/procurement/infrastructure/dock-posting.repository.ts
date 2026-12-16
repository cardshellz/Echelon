import { sql } from "drizzle-orm";
import { z } from "zod";
import { dockDestinations, dockId, type DockReceipt, type DockReview } from "@shared/procurement/dock-posting";
import { insertAuditEventSql } from "../../../infrastructure/transactional-audit";
import { readDefaultWarehouseReceivingDock, readPrimaryReceivingLocations, type ReceivingIntegrityTransaction as Tx }
  from "./receiving-close-integrity.repository";
import { listCustodyObservations, readCustodyReceipt } from "./receiving-quarantine.repository";
import { ReceivingEntryError } from "../domain/receiving-entry";

const destination = z.object({
  id: dockId, code: z.string().trim().min(1), locationType: z.enum(["receiving", "pick", "reserve"]),
});

async function readLocations(tx: Tx, warehouseId: number | null, selected?: readonly number[], lock = false) {
  if (!warehouseId) return { defaultDock: null, locations: [] };
  const dockId = await readDefaultWarehouseReceivingDock(tx, warehouseId, lock);
  const ids = selected ? [...new Set([...selected, ...(dockId ? [dockId] : [])])] : null;
  const result = await tx.execute(sql`
    SELECT l.id, l.code, l.location_type AS "locationType"
    FROM warehouse.warehouse_locations l JOIN warehouse.warehouses w ON w.id=l.warehouse_id
    WHERE w.id=${warehouseId} AND w.is_active=1 AND l.is_active=1
      AND l.location_type IN ('receiving','pick','reserve')
      ${ids ? sql`AND l.id=ANY(${sql.param(ids)}::integer[])` : sql``}
    ORDER BY l.code, l.id ${lock ? sql`FOR SHARE OF l,w` : sql``}`);
  const locations = z.array(destination).parse(result.rows);
  const dock = locations.find(row => row.id === dockId);
  return { defaultDock: dock ? { id: dock.id, code: dock.code } : null, locations };
}

export async function recordDockPosting(tx: Tx, input: {
  actor: string; at: Date; status: string; review: DockReview; receipt: DockReceipt; requestHash: string;
}): Promise<void> {
  const { actor, at, status, review, receipt, requestHash } = input;
  await insertAuditEventSql(tx, {
    timestamp: z.date().parse(at), actor, action: "procurement.receiving.posted",
    target: "receiving-order:" + receipt.receivingOrderId,
    changesJson: JSON.stringify({ before: { status, review }, after: receipt }),
    contextJson: JSON.stringify({ requestHash, commandKey: receipt.commandKey, reviewVersion: review.reviewVersion }),
  });
}

export async function readDockDestinations(tx: Tx, receivingOrderId: number) {
  const { warehouseId } = await readCustodyReceipt(tx, receivingOrderId);
  const { locations, defaultDock } = await readLocations(tx, warehouseId);
  const lines = z.array(z.object({ id: dockId, variantId: dockId })).parse((await tx.execute(sql`
    SELECT id, product_variant_id AS "variantId" FROM procurement.receiving_lines
    WHERE receiving_order_id=${receivingOrderId} AND product_variant_id IS NOT NULL ORDER BY id`)).rows);
  const primary = await readPrimaryReceivingLocations(tx, warehouseId, lines.map(line => line.variantId), false);
  const suggestions = new Map<number, number[]>();
  for (const line of lines) {
    const location = primary.get(line.variantId);
    if (!location) continue;
    const ids = suggestions.get(location) ?? [];
    ids.push(line.id);
    suggestions.set(location, ids);
  }
  return dockDestinations.parse({ receivingOrderId, defaultDock,
    destinations: locations.map(row => ({ ...row, primaryForLineIds: suggestions.get(row.id) ?? [] })),
  });
}

export async function readDockEvidence(tx: Tx, receivingOrderId: number, selected: number[], lock: boolean) {
  const { warehouseId } = await readCustodyReceipt(tx, receivingOrderId);
  const { defaultDock, locations } = await readLocations(tx, warehouseId, selected, lock);
  const destinations = new Map(locations.map(row => [row.id, row]));
  if (selected.some(id => !destinations.has(id))) {
    throw new ReceivingEntryError("RECEIVING_DESTINATION_INVALID", "Choose an active dock or storage bin in this warehouse.", 409);
  }
  const observations = (await listCustodyObservations(tx, receivingOrderId)).filter(row => row.receivingOrderId === receivingOrderId);
  const allocations = observations.length ? z.array(z.object({ id: dockId, quantity: dockId })).parse((await tx.execute(sql`
    SELECT observation_id AS id, sum(observation_qty)::int AS quantity
    FROM procurement.receiving_quarantine_acceptances
    WHERE receiving_order_id=${receivingOrderId} AND status='awaiting_receipt'
    GROUP BY observation_id ORDER BY observation_id`)).rows) : [];
  const acceptedHere = new Map(allocations.map(row => [row.id, row.quantity]));
  return { defaultDock, destinations, holds: observations.map(row => ({
    id: row.id, version: row.version, observedQty: row.observedQty, receivedQty: row.receivedQty,
    returnedQty: row.returnedQty, awaitingReceiptQty: row.awaitingReceiptQty, acceptedHere: acceptedHere.get(row.id) ?? 0,
    unitLabel: row.unitLabel, unitsPerVariant: row.unitsPerVariant,
  })) };
}
