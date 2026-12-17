import type { InboundFreightCost, InsertInboundFreightAllocation } from "@shared/schema";
import { readIntegerCents } from "@shared/money-read";
import { fixedChargeMethods } from "@shared/procurement/charge-allocation-policy";
import { shipmentRevisionOptionSchema, type ShipmentRevisionCharge, type ShipmentRevisionOption } from "@shared/procurement/shipment-charge-revision";
import { chargeIdentityConflicts, normalizedChargeReference, type ChargeIdentity } from "./charge-identity";
import { resolveShipmentAllocationMethod } from "./shipment-allocation-basis";
import { resolveShipmentChargeEvidence } from "./shipment-charge-evidence";

export class ShipmentChargeRevisionError extends Error {
  constructor(message: string, readonly code: string, readonly statusCode = 409) {
    super(message);
    this.name = "ShipmentChargeRevisionError";
  }
}

export function shipmentReviewRequired(message: string, code = "SHIPMENT_REVISION_SOURCE"): never {
  throw new ShipmentChargeRevisionError(message, code);
}

export function chargeCents(cost: Pick<InboundFreightCost, "actualCents" | "estimatedCents">): number {
  const amount = cost.actualCents ?? cost.estimatedCents;
  if (amount === null || !Number.isSafeInteger(amount)) shipmentReviewRequired("Review the recorded amount for each shipment charge.");
  return amount;
}

function hasUsdBasis(cost: InboundFreightCost): boolean {
  return cost.currency === "USD" && /^1(?:\.0+)?$/.test(cost.exchangeRate ?? "");
}

export function shipmentChargeTotal(charges: readonly InboundFreightCost[]): number {
  if (!charges.every(hasUsdBasis)) shipmentReviewRequired("Resolve the USD basis for every charge before revising the shipment.");
  const total = charges.reduce((sum, row) => sum + BigInt(chargeCents(row)), BigInt(0));
  if (total < BigInt(0) || total > BigInt(Number.MAX_SAFE_INTEGER)) {
    shipmentReviewRequired("Shipment reductions cannot exceed the charges or produce an unsupported total.", "SHIPMENT_REVISION_TOTAL");
  }
  return Number(total);
}

export function shipmentRevisionOptions(
  invoiceId: number,
  costs: readonly InboundFreightCost[],
  links: readonly { id: number; invoiceId: number; chargeId: number | null }[],
  vendors: ReadonlyMap<number, string>,
): ShipmentRevisionOption[] {
  const options: ShipmentRevisionOption[] = [];
  for (const cost of costs) {
    const references = links.filter(link => link.chargeId === cost.id);
    const linked = cost.vendorInvoiceId === invoiceId;
    if (!linked && (cost.vendorInvoiceId !== null || references.length)) {
      if (references.some(row => row.invoiceId === invoiceId)) shipmentReviewRequired("Review the conflicting shipment and bill links.");
      continue;
    }
    if (linked && (references.length > 1 || references.some(row => row.invoiceId !== invoiceId))) {
      shipmentReviewRequired("This shipment charge has competing bill lines. Review the original documents.", "SHIPMENT_REVISION_CLAIM");
    }
    const vendorName = cost.vendorId === null ? null : vendors.get(cost.vendorId) ?? null;
    const option = shipmentRevisionOptionSchema.safeParse({
      chargeId: cost.id, invoiceLineId: references[0]?.id ?? null, linked,
      vendorId: cost.vendorId, vendorName, costType: cost.costType,
      amountCents: cost.actualCents ?? cost.estimatedCents,
      description: cost.description?.trim() || cost.costType.replaceAll("_", " "),
      performedByName: cost.performedByName?.trim() || null,
      invoiceDate: cost.invoiceDate?.toISOString().slice(0, 10) ?? null,
      allocationMethod: cost.allocationMethod,
    });
    const supported = option.success && hasUsdBasis(cost)
      && (cost.vendorId === null || vendorName !== null);
    if (supported && option.success) options.push(option.data);
    else if (linked) shipmentReviewRequired("Review the billed charge, provider, allocation method and USD amounts.");
  }
  return options;
}

type ChargePlan = {
  row: ShipmentRevisionCharge;
  original: InboundFreightCost | null;
  performedByVendorId: number | null;
  retain: boolean;
};

function existingIdentity(cost: InboundFreightCost): ChargeIdentity {
  return { costType: cost.costType, amountCents: chargeCents(cost), vendorId: cost.vendorId,
    reference: cost.sourceReference ?? cost.invoiceNumber };
}

export function planShipmentChargeRevision(input: {
  options: readonly ShipmentRevisionOption[];
  costs: readonly InboundFreightCost[];
  charges: readonly ShipmentRevisionCharge[];
  vendorId: number;
  defaultMethod: string | null;
  shipmentOnly: boolean;
  direct: readonly ChargeIdentity[];
}): ChargePlan[] {
  const selected = input.charges.flatMap(row => row.chargeId === null ? [] : [row.chargeId]);
  const ids = new Set(selected);
  const lines = input.charges.flatMap(row => row.invoiceLineId === null ? [] : [row.invoiceLineId]);
  if (selected.length !== ids.size || new Set(lines).size !== lines.length ||
      input.options.some(option => option.linked && !ids.has(option.chargeId))) {
    shipmentReviewRequired("Review every billed charge exactly once.", "SHIPMENT_REVISION_COVERAGE");
  }
  const others = input.costs.filter(cost => !ids.has(cost.id)).map(existingIdentity);
  const proposed: ChargeIdentity[] = [];
  return input.charges.map(row => {
    const option = input.options.find(candidate => candidate.chargeId === row.chargeId);
    const original = input.costs.find(cost => cost.id === row.chargeId) ?? null;
    if (row.chargeId !== null && (!option || !original)
        || option?.linked && option.invoiceLineId !== null && option.invoiceLineId !== row.invoiceLineId
        || !option?.linked && row.invoiceLineId !== null) {
      shipmentReviewRequired("Select an available shipment charge with its own bill line.", "SHIPMENT_REVISION_CLAIM");
    }
    if ((row.costType === "tax" || original?.costType === "tax") && (original?.costType !== row.costType || row.amountCents !== chargeCents(original))
        || original?.taxTypeId != null && (row.costType !== original.costType || row.amountCents !== chargeCents(original))
        || row.amountCents < 0 && (row.costType === "tax" || row.costType === "duty")) {
      shipmentReviewRequired("Use the tax review to change tax evidence or record a duty credit.", "SHIPMENT_REVISION_TAX");
    }
    const fixed = fixedChargeMethods[row.costType];
    if (fixed && row.allocationMethod !== null && row.allocationMethod !== fixed && row.allocationMethod !== original?.allocationMethod) {
      shipmentReviewRequired("The allocation method conflicts with this charge type.", "SHIPMENT_REVISION_BASIS");
    }
    // A bill number can cover several distinct lines. Only a line-level
    // reference disambiguates equal charges on this same bill.
    const identity = { costType: row.costType, amountCents: row.amountCents, vendorId: input.vendorId,
      reference: original?.sourceReference ?? null };
    // An imported, unbilled charge can still carry the performing supplier
    // instead of the payee. Adding it as a new line would count it twice.
    const shadowsUnbilled = original === null && input.costs.some(cost => cost.vendorInvoiceId === null
      && !ids.has(cost.id) && cost.costType === row.costType && chargeCents(cost) === row.amountCents);
    if (shadowsUnbilled || [...proposed, ...others, ...input.direct].some(other => chargeIdentityConflicts(other, identity))) {
      shipmentReviewRequired("This charge is already on the bill, shipment or linked order. Select the original charge.", "SHIPMENT_REVISION_DUPLICATE");
    }
    proposed.push(identity);
    // A legacy charge can name the performer as its payee. Preserve the
    // performer ID only when the recorded name independently confirms it.
    const samePerformer = original && normalizedChargeReference(row.performedByName) === normalizedChargeReference(original.performedByName);
    const performedByVendorId = samePerformer ? original.performedByVendorId ??
      (row.performedByName && normalizedChargeReference(row.performedByName) === normalizedChargeReference(option?.vendorName)
        ? original.vendorId : null) : null;
    const unchanged = original !== null && chargeCents(original) === row.amountCents
      && resolveShipmentAllocationMethod(original.costType, original.allocationMethod, input.defaultMethod).method
        === resolveShipmentAllocationMethod(row.costType, row.allocationMethod, input.defaultMethod).method;
    return { row, original, performedByVendorId, retain: input.shipmentOnly && unchanged };
  });
}

/** The allocator and valuation must agree on the same signed amount and AP
 * evidence. An estimate, a second claim or a stale pointer cannot fund a credit. */
export function signedShipmentChargesApproved(shipmentId: number, reductions: readonly InboundFreightCost[],
  invoices: readonly Record<string, unknown>[]): boolean {
  for (const cost of reductions) {
    const lines = invoices.filter(line => line.freightCostId === cost.id);
    const owner = lines[0];
    const charge = {
      id: cost.id, shipmentId, vendorId: cost.vendorId, invoiceId: cost.vendorInvoiceId, currency: cost.currency,
      costType: cost.costType, allocationMethod: cost.allocationMethod, actualCents: cost.actualCents,
      estimatedCents: cost.estimatedCents, status: cost.costStatus,
    };
    if (cost.inboundShipmentId !== shipmentId || cost.taxTypeId !== null || cost.vendorInvoiceId === null
        || cost.actualCents === null || cost.actualCents >= 0 || lines.length !== 1 || owner.approvedAt == null
        || typeof owner.approvedBy !== "string" || !owner.approvedBy.trim()
        || resolveShipmentChargeEvidence({ charge, invoices: lines, priorConfirmedCharge: null }).evidence !== "confirmed") {
      return false;
    }
  }
  return true;
}

/** A preview can consume sequence values before it rolls back. Avoid
 * presenting generated IDs or snapshot-specific messages as approval inputs. */
export function shipmentValuationNotices(issues: readonly { code: string }[]): string[] {
  const messages = new Set<string>();
  for (const { code } of issues) {
    if (code === "LANDED_ALLOCATION_STALE" || code === "LANDED_ALLOCATION_MISSING") {
      messages.add("Finalize the updated shipment allocation before applying it to inventory.");
    } else if (code.includes("CREDIT")) {
      messages.add("Reconcile the supplier credits with their original charges before applying costs.");
    } else if (code.startsWith("LANDED_INVOICE_")) {
      messages.add("Review the supporting bill lines before applying costs to inventory.");
    } else {
      messages.add("Review the shipment cost sources before applying costs to inventory.");
    }
  }
  return [...messages].sort();
}

/** Unlinked historical shipments cannot recreate a product-value denominator.
 * A complete unchanged split can be carried as recorded, never used to value stock. */
export function validateRetainedShares(chargeId: number, amount: number, lineIds: readonly number[],
  saved: readonly InsertInboundFreightAllocation[]): void {
  const remaining = new Set(lineIds);
  let total = BigInt(0);
  for (const row of saved) {
    const cents = readIntegerCents(row.allocatedCents, "recorded shipment share", true);
    if (row.shipmentCostId !== chargeId || !remaining.delete(row.inboundShipmentLineId)
        || cents !== 0 && Math.sign(cents) !== Math.sign(amount)) {
      shipmentReviewRequired("A saved shipment split is duplicated or inconsistent.", "SHIPMENT_REVISION_SPLIT");
    }
    total += BigInt(cents);
  }
  if (!lineIds.length || remaining.size || total !== BigInt(amount)) {
    shipmentReviewRequired("Review the incomplete historical charge split before changing this bill.", "SHIPMENT_REVISION_SPLIT");
  }
}
