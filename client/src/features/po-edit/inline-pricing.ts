import { exactMoneyAsInput } from "@/lib/exact-money-input";
import type { PoLinePricingBasis } from "@shared/utils/po-line-pricing";
import {
  changePoLinePricingQuantity, createEmptyPoLinePricingDraft, evaluatePoLinePricingDraft,
  type PoLinePricingEditorDraft,
} from "./PoLinePricingEditor";

type Draft = PoLinePricingEditorDraft;
const MAX_ORDER_PIECES = 2_147_483_647; // PostgreSQL integer column.
const MAX_PURCHASE_UNIT_LENGTH = 50;

export interface PurchasePack {
  label: string;
  pieces: number;
}

export function priceInputValue(draft: Draft): string {
  if (draft.basis === "extended_total") return draft.quotedTotalDollars;
  if (draft.basis === "per_purchase_uom") return draft.pricePerUomDollars;
  return draft.unitPriceDollars;
}

export function withPriceInput(draft: Draft, value: string): Draft {
  if (draft.basis === "extended_total") return { ...draft, quotedTotalDollars: value };
  if (draft.basis === "per_purchase_uom") return { ...draft, pricePerUomDollars: value };
  return { ...draft, unitPriceDollars: value };
}

export function orderedPieces(draft: Draft): number | null {
  const count = draft.basis === "per_purchase_uom" ? draft.uomQuantity : draft.quantityPieces;
  const size = draft.basis === "per_purchase_uom" ? draft.piecesPerUom : "1";
  if (![count, size].every(value => /^\d+$/.test(value) && Number.isSafeInteger(Number(value)))) return null;
  const pieces = Number(count) * Number(size);
  return Number.isSafeInteger(pieces) && pieces > 0 && pieces <= MAX_ORDER_PIECES ? pieces : null;
}

/** The vendor's purchase unit can differ from the warehouse receiving unit. */
export function purchasePack(draft: Draft, receive?: PurchasePack): PurchasePack | null {
  const pack = draft.basis === "per_purchase_uom"
    ? { label: draft.purchaseUom, pieces: Number(draft.piecesPerUom) }
    : receive;
  const minimumSize = draft.basis === "per_purchase_uom" ? 1 : 2;
  return pack && Number.isSafeInteger(pack.pieces) && pack.pieces >= minimumSize ? pack : null;
}

export interface PriceView {
  draft: Draft;
  needsNewPrice: boolean;
}

/**
 * Switching views is read-only. Only a typed price or quantity can replace
 * the supplier quote. Never round a partial pack up or use a rounded rate
 * as an exact replacement for a total that it cannot reproduce.
 */
export function priceView(source: Draft, basis: PoLinePricingBasis, pack: PurchasePack | null): PriceView | null {
  if (basis === source.basis) return { draft: source, needsNewPrice: false };
  const qty = orderedPieces(source);
  if (qty === null) return null;
  let draft = createEmptyPoLinePricingDraft({ basis, quantityPieces: String(qty) });
  if (basis === "per_purchase_uom") {
    if (!pack || !Number.isSafeInteger(pack.pieces) || pack.pieces <= 1 || qty % pack.pieces !== 0) return null;
    const label = pack.label.trim();
    draft = {
      ...draft,
      purchaseUom: label && label.length <= MAX_PURCHASE_UNIT_LENGTH ? label : "pack",
      uomQuantity: String(qty / pack.pieces),
      piecesPerUom: String(pack.pieces),
    };
  }
  const { normalized } = evaluatePoLinePricingDraft(source);
  if (!normalized) return priceInputValue(source) ? null : { draft, needsNewPrice: false };

  const count = BigInt(basis === "per_purchase_uom" ? draft.uomQuantity : qty);
  const price = basis === "extended_total" ? exactMoneyAsInput(normalized.totalProductCostCents, 2)
    : exactMoneyAsInput(BigInt(normalized.quotedExtendedMills) / count, 4);
  const candidate = withPriceInput(draft, price);
  const converted = evaluatePoLinePricingDraft(candidate).normalized;
  return converted?.quotedExtendedMills === normalized.quotedExtendedMills
    ? { draft: candidate, needsNewPrice: false } : { draft, needsNewPrice: true };
}

function resize(draft: Draft, value: string): Draft {
  return draft.basis === "per_purchase_uom"
    ? { ...draft, uomQuantity: value }
    : changePoLinePricingQuantity(draft, value);
}

// A quantity edit cannot authorize a replacement supplier price. Translate
// back into the original purchase unit, keeping its rate and catalog checks.
// During partial input, an empty source quantity blocks submission.
export function withOrderQuantity(source: Draft, view: PriceView, value: string): Draft {
  const next = resize(view.draft, value);
  if (source.basis === "extended_total") {
    return orderedPieces(next) !== null && orderedPieces(next) === orderedPieces(source) ? source : withPriceInput(next, "");
  }
  if (source.basis === next.basis || !priceInputValue(source)) return next;
  const pieces = orderedPieces(next);
  const size = source.basis === "per_purchase_uom" ? Number(source.piecesPerUom) : 1;
  return resize(source, pieces && pieces % size === 0 ? String(pieces / size) : "");
}

export function quoteAmounts(pricingDraft: Draft) {
  const { normalized } = evaluatePoLinePricingDraft(pricingDraft);
  return {
    pricingDraft,
    orderQty: normalized?.orderQty ?? orderedPieces(pricingDraft) ?? 0,
    unitCostMills: normalized?.unitCostMills ?? 0,
    totalProductCostCents: normalized?.totalProductCostCents ?? 0,
  };
}

interface InlineQuoteLine {
  pricingDraft?: Draft | null;
  catalogWrite?: unknown;
  quotedAt: string | null;
}

export function inlineQuotePatch(draft: Draft, line: InlineQuoteLine, now: Date) {
  const amounts = quoteAmounts(draft);
  // Replacing a case price with a piece price must not implicitly change
  // the catalog's pack size. A new basis requires a fresh opt-in.
  const clearCatalogWrite = draft.basis === "extended_total" ||
    (line.pricingDraft && draft.basis !== line.pricingDraft.basis);
  return {
    ...amounts,
    hasExplicitPricing: true,
    preserveLegacyPricing: false,
    pricingSource: "manual" as const,
    ...(clearCatalogWrite ? { catalogWrite: undefined }
      : line.catalogWrite && !line.quotedAt && evaluatePoLinePricingDraft(draft).normalized
        ? { quotedAt: now.toISOString().slice(0, 10) + "T00:00:00.000Z" } : {}),
  };
}
