import { z } from "zod";
import { shipmentCostResourceIdSchema as id } from "@shared/procurement/shipment-cost-command";
import { shipmentRevisionChargeSchema, shipmentRevisionImpactSchema, type ShipmentRevisionImpact } from "@shared/procurement/shipment-charge-revision";
import { costFingerprint, lockInventoryCostGraph } from "../../inventory/cost-evidence.repository.api";
import { insertAuditEventDrizzle } from "../../../infrastructure/transactional-audit";
import { planShipmentChargeRevision, shipmentChargeTotal, shipmentRevisionOptions, shipmentReviewRequired } from "../domain/shipment-charge-revision";
import { readShipmentRevisionRecords } from "../infrastructure/shipment-charge-revision.repository";
import { changeShipmentCharge, createShipmentCharge } from "../infrastructure/shipment-charge-writer.repository";
import type { AmendmentTransaction } from "../infrastructure/po-quantity-amendment.repository";
import type { ShipmentTrackingService } from "./shipment-tracking.service";

export { ShipmentChargeRevisionError } from "../domain/shipment-charge-revision";

const request = z.object({
  invoiceId: id,
  vendorId: id,
  charges: z.array(shipmentRevisionChargeSchema).min(1).max(250),
  actorId: z.string().trim().min(1).max(100),
  at: z.date(),
  reason: z.string().trim().min(1).max(500),
}).strict();

export async function readShipmentChargeRevisionSource(tx: AmendmentTransaction, shipmentId: number, invoiceId: number, lock = true) {
  id.parse(shipmentId);
  id.parse(invoiceId);
  if (lock) await lockInventoryCostGraph(tx);
  const records = await readShipmentRevisionRecords(tx, shipmentId, invoiceId, lock);
  const providers = new Map(records.providers.map(row => [row.id, row.name]));
  const options = shipmentRevisionOptions(invoiceId, records.costs, records.links, providers);
  const version = costFingerprint({ contract: 1, invoiceId, shipmentId, records });
  return { ...records, shipmentId, invoiceId, options, version };
}
export type ShipmentChargeRevisionSource = Awaited<ReturnType<typeof readShipmentChargeRevisionSource>>;

/** AP controls the reviewed bill and writes its invoice lines. This owner
 * changes only the selected shipment rows under that same transaction. */
export async function applyShipmentChargeRevision(tx: AmendmentTransaction, source: ShipmentChargeRevisionSource,
  input: z.infer<typeof request>) {
  const { invoiceId, vendorId, charges, at, actorId, reason } = request.parse(input);
  if (source.invoiceId !== invoiceId) shipmentReviewRequired("The invoice does not match this shipment review.");
  const plan = planShipmentChargeRevision({
    options: source.options, costs: source.costs, charges, vendorId, shipmentOnly: source.shipmentOnly,
    defaultMethod: z.string().nullable().parse(source.shipment.allocation_method_default),
    direct: source.direct.map(row => ({ costType: row.costType, vendorId: row.vendorId, reference: row.invoiceNumber,
      amountCents: row.amountCents })),
  });
  const after = [];
  const { shipmentId } = source;
  for (const { row, original, performedByVendorId } of plan) {
    const fields = {
      vendorId, vendorInvoiceId: invoiceId, costType: row.costType, actualCents: row.amountCents, description: row.description,
      allocationMethod: row.allocationMethod, performedByName: row.performedByName, performedByVendorId,
      invoiceDate: row.invoiceDate === null ? null : new Date(row.invoiceDate + "T00:00:00.000Z"),
      costStatus: "invoiced",
    };
    const charge = original
      ? await changeShipmentCharge(tx, original.id, fields, at)
      : await createShipmentCharge(tx, { ...fields, inboundShipmentId: shipmentId, currency: "USD", exchangeRate: "1" }, at);
    if (!charge || charge.inboundShipmentId !== shipmentId || charge.vendorInvoiceId !== invoiceId
        || charge.vendorId !== vendorId || charge.actualCents !== row.amountCents || charge.costType !== row.costType
        || charge.performedByName !== row.performedByName || charge.performedByVendorId !== performedByVendorId
        || charge.allocationMethod !== row.allocationMethod || charge.description !== row.description
        || charge.invoiceDate?.getTime() !== fields.invoiceDate?.getTime()
        || original && (charge.id !== original.id || charge.estimatedCents !== original.estimatedCents || charge.taxTypeId !== original.taxTypeId)) {
      shipmentReviewRequired("Shipment ownership changed. Review the charges again.", "SHIPMENT_REVISION_STALE");
    }
    after.push(charge);
  }
  const chargeIds = after.map(row => row.id);
  const retained = new Set(plan.flatMap(item => item.retain && item.original ? [item.original.id] : []));
  const other = source.costs.filter(row => !chargeIds.includes(row.id));
  if (source.shipmentOnly) {
    // Preserve unrelated, already allocated historical bills as well.
    for (const row of other) retained.add(row.id);
    const saved = new Set(source.dependencies.allocations.map(row => Number(row.shipment_cost_id)));
    for (const id of retained) if (!saved.has(id)) retained.delete(id);
  }
  const previousTotalCents = shipmentChargeTotal(source.costs);
  const totalCents = shipmentChargeTotal([...after, ...other]);
  await insertAuditEventDrizzle(tx, {
    timestamp: at, actor: actorId, level: "AUDIT", action: "procurement.shipment.bill_revised", target: "shipment:" + shipmentId,
    changes: { before: plan.map(item => item.original), after },
    context: { shipmentId, invoiceId, reason, previousTotalCents, totalCents, sourceVersion: source.version },
  });
  return { actorId, at, shipmentId, chargeIds, previousTotalCents, totalCents, retainedChargeIds: [...retained].sort((a, b) => a - b) };
}

export async function refreshShipmentChargeRevision(
  tx: AmendmentTransaction, source: ShipmentChargeRevisionSource,
  applied: Awaited<ReturnType<typeof applyShipmentChargeRevision>>,
  shipmentTracking: Pick<ShipmentTrackingService, "refreshChargeRevisionInTransaction">,
): Promise<ShipmentRevisionImpact> {
  if (source.shipmentId !== applied.shipmentId) shipmentReviewRequired("The approved shipment changed.");
  const impact = await shipmentTracking.refreshChargeRevisionInTransaction(tx, applied.shipmentId,
    applied.actorId, applied.at, {
      shipmentOnly: source.shipmentOnly, retained: new Set(applied.retainedChargeIds), protectedHistory: source.protectedHistory,
    });
  if (impact.allocatedCents !== applied.totalCents || impact.lineCount !== source.lineIds.length) {
    shipmentReviewRequired("The saved allocations do not reconcile to the reviewed charges.", "SHIPMENT_REVISION_TOTAL");
  }
  return shipmentRevisionImpactSchema.parse({ ...impact, previousTotalCents: applied.previousTotalCents,
    totalCents: applied.totalCents, retainedChargeIds: applied.retainedChargeIds });
}
