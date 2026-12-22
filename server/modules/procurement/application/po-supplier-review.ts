import { isPoLineType } from "@shared/procurement/po-line-type";
import { normalizePoLinePricing } from "@shared/utils/po-line-pricing";
import { poSupplierChangePreviewSchema, type PoSupplierChangeRequest } from "@shared/procurement/po-supplier-change";
import { costFingerprint } from "../../inventory/cost-evidence-values.api";
import { hasFulfilledLine } from "../domain/po-commitment.policy";
import type { SupplierSource } from "../infrastructure/po-supplier-change.repository";
import { PG_INTEGER_MAX, PurchasingError, safeIntegerMoney, storedMoneyAsBigInt } from "../purchasing/purchasing.types";
import { catalogPricingForQuantity } from "./po-catalog-pricing";

function reject(code: string, message: string): never {
  throw new PurchasingError(message, 409, { code });
}

function reviewAdjustment(line: SupplierSource["lines"][number]) {
  const amount = line.lineTotalCents;
  const kind = line.lineType;
  if (!isPoLineType(kind) || kind === "product" || line.productId !== null || line.vendorProductId !== null ||
      line.status !== "open" || !line.description?.trim() || amount === null || !Number.isSafeInteger(amount) ||
      line.orderQty < 1 || (kind !== "fee" && line.orderQty !== 1) ||
      (["discount", "rebate"].includes(kind) && amount > 0) || (["tax", "fee"].includes(kind) && amount < 0)) {
    reject("PO_SUPPLIER_CHARGE_REVIEW", `Review the amount and description on line ${line.lineNumber} before changing suppliers.`);
  }
  return { lineId: line.id, lineNumber: line.lineNumber, description: line.description, amountCents: amount };
}

function priceLine(source: SupplierSource, line: SupplierSource["lines"][number], at: Date) {
  const label = `Line ${line.lineNumber}`;
  if (line.status !== "open" || (line.cancelledQty ?? 0) !== 0) {
    reject("PO_SUPPLIER_HISTORY_EXISTS", "This order contains retired lines. Create a replacement purchase order.");
  }
  const unchanged = { id: line.id, lineNumber: line.lineNumber, oldTotalCents: line.lineTotalCents,
    orderQty: line.orderQty, name: line.productName || line.description || label };
  const item = source.items.find(row => row.id === line.productId);
  const unitId = line.expectedReceiveVariantId ?? line.productVariantId;
  const unit = source.variants.find(row => row.id === unitId);
  if (!item || item.active === false || item.status === "archived" ||
      (unitId !== null && (!unit || unit.active === false || unit.productId !== item.id ||
        unit.units !== (line.expectedReceiveUnitsPerVariant ?? line.unitsPerUom)))) {
    reject("PO_SUPPLIER_UNIT_INVALID", `${label} needs an active product and matching receive unit.`);
  }
  const candidates = source.catalog.filter(row => row.productId === item.id);
  const specific = candidates.filter(row => row.productVariantId !== null && row.productVariantId === unitId);
  const matches = specific.length ? specific : candidates.filter(row => row.productVariantId === null);
  if (matches.length !== 1) reject("PO_SUPPLIER_MAPPING_INVALID", `Verify one active catalog mapping for ${label} at the selected supplier.`);
  const mapping = matches[0];
  const pricing = catalogPricingForQuantity(mapping, line.orderQty, at);
  if (!pricing || (mapping.moq ?? 1) > line.orderQty) reject("PO_SUPPLIER_QUOTE_INVALID", `Check the current quote, minimum and purchase unit for ${label}.`);
  const { quotedExtendedMills: _extended, ...quote } = normalizePoLinePricing(pricing);
  const lineTotalCents = safeIntegerMoney(BigInt(quote.totalProductCostCents)
    + storedMoneyAsBigInt(line.packagingCostCents, "packaging") - storedMoneyAsBigInt(line.discountCents, "discount")
    + storedMoneyAsBigInt(line.taxCents, "tax"), "line_total_cents");
  const patch = { ...quote, lineTotalCents, promisedDate: null, vendorProductId: mapping.id, vendorSku: mapping.vendorSku,
    pricingSource: "vendor_catalog", quoteReference: mapping.quoteReference,
    quotedAt: mapping.quotedAt, quoteValidUntil: mapping.quoteValidUntil };
  return { ...unchanged, patch };
}

export function reviewSupplierChange(source: SupplierSource, request: PoSupplierChangeRequest, actorId: string, at: Date) {
  const { header, vendor } = source;
  if (header.updatedAt.getTime() !== Date.parse(request.expectedUpdatedAt)) {
    reject("PO_SUPPLIER_STALE", "This order changed. Reload it and review the new supplier again.");
  }
  if (source.history.length || source.supplierCommitted || header.sentToVendorAt || header.vendorAckDate || source.recommendation ||
      !["draft", "pending_approval", "approved"].includes(header.status) || header.physicalStatus !== "draft" ||
      header.financialStatus !== "unbilled" || hasFulfilledLine(source.lines)) {
    reject("PO_SUPPLIER_HISTORY_EXISTS", "This order has prior activity. Resolve it and create a replacement PO for the new supplier.");
  }
  if (!vendor || vendor.active !== 1 || vendor.id === header.vendorId || vendor.currency !== "USD" || header.currency !== "USD") {
    reject("PO_SUPPLIER_INVALID", "Select a different active supplier with a verified USD catalog.");
  }
  const active = source.lines.filter(line => line.status !== "cancelled");
  const lines = active.filter(line => line.lineType === "product").map(line => priceLine(source, line, at));
  // Fees and discounts stay visible at their exact signed amounts. Only
  // product prices are replaced by catalog quotes.
  const adjustments = active.filter(line => line.lineType !== "product").map(reviewAdjustment);
  const commercialTotal = adjustments.reduce((sum, row) => sum + BigInt(row.amountCents), BigInt(0));
  const subtotalCents = safeIntegerMoney(lines.reduce((sum, line) => sum + BigInt(line.patch.lineTotalCents), commercialTotal), "subtotal");
  const totalCents = safeIntegerMoney(BigInt(subtotalCents) - storedMoneyAsBigInt(header.discountCents, "discount")
    + storedMoneyAsBigInt(header.taxCents, "tax") + storedMoneyAsBigInt(header.shippingCostCents, "shipping"), "total");
  if (totalCents < (vendor.minimumOrderCents ?? 0)) reject("PO_SUPPLIER_MINIMUM", "This order is below the new supplier's minimum.");
  const revisionNumber = (header.revisionNumber ?? 0) + 1;
  if (revisionNumber < 1 || revisionNumber > PG_INTEGER_MAX) reject("PO_SUPPLIER_REVISION_INVALID", "Review the PO revision sequence.");
  // Preserve the version 2 key for outstanding previews. All supplier
  // commitments already failed review above, so this field is always false.
  const { supplierCommitted, ...details } = source;
  const previewVersion = costFingerprint({
    version: 2, source: { ...details, sent: supplierCommitted }, request, actorId, lines, totalCents,
  });
  const preview = poSupplierChangePreviewSchema.parse({
    purchaseOrderId: header.id, expectedUpdatedAt: request.expectedUpdatedAt, previewVersion,
    currentVendorId: header.vendorId, vendorId: vendor.id, currency: header.currency, beforeTotalCents: header.totalCents,
    afterTotalCents: totalCents, requiresReapproval: header.status !== "draft", adjustments,
    lines: lines.map(({ id, patch, ...line }) => ({ ...line, lineId: id, vendorSku: patch.vendorSku, newTotalCents: patch.lineTotalCents })),
  });
  const updatedAt = new Date(Math.max(at.getTime(), header.updatedAt.getTime() + 1, ...source.lines.map(row => row.updatedAt.getTime() + 1)));
  return { preview, change: { lines, actorId, previewVersion, reason: request.reason,
    header: { vendorId: vendor.id, status: "draft", revisionNumber, updatedAt, updatedBy: actorId, subtotalCents, totalCents,
      approvedBy: null, approvedAt: null, approvalNotes: null, approvalTierId: null, referenceNumber: null,
      vendorContactEmail: null, vendorContactName: null, vendorRefNumber: null, confirmedDeliveryDate: null,
      shipFromAddress: vendor.shipFromAddress, paymentTermsDays: vendor.paymentTermsDays, paymentTermsType: vendor.paymentTermsType } } };
}
