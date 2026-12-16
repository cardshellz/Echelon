import { z } from "zod";
import { dockId } from "@shared/procurement/dock-posting";
import { receivingCountChange, type ReceivingUnitLine } from "./receiving-units";

const savedCounts = z.record(z.string().regex(/^[1-9]\d*$/).refine(value => dockId.safeParse(Number(value)).success),
  z.object({ value: z.string().max(128), unitVersion: z.string().regex(/^[a-f0-9]{64}$/).optional() }).strict());
export type CountDrafts = Record<number, z.infer<typeof savedCounts>[string]>;

export function readCountDrafts(raw: string | null): CountDrafts {
  if (raw === null) return {};
  return savedCounts.parse(JSON.parse(raw));
}

export function pendingCount(line: { status: string; receivedQty: number }) {
  return line.status === "pending" && line.receivedQty === 0;
}

export function matchScan<T extends { barcode?: string | null; sku: string | null }>(lines: T[], raw: string): T[] {
  const token = raw.trim().toUpperCase();
  if (!token) return [];
  return lines.filter(line => [line.barcode, line.sku].some(value =>
    typeof value === "string" && value.trim().toUpperCase() === token));
}

// A draft may outlive a refresh or a unit change by another operator. Never
// apply an old number to a new pack size, even if the SKU still matches.
export function countChange(line: ReceivingUnitLine & { status: string }, draft?: CountDrafts[number], increment = false) {
  if (draft && line.unitVersion !== draft.unitVersion) {
    throw new Error("This line changed since you started counting. Discard the old draft and count against the current unit.");
  }
  const value = draft ? draft.value : !increment && pendingCount(line) ? "" : undefined;
  const base = receivingCountChange(line, value);
  return increment ? receivingCountChange(line, String(base.receivedQty + 1)) : base;
}

export function readDeliveryLink(search: string) {
  const params = new URLSearchParams(search);
  const reads = (key: string) => params.getAll(key).map(value => {
    const parsed = dockId.safeParse(Number(value));
    return /^[1-9]\d*$/.test(value) && parsed.success ? parsed.data : null;
  });
  const po = reads("purchaseOrderId");
  const shipment = reads("shipmentId");
  const scope = reads("receiptId");
  const tabs = params.getAll("tab");
  const putaway = tabs.length === 1 && tabs[0] === "putaway";
  const invalid = po.length + shipment.length + scope.length > 1 || [po, shipment, scope].some(values => values.includes(null))
    || scope.length > 0 && !putaway || (po.length > 0 || shipment.length > 0) && (params.has("open") || tabs.length > 0);
  return {
    invalid, purchaseOrderId: invalid ? null : po[0] ?? null, shipmentId: invalid ? null : shipment[0] ?? null,
    receiptId: invalid ? null : scope[0] ?? null, putaway,
  };
}
