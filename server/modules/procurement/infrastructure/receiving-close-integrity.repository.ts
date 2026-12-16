import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { assertReceivingLocations, resolveReceivingSources, type ReceivingSourceLine } from "../domain/receiving-close-integrity.domain";

export interface ReceivingIntegrityTransaction { execute(query: SQL): Promise<{ rows: unknown[] }> }
const id = z.number().int().positive();
const quantity = z.number().int().nonnegative();
const purchaseLine = z.object({ id, purchaseOrderId: id, productId: id.nullable(), lineType: z.string(), status: z.string(),
  orderQty: quantity, receivedQty: quantity, cancelledQty: quantity });
const shipmentLine = z.object({ id, inboundShipmentId: id, purchaseOrderId: id.nullable(), purchaseOrderLineId: id.nullable() });

/** Caller owns cost graph, receipt and ordered PO locks. Resolve before physical
 * writes; SHARE locks pin shipment ownership through the same commit. */
export async function readReceivingSourceResolution(tx: ReceivingIntegrityTransaction, input: {
  receivingOrderId: number; purchaseOrderId: number | null; inboundShipmentId: number | null; lines: readonly ReceivingSourceLine[];
}) {
  return (await readReceivingCloseSources(tx, input)).sources;
}

export async function readReceivingCloseSources(tx: ReceivingIntegrityTransaction, input: {
  receivingOrderId: number; purchaseOrderId: number | null; inboundShipmentId: number | null; lines: readonly ReceivingSourceLine[];
}, lock = true) {
  const pin = lock ? sql`FOR SHARE` : sql``;
  const po = input.purchaseOrderId ? (await tx.execute(sql`
    SELECT status, physical_status AS "physicalStatus" FROM procurement.purchase_orders WHERE id=${input.purchaseOrderId} ${pin}`)).rows : [];
  const purchaseLines = input.purchaseOrderId ? z.array(purchaseLine).parse((await tx.execute(sql`
    SELECT id,purchase_order_id AS "purchaseOrderId",product_id AS "productId",line_type AS "lineType",status,
      order_qty AS "orderQty",received_qty AS "receivedQty",cancelled_qty AS "cancelledQty"
    FROM procurement.purchase_order_lines WHERE purchase_order_id=${input.purchaseOrderId} ORDER BY id ${pin}`)).rows) : [];
  const shipment = input.inboundShipmentId ? (await tx.execute(sql`SELECT status FROM procurement.inbound_shipments WHERE id=${input.inboundShipmentId} ${pin}`)).rows : [];
  const shipmentLines = input.inboundShipmentId ? z.array(shipmentLine).parse((await tx.execute(sql`
    SELECT id,inbound_shipment_id AS "inboundShipmentId",purchase_order_id AS "purchaseOrderId",purchase_order_line_id AS "purchaseOrderLineId"
    FROM procurement.inbound_shipment_lines WHERE inbound_shipment_id=${input.inboundShipmentId} ORDER BY id ${pin}`)).rows) : [];
  const status = z.array(z.object({ status: z.string() })).max(1);
  const purchase = z.array(z.object({ status: z.string(), physicalStatus: z.string().nullish() })).max(1).parse(po)[0];
  const purchaseStatus = purchase?.status ?? null;
  const purchasePhysicalStatus = purchase?.physicalStatus ?? null;
  const shipmentStatus = status.parse(shipment)[0]?.status ?? null;
  const sources = resolveReceivingSources({ ...input, purchaseStatus, purchasePhysicalStatus, shipmentStatus, purchaseLines, shipmentLines });
  return { sources, purchaseLines, purchaseStatus, purchasePhysicalStatus, shipmentStatus };
}

const lineOwner = z.object({ id, purchaseOrderId: id, vendorId: id, poNumber: z.string(), lineNumber: id });

/** For consolidated deliveries ownership comes from exact lines, never the
 * first matching SKU, vendor or shipment header. Callers revalidate the
 * source rows under the selected PO locks before posting. */
export async function readReceiptLineOwners(tx: ReceivingIntegrityTransaction, purchaseLineIds: readonly number[]) {
  const ids = [...new Set(purchaseLineIds)].sort((a, b) => a - b);
  if (!ids.length) return new Map<number, z.infer<typeof lineOwner>>();
  const result = await tx.execute(sql`
    SELECT l.id, l.purchase_order_id AS "purchaseOrderId", p.po_number AS "poNumber", p.vendor_id AS "vendorId", l.line_number AS "lineNumber"
    FROM procurement.purchase_order_lines l JOIN procurement.purchase_orders p ON p.id=l.purchase_order_id
    WHERE l.id = ANY(${sql.param(ids)}::int[]) ORDER BY l.id`);
  return new Map(z.array(lineOwner).parse(result.rows).map(row => [row.id, row]));
}

/** Read observations as well as acceptances. An empty or cancelled acceptance
 * is never evidence that goods were held on the receipt. */
export async function readCloseCustodyEvidence(tx: ReceivingIntegrityTransaction, receivingOrderId: number) {
  const observations = await tx.execute(sql`
    SELECT id, receiving_line_id, observed_qty, awaiting_receipt_qty, received_qty, returned_qty, version
    FROM procurement.receiving_quarantine_observations WHERE receiving_order_id=${receivingOrderId} ORDER BY id`);
  const acceptances = await tx.execute(sql`
    SELECT receiving_line_id, id, observation_id, observation_qty, accepted_variant_qty, status
    FROM procurement.receiving_quarantine_acceptances WHERE receiving_order_id=${receivingOrderId} ORDER BY id`);
  return {
    observations: z.array(z.object({ id, receiving_line_id: id.nullable(), observed_qty: id, awaiting_receipt_qty: quantity,
      received_qty: quantity, returned_qty: quantity, version: quantity })).parse(observations.rows),
    acceptances: z.array(z.object({ id, receiving_line_id: id, observation_id: id, observation_qty: id,
      accepted_variant_qty: id, status: z.string() })).parse(acceptances.rows),
  };
}

export async function validateReceivingLocations(tx: ReceivingIntegrityTransaction, input: {
  receivingOrderId: number; warehouseId: number | null;
  references: readonly { receivingLineId?: number; locationId: number }[];
  allowQuarantine?: boolean;
}, lock = true): Promise<void> {
  const pin = lock ? sql`FOR SHARE` : sql``;
  const warehouses = input.warehouseId ? z.array(z.object({ isActive: z.number().int() })).max(1).parse((await tx.execute(sql`
    SELECT is_active AS "isActive" FROM warehouse.warehouses WHERE id=${input.warehouseId} ${pin}`)).rows) : [];
  const ids = [...new Set(input.references.map((reference) => reference.locationId))].sort((a, b) => a-b);
  const locations = ids.length ? z.array(z.object({
    id,
    warehouseId: id,
    isActive: z.number().int(),
    locationType: z.string().nullable().optional(),
  })).parse((await tx.execute(sql`
    SELECT id,warehouse_id AS "warehouseId",is_active AS "isActive",location_type AS "locationType" FROM warehouse.warehouse_locations
    WHERE id IN (${sql.join(ids.map((value) => sql`${value}`), sql`,`)}) ORDER BY id ${pin}`)).rows) : [];
  assertReceivingLocations({ ...input, warehouseActive: warehouses[0]?.isActive ?? null, locations });
}

export async function readDefaultWarehouseReceivingDock(
  tx: ReceivingIntegrityTransaction,
  warehouseId: number | null | undefined,
  lock = false,
): Promise<number | null> {
  if (!warehouseId) return null;
  const query = lock
    ? sql`
        SELECT id
        FROM warehouse.warehouse_locations
        WHERE warehouse_id = ${warehouseId}
          AND is_active = 1
          AND location_type = 'receiving'
        ORDER BY
          CASE
            WHEN UPPER(code) = 'RCV-DOCK' THEN 0
            WHEN UPPER(code) LIKE 'RCV%' OR UPPER(code) LIKE 'DOCK%' THEN 1
            ELSE 2
          END,
          id ASC
        LIMIT 1
        FOR SHARE
      `
    : sql`
        SELECT id
        FROM warehouse.warehouse_locations
        WHERE warehouse_id = ${warehouseId}
          AND is_active = 1
          AND location_type = 'receiving'
        ORDER BY
          CASE
            WHEN UPPER(code) = 'RCV-DOCK' THEN 0
            WHEN UPPER(code) LIKE 'RCV%' OR UPPER(code) LIKE 'DOCK%' THEN 1
            ELSE 2
          END,
          id ASC
        LIMIT 1
      `;
  const result = await tx.execute(query);
  const first = result.rows?.[0] as { id?: unknown } | undefined;
  const parsed = Number(first?.id);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

export async function readReceivingLocationTypes(
  tx: ReceivingIntegrityTransaction,
  locationIds: readonly number[],
): Promise<Map<number, string | null>> {
  const ids = [...new Set(locationIds.filter((val) => Number.isInteger(val) && val > 0))].sort((a, b) => a - b);
  if (ids.length === 0) return new Map();
  const result = await tx.execute(sql`
    SELECT id, location_type AS "locationType"
    FROM warehouse.warehouse_locations
    WHERE id IN (${sql.join(ids.map((val) => sql`${val}`), sql`,`)})
  `);
  const map = new Map<number, string | null>();
  for (const row of result.rows ?? []) {
    const typed = row as { id?: unknown; locationType?: unknown };
    const locId = Number(typed.id);
    if (Number.isInteger(locId) && locId > 0) {
      map.set(locId, typeof typed.locationType === "string" ? typed.locationType : null);
    }
  }
  return map;
}

/** Location defaults are advisory, but their variant and destination must be
 * pinned to the same receipt-creation transaction. Select a stable primary when
 * legacy data contains multiple primary slots in the requested warehouse. */
export async function readPrimaryReceivingLocations(tx: ReceivingIntegrityTransaction,
  warehouseId: number | null | undefined, variantIds: readonly number[], lock = true): Promise<Map<number, number>> {
  const ids = [...new Set(variantIds)].sort((a,b) => a-b);
  if (!warehouseId || ids.length === 0) return new Map();
  const rows = z.array(z.object({ productVariantId: id, warehouseLocationId: id })).parse((await tx.execute(sql`
    SELECT assignment.product_variant_id AS "productVariantId",location.id AS "warehouseLocationId"
    FROM warehouse.product_locations assignment
    JOIN warehouse.warehouse_locations location ON location.id=assignment.warehouse_location_id
    JOIN warehouse.warehouses warehouse ON warehouse.id=location.warehouse_id
    WHERE assignment.product_variant_id IN (${sql.join(ids.map((value) => sql`${value}`), sql`,`)})
      AND assignment.status='active' AND assignment.is_primary=1
      AND location.warehouse_id=${warehouseId} AND location.is_active=1 AND warehouse.is_active=1
      AND COALESCE(location.location_type, '') NOT IN ('quarantine','in_transit','3pl_virtual','receiving')
    ORDER BY assignment.product_variant_id,location.id,assignment.id
    ${lock ? sql`FOR SHARE OF assignment,location,warehouse` : sql``}`)).rows);
  const result = new Map<number, number>();
  for (const row of rows) if (!result.has(row.productVariantId)) result.set(row.productVariantId, row.warehouseLocationId);
  return result;
}
