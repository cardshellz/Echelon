import { usePurchaseOrderEntry } from "@/hooks/use-purchase-order-entry";
import { deliveryDateForSave, draftLineMetadata, readPurchaseDraft } from "@/features/po-edit/draft-review";
import { formatWorkspaceMoney } from "@/features/purchasing/purchase-workspace-format";
import { exactMoneyAsInput } from "@/lib/exact-money-input";
import { draftLineCents, draftTotals, retainedCharges, type RetainedCharges } from "@/features/po-edit/draft-totals";
import { MetricStrip } from "@/components/ui/workspace";
import { Tabs, TabsContent } from "@/components/ui/tabs";
import { DraftDeliveryTerms, DraftOrderCharges, PoEditorSections } from "@/features/po-edit/PoEditorSections";
import { ReopenPurchaseOrder } from "@/features/procurement/ReopenPurchaseOrder";
import { usePoRevision } from "@/features/po-edit/use-po-revision";
import { poAmendmentIdSchema } from "@shared/procurement/po-quantity-amendment";
import { draftOptions, evaluateDraftOptions, type DraftOptions } from "@/features/po-edit/draft-options";
import { INCOTERMS_LIST } from "@shared/procurement/po-draft-details";
import { FinancialCommandRequestError } from "@/lib/financial-command";
import { useAuth } from "@/lib/auth";
import { PurchaseOrderEntryRecoveryNotice } from "@/features/purchasing/PurchaseOrderEntryRecovery";
import { parseSupplierSaveResult } from "@/lib/supplier-dispatch";
import { inlineQuotePatch, priceInputValue, priceView, purchasePack, quoteAmounts, withOrderQuantity, withPriceInput } from "@/features/po-edit/inline-pricing";
import { linePieceCosts, packagingChange } from "@/features/po-edit/line-costs";
// PurchaseOrderEdit.tsx
//
// Full-page PO editor for Spec A. Mounts at /purchase-orders/new and
// /purchase-orders/:id/edit (the :id path is the drafts-only editor). Reuses
// existing Echelon primitives — do NOT introduce new button/input components.
//
// Layout (per spec §4):
//   Header: title + Save draft + Save & Review + Cancel
//   Vendor section: combobox typeahead + terms strip
//   Lines editor: inline rows with product typeahead, qty, unit cost, total
//   Totals: subtotal computed
//   Current drafts expose the complete editor. New orders keep the same
//   details, charges and notes sections under Advanced options.
//
// Keyboard (per spec §14):
//   Cmd+S   — Save draft
//   Cmd+Enter — Save & Review
//   Esc     — Cancel (with confirm if dirty)
//
// Quoted rates keep their four stored decimals. Display-only five-place
// averages are derived from the exact line totals, never written back.

import { useEffect, useMemo, useRef, useState, type WheelEvent } from "react";
import {
  dollarsToMills,
  millsToDollarString,
  millsToCents,
  centsToMills,
  computeLineTotalCentsFromMills,
} from "@shared/utils/money";
import { PoLineType, PO_LINE_TYPES } from "@shared/schema/procurement.schema";
import { useLocation, useParams } from "wouter";
import { useProcurementSearch } from "@/hooks/use-procurement-navigation";
import { parseProcurementJourney, PO_EDITOR_QUERY_PARAM, procurementBackHref } from "@/lib/procurement-navigation";
import { useQuery, useQueries, useMutation } from "@tanstack/react-query";

import { Card, CardContent } from "@/components/ui/card";
import {
  Table,
  TableHeader,
  TableBody,
  TableHead,
  TableRow,
  TableCell,
} from "@/components/ui/table";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import { Textarea } from "@/components/ui/textarea";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Command,
  CommandInput,
  CommandList,
  CommandGroup,
  CommandItem,
  CommandEmpty,
} from "@/components/ui/command";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { useToast } from "@/hooks/use-toast";
import {
  ChevronDown,
  ChevronsUpDown,
  Check,
  Trash2,
  Plus,
  ShoppingCart,
  AlertCircle,
  SlidersHorizontal,
} from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  PoLinePricingEditor,
  createEmptyPoLinePricingDraft,
  createVendorCatalogPricingDraft,
  evaluatePoLinePricingDraft,
  formatVendorCatalogQuote,
  isVendorCatalogQuoteReusable,
  vendorCatalogQuoteStatus,
  type PoLinePricingEditorDraft,
} from "@/features/po-edit/PoLinePricingEditor";
import {
  PoLineQuoteMetadataEditor,
  evaluatePoLineQuoteMetadataDraft,
  type PoLineQuoteMetadataDraft,
} from "@/features/po-edit/PoLineQuoteMetadataEditor";
import {
  canUseFullPurchaseOrderEditor,
  isImmutableRecommendationPurchaseOrder,
} from "@/features/po-edit/purchase-order-editability";
import {
  APP_SCROLL_CONTAINER_SELECTOR,
  shouldChainQuoteWheelToPage,
} from "@/features/po-edit/po-quote-scroll";

// ─── Types ─────────────────────────────────────────────────────────────────

type Vendor = {
  id: number;
  name: string;
  code: string;
  country?: string | null;
  defaultIncoterms?: string | null;
  paymentTermsDays?: number | null;
  paymentTermsType?: string | null;
  leadTimeDays?: number | null;
};

type ProductVariantLite = {
  id: number;
  productId: number;
  sku: string | null;
  name: string | null;
};

type ProductLite = {
  id: number;
  name: string;
  sku?: string | null;
  variants?: ProductVariantLite[];
};

type PricingSource = "legacy" | "manual" | "vendor_catalog" | "recommendation";

type LineDraft = RetainedCharges & {
  // Stable database identity for a line loaded from an existing draft.
  // New client-only lines remain null until the draft update returns their ids.
  serverLineId: number | null;
  // Client-local id for React keys and request-time parent-line resolution.
  clientId: string;
  // Line taxonomy (migration 0563). One of PO_LINE_TYPES. Default: "product".
  lineType: PoLineType;
  // Required for non-product lines; optional for product lines.
  description: string;
  // clientId of another line in this draft that this line "belongs to".
  // Only valid on discount/rebate lines. null means "applies to all product
  // lines" (no specific parent_line_id stored on the server).
  parentClientId: string | null;
  productVariantId: number | null;
  expectedReceiveVariantId: number | null;
  expectedReceiveUnitsPerVariant: number | null;
  productId: number | null;
  productName: string;
  sku: string | null;
  vendorSku?: string | null;
  notes?: string | null;
  orderQty: number;
  // The vendor quote in the form in which it was issued. Product quantity,
  // normalized per-piece cost, and exact product total are all derived from
  // this draft. Non-product lines intentionally leave it null and retain
  // their existing signed-money behavior.
  pricingDraft: PoLinePricingEditorDraft | null;
  // Existing legacy_unknown lines expose a convenience pricing draft without
  // changing their persisted provenance on an unrelated save. This flips to
  // true only for stored explicit pricing or after the operator edits/confirms
  // the quote.
  hasExplicitPricing: boolean;
  preserveLegacyPricing: boolean;
  pricingSource: PricingSource | null;
  quoteReference: string | null;
  quotedAt: string | null;
  quoteValidUntil: string | null;
  // Per-unit cost in mills (1/10000 of a dollar). Computed-derived for
  // product lines (from totalProductCostCents / qty). Still source of
  // truth for non-product lines (fee, discount, etc.).
  // Signed: discount/rebate/adjustment lines may carry a negative value.
  unitCostMills: number;
  // Totals-based cost (Spec F Phase 1). Source of truth for product lines.
  // 0 or undefined for non-product lines.
  totalProductCostCents?: number;
  packagingCostCents?: number;
  packagingError?: string;
  vendorProductId?: number | null;
  catalogWrite?: {
    mode: "upsert";
    setPreferred?: boolean;
  };
};

// Spec A follow-up: vendor-scoped catalog-search response.
type CatalogSearchResponse = {
  inCatalog: Array<{
    vendorProductId: number;
    productId: number;
    productVariantId: number | null;
    receiveUnitsPerVariant: number | null;
    sku: string | null;
    productName: string;
    variantName: string | null;
    vendorSku: string | null;
    vendorProductName: string | null;
    unitCostCents: number;
    unitCostMills: number;
    pricingBasis?: string | null;
    purchaseUom?: string | null;
    piecesPerPurchaseUom?: number | null;
    quotedUnitCostMills?: number | null;
    quoteReference?: string | null;
    quotedAt?: string | null;
    quoteValidUntil?: string | null;
    packSize: number | null;
    moq: number | null;
    leadTimeDays: number | null;
    isPreferred: boolean;
  }>;
  outOfCatalog: Array<{
    productId: number;
    productVariantId: number | null;
    sku: string | null;
    productName: string;
    variantName: string | null;
  }>;
};

type PreloadResponse = {
  vendor: Vendor | null;
  lines: Array<{
    productId: number;
    productVariantId: number | null;
    expectedReceiveVariantId: number | null;
    expectedReceiveUnitsPerVariant: number;
    productName: string;
    sku: string | null;
    variantDescription: string | null;
    uomLabel: string | null;
    suggestedQty: number;
    unitCostCents: number;
    unitCostMills?: number;
    pricingBasis?: string | null;
    purchaseUom?: string | null;
    piecesPerPurchaseUom?: number | null;
    quotedUnitCostMills?: number | null;
    quoteReference?: string | null;
    quotedAt?: string | null;
    quoteValidUntil?: string | null;
    catalogSource: string;
    // Optional for compatibility with older preload responses. A catalog
    // quote is trusted as vendor_catalog provenance only when its row id is
    // present; otherwise the original quote basis is still shown as manual.
    vendorProductId?: number | null;
  }>;
  sourcePo: { poNumber: string; note: string } | null;
};

type ProcurementSettings = {
  requireApproval: boolean;
  autoSendOnApprove: boolean;
  requireAcknowledgeBeforeReceive: boolean;
  hideIncotermsDomestic: boolean;
  enableShipmentTracking: boolean;
  autoPutawayLocation: boolean;
  autoCloseOnReconcile: boolean;
  oneClickReceiveStart: boolean;
  useNewPoEditor: boolean;
};

// ─── Helpers ───────────────────────────────────────────────────────────────

// (Legacy cents parse helpers removed; per-unit cost now uses the mills
// helpers imported from @shared/utils/money. Line totals are still
// displayed in cents via formatCents below.)

// Uncontrolled-ish quantity input. Same pattern as UnitCostInput below —
// keeps the raw typing buffer so backspace/delete don't bounce the caret and
// empty intermediate states ("") don't get coerced to 0 mid-type.
function QuantityInput({
  qty,
  onChangeQty,
  ariaLabel,
  className,
}: {
  qty: number;
  onChangeQty: (q: number) => void;
  ariaLabel: string;
  className?: string;
}) {
  const [buffer, setBuffer] = useState<string>(() => (qty > 0 ? String(qty) : ""));
  const [focused, setFocused] = useState(false);

  useEffect(() => {
    if (!focused) {
      setBuffer(qty > 0 ? String(qty) : "");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [qty, focused]);

  return (
    <Input
      type="text"
      inputMode="numeric"
      value={buffer}
      className={className}
      onFocus={() => setFocused(true)}
      onChange={(e) => {
        const raw = e.target.value;
        // Allow empty or digits only — no decimals, no negatives.
        if (raw === "" || /^\d+$/.test(raw)) {
          setBuffer(raw);
        }
      }}
      onBlur={() => {
        setFocused(false);
        const n = parseInt(buffer || "0", 10);
        const next = Number.isFinite(n) && n > 0 ? n : 0;
        setBuffer(next > 0 ? String(next) : "");
        if (next !== qty) onChangeQty(next);
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          (e.target as HTMLInputElement).blur();
        }
      }}
      aria-label={ariaLabel}
    />
  );
}

// Uncontrolled-ish unit cost input (mills — 4-decimal precision).
//
// Problem this solves: if we render a normalized value on every keystroke,
// the input string gets rewritten mid-edit and the caret jumps. We keep the
// raw typing buffer locally and only coerce to integer mills on blur. The
// parent stays the source of truth for the mills value; when it changes
// (from preload, paste, etc.) and we're not focused, we re-sync the buffer.
//
// Typing rules:
//   * Accepts digits, a single dot, and up to 4 fractional digits.
//   * Rejects a 5th decimal at the keystroke level so the user always sees
//     exactly what will be stored (no silent rounding on blur).
//   * Empty / lone dot is allowed mid-edit — coerced to 0 on blur.
function UnitCostInput({
  mills,
  onChangeMills,
  ariaLabel,
  allowNegative = false,
}: {
  mills: number;
  onChangeMills: (mills: number) => void;
  ariaLabel: string;
  // Discount / rebate / adjustment lines may carry negative cost. The default
  // is false so the existing product-line behavior is unchanged (Rule #3 main
  // money path is non-negative). When true the buffer accepts a leading
  // minus and the parsed result preserves the sign.
  allowNegative?: boolean;
}) {
  const [buffer, setBuffer] = useState<string>(() =>
    signedMillsToDollarString(mills),
  );
  const [focused, setFocused] = useState(false);

  // When the parent's value changes from outside (preload, programmatic edit)
  // and we're not currently focused, pull the new value into the buffer.
  useEffect(() => {
    if (!focused) {
      setBuffer(signedMillsToDollarString(mills));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mills, focused]);

  // Typing-time regex: optional minus only when allowNegative; otherwise
  // unchanged from the original strict-non-negative behavior.
  const inputRegex = allowNegative
    ? /^-?\d*\.?\d{0,4}$/
    : /^\d*\.?\d{0,4}$/;

  return (
    <Input
      inputMode="decimal"
      value={buffer}
      onFocus={() => setFocused(true)}
      onChange={(e) => {
        const raw = e.target.value;
        // digits + optional single dot + up to 4 fractional digits, with an
        // optional leading minus when allowNegative=true. Intermediate
        // states ("", ".", "5.", "-", "-.", "-5", "-5.1234") all match.
        if (raw === "" || inputRegex.test(raw)) {
          setBuffer(raw);
        }
      }}
      onBlur={() => {
        setFocused(false);
        let nextMills = mills;
        try {
          nextMills = signedDollarsToMills(buffer);
          if (!allowNegative && nextMills < 0) {
            nextMills = 0; // safety net; should not happen given regex.
          }
        } catch {
          // Unparseable — revert to last known good.
          nextMills = mills;
        }
        setBuffer(signedMillsToDollarString(nextMills));
        if (nextMills !== mills) onChangeMills(nextMills);
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          (e.target as HTMLInputElement).blur();
        }
      }}
      aria-label={ariaLabel}
    />
  );
}

function PackagingTotalInput({ cents, onChange, ariaLabel, error }: {
  cents: number;
  onChange: (patch: ReturnType<typeof packagingChange>) => void;
  ariaLabel: string;
  error?: string;
}) {
  // The text preserves partial keystrokes. Only validated integer cents
  // contribute to the purchase order and its per-piece preview.
  const [input, setInput] = useState<string | null>(null);
  return (
    <Input
      inputMode="decimal"
      placeholder="0.00"
      className="h-9 w-full pl-5 pr-2 text-right tabular-nums"
      value={input ?? (cents > 0 ? exactMoneyAsInput(cents, 2) : "")}
      onChange={event => {
        const next = event.target.value;
        setInput(next);
        onChange(packagingChange(next));
      }}
      onBlur={() => { if (!error) setInput(null); }}
      onKeyDown={event => { if (event.key === "Enter") event.currentTarget.blur(); }}
      aria-label={ariaLabel}
      aria-invalid={Boolean(error)}
    />
  );
}

function formatCents(cents: number | null | undefined): string {
  return formatWorkspaceMoney(cents ?? null, "USD");
}

// ─── Signed money helpers ──────────────────────────────────────────────────
// Discount / rebate / adjustment lines carry negative unitCostMills. The
// shared money helpers reject negatives (they were designed for per-unit
// cost which is always >= 0). These wrappers handle the sign and delegate
// to the authoritative shared helpers for the magnitude.

function signedMillsToDollarString(mills: number): string {
  if (mills < 0) return `-${millsToDollarString(-mills)}`;
  return millsToDollarString(mills);
}

function signedDollarsToMills(input: string): number {
  const raw = String(input).trim();
  if (!raw || raw === "-" || raw === "." || raw === "-.") return 0;
  if (raw.startsWith("-")) {
    return -(dollarsToMills(raw.slice(1)));
  }
  return dollarsToMills(raw);
}

function signedMillsToCents(mills: number): number {
  if (mills < 0) return -(millsToCents(-mills));
  return millsToCents(mills);
}


const signedFormatCents = formatCents;

function newClientId(): string {
  return `ln-${Math.random().toString(36).slice(2, 10)}`;
}

function centsToExactDollarString(cents: number): string {
  return exactMoneyAsInput(cents, 2);
}

function optionalPositiveIntegerString(value: unknown): string {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? String(parsed) : "";
}

function optionalNonnegativeMillsString(value: unknown): string {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0
    ? millsToDollarString(parsed)
    : "";
}

function optionalNonnegativeCentsString(value: unknown): string {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0
    ? centsToExactDollarString(parsed)
    : "";
}

function pricingDraftFromStoredLine(
  line: any,
  orderQty: number,
  storedProductCents: number,
): PoLinePricingEditorDraft {
  switch (line?.pricingBasis) {
    case "per_piece":
      return createEmptyPoLinePricingDraft({
        basis: "per_piece",
        quantityPieces: optionalPositiveIntegerString(orderQty),
        unitPriceDollars: optionalNonnegativeMillsString(line.quotedUnitCostMills),
      });
    case "per_purchase_uom":
      return createEmptyPoLinePricingDraft({
        basis: "per_purchase_uom",
        purchaseUom: typeof line.purchaseUom === "string" ? line.purchaseUom : "",
        uomQuantity: optionalPositiveIntegerString(line.purchaseUomQuantity),
        piecesPerUom: optionalPositiveIntegerString(line.piecesPerPurchaseUom),
        pricePerUomDollars: optionalNonnegativeMillsString(line.quotedUnitCostMills),
      });
    case "extended_total":
      return createEmptyPoLinePricingDraft({
        basis: "extended_total",
        quantityPieces: optionalPositiveIntegerString(orderQty),
        quotedTotalDollars: optionalNonnegativeCentsString(line.quotedTotalCents),
      });
    default:
      // A rounded convenience rate can lose cents on a large order.
      // Show the recorded amount without asserting how it was quoted.
      return createEmptyPoLinePricingDraft({
        basis: "extended_total",
        quantityPieces: optionalPositiveIntegerString(orderQty),
        quotedTotalDollars: optionalNonnegativeCentsString(storedProductCents),
      });
  }
}

function pricingSourceFromStoredLine(value: unknown): PricingSource {
  return value === "manual" ||
    value === "vendor_catalog" ||
    value === "recommendation" ||
    value === "legacy"
    ? value
    : "legacy";
}

function pricingSourceLabel(source: PricingSource | null): string {
  if (source === "vendor_catalog") return "Vendor catalog";
  if (source === "recommendation") return "Purchasing recommendation";
  if (source === "legacy") return "Legacy line";
  return "Manual vendor quote";
}

const VENDOR_QUOTE_VIEWPORT_MARGIN_PX = 16;

function handleVendorQuoteWheel(event: WheelEvent<HTMLDivElement>): void {
  if (event.defaultPrevented || event.ctrlKey) return;

  const pageScrollContainer = document.querySelector<HTMLElement>(
    APP_SCROLL_CONTAINER_SELECTOR,
  );
  if (!pageScrollContainer) return;

  if (
    !shouldChainQuoteWheelToPage(
      event.currentTarget,
      pageScrollContainer,
      event.deltaY,
    )
  ) {
    return;
  }

  event.preventDefault();
  pageScrollContainer.scrollTop += event.deltaY;
}

export function isExplicitVendorQuoteBasis(value: unknown): boolean {
  return value === "per_piece" ||
    value === "per_purchase_uom" ||
    value === "extended_total";
}

export function quoteMetadataOnlyLinePatch(
  line: { hasExplicitPricing: boolean },
  metadata: Pick<LineDraft, "quoteReference" | "quotedAt" | "quoteValidUntil">,
): Partial<LineDraft> {
  return {
    ...metadata,
    // Changing quote metadata on explicit pricing is an operator edit, but it
    // must never turn inferred legacy economics into an explicit quote.
    ...(line.hasExplicitPricing ? { pricingSource: "manual" as const } : {}),
  };
}

export function poLineQuoteMetadataDraft(
  line: Pick<LineDraft, "quoteReference" | "quotedAt" | "quoteValidUntil">,
): PoLineQuoteMetadataDraft {
  return {
    quoteReference: line.quoteReference ?? "",
    quotedAt: line.quotedAt ? String(line.quotedAt).slice(0, 10) : "",
    quoteValidUntil: line.quoteValidUntil
      ? String(line.quoteValidUntil).slice(0, 10)
      : "",
  };
}

export function poLineQuoteMetadataError(
  line: Pick<LineDraft, "quoteReference" | "quotedAt" | "quoteValidUntil">,
): string | null {
  return evaluatePoLineQuoteMetadataDraft(poLineQuoteMetadataDraft(line)).error;
}

export function quoteMetadataEditorLinePatch(
  line: Pick<
    LineDraft,
    "hasExplicitPricing" | "quoteReference" | "quotedAt" | "quoteValidUntil"
  >,
  next: PoLineQuoteMetadataDraft,
): Partial<LineDraft> {
  const current = poLineQuoteMetadataDraft(line);
  return quoteMetadataOnlyLinePatch(line, {
    quoteReference: next.quoteReference !== current.quoteReference
      ? next.quoteReference || null
      : line.quoteReference,
    // Preserve an untouched timestamp exactly; date inputs intentionally carry
    // only a calendar date and must not truncate provenance on another edit.
    quotedAt: next.quotedAt !== current.quotedAt
      ? (next.quotedAt ? `${next.quotedAt}T00:00:00.000Z` : null)
      : line.quotedAt,
    quoteValidUntil: next.quoteValidUntil !== current.quoteValidUntil
      ? next.quoteValidUntil || null
      : line.quoteValidUntil,
  });
}

export function catalogReceiveConfiguration(row: {
  productVariantId?: number | null;
  receiveUnitsPerVariant?: number | null;
}): Pick<
  LineDraft,
  "productVariantId" | "expectedReceiveVariantId" | "expectedReceiveUnitsPerVariant"
> {
  const variantId = Number(row.productVariantId);
  const validVariantId = Number.isSafeInteger(variantId) && variantId > 0
    ? variantId
    : null;
  const units = Number(row.receiveUnitsPerVariant);
  const validUnits = Number.isSafeInteger(units) && units > 0 ? units : null;
  return {
    productVariantId: validVariantId,
    expectedReceiveVariantId: validVariantId,
    expectedReceiveUnitsPerVariant: validVariantId === null ? null : validUnits,
  };
}

// ── Receive As ────────────────────────────────────────────────────────────
//
// Which package a line's goods arrive in (expected_receive_variant_id) decides
// whether receiving books whole packs or loose pieces, and the server refuses a
// product line without an explicit, active choice
// (server/modules/procurement/receive-configuration-policy.ts). The editor
// therefore offers every line its product's active variants in a dropdown and
// blocks Save until one is chosen. Nothing is pre-selected for the operator,
// not even a lone variant: the policy forbids inferring the answer.

export type ReceiveConfigurationOption = {
  variantId: number;
  sku: string | null;
  name: string | null;
  unitsPerVariant: number;
};

export type ReceiveConfigurationOptionsState =
  | { status: "loading" }
  | { status: "error" }
  | { status: "ready"; options: readonly ReceiveConfigurationOption[] };

export const RECEIVE_AS_REQUIRED_ERROR =
  "Choose how this line is received (Receive As)";
export const RECEIVE_AS_INACTIVE_ERROR =
  "The chosen Receive As variant is no longer active; choose again";

function positiveSafeIntegerOrNull(value: unknown): number | null {
  if (typeof value !== "number" && typeof value !== "string") return null;
  if (typeof value === "string" && value.trim() === "") return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function trimmedTextOrNull(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  return text === "" ? null : text;
}

/**
 * A product's active variants as Receive As options, smallest package first.
 * Archived variants are never offered: on create the server quietly drops an
 * archived choice, so the line would save with the question still open.
 */
export function receiveConfigurationOptions(
  variants: unknown,
): ReceiveConfigurationOption[] {
  if (!Array.isArray(variants)) return [];
  const options: ReceiveConfigurationOption[] = [];
  for (const variant of variants) {
    if (!variant || typeof variant !== "object") continue;
    const row = variant as Record<string, unknown>;
    if (row.isActive !== true) continue;
    const variantId = positiveSafeIntegerOrNull(row.id);
    const unitsPerVariant = positiveSafeIntegerOrNull(row.unitsPerVariant);
    if (variantId === null || unitsPerVariant === null) continue;
    options.push({
      variantId,
      sku: trimmedTextOrNull(row.sku),
      name: trimmedTextOrNull(row.name),
      unitsPerVariant,
    });
  }
  return options.sort(
    (a, b) => a.unitsPerVariant - b.unitsPerVariant || a.variantId - b.variantId,
  );
}

export function receiveConfigurationOptionsState(query: {
  isError: boolean;
  data?: { variants?: unknown };
}): ReceiveConfigurationOptionsState {
  // Last good data wins over a failed background refetch.
  if (query.data) {
    return { status: "ready", options: receiveConfigurationOptions(query.data.variants) };
  }
  return query.isError ? { status: "error" } : { status: "loading" };
}

export function receiveConfigurationOptionName(
  option: ReceiveConfigurationOption,
): string {
  return option.name ?? option.sku ?? `Variant ${option.variantId}`;
}

// Keep the full catalog description in the menu. The receiving breakdown
// below the closed field already states the number of pieces in each unit.
function receiveTriggerLabel(option: ReceiveConfigurationOption): string {
  const name = receiveConfigurationOptionName(option);
  const suffix = /\s+\(([\d,]+)\s+[^()]+\)$/.exec(name);
  return suffix && suffix[1].replaceAll(",", "") === String(option.unitsPerVariant)
    ? name.slice(0, suffix.index)
    : name;
}

export function receiveConfigurationOptionLabel(
  option: ReceiveConfigurationOption,
): string {
  const units = option.unitsPerVariant.toLocaleString("en-US");
  const name = receiveConfigurationOptionName(option);
  const sku = option.sku && option.sku !== name ? ` (${option.sku})` : "";
  return `${name}${sku} · ${units} ${option.unitsPerVariant === 1 ? "pc" : "pcs"}`;
}

export function receiveConfigurationLinePatch(
  option: ReceiveConfigurationOption,
): Pick<LineDraft, "expectedReceiveVariantId" | "expectedReceiveUnitsPerVariant"> {
  // The units must equal the variant's live units_per_variant: the server
  // re-reads the variant under lock and refuses a mismatch
  // (PO_LINE_RECEIVE_UNITS_MISMATCH) rather than trusting this value.
  return {
    expectedReceiveVariantId: option.variantId,
    expectedReceiveUnitsPerVariant: option.unitsPerVariant,
  };
}

export function defaultReceiveConfigurationOption(
  options: readonly ReceiveConfigurationOption[],
  pricingDraft: PoLinePricingEditorDraft | null | undefined,
): ReceiveConfigurationOption | null {
  if (options.length === 0) return null;
  if (options.length === 1) return options[0];
  if (pricingDraft?.basis === "per_purchase_uom") {
    const piecesPerUom = Number(pricingDraft.piecesPerUom);
    if (Number.isSafeInteger(piecesPerUom) && piecesPerUom > 0) {
      const exactMatch = options.find((opt) => opt.unitsPerVariant === piecesPerUom);
      if (exactMatch) return exactMatch;
    }
    return options[options.length - 1];
  }
  return options[0];
}

/**
 * The Receive As problem on a product line, or null when it may be saved.
 * Until the product's variants have loaded only the unanswered case can be
 * judged; the server re-validates a submitted choice either way.
 */
export function productLineReceiveConfigurationError(
  line: Pick<LineDraft, "expectedReceiveVariantId" | "sku" | "productName">,
  optionsState: ReceiveConfigurationOptionsState | undefined,
): string | null {
  const chosenVariantId = positiveSafeIntegerOrNull(line.expectedReceiveVariantId);
  if (optionsState?.status === "ready") {
    if (optionsState.options.length === 0) {
      const product = line.sku || line.productName || "This product";
      return `${product} has no active variant to receive into; add or reactivate one on the product`;
    }
    if (
      chosenVariantId !== null &&
      !optionsState.options.some((option) => option.variantId === chosenVariantId)
    ) {
      return RECEIVE_AS_INACTIVE_ERROR;
    }
  }
  return chosenVariantId === null ? RECEIVE_AS_REQUIRED_ERROR : null;
}

/** "525 x 1,000 pcs", "1 x 1,000 pcs + 50 loose", or null for single pieces. */
export function receiveAsBreakdown(
  quantityPieces: number,
  unitsPerVariant: number,
): string | null {
  const pieces = Math.max(0, Math.floor(Number(quantityPieces) || 0));
  const units = Math.max(1, Math.floor(Number(unitsPerVariant) || 1));
  if (units === 1 || pieces === 0) return null;
  const fullPackages = Math.floor(pieces / units);
  const loosePieces = pieces % units;
  const parts: string[] = [];
  if (fullPackages > 0) {
    parts.push(`${fullPackages.toLocaleString("en-US")} x ${units.toLocaleString("en-US")} pcs`);
  }
  if (loosePieces > 0) parts.push(`${loosePieces.toLocaleString("en-US")} loose`);
  return parts.join(" + ");
}

export function resolvePreloadCatalogPricingIdentity(line: {
  catalogSource?: string | null;
  pricingBasis?: string | null;
  vendorProductId?: number | null;
  quotedAt?: string | Date | null;
  quoteValidUntil?: string | null;
}): {
  hasReusableCatalogPricing: boolean;
  vendorProductId: number | null;
  pricingSource: "manual" | "vendor_catalog";
} {
  const hasReusableCatalogPricing =
    line.catalogSource === "vendor_catalog" &&
    isVendorCatalogQuoteReusable(line);
  const vendorProductId = Number(line.vendorProductId);
  const trustedVendorProductId =
    Number.isSafeInteger(vendorProductId) && vendorProductId > 0
      ? vendorProductId
      : null;
  return {
    hasReusableCatalogPricing,
    vendorProductId: trustedVendorProductId,
    pricingSource:
      hasReusableCatalogPricing && trustedVendorProductId !== null
        ? "vendor_catalog"
        : "manual",
  };
}

function normalizedPricingPatch(
  pricingDraft: PoLinePricingEditorDraft,
  pricingSource?: PricingSource,
): Partial<LineDraft> {
  return {
    ...quoteAmounts(pricingDraft),
    hasExplicitPricing: true,
    preserveLegacyPricing: false,
    ...(pricingSource ? { pricingSource } : {}),
  };
}

function emptyLine(lineType: PoLineType = "product"): LineDraft {
  const isProduct = lineType === "product";
  return {
    serverLineId: null,
    clientId: newClientId(),
    lineType,
    description: "",
    parentClientId: null,
    productVariantId: null,
    expectedReceiveVariantId: null,
    expectedReceiveUnitsPerVariant: 1,
    productId: null,
    productName: "",
    sku: null,
    orderQty: 1,
    pricingDraft: isProduct ? createEmptyPoLinePricingDraft() : null,
    hasExplicitPricing: false,
    preserveLegacyPricing: false,
    pricingSource: isProduct ? "manual" : null,
    quoteReference: null,
    quotedAt: null,
    quoteValidUntil: null,
    unitCostMills: 0,
    totalProductCostCents: 0,
    packagingCostCents: 0,
  };
}

type EditorSnapshotInput = {
  options: DraftOptions;
  vendorId: number | null;
  lines: LineDraft[];
  poType: string;
  priority: string;
  expectedDeliveryDate: string;
  incoterms: string;
  vendorNotes: string;
  internalNotes: string;
};

function buildEditorSnapshot(input: EditorSnapshotInput): string {
  return JSON.stringify(input);
}

export default function PurchaseOrderEdit() {
  const { user } = useAuth();
  const { id } = useParams<{ id?: string }>();
  // Navigation must not put another operator's in-memory draft into a new order.
  return <PurchaseOrderEditor key={JSON.stringify([user?.id, id])} />;
}

function PurchaseOrderEditor() {
  const [draftStale, setDraftStale] = useState(false);
  const [reloadingDraft, setReloadingDraft] = useState(false);
  const [reloadCount, setReloadCount] = useState(0);
  const { toast } = useToast();
  const purchaseEntry = usePurchaseOrderEntry();
  const [readbackRequired, setReadbackRequired] = useState(false);
  const [, navigate] = useLocation();
  const params = useParams<{ id?: string }>();
  const isEditMode = Boolean(params?.id);
  const requestedId = poAmendmentIdSchema.safeParse(Number(params?.id));
  const editId = requestedId.success && String(requestedId.data) === params?.id ? requestedId.data : null;
  const revision = usePoRevision(editId);
  const editorSearch = useProcurementSearch();
  const editorJourney = parseProcurementJourney(editorSearch);
  const origin = editorJourney.trail.at(-1) ?? editorJourney.purchase;
  const fromOrder = (origin?.kind === "order" || origin?.kind === "purchase") && origin.id === editId;
  const orderDetailHref = (id: number) => fromOrder && id === editId
    ? procurementBackHref(editorSearch, `/purchase-orders/${id}`)
    : `/purchase-orders/${id}`;
  // A bare, direct draft URL intentionally redirects back to this editor.
  // Use an explicit document tab when invoking a separate header action.
  const draftActionHref = (id: number) => fromOrder ? orderDetailHref(id) : `/purchase-orders/${id}?tab=lines`;

  // ── Query params (preload) ────────────────────────────────────────────
  const queryString = typeof window !== "undefined" ? window.location.search : "";
  const urlParams = useMemo(() => new URLSearchParams(queryString), [queryString]);
  const preloadVendorId = urlParams.get("vendor_id")
    ? Number(urlParams.get("vendor_id"))
    : undefined;
  const preloadVariantIdsCsv = urlParams.get("variant_ids") || "";
  const preloadDuplicateFrom = urlParams.get("duplicate_from")
    ? Number(urlParams.get("duplicate_from"))
    : undefined;

  const hasPreloadParams =
    Boolean(preloadVendorId) ||
    Boolean(preloadVariantIdsCsv) ||
    Boolean(preloadDuplicateFrom);

  // ── State ─────────────────────────────────────────────────────────────
  const [selectedVendor, setSelectedVendor] = useState<Vendor | null>(null);
  const [vendorOpen, setVendorOpen] = useState(false);
  const [vendorSearch, setVendorSearch] = useState("");

  const [lines, setLines] = useState<LineDraft[]>([]);
  const [poType, setPoType] = useState("standard");
  const [priority, setPriority] = useState("normal");
  const [expectedDeliveryDate, setExpectedDeliveryDate] = useState<string>("");
  const [incoterms, setIncoterms] = useState("");
  const [vendorNotes, setVendorNotes] = useState("");
  const [internalNotes, setInternalNotes] = useState("");
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [editorSection, setEditorSection] = useState("items");
  const [options, setOptions] = useState(() => draftOptions());

  const [dirty, setDirty] = useState(false);
  const saving = purchaseEntry.pending;
  const entryBlocked = !purchaseEntry.ready || Boolean(purchaseEntry.error || purchaseEntry.recovery) || saving || readbackRequired
    || !purchaseEntry.allowed(isEditMode ? "save-draft" : "create");

  const previousOperator = useRef(purchaseEntry.operatorId);
  useEffect(() => {
    if (previousOperator.current === purchaseEntry.operatorId) return;
    previousOperator.current = purchaseEntry.operatorId;
    setSelectedVendor(null); setLines([]); setVendorOpen(false);
    setPoType("standard"); setPriority("normal"); setExpectedDeliveryDate("");
    setIncoterms(""); setVendorNotes(""); setInternalNotes("");
    setOptions(draftOptions()); setEditorSection("items");
    setReadbackRequired(false); loadedVersionRef.current = null;
    snapshotRef.current = "";
  }, [purchaseEntry.operatorId]);
  useEffect(() => { if (entryBlocked) setVendorOpen(false); }, [entryBlocked]);

  // Remember the initial snapshot so we only flip dirty on real changes.
  const snapshotRef = useRef<string>("");
  const loadedVersionRef = useRef<string | null>(null);

  useEffect(() => {
    // Capture baseline after the first render completes.
    snapshotRef.current = buildEditorSnapshot({
      options,
      vendorId: selectedVendor?.id ?? null,
      lines,
      poType,
      priority,
      expectedDeliveryDate,
      incoterms,
      vendorNotes,
      internalNotes,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const current = buildEditorSnapshot({
      options,
      vendorId: selectedVendor?.id ?? null,
      lines,
      poType,
      priority,
      expectedDeliveryDate,
      incoterms,
      vendorNotes,
      internalNotes,
    });
    setDirty(current !== snapshotRef.current);
  }, [
    options,
    selectedVendor,
    lines,
    poType,
    priority,
    expectedDeliveryDate,
    incoterms,
    vendorNotes,
    internalNotes,
  ]);

  // ── Settings (for incoterms display rule) ─────────────────────────────
  const { data: settings } = useQuery<ProcurementSettings>({
    queryKey: ["/api/settings/procurement"],
    queryFn: async () => {
      const res = await fetch("/api/settings/procurement");
      if (!res.ok) throw new Error("Failed to load settings");
      return res.json();
    },
  });

  const showIncotermsField = useMemo(() => {
    // Per spec §6.4: only show for non-US vendors, AND only when
    // hide_incoterms_domestic is false. If vendor unknown, show by default.
    if (!settings) return false;
    const hideDomestic = settings.hideIncotermsDomestic;
    const country = selectedVendor?.country;
    if (!country) return !hideDomestic; // no vendor/country: respect setting
    if (country.toUpperCase() === "US") return false;
    return true;
  }, [settings, selectedVendor]);

  // ── Vendors typeahead ─────────────────────────────────────────────────
  const { data: allVendors = [] } = useQuery<Vendor[]>({
    queryKey: ["/api/vendors"],
    queryFn: async () => {
      const res = await fetch("/api/vendors");
      if (!res.ok) throw new Error("Failed to load vendors");
      return res.json();
    },
  });

  const filteredVendors = useMemo(() => {
    const q = vendorSearch.trim().toLowerCase();
    if (!q) return allVendors.slice(0, 30);
    return allVendors
      .filter(
        (v) =>
          v.name?.toLowerCase().includes(q) || v.code?.toLowerCase().includes(q),
      )
      .slice(0, 30);
  }, [allVendors, vendorSearch]);

  // ── Products typeahead (per-row) ──────────────────────
  const [productSearch, setProductSearch] = useState<Record<string, string>>({});
  const [productPopoverOpen, setProductPopoverOpen] = useState<Record<string, boolean>>({});

  // Spec A follow-up: vendor-scoped typeahead. When a vendor is selected we
  // hit /api/vendors/:id/catalog-search to get a two-bucket response. When
  // no vendor is selected yet (rare, Add-line is disabled) we fall back to
  // /api/products?q= so the user can still search the global catalog.
  function useVendorCatalogSearch(vendorId: number | null, q: string) {
    return useQuery<CatalogSearchResponse>({
      queryKey: ["/api/vendors/catalog-search", { vendorId, q }],
      queryFn: async () => {
        if (vendorId) {
          const url = `/api/vendors/${vendorId}/catalog-search${
            q ? `?q=${encodeURIComponent(q)}` : ""
          }`;
          const res = await fetch(url);
          if (!res.ok) throw new Error("Failed to load vendor catalog");
          return res.json();
        }
        // Fallback: global product search, coerced into the two-bucket shape
        // with an empty inCatalog section. Lets the user start typing before
        // a vendor is picked.
        const url = q ? `/api/products?q=${encodeURIComponent(q)}` : "/api/products?limit=50";
        const res = await fetch(url);
        if (!res.ok) throw new Error("Failed to load products");
        const data = (await res.json()) as ProductLite[];
        const products: ProductLite[] = Array.isArray(data) ? data : (data as any).products ?? [];
        const outOfCatalog: CatalogSearchResponse["outOfCatalog"] = [];
        for (const p of products) {
          outOfCatalog.push({
            productId: p.id,
            productVariantId: null,
            sku: p.sku ?? null,
            productName: p.name,
            variantName: null,
          });
        }
        return { inCatalog: [], outOfCatalog };
      },
      staleTime: 30_000,
    });
  }

  // ── Preload (vendor + lines) ──────────────────────────────────────────
  const { data: preload } = useQuery<PreloadResponse>({
    queryKey: [
      "/api/purchase-orders/new-preload",
      { preloadVendorId, preloadVariantIdsCsv, preloadDuplicateFrom },
    ],
    queryFn: async () => {
      const qs = new URLSearchParams();
      if (preloadVendorId) qs.set("vendor_id", String(preloadVendorId));
      if (preloadVariantIdsCsv) qs.set("variant_ids", preloadVariantIdsCsv);
      if (preloadDuplicateFrom) qs.set("duplicate_from", String(preloadDuplicateFrom));
      const res = await fetch(`/api/purchase-orders/new-preload?${qs.toString()}`);
      if (!res.ok) throw new Error("Failed to preload");
      return res.json();
    },
    enabled: !isEditMode && hasPreloadParams,
  });

  useEffect(() => {
    if (!preload) return;
    if (preload.vendor && !selectedVendor) {
      setSelectedVendor(preload.vendor);
      setOptions(draftOptions(preload.vendor ?? {}));
      if (preload.vendor.defaultIncoterms) setIncoterms(preload.vendor.defaultIncoterms);
    }
    if (preload.lines?.length > 0 && lines.length === 0) {
      setLines(
        preload.lines.map((l) => {
          const orderQty = l.suggestedQty > 0 ? l.suggestedQty : 1;
          // Prefer server-provided mills; fall back to cents × 100 for
          // legacy responses that don't yet include unit_cost_mills.
          const unitCostMills =
            typeof l.unitCostMills === "number"
              ? l.unitCostMills
              : centsToMills(Number(l.unitCostCents) || 0);
          const {
            vendorProductId,
            pricingSource,
          } = resolvePreloadCatalogPricingIdentity(l);
          const hasExplicitCatalogPricing = isExplicitVendorQuoteBasis(l.pricingBasis);
          // Preserve the vendor-facing basis even when an old/expired quote
          // is downgraded to manual review. Trust and representation are two
          // separate decisions.
          const pricingDraft = createVendorCatalogPricingDraft({ ...l, moq: orderQty });
          const normalized = evaluatePoLinePricingDraft(pricingDraft).normalized;
          return {
            serverLineId: null,
            clientId: newClientId(),
            // Preloaded lines are always product lines (the preload endpoint
            // returns catalog suggestions, not typed non-product lines).
            lineType: "product" as PoLineType,
            description: "",
            parentClientId: null,
            productVariantId: l.productVariantId,
            expectedReceiveVariantId: l.expectedReceiveVariantId ?? null,
            expectedReceiveUnitsPerVariant: l.expectedReceiveUnitsPerVariant ?? 1,
            productId: l.productId,
            productName: l.productName,
            sku: l.sku,
            orderQty: normalized?.orderQty ?? orderQty,
            pricingDraft,
            hasExplicitPricing: hasExplicitCatalogPricing,
            preserveLegacyPricing: false,
            pricingSource,
            quoteReference: l.quoteReference ?? null,
            quotedAt: l.quotedAt ?? null,
            quoteValidUntil: l.quoteValidUntil ?? null,
            unitCostMills: normalized?.unitCostMills ?? unitCostMills,
            totalProductCostCents: normalized?.totalProductCostCents ?? 0,
            packagingCostCents: 0,
            vendorProductId,
          };
        }),
      );
    }
    if (preload.sourcePo) {
      toast({
        title: preload.sourcePo.note,
        description: "Line costs refreshed from current vendor catalog where available.",
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [preload]);

  // ── Load existing draft (edit mode) ───────────────────────────────────
  const { data: existingPo, error: existingPoError, refetch: refetchExistingPo } = useQuery<any>({
    queryKey: ["/api/purchase-orders", editId, "full", purchaseEntry.operatorId],
    queryFn: async () => {
      const res = await fetch(`/api/purchase-orders/${editId}`, { cache: "no-store" });
      if (!res.ok) throw new Error("Failed to load PO");
      return readPurchaseDraft(await res.json(), Number(editId));
    },
    // Preserve the original version and local entries until a deliberate readback.
    enabled: isEditMode && Boolean(editId) && !!purchaseEntry.operatorId && !dirty,
    retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false, gcTime: 0,
  });
  const editorBlocked = entryBlocked || draftStale || reloadingDraft || revision.pending || !!revision.error || !!revision.saved ||
    (isEditMode && (!existingPo || Boolean(existingPoError) || existingPo.id !== editId));
  const immutableExistingPo = isEditMode &&
    isImmutableRecommendationPurchaseOrder(existingPo);

  useEffect(() => {
    if (!existingPo) return;
    if (dirty && loadedVersionRef.current && !reloadingDraft && !readbackRequired) {
      if (loadedVersionRef.current !== existingPo.updatedAt) setDraftStale(true);
      return;
    }
    if (!canUseFullPurchaseOrderEditor(existingPo)) {
      // Non-drafts and recommendation-owned economic snapshots are managed
      // from detail, where lifecycle actions do not require a replacement PUT.
      const detail = orderDetailHref(existingPo.id);
      const amendment = !isImmutableRecommendationPurchaseOrder(existingPo)
        && ["approved", "placed", "sent", "acknowledged", "partially_received", "received", "closed"].includes(existingPo.status);
      navigate(amendment ? detail + (detail.includes("?") ? "&" : "?") + PO_EDITOR_QUERY_PARAM + "=1" : detail, { replace: true });
      return;
    }
    const nextVendor = existingPo.vendor ? {
      ...existingPo.vendor,
      // Negotiated order terms can differ from today's supplier defaults.
      paymentTermsDays: existingPo.paymentTermsDays ?? null,
      paymentTermsType: existingPo.paymentTermsType ?? null,
    } : null;
    const nextPoType = existingPo.poType ?? "standard";
    const nextPriority = existingPo.priority ?? "normal";
    const nextExpectedDeliveryDate = existingPo.expectedDeliveryDate
      ? String(existingPo.expectedDeliveryDate).slice(0, 10)
      : "";
    const nextIncoterms = existingPo.incoterms ?? "";
    const nextVendorNotes = existingPo.vendorNotes ?? "";
    const nextInternalNotes = existingPo.internalNotes ?? "";
    const activeServerLines = Array.isArray(existingPo.lines)
      ? existingPo.lines.filter((line: any) => line.status !== "cancelled")
      : [];
    const clientIdByServerLineId = new Map<number, string>();
    for (const line of activeServerLines) {
      const lineId = Number(line.id);
      if (Number.isSafeInteger(lineId) && lineId > 0) {
        clientIdByServerLineId.set(lineId, `existing-${lineId}`);
      }
    }
    const nextLines: LineDraft[] = activeServerLines.map((l: any) => {
      const lineType: PoLineType =
        typeof l.lineType === "string" && PO_LINE_TYPES.includes(l.lineType as PoLineType)
          ? (l.lineType as PoLineType)
          : "product";
      const serverMills =
        typeof l.unitCostMills === "number" ? l.unitCostMills : null;
      // For non-product lines (discount/rebate/adjustment), cost may be
      // negative. We preserve the sign from the server value.
      let unitCostMills: number;
      if (serverMills !== null) {
        unitCostMills = serverMills;
      } else {
        // Fall back to cents→mills. Non-negative only (legacy rows).
        unitCostMills = centsToMills(Number(l.unitCostCents) || 0);
      }
      // Only missing legacy totals use unit price as a fallback. Zero is a saved price.
      const qty = Number(l.orderQty) || 0;
      const serverTotalProduct = Number(l.totalProductCostCents) || 0;
      const serverPackaging = Number(l.packagingCostCents) || 0;
      const totalProductCostCents =
        l.totalProductCostCents != null
          ? serverTotalProduct
          : unitCostMills > 0 && qty > 0
            ? computeLineTotalCentsFromMills(unitCostMills, qty)
            : 0;
      const pricingDraft =
        lineType === "product" ? pricingDraftFromStoredLine(l, qty, totalProductCostCents) : null;
      const hasExplicitPricing =
        lineType === "product" && isExplicitVendorQuoteBasis(l.pricingBasis);
      const normalizedPricing = pricingDraft
        ? evaluatePoLinePricingDraft(pricingDraft).normalized
        : null;
      const serverLineId = Number(l.id);
      return {
        serverLineId:
          Number.isSafeInteger(serverLineId) && serverLineId > 0 ? serverLineId : null,
        clientId: clientIdByServerLineId.get(serverLineId) ?? newClientId(),
        lineType,
        description: typeof l.description === "string" ? l.description : "",
        parentClientId:
          l.parentLineId == null
            ? null
            : clientIdByServerLineId.get(Number(l.parentLineId)) ?? null,
        productVariantId: l.productVariantId ?? null,
        // Deliberately not falling back to productVariantId: a line saved
        // before the receive configuration was mandatory must be answered, not
        // back-filled from the legacy column.
        expectedReceiveVariantId: l.expectedReceiveVariantId ?? null,
        expectedReceiveUnitsPerVariant:
          l.expectedReceiveUnitsPerVariant ?? l.unitsPerUom ?? 1,
        productId: l.productId ?? null,
        productName: l.productName ?? "",
        sku: l.sku ?? null,
        vendorSku: l.vendorSku ?? null,
        notes: l.notes ?? null,
        orderQty: hasExplicitPricing ? (normalizedPricing?.orderQty ?? l.orderQty) : l.orderQty,
        pricingDraft: lineType === "product" ? pricingDraft : null,
        hasExplicitPricing,
        preserveLegacyPricing: lineType === "product" && !hasExplicitPricing,
        pricingSource:
          lineType === "product" ? pricingSourceFromStoredLine(l.pricingSource) : null,
        quoteReference:
          lineType === "product" && typeof l.quoteReference === "string"
            ? l.quoteReference
            : null,
        quotedAt:
          lineType === "product" && l.quotedAt != null ? String(l.quotedAt) : null,
        quoteValidUntil:
          lineType === "product" && l.quoteValidUntil != null
            ? String(l.quoteValidUntil).slice(0, 10)
            : null,
        unitCostMills: hasExplicitPricing
          ? (normalizedPricing?.unitCostMills ?? unitCostMills)
          : unitCostMills,
        totalProductCostCents: hasExplicitPricing
          ? (normalizedPricing?.totalProductCostCents ?? totalProductCostCents)
          : totalProductCostCents,
        packagingCostCents: serverPackaging,
        savedProductId: l.productId ?? null,
        discountCents: l.discountCents ?? 0,
        taxCents: l.taxCents ?? 0,
        vendorProductId: l.vendorProductId ?? null,
      };
    });

    const loadedVersion = existingPo.updatedAt ? String(existingPo.updatedAt) : null;
    loadedVersionRef.current = loadedVersion;
    snapshotRef.current = buildEditorSnapshot({
      options: draftOptions(existingPo),
      vendorId: nextVendor?.id ?? null,
      lines: nextLines,
      poType: nextPoType,
      priority: nextPriority,
      expectedDeliveryDate: nextExpectedDeliveryDate,
      incoterms: nextIncoterms,
      vendorNotes: nextVendorNotes,
      internalNotes: nextInternalNotes,
    });
    setSelectedVendor(nextVendor);
    setOptions(draftOptions(existingPo));
    setPoType(nextPoType);
    setPriority(nextPriority);
    setExpectedDeliveryDate(nextExpectedDeliveryDate);
    setIncoterms(nextIncoterms);
    setVendorNotes(nextVendorNotes);
    setInternalNotes(nextInternalNotes);
    setLines(nextLines);
    setDirty(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [existingPo, reloadCount]);

  // ── Totals ────────────────────────────────────────────────────────────
  const optionsReview = useMemo(() => {
    if (isEditMode && !canUseFullPurchaseOrderEditor(existingPo)) return { patch: {}, error: null };
    return evaluateDraftOptions(options, draftOptions(existingPo ?? selectedVendor ?? {}),
      showIncotermsField ? incoterms : existingPo?.incoterms ?? "");
  }, [options, existingPo, selectedVendor, showIncotermsField, incoterms, isEditMode]);
  const totals = useMemo(() => {
    const incomplete = lines.some(line => line.lineType === "product" && line.productId &&
      (line.packagingError || (!line.hasExplicitPricing && !line.preserveLegacyPricing) ||
        !line.pricingDraft || !evaluatePoLinePricingDraft(line.pricingDraft).normalized));
    return incomplete || optionsReview.error ? null : draftTotals(lines, { ...existingPo, ...optionsReview.patch });
  }, [lines, existingPo, optionsReview]);

  // ── Receive As options ───────────────────────────────────────
  //
  // One product fetch per distinct product on the order, shared by every line
  // of that product. The same endpoint backs the detail page's variant picker.
  const lineProductIds = useMemo(
    () =>
      Array.from(
        new Set(
          lines
            .filter((l) => l.lineType === "product" && l.productId)
            .map((l) => Number(l.productId)),
        ),
      ).sort((a, b) => a - b),
    [lines],
  );
  const lineProductQueries = useQueries({
    queries: lineProductIds.map((productId) => ({
      queryKey: ["/api/products", productId],
      queryFn: async (): Promise<{ variants?: unknown }> => {
        const res = await fetch(`/api/products/${productId}`);
        if (!res.ok) throw new Error(`Failed to load product ${productId}`);
        return res.json();
      },
      staleTime: 60_000,
    })),
  });
  const receiveOptionsByProductId = useMemo(() => {
    const byProductId = new Map<number, ReceiveConfigurationOptionsState>();
    lineProductIds.forEach((productId, index) => {
      const query = lineProductQueries[index];
      byProductId.set(
        productId,
        query ? receiveConfigurationOptionsState(query) : { status: "loading" },
      );
    });
    return byProductId;
  }, [lineProductIds, lineProductQueries]);

  // Auto-select Receive As when active product variants finish loading so the
  // buyer never has to manually click a dropdown for obvious/lone variants.
  useEffect(() => {
    if (editorBlocked) return;
    let needsAutoFill = false;
    for (const line of lines) {
      if (line.lineType !== "product" || !line.productId || line.expectedReceiveVariantId !== null) {
        continue;
      }
      const state = receiveOptionsByProductId.get(Number(line.productId));
      if (state?.status === "ready" && state.options.length > 0) {
        needsAutoFill = true;
        break;
      }
    }
    if (!needsAutoFill) return;
    setLines((prev) =>
      prev.map((line) => {
        if (line.lineType !== "product" || !line.productId || line.expectedReceiveVariantId !== null) {
          return line;
        }
        const state = receiveOptionsByProductId.get(Number(line.productId));
        if (state?.status !== "ready" || state.options.length === 0) return line;
        const chosen = defaultReceiveConfigurationOption(state.options, line.pricingDraft);
        if (!chosen) return line;
        return { ...line, ...receiveConfigurationLinePatch(chosen) };
      }),
    );
  }, [lines, receiveOptionsByProductId, editorBlocked]);

  // ── Client-side line validation ──────────────────────────────
  //
  // Mirrors the server-side validateCreateWithLinesInput rules from
  // purchasing.service.ts so the user sees inline errors before submit.
  // The backend is still authoritative; this just gives faster feedback
  // and disables the Save buttons when something obvious is wrong.
  //
  // Returns a map of clientId -> error message. Empty map = all valid.
  const lineErrors = useMemo(() => {
    const errors: Record<string, string> = {};
    for (const l of lines) {
      const qty = Number(l.orderQty) || 0;
      const mills = Number(l.unitCostMills) || 0;
      const description = (l.description ?? "").trim();

      if (l.lineType === "product") {
        if (!l.productId) {
          errors[l.clientId] = "Pick a product";
          continue;
        }
        if (l.packagingError) {
          errors[l.clientId] = l.packagingError;
          continue;
        }
        const receiveError = productLineReceiveConfigurationError(
          l,
          receiveOptionsByProductId.get(Number(l.productId)),
        );
        if (receiveError) {
          errors[l.clientId] = receiveError;
          continue;
        }
        if (!l.pricingDraft) {
          errors[l.clientId] = "Enter the vendor quote";
          continue;
        }
        if (!l.hasExplicitPricing && !l.preserveLegacyPricing) {
          errors[l.clientId] = "Confirm the vendor quote";
          continue;
        }
        const pricingEvaluation = evaluatePoLinePricingDraft(l.pricingDraft);
        if (!pricingEvaluation.normalized) {
          errors[l.clientId] = pricingEvaluation.error ?? "Enter a valid vendor quote";
          continue;
        }
        const metadataError = poLineQuoteMetadataError(l);
        if (metadataError) {
          errors[l.clientId] = metadataError;
          continue;
        }
        if (
          l.catalogWrite &&
          (
            !pricingEvaluation.pricing ||
            pricingEvaluation.pricing.basis === "extended_total" ||
            !l.quotedAt
          )
        ) {
          errors[l.clientId] = "A reusable supplier price requires a quote date";
          continue;
        }
        continue;
      }

      // Non-product lines: description required.
      if (description.length === 0) {
        errors[l.clientId] = "Description required";
        continue;
      }

      // Per-type sign + qty rules.
      if (l.lineType === "discount" || l.lineType === "rebate") {
        if (mills > 0) {
          errors[l.clientId] = `${l.lineType.charAt(0).toUpperCase()}${l.lineType.slice(1)} amount must be ≤ 0`;
          continue;
        }
        if (qty !== 1) {
          errors[l.clientId] = `${l.lineType.charAt(0).toUpperCase()}${l.lineType.slice(1)} quantity must be 1`;
          continue;
        }
      } else if (l.lineType === "fee") {
        if (mills < 0) {
          errors[l.clientId] = "Fee amount must be ≥ 0";
          continue;
        }
        if (qty < 1) {
          errors[l.clientId] = "Fee quantity must be ≥ 1";
          continue;
        }
      } else if (l.lineType === "tax") {
        if (mills < 0) {
          errors[l.clientId] = "Tax amount must be ≥ 0";
          continue;
        }
        if (qty !== 1) {
          errors[l.clientId] = "Tax quantity must be 1";
          continue;
        }
      } else if (l.lineType === "adjustment") {
        if (qty !== 1) {
          errors[l.clientId] = "Adjustment quantity must be 1";
          continue;
        }
      }
    }
    return errors;
  }, [lines, receiveOptionsByProductId]);

  const hasLineErrors = Object.keys(lineErrors).length > 0;
  const hasNoLines = lines.length === 0;
  const noVendor = !selectedVendor;
  const canSave = !!totals && totals.totalCents >= 0 && !editorBlocked && !immutableExistingPo && !saving && !hasLineErrors && !hasNoLines && !noVendor;
  const canSaveDraft = canSave && (!isEditMode || dirty);
  const isSoloFastTrack = settings?.requireApproval !== true;
  const firstValidationHint = noVendor
    ? "Select a supplier to continue"
    : hasNoLines
      ? "Add at least one line item"
      : hasLineErrors
        ? (() => {
            const idx = lines.findIndex((l) => Boolean(lineErrors[l.clientId]));
            return idx >= 0 ? `Line ${idx + 1}: ${lineErrors[lines[idx].clientId]}` : "Fix line errors to continue";
          })()
        : optionsReview.error ?? (!totals ? "Check the amounts. The draft exceeds the supported range."
        : totals.totalCents < 0 ? "Review the discounts. The order total cannot be negative." : null);

  // ── Dirty nav prompt ──────────────────────────────────────────────────
  useEffect(() => {
    if (!dirty) return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [dirty]);

  // ── Validation ────────────────────────────────────────────────────────
  //
  // Mirrors the server-side validateCreateWithLinesInput rules from
  // purchasing.service.ts (migration 0563 + typed lines). Each line type
  // has its own shape, so a single rule per line is wrong: e.g. a discount
  // line has no product, has qty == 1, and cost <= 0.
  function validateForSubmit(): string | null {
    if (!selectedVendor) return "Select a vendor before saving.";
    if (lines.length === 0) return "Add at least one line.";
    for (const [idx, l] of lines.entries()) {
      const label = `Line ${idx + 1}`;
      const description = (l.description ?? "").trim();

      if (l.lineType === "product") {
        if (!l.productId) return `${label}: pick a product.`;
        if (l.packagingError) return `${label}: ${l.packagingError}`;
        const receiveError = productLineReceiveConfigurationError(
          l,
          receiveOptionsByProductId.get(Number(l.productId)),
        );
        if (receiveError) return `${label}: ${receiveError}.`;
        if (!l.pricingDraft) return `${label}: enter the vendor quote.`;
        if (!l.hasExplicitPricing && !l.preserveLegacyPricing) {
          return `${label}: confirm the vendor quote.`;
        }
        const pricingEvaluation = evaluatePoLinePricingDraft(l.pricingDraft);
        if (!pricingEvaluation.normalized) {
          return `${label}: ${pricingEvaluation.error ?? "enter a valid vendor quote."}`;
        }
        const metadataError = poLineQuoteMetadataError(l);
        if (metadataError) return `${label}: ${metadataError}`;
        if (
          l.catalogWrite &&
          (
            !pricingEvaluation.pricing ||
            pricingEvaluation.pricing.basis === "extended_total" ||
            !l.quotedAt
          )
        ) {
          return `${label}: enter a quote date to update the supplier price, or turn that option off.`;
        }
        continue;
      }

      // Non-product lines all require a description.
      if (description.length === 0) {
        return `${label} (${l.lineType}): description required.`;
      }

      const mills = Number(l.unitCostMills) || 0;
      const qty = Number(l.orderQty) || 0;

      if (l.lineType === "discount" || l.lineType === "rebate") {
        if (mills > 0) {
          return `${label} (${l.lineType}): amount must be zero or negative.`;
        }
        if (qty !== 1) {
          return `${label} (${l.lineType}): quantity must be 1.`;
        }
      } else if (l.lineType === "fee") {
        if (mills < 0) return `${label} (fee): amount must be zero or more.`;
        if (qty < 1) return `${label} (fee): quantity must be 1 or more.`;
      } else if (l.lineType === "tax") {
        if (mills < 0) return `${label} (tax): amount must be zero or more.`;
        if (qty !== 1) return `${label} (tax): quantity must be 1.`;
      } else if (l.lineType === "adjustment") {
        if (qty !== 1) {
          return `${label} (adjustment): quantity must be 1.`;
        }
      }
    }
    return null;
  }

  // ── Save ──────────────────────────────────────────────────────────────
  const saveMutation = useMutation({
    // Persist immediately even offline; reconnecting must never auto-submit a saved form.
    networkMode: "always",
    mutationFn: async ({
      prepareForSupplier,
      linesToSave,
    }: {
      prepareForSupplier: boolean;
      linesToSave: LineDraft[];
    }) => {
      if (!selectedVendor) throw new Error("Vendor required");
      if (isEditMode && (selectedVendor.id !== existingPo?.vendorId || existingPo?.updatedAt !== loadedVersionRef.current)) {
        throw new Error("The supplier or draft version changed. Reload the saved order before editing.");
      }
      if (isEditMode && (!editId || !loadedVersionRef.current)) {
        throw new Error("The draft version is unavailable. Reload the PO before saving.");
      }
      const body = {
        vendor_id: selectedVendor.id,
        ...(Object.keys(optionsReview.patch).length > 0 && totals
          ? { draftDetails: { ...optionsReview.patch, expectedTotalCents: totals.totalCents } } : {}),
        po_type: poType,
        priority,
        expected_delivery_date: deliveryDateForSave(expectedDeliveryDate, existingPo?.expectedDeliveryDate),
        incoterms: showIncotermsField ? incoterms || null : existingPo?.incoterms ?? null,
        vendor_notes: vendorNotes || null,
        internal_notes: internalNotes || null,
        lines: linesToSave.map((l, index) => {
          const catalogVariantMatchesReceive =
            l.lineType !== "product" ||
            l.productVariantId == null ||
            (l.expectedReceiveVariantId != null &&
              Number(l.productVariantId) === Number(l.expectedReceiveVariantId));
          const common = {
            line_id: l.serverLineId ?? undefined,
            line_type: l.lineType,
            client_id: l.clientId,
            parent_client_id: l.parentClientId ?? null,
            description: l.description || null,
            ...draftLineMetadata(l),
            vendor_product_id: catalogVariantMatchesReceive ? (l.vendorProductId ?? null) : null,
          };

          if (l.lineType === "product") {
            if (l.packagingError) throw new Error(`Line ${index + 1}: ${l.packagingError}`);
            if (!l.expectedReceiveVariantId) {
              throw new Error(
                `Line ${index + 1}: choose how it is received. The receive `
                + `configuration decides whether a shipment counts as packs or `
                + `as loose pieces, so it is never assumed.`,
              );
            }
            const productIdentity = {
              product_id: l.productId,
              expected_receive_variant_id: l.expectedReceiveVariantId,
              expected_receive_units_per_variant: l.expectedReceiveUnitsPerVariant,
            };

            // Do not silently assign a quote basis to a legacy_unknown line
            // during an unrelated draft edit. Its stored total-based shape is
            // retained until the operator explicitly confirms the quote UI.
            if (!l.hasExplicitPricing) {
              if (!l.preserveLegacyPricing) {
                throw new Error(`Line ${index + 1}: confirm the vendor quote.`);
              }
              return {
                ...common,
                ...productIdentity,
                quantity_ordered: l.orderQty,
                total_product_cost_cents: l.totalProductCostCents ?? 0,
                packaging_cost_cents: l.packagingCostCents ?? 0,
              };
            }

            if (!l.pricingDraft) {
              throw new Error(`Line ${index + 1}: enter the vendor quote.`);
            }
            const pricingEvaluation = evaluatePoLinePricingDraft(l.pricingDraft);
            if (!pricingEvaluation.pricing || !pricingEvaluation.normalized) {
              throw new Error(
                `Line ${index + 1}: ${pricingEvaluation.error ?? "enter a valid vendor quote."}`,
              );
            }
            return {
              ...common,
              // Purchasing identity is product_id + piece qty. The receiving
              // fields remain independent from the vendor's purchase UOM.
              ...productIdentity,
              quantity_ordered: pricingEvaluation.normalized.orderQty,
              pricing: pricingEvaluation.pricing,
              pricingSource:
                l.pricingSource === "vendor_catalog" && !catalogVariantMatchesReceive
                  ? "manual"
                  : (l.pricingSource ?? "manual"),
              quoteReference: l.quoteReference,
              quotedAt: l.quotedAt,
              quoteValidUntil: l.quoteValidUntil,
              ...(l.catalogWrite ? { catalogWrite: l.catalogWrite } : {}),
              // Packaging is an additive exact-cent amount and is not part of
              // the supplier's product quote normalization.
              packaging_cost_cents: l.packagingCostCents ?? 0,
            };
          }

          // Typed non-product lines keep their existing signed legacy-money
          // contract and never send product quote fields.
          return {
            ...common,
            product_id: null,
            expected_receive_variant_id: null,
            expected_receive_units_per_variant: null,
            quantity_ordered: l.orderQty,
            unit_cost_mills: l.unitCostMills,
            unit_cost_cents: signedMillsToCents(l.unitCostMills),
          };
        }),
        prepare_for_supplier: prepareForSupplier,
        ...(isEditMode ? { expected_updated_at: loadedVersionRef.current } : {}),
      };
      return purchaseEntry.execute(isEditMode
        ? { action: "save-draft", targetId: Number(editId), payload: body }
        : { action: "create", targetId: null, payload: body });
    },
  });

  async function refreshConfirmedDraft() {
    const visit = purchaseEntry.captureVisit();
    setReadbackRequired(true);
    loadedVersionRef.current = null;
    const latest = await refetchExistingPo();
    if (!visit.isCurrent()) return;
    if (latest.error || !latest.data?.updatedAt || Number(latest.data.id) !== editId) return;
    loadedVersionRef.current = String(latest.data.updatedAt);
    setReadbackRequired(false);
  }

  async function reloadStaleDraft() {
    const visit = purchaseEntry.captureVisit();
    setReloadingDraft(true);
    const current = await refetchExistingPo();
    if (!visit.isCurrent()) return;
    setReloadingDraft(false);
    if (current.error || !current.data || current.data.id !== editId) return;
    loadedVersionRef.current = null;
    setReloadCount(count => count + 1);
    setDraftStale(false);
  }

  async function handleSave(prepareForSupplier: boolean) {
    if (!canSave || !totals || (isEditMode && !prepareForSupplier && !dirty)) return;
    if (immutableExistingPo) {
      if (existingPo?.id) navigate(orderDetailHref(existingPo.id));
      return;
    }
    const err = validateForSubmit();
    if (err) {
      toast({ title: "Cannot save", description: err, variant: "destructive" });
      return;
    }
    const visit = purchaseEntry.captureVisit();
    try {
      const result = await saveMutation.mutateAsync({ prepareForSupplier, linesToSave: lines });
      if (!visit.isCurrent()) return;
      const { po, preparationError } = parseSupplierSaveResult(result, prepareForSupplier, isEditMode ? Number(editId) : undefined);
      setDirty(false);


      toast({ title: preparationError ? "PO saved; supplier review needs attention"
        : po.status === "pending_approval" ? "Submitted for approval"
        : prepareForSupplier ? "PO ready for supplier review" : "PO saved as draft",
        description: preparationError ?? `${po.poNumber} is saved. Supplier dispatch has not been recorded.`,
        ...(preparationError ? { variant: "destructive" as const } : {}),
      });
      if (prepareForSupplier) navigate(orderDetailHref(po.id));
      else if (!isEditMode) navigate(purchaseEntry.allowed("save-draft")
        ? `/purchase-orders/${po.id}/edit` : `/purchase-orders/${po.id}`);
      else await refreshConfirmedDraft();
    } catch (error) {
      if (visit.isCurrent() && error instanceof FinancialCommandRequestError &&
          ["PO_DRAFT_EDIT_STALE", "PO_DRAFT_EDIT_CONFLICT"].includes(error.code ?? "")) setDraftStale(true);
      if (visit.isCurrent()) toast({ title: "Purchase request needs attention", description: error instanceof Error ? error.message : "Unable to confirm the purchase request.", variant: "destructive" });
    }
  }

  const handleSaveDraft = () => handleSave(false);
  const handleSaveAndReview = () => handleSave(true);

  async function recoverPurchaseEntry() {
    const recovery = purchaseEntry.recovery;
    if (!recovery) return;
    const visit = purchaseEntry.captureVisit();
    try {
      const result = await purchaseEntry.execute(recovery.body, recovery);
      if (!visit.isCurrent()) return;
      setDirty(false);
      toast({ title: "Purchase request confirmed", description: "Opening the current purchase order. The saved response is not a new change." });
      navigate(orderDetailHref(result.po.id));
    } catch { /* The persistent recovery notice owns the actionable error. */ }
  }

  const recoveryPanel = <PurchaseOrderEntryRecoveryNotice recovery={purchaseEntry.recovery} storageError={purchaseEntry.error}
    error={purchaseEntry.commandError} pending={purchaseEntry.pending} allowed={purchaseEntry.recovery ? purchaseEntry.allowed(purchaseEntry.recovery.body.action) : false}
    onRecover={recoverPurchaseEntry} onDiscard={purchaseEntry.discard} onRead={purchaseEntry.refresh} />;

  function handleCancel() {
    if (saving) return;
    if (dirty && !purchaseEntry.recovery) {
      const ok = window.confirm("Discard this PO? Unsaved changes will be lost.");
      if (!ok) return;
    }
    navigate(fromOrder ? procurementBackHref(editorSearch, "/purchase-orders") : "/purchase-orders");
  }

  // ── Keyboard shortcuts ────────────────────────────────────────────────
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      const isMod = e.metaKey || e.ctrlKey;
      if (isMod && e.key.toLowerCase() === "s") {
        e.preventDefault();
        handleSaveDraft();
      } else if (isMod && e.key === "Enter") {
        e.preventDefault();
        handleSaveAndReview();
      } else if (e.key === "Escape") {
        // Don't swallow Esc while the user is inside a Popover/Command; those
        // close themselves first.
        const tag = (e.target as HTMLElement | null)?.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA") return;
        handleCancel();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dirty, selectedVendor, lines, poType, priority, expectedDeliveryDate, incoterms, vendorNotes, internalNotes, options, canSave, editorBlocked, purchaseEntry.operatorId]);

  // ── Lines helpers ─────────────────────────────────────────────────────
  function updateLine(clientId: string, patch: Partial<LineDraft>) {
    if (editorBlocked) return;
    setLines((prev) => prev.map((l) => (l.clientId === clientId ? { ...l, ...patch } : l)));
  }
  function removeLine(clientId: string) {
    if (editorBlocked) return;
    setLines((prev) => prev.filter((l) => l.clientId !== clientId));
  }
  function addLine(lineType: PoLineType = "product") {
    if (editorBlocked) return;
    setLines((prev) => [...prev, emptyLine(lineType)]);
  }

  // ── Render ────────────────────────────────────────────────────────────
  if (isEditMode && editId === null) {
    return <div className="space-y-3">
      <p role="alert">This purchase order link is invalid. Select an order to edit.</p>
      <Button variant="outline" onClick={() => navigate("/purchase-orders")}>Purchase orders</Button>
    </div>;
  }
  if (immutableExistingPo) {
    return (
      <div className="p-6 text-center text-muted-foreground">
        {recoveryPanel}
        Opening the preserved recommendation purchase order...
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-6xl min-w-0 space-y-2 p-3 md:space-y-3 md:p-5">
      {recoveryPanel}
      {draftStale && <div role="alert" className="space-y-2 rounded-lg border p-4">
        <p>The saved order changed. Your entries are still here for comparison. Review the latest purchase before making a new edit.</p>
        <Button variant="outline" disabled={reloadingDraft} onClick={() => void reloadStaleDraft()}>Discard edits and reload order</Button>
      </div>}
      {existingPoError && !readbackRequired && !draftStale && <div role="alert" className="rounded-lg border p-4 space-y-2"><p>The current purchase order could not be loaded. Reload it before making a change.</p><Button variant="outline" onClick={() => void refetchExistingPo()}>Retry purchase load</Button></div>}
      {readbackRequired && <div role="alert" className="rounded-lg border p-4 space-y-2"><p>The purchase request was confirmed. Load the current draft before making another change.</p><Button variant="outline" onClick={() => void refreshConfirmedDraft()}>Reload confirmed purchase</Button></div>}
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-xl md:text-2xl font-bold flex items-center gap-2">
            <ShoppingCart className="h-5 w-5 md:h-6 md:w-6" />
            {isEditMode ? `Edit ${existingPo?.poNumber ?? "PO"}` : "New Purchase Order"}
          </h1>
          <div className="text-sm text-muted-foreground">
            Draft {dirty ? "· unsaved changes" : "· saved"}
            {fromOrder && " · Cancel to return to the order"}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {firstValidationHint && !saving && (
            <span className="inline-flex items-center gap-1 rounded-md border border-border bg-muted px-2.5 py-1 text-xs text-foreground" data-testid="po-validation-hint">
              <AlertCircle className="h-3.5 w-3.5 shrink-0" />
              {firstValidationHint}
            </span>
          )}
          <div className="hidden items-center gap-2 md:flex">
            <Button variant="ghost" onClick={handleCancel} disabled={saving}>
              Cancel
            </Button>
            <Button
              variant="secondary"
              onClick={handleSaveDraft}
              disabled={!canSaveDraft}
            >
              Save draft
            </Button>
            <Button
              onClick={handleSaveAndReview}
              disabled={!canSave}
            >
              {isSoloFastTrack ? "Save & Review" : "Submit for Approval"}
            </Button>
          </div>
        </div>
      </div>

      {revision.error && <p role="alert" className="text-destructive">{revision.error}</p>}
      {isEditMode && existingPo?.status === "draft" && existingPo.id === editId && revision.saved &&
        (revision.saved.body.kind === "reopen"
          ? <ReopenPurchaseOrder recoveryOnly revision={revision} poId={existingPo.id} updatedAt={existingPo.updatedAt} disabled={dirty} />
          : <Button type="button" variant="outline" onClick={() => navigate(draftActionHref(existingPo.id))}>Resolve saved order change</Button>)}
      <fieldset disabled={editorBlocked} className="min-w-0 space-y-2 md:space-y-3">
      {/* Vendor card */}
      <Card>
        <CardContent className="space-y-1 px-3 py-2 md:px-4 md:py-3">
          {isEditMode ? <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="text-sm text-muted-foreground">Supplier</p>
              <p className="font-semibold">{selectedVendor?.name}</p>
              {dirty && <p className="text-sm text-muted-foreground">Save these edits before changing supplier.</p>}
            </div>
            <Button type="button" className="min-h-11" variant="outline" disabled={dirty || !editId || editorBlocked}
              onClick={() => {
                if (!editId) return;
                const detail = draftActionHref(editId);
                navigate(detail + (detail.includes("?") ? "&" : "?") + "changeSupplier=1");
              }}>
              Change supplier
            </Button>
          </div> : <>
          <Label htmlFor="new-po-supplier">Vendor *</Label>
          <Popover open={vendorOpen} onOpenChange={setVendorOpen}>
            <PopoverTrigger asChild>
              <Button
                id="new-po-supplier"
                variant="outline"
                role="combobox"
                className="w-full min-w-0 justify-between h-11 font-normal"
              >
                <span className="truncate">
                  {selectedVendor
                    ? `${selectedVendor.code} — ${selectedVendor.name}`
                    : "Select vendor..."}
                </span>
                <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
              </Button>
            </PopoverTrigger>
            <PopoverContent className="w-[min(30rem,calc(100vw-2rem))] p-0" align="start">
              <Command shouldFilter={false}>
                <CommandInput
                  placeholder="Search vendors..."
                  value={vendorSearch}
                  onValueChange={setVendorSearch}
                />
                <CommandList>
                  <CommandEmpty>No vendors found.</CommandEmpty>
                  <CommandGroup>
                    {filteredVendors.map((v) => (
                      <CommandItem
                        key={v.id}
                        value={String(v.id)}
                        onSelect={() => {
                          if (selectedVendor?.id !== v.id) {
                            setOptions(draftOptions(v));
                            setLines((current) =>
                              current.map((line) => ({
                                ...line,
                                vendorProductId: null,
                                vendorSku: null,
                                catalogWrite: undefined,
                                ...(line.lineType === "product"
                                  ? {
                                      pricingDraft: createEmptyPoLinePricingDraft({ quantityPieces: String(line.orderQty || 1) }),
                                      unitCostMills: 0,
                                      totalProductCostCents: 0,
                                      hasExplicitPricing: false,
                                      pricingSource: "manual" as PricingSource,
                                      preserveLegacyPricing: false,
                                      quoteReference: null,
                                      quotedAt: null,
                                      quoteValidUntil: null,
                                    }
                                  : {}),
                              })),
                            );
                            if (selectedVendor && lines.some(line => line.lineType === "product")) {
                              toast({ title: "Supplier changed", description: "Confirm new prices for the items and review packaging charges before saving." });
                            }
                          }
                          setSelectedVendor(v);
                          setVendorOpen(false);
                          setVendorSearch("");
                          if (v.defaultIncoterms && !incoterms)
                            setIncoterms(v.defaultIncoterms);
                        }}
                      >
                        <Check
                          className={`mr-2 h-4 w-4 ${
                            selectedVendor?.id === v.id ? "opacity-100" : "opacity-0"
                          }`}
                        />
                        <span className="font-mono text-xs mr-2">{v.code}</span>
                        {v.name}
                      </CommandItem>
                    ))}
                  </CommandGroup>
                </CommandList>
              </Command>
            </PopoverContent>
          </Popover>
          </>}

          {selectedVendor && (
            <div className="text-xs text-muted-foreground flex flex-wrap gap-x-3">
              {selectedVendor.paymentTermsDays != null && (
                <span>
                  Terms: {selectedVendor.paymentTermsType || "net"}{" "}
                  {selectedVendor.paymentTermsDays}
                </span>
              )}
              {selectedVendor.leadTimeDays != null && (
                <span>Lead: {selectedVendor.leadTimeDays}d</span>
              )}
              {selectedVendor.country && <span>Country: {selectedVendor.country}</span>}
            </div>
          )}
          {isEditMode && existingPo && <MetricStrip aria-label="Saved order amounts" metrics={[
            { label: "Saved total", value: formatWorkspaceMoney(existingPo.totalCents, existingPo.currency) },
            { label: "New total", value: formatWorkspaceMoney(totals?.totalCents ?? null, existingPo.currency) },
            { label: "Shipping", value: formatWorkspaceMoney(existingPo.shippingCostCents ?? null, existingPo.currency) },
            { label: "Tax", value: formatWorkspaceMoney(existingPo.taxCents ?? null, existingPo.currency) },
            { label: "Discount", value: formatWorkspaceMoney(existingPo.discountCents ?? null, existingPo.currency) },
          ]} />}
        </CardContent>
      </Card>

      {/* Lines editor */}
      <Tabs value={editorSection} onValueChange={setEditorSection}>
      {isEditMode && <PoEditorSections disabled={editorBlocked} />}
      <TabsContent forceMount value="items" className={isEditMode ? "data-[state=inactive]:hidden" : ""}>
      <Card className="overflow-hidden">
        <CardContent className="p-0">
          <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-2 sm:py-2.5">
            <h3 className="font-semibold">Lines</h3>
            <div className="inline-flex items-stretch">
              <Button
                size="sm"
                variant="outline"
                onClick={() => addLine("product")}
                disabled={!selectedVendor}
                className="rounded-r-none border-r-0"
                data-testid="button-add-product-line"
              >
                <Plus className="h-4 w-4 mr-1" />
                Add product
              </Button>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={!selectedVendor}
                    className="rounded-l-none px-2"
                    aria-label="Add line of another type"
                    data-testid="button-add-line-menu"
                  >
                    <ChevronDown className="h-4 w-4" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem onClick={() => addLine("product")}>
                    Product
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => addLine("discount")}>
                    Discount
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => addLine("fee")}>
                    Fee
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => addLine("tax")}>
                    Tax
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => addLine("rebate")}>
                    Rebate
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => addLine("adjustment")}>
                    Adjustment
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          </div>

          <div className="space-y-2 pb-2.5">
          {lines.length === 0 ? (
            <div className="p-6 text-center text-sm text-muted-foreground">
              {selectedVendor
                ? "Add a line to get started."
                : "Select a vendor first."}
            </div>
          ) : (
            <div className="space-y-2">
              {(() => {
                const productLines = lines.filter((l) => l.lineType === "product");
                const nonProductLines = lines.filter((l) => l.lineType !== "product");
                const productLineOptions = productLines.map((l, productIdx) => ({
                  clientId: l.clientId,
                  label:
                    l.sku || l.productName
                      ? `${l.sku ? `${l.sku} · ` : ""}${l.productName || "(unnamed)"}`
                      : `Line ${productIdx + 1}`,
                }));

                return (
                  <>
                    {productLines.length > 0 && (
                      <div className="ec-po-lines">
                        <Table className="ec-po-entry" aria-label="Purchase order lines">
                          <TableHeader>
                            <TableRow className="bg-muted">
                              <TableHead className="pl-4">Product</TableHead>
                              <TableHead className="text-right">Quantity</TableHead>
                              <TableHead>Receive as</TableHead>
                              <TableHead className="text-right">Product price</TableHead>
                              <TableHead className="text-right">Packaging total</TableHead>
                              <TableHead className="text-right">Line total</TableHead>
                              <TableHead><span className="sr-only">Actions</span></TableHead>
                            </TableRow>
                          </TableHeader>
                          <TableBody>
                            {productLines.map((line) => {
                              const lineIdx = lines.indexOf(line);
                              return (
                                <ProductLineTableRow
                                  key={line.clientId}
                                  line={line}
                                  idx={lineIdx}
                                  error={lineErrors[line.clientId]}
                                  receiveOptions={
                                    line.productId
                                      ? receiveOptionsByProductId.get(Number(line.productId))
                                      : undefined
                                  }
                                  onChange={(patch) => updateLine(line.clientId, patch)}
                                  onRemove={() => removeLine(line.clientId)}
                                  useVendorCatalogSearch={useVendorCatalogSearch}
                                  vendorId={selectedVendor?.id ?? null}
                                  vendorName={selectedVendor?.name ?? null}
                                  productSearch={productSearch[line.clientId] || ""}
                                  setProductSearch={(q) => setProductSearch((prev) => ({ ...prev, [line.clientId]: q }))}
                                  popoverOpen={!!productPopoverOpen[line.clientId]}
                                  setPopoverOpen={(b) => setProductPopoverOpen((prev) => ({ ...prev, [line.clientId]: b }))}
                                />
                              );
                            })}
                          </TableBody>
                        </Table>
                      </div>
                    )}

                    {nonProductLines.length > 0 && (
                      <div className="space-y-2 px-3 pt-2 sm:px-4">
                        {nonProductLines.map((line) => {
                          const lineIdx = lines.indexOf(line);
                          const err = lineErrors[line.clientId];
                          return (
                            <div key={line.clientId} className="space-y-1">
                              <NonProductLineRow
                                line={line}
                                idx={lineIdx}
                                onChange={(patch) => updateLine(line.clientId, patch)}
                                onRemove={() => removeLine(line.clientId)}
                                productLineOptions={productLineOptions}
                              />
                              {err && (
                                <div
                                  className="text-xs text-destructive pl-1"
                                  data-testid={`error-line-${lineIdx}`}
                                  role="alert"
                                >
                                  {err}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </>
                );
              })()}
            </div>
          )}

          <div className="mx-3 space-y-1 border-t pt-2 text-right sm:mx-4">
            {!totals ? <p role="alert">Check the draft amounts before saving.</p> : totals.hasNonProductLines ? (
              // Mixed-type PO: render the full breakdown so the user can
              // verify discount / fee / tax / adjustment math line by line.
              // Only non-zero rows render (avoids visual clutter).
              <div className="text-sm space-y-0.5 inline-block text-left">
                <div className="grid grid-cols-[auto_auto] gap-x-4">
                  <span className="text-muted-foreground">Products subtotal</span>
                  <span
                    className="font-medium tabular-nums text-right"
                    data-testid="totals-products"
                  >
                    {signedFormatCents(totals.productSubtotalCents)}
                  </span>
                  {totals.discountTotalCents !== 0 && (
                    <>
                      <span className="text-muted-foreground">Discounts</span>
                      <span
                        className="font-medium tabular-nums text-right text-destructive"
                        data-testid="totals-discounts"
                      >
                        {signedFormatCents(totals.discountTotalCents)}
                      </span>
                    </>
                  )}
                  {totals.feeTotalCents !== 0 && (
                    <>
                      <span className="text-muted-foreground">Fees</span>
                      <span
                        className="font-medium tabular-nums text-right"
                        data-testid="totals-fees"
                      >
                        {signedFormatCents(totals.feeTotalCents)}
                      </span>
                    </>
                  )}
                  {totals.taxTotalCents !== 0 && (
                    <>
                      <span className="text-muted-foreground">Tax</span>
                      <span
                        className="font-medium tabular-nums text-right"
                        data-testid="totals-tax"
                      >
                        {signedFormatCents(totals.taxTotalCents)}
                      </span>
                    </>
                  )}
                  {totals.adjustmentTotalCents !== 0 && (
                    <>
                      <span className="text-muted-foreground">Adjustments</span>
                      <span
                        className={`font-medium tabular-nums text-right ${
                          totals.adjustmentTotalCents < 0
                            ? "text-destructive"
                            : ""
                        }`}
                        data-testid="totals-adjustments"
                      >
                        {signedFormatCents(totals.adjustmentTotalCents)}
                      </span>
                    </>
                  )}
                </div>
                <div className="grid grid-cols-[auto_auto] gap-x-4 pt-1 mt-1 border-t">
                  <span className="font-semibold">Line subtotal</span>
                  <span
                    className="font-bold tabular-nums text-right"
                    data-testid="totals-grand"
                  >
                    {signedFormatCents(totals.subtotalCents)}
                  </span>
                </div>
              </div>
            ) : (
              // Product-only PO: keep the existing simple subtotal display.
              <div className="text-sm">
                <span className="text-muted-foreground mr-2">Subtotal</span>
                <span className="font-semibold" data-testid="totals-subtotal">
                  {formatCents(totals.subtotalCents)}
                </span>
              </div>
            )}
            {totals && existingPo && (
              <div className="mt-2 space-y-1 border-t pt-2 text-sm" aria-label="Draft total with order charges">
                <p className="text-xs text-muted-foreground">
                  Includes supplier shipping, tax and discounts.
                </p>
                <p className="font-semibold">Draft total{" "}
                  <span data-testid="draft-total" className="tabular-nums">{formatWorkspaceMoney(totals.totalCents, existingPo.currency)}</span>
                </p>
              </div>
            )}
          </div>
          </div>
        </CardContent>
      </Card>

      </TabsContent>
      <Collapsible open={isEditMode || advancedOpen} onOpenChange={open => {
        setAdvancedOpen(open);
        setEditorSection(open ? "details" : "items");
      }}>
        {!isEditMode && <CollapsibleTrigger asChild>
          <Button variant="outline" className="w-full justify-between">
            <span>Advanced options</span><ChevronDown className="h-4 w-4" />
          </Button>
        </CollapsibleTrigger>}
        <CollapsibleContent>
          {!isEditMode && <PoEditorSections includeLines={false} disabled={editorBlocked} />}
          <TabsContent value="details" className="space-y-3 rounded-xl border p-4">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <Label>PO type</Label>
                  <Select value={poType} onValueChange={setPoType}>
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="standard">Standard</SelectItem>
                      <SelectItem value="blanket">Blanket</SelectItem>
                      <SelectItem value="dropship">Dropship</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div>
                  <Label>Priority</Label>
                  <Select value={priority} onValueChange={setPriority}>
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="normal">Normal</SelectItem>
                      <SelectItem value="high">High</SelectItem>
                      <SelectItem value="rush">Rush</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div>
                  <Label htmlFor="draft-delivery">Requested delivery</Label>
                  <Input
                    id="draft-delivery"
                    type="date"
                    value={expectedDeliveryDate}
                    onChange={(e) => setExpectedDeliveryDate(e.target.value)}
                  />
                </div>
              </div>
              {showIncotermsField && (
                <div>
                  <Label htmlFor="draft-incoterms">Incoterms</Label>
                  <Select value={incoterms} onValueChange={setIncoterms}>
                    <SelectTrigger id="draft-incoterms">
                      <SelectValue placeholder="Select..." />
                    </SelectTrigger>
                    <SelectContent>
                      {INCOTERMS_LIST.map(
                        (t) => (
                          <SelectItem key={t} value={t}>
                            {t}
                          </SelectItem>
                        ),
                      )}
                    </SelectContent>
                  </Select>
                </div>
              )}
            <DraftDeliveryTerms values={options} onChange={setOptions} disabled={editorBlocked} />
          </TabsContent>
          <TabsContent value="charges">
            <DraftOrderCharges values={options} onChange={setOptions} incoterms={incoterms} disabled={editorBlocked}
              extra={<Button type="button" variant="outline" disabled={!selectedVendor} onClick={() => {
                addLine("fee"); setEditorSection("items"); setAdvancedOpen(false);
              }}>Add fee line</Button>}
              summary={totals ? <MetricStrip aria-label="Current draft amounts" metrics={[
                { label: "Line subtotal", value: formatCents(totals.subtotalCents) },
                { label: "New total", value: formatCents(totals.totalCents) },
              ]} /> : <p className="text-sm text-muted-foreground">{firstValidationHint}</p>} />
          </TabsContent>
          <TabsContent value="notes" className="space-y-3 rounded-xl border p-4">
              <div>
                <Label htmlFor="draft-reference">Supplier reference</Label>
                <Input id="draft-reference" maxLength={100} value={options.referenceNumber}
                  placeholder="Quote or contract number"
                  onChange={e => setOptions({ ...options, referenceNumber: e.target.value })} />
              </div>
              <div>
                <Label htmlFor="draft-vendor-notes">Vendor notes</Label>
                <Textarea
                  id="draft-vendor-notes"
                  rows={2}
                  value={vendorNotes}
                  onChange={(e) => setVendorNotes(e.target.value)}
                  placeholder="Printed on the PO (visible to vendor)"
                />
              </div>
              <div>
                <Label htmlFor="draft-internal-notes">Internal notes</Label>
                <Textarea
                  id="draft-internal-notes"
                  rows={2}
                  value={internalNotes}
                  onChange={(e) => setInternalNotes(e.target.value)}
                  placeholder="For internal reference (not printed)"
                />
              </div>
          </TabsContent>
        </CollapsibleContent>
      </Collapsible>
      </Tabs>

      </fieldset>
      {/* Sticky action bar on mobile */}
      <div className="md:hidden sticky bottom-0 bg-background border-t pt-2 flex gap-1 [&>button]:px-2">
        <Button variant="ghost" onClick={handleCancel} disabled={saving} className="flex-1">
          Cancel
        </Button>
        <Button
          variant="secondary"
          onClick={handleSaveDraft}
          disabled={!canSaveDraft}
          className="flex-1"
          title={
            hasLineErrors
              ? "Fix line errors before saving"
              : noVendor
              ? "Pick a vendor before saving"
              : hasNoLines
              ? "Add at least one line before saving"
              : isEditMode && !dirty
              ? "No unsaved changes"
              : undefined
          }
        >
          Save draft
        </Button>
        <Button
          onClick={handleSaveAndReview}
          disabled={!canSave}
          className="flex-1"
        >
          {isSoloFastTrack ? "Save & Review" : "Submit"}
        </Button>
      </div>

    </div>
  );
}

// ─── LineRow ───────────────────────────────────────────────────────────────



// Rendered above non-product line rows so the user can tell at a glance
// what type of line they're editing. Reuses existing tailwind classes.
function LineTypeChip({ lineType }: { lineType: PoLineType }) {
  const label = lineType.charAt(0).toUpperCase() + lineType.slice(1);
  return (
    <span
      className="inline-flex items-center rounded-md border px-2 py-0.5 text-xs font-medium text-muted-foreground bg-muted/40"
      data-testid={`chip-line-type-${lineType}`}
    >
      {label}
    </span>
  );
}

// Non-product line row (discount / fee / tax / rebate / adjustment).
// Layout differs from product lines: free-text description instead of a
// SKU typeahead, qty visible-but-fixed for most types, signed amount for
// discount/rebate/adjustment. Discount/rebate also expose an "Applies to"
// dropdown that targets a specific product line via parentClientId.
function NonProductLineRow({
  line,
  idx,
  onChange,
  onRemove,
  productLineOptions,
}: {
  line: LineDraft;
  idx: number;
  onChange: (patch: Partial<LineDraft>) => void;
  onRemove: () => void;
  productLineOptions: Array<{ clientId: string; label: string }>;
}) {
  const lineType = line.lineType;
  // Adjustment is the only type that's truly signed in the UI — the user
  // explicitly chooses direction. Discount and rebate are conceptually
  // negative-only: the user types a positive amount ("5%", "$50") and the
  // sign is implied by the line type. We auto-negate on update so it's
  // impossible to save a positive discount.
  const allowNegative = lineType === "adjustment";
  const isImplicitNegative =
    lineType === "discount" || lineType === "rebate";
  const qtyEditable = lineType === "fee";
  const showAppliesTo = lineType === "discount" || lineType === "rebate";

  const lineTotalCents = draftLineCents(line);
  const totalIsNegative = lineTotalCents !== null && lineTotalCents < 0;

  return (
    <div className="grid grid-cols-12 gap-2 items-start bg-muted/20 border border-dashed rounded-md p-2">
      {/* Description + chip */}
      <div className="col-span-12 md:col-span-6 space-y-1">
        <div className="flex items-center gap-2">
          <LineTypeChip lineType={lineType} />
          {showAppliesTo && (
            <Select
              value={line.parentClientId ?? "__all__"}
              onValueChange={(v) =>
                onChange({ parentClientId: v === "__all__" ? null : v })
              }
            >
              <SelectTrigger
                className="h-7 w-auto px-2 text-xs"
                data-testid={`select-parent-line-${idx}`}
              >
                <SelectValue placeholder="Applies to..." />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="__all__">All product lines</SelectItem>
                {productLineOptions.map((opt) => (
                  <SelectItem key={opt.clientId} value={opt.clientId}>
                    {opt.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </div>
        <Input
          value={line.description}
          onChange={(e) => onChange({ description: e.target.value })}
          placeholder={
            lineType === "discount"
              ? "Vendor promo, volume discount, etc."
              : lineType === "fee"
              ? "Freight, tooling, small-order fee, etc."
              : lineType === "tax"
              ? "Sales tax, VAT, etc."
              : lineType === "rebate"
              ? "Loyalty / volume rebate"
              : "Reason for adjustment"
          }
          aria-label={`Line ${idx + 1} description`}
          data-testid={`input-line-description-${idx}`}
        />
      </div>

      {/* Qty */}
      <div className="col-span-4 md:col-span-2">
        {qtyEditable ? (
          <QuantityInput
            qty={line.orderQty}
            onChangeQty={(q) => onChange({ orderQty: q })}
            ariaLabel={`Line ${idx + 1} quantity`}
          />
        ) : (
          <Input
            value={line.orderQty}
            disabled
            className="text-center text-muted-foreground"
            aria-label={`Line ${idx + 1} quantity (fixed at 1)`}
          />
        )}
      </div>

      {/* Amount (signed for adjustment, auto-negated for discount/rebate) */}
      <div className="col-span-4 md:col-span-2">
        <UnitCostInput
          // For discount/rebate, present the amount as a positive number to
          // the user (the magnitude). The line_type already encodes the sign.
          // Storage is still negative; we mirror via Math.abs on display and
          // re-apply the negative on update.
          mills={
            isImplicitNegative
              ? Math.abs(line.unitCostMills)
              : line.unitCostMills
          }
          onChangeMills={(mills) => {
            if (isImplicitNegative) {
              // Force negative storage. Math.abs first so the user can't
              // accidentally enter a negative; then negate.
              const magnitude = Math.abs(mills);
              onChange({ unitCostMills: magnitude === 0 ? 0 : -magnitude });
            } else {
              onChange({ unitCostMills: mills });
            }
          }}
          ariaLabel={`Line ${idx + 1} amount`}
          allowNegative={allowNegative}
        />
      </div>

      {/* Line total */}
      <div
        className={`col-span-3 md:col-span-1 text-right text-sm pt-2 font-mono ${
          totalIsNegative ? "text-destructive" : ""
        }`}
      >
        {lineTotalCents === null ? "Check amounts" : signedFormatCents(lineTotalCents)}
      </div>

      {/* Remove */}
      <div className="col-span-1 text-right">
        <Button
          variant="ghost"
          size="icon"
          onClick={onRemove}
          aria-label={`Remove line ${idx + 1}`}
        >
          <Trash2 className="h-4 w-4" />
        </Button>
      </div>
    </div>
  );
}


type ProductLineTableRowProps = {
  line: LineDraft;
  idx: number;
  error?: string;
  receiveOptions?: ReceiveConfigurationOptionsState;
  onChange: (patch: Partial<LineDraft>) => void;
  onRemove: () => void;
  useVendorCatalogSearch: (
    vendorId: number | null,
    q: string,
  ) => ReturnType<typeof useQuery<CatalogSearchResponse>>;
  vendorId: number | null;
  vendorName: string | null;
  productSearch: string;
  setProductSearch: (q: string) => void;
  popoverOpen: boolean;
  setPopoverOpen: (b: boolean) => void;
};

export type VendorQuoteEditorDraft = {
  pricing: PoLinePricingEditorDraft;
  metadata: PoLineQuoteMetadataDraft;
  pricingSource: PricingSource | null;
  catalogWrite: LineDraft["catalogWrite"];
};

export function createVendorQuoteEditorDraft(
  line: Pick<
    LineDraft,
    | "pricingSource"
    | "quoteReference"
    | "quotedAt"
    | "quoteValidUntil"
    | "catalogWrite"
  >,
  pricing: PoLinePricingEditorDraft,
): VendorQuoteEditorDraft {
  return {
    pricing: { ...pricing },
    metadata: poLineQuoteMetadataDraft(line),
    pricingSource: line.pricingSource,
    catalogWrite: line.catalogWrite ? { ...line.catalogWrite } : undefined,
  };
}

export function vendorQuoteEditorDraftError(
  draft: VendorQuoteEditorDraft,
): string | null {
  return evaluatePoLinePricingDraft(draft.pricing).error ??
    evaluatePoLineQuoteMetadataDraft(draft.metadata).error ??
    (draft.catalogWrite && !draft.metadata.quotedAt
      ? "Enter a quote date before updating the reusable supplier price."
      : null);
}

export function vendorQuoteEditorLinePatch(
  line: Pick<
    LineDraft,
    | "hasExplicitPricing"
    | "quoteReference"
    | "quotedAt"
    | "quoteValidUntil"
  >,
  draft: VendorQuoteEditorDraft,
): Partial<LineDraft> | null {
  if (vendorQuoteEditorDraftError(draft)) return null;

  const originalMetadata = poLineQuoteMetadataDraft(line);
  const metadataChanged =
    draft.metadata.quoteReference !== originalMetadata.quoteReference ||
    draft.metadata.quotedAt !== originalMetadata.quotedAt ||
    draft.metadata.quoteValidUntil !== originalMetadata.quoteValidUntil;

  return {
    ...normalizedPricingPatch(
      draft.pricing,
      draft.pricingSource ?? undefined,
    ),
    ...(metadataChanged
      ? quoteMetadataEditorLinePatch(line, draft.metadata)
      : {}),
    catalogWrite: draft.pricing.basis === "extended_total"
      ? undefined
      : draft.catalogWrite,
  };
}

function ProductLineTableRow({
  line,
  idx,
  error,
  receiveOptions,
  onChange,
  onRemove,
  useVendorCatalogSearch,
  vendorId,
  vendorName,
  productSearch,
  setProductSearch,
  popoverOpen,
  setPopoverOpen,
}: ProductLineTableRowProps) {
  const catalogQuery = useVendorCatalogSearch(vendorId, productSearch);
  const inCatalog = catalogQuery.data?.inCatalog ?? [];
  const outOfCatalog = catalogQuery.data?.outOfCatalog ?? [];
  const [quotePopoverOpen, setQuotePopoverOpen] = useState(false);
  const [quoteEditorDraft, setQuoteEditorDraft] =
    useState<VendorQuoteEditorDraft | null>(null);
  const pricingDraft =
    line.pricingDraft ??
    createEmptyPoLinePricingDraft({ quantityPieces: String(line.orderQty || 1) });
  const pricingEvaluation = evaluatePoLinePricingDraft(pricingDraft);
  const activeNormalizedPricing = line.hasExplicitPricing
    ? pricingEvaluation.normalized
    : null;
  const quoteEditorViewDraft =
    quoteEditorDraft ?? createVendorQuoteEditorDraft(line, pricingDraft);
  const quoteEditorPricing = quoteEditorViewDraft.pricing;
  const quoteEditorMetadata = quoteEditorViewDraft.metadata;
  const quoteEditorPricingEvaluation =
    evaluatePoLinePricingDraft(quoteEditorPricing);
  const quoteEditorError = vendorQuoteEditorDraftError(quoteEditorViewDraft);

  // Product economics come from the quote normalizer; packaging remains an
  // independent exact-cent addition.
  const totalProduct =
    activeNormalizedPricing?.totalProductCostCents ??
    (Number(line.totalProductCostCents) || 0);
  const packaging = Number(line.packagingCostCents) || 0;
  const lineTotalCents = !line.packagingError && (activeNormalizedPricing || (line.preserveLegacyPricing && pricingEvaluation.normalized))
    ? draftLineCents({ ...line, totalProductCostCents: totalProduct }) : null;
  const { discountCents, taxCents } = retainedCharges(line);

  const qty = activeNormalizedPricing?.orderQty ?? (Number(line.orderQty) || 0);
  const pieceCosts = lineTotalCents === null ? [] : linePieceCosts({
    productCents: totalProduct, packagingCents: packaging, discountCents, taxCents, totalCents: lineTotalCents,
  }, qty);
  const expectedReceiveUnits = Math.max(
    1,
    Number(line.expectedReceiveUnitsPerVariant || 1),
  );

  const hasProduct = Boolean(line.productId);
  const chosenReceiveOption =
    receiveOptions?.status === "ready"
      ? receiveOptions.options.find(
          (option) => option.variantId === line.expectedReceiveVariantId,
        ) ?? null
      : null;
  // A view switch must not modify an approved catalog price, quote metadata,
  // the ordered quantity or the selected receiving variant. A new quote
  // replaces this view automatically when the SKU or quote details change.
  const [priceSelection, setPriceSelection] = useState<{
    source: PoLinePricingEditorDraft;
    basis: PoLinePricingEditorDraft["basis"];
    pending?: PoLinePricingEditorDraft;
  } | null>(null);
  const pack = purchasePack(pricingDraft, chosenReceiveOption ? {
    label: receiveConfigurationOptionName(chosenReceiveOption), pieces: chosenReceiveOption.unitsPerVariant,
  } : undefined);
  const viewFor = (basis: PoLinePricingEditorDraft["basis"]) =>
    priceView(pricingDraft, basis, pack);
  const selection = priceSelection?.source === pricingDraft ? priceSelection : null;
  const view = (selection && viewFor(selection.basis)) ??
    { draft: selection?.pending ?? pricingDraft, needsNewPrice: false };
  const displayed = view.draft;
  const byPack = displayed.basis === "per_purchase_uom";
  const byTotal = displayed.basis === "extended_total";
  const amountLabel = byTotal ? "product total" : byPack ? "pack price" : "unit price";
  const caseQuote = /^cases?\b/i.test(pack?.label ?? "");
  const modes = [
    { basis: "per_piece", label: "Per piece" },
    ...(pack ? [{ basis: "per_purchase_uom" as const, label: caseQuote ? "Per case" : "Per pack" }] : []),
    { basis: "extended_total", label: "Total" },
  ] as const;
  function changeQuantity(value: string) {
    const source = withOrderQuantity(pricingDraft, view, value);
    // Keep partial keystrokes in the visible unit while the actual supplier
    // quantity is incomplete (e.g. 12 typed on the way to 125000 pieces).
    const pending = byPack ? { ...displayed, uomQuantity: value } : { ...displayed, quantityPieces: value };
    setPriceSelection({
      source,
      basis: displayed.basis,
      pending: priceView(source, displayed.basis, pack) ? undefined : byTotal ? withPriceInput(pending, "") : pending,
    });
    onChange(quoteAmounts(source));
  }
  const quantityError = selection?.pending && !byPack && pricingDraft.basis === "per_purchase_uom" &&
    !pricingDraft.uomQuantity && pack
    ? `Enter a multiple of ${pack.pieces.toLocaleString("en-US")} pieces or enter a new price.`
    : null;
  const receiveAsSummary = chosenReceiveOption
    ? receiveAsBreakdown(qty, chosenReceiveOption.unitsPerVariant)
    : null;
  // The quote editor's receiving summary follows the line's Receive As choice.
  // While variants load, a saved choice keeps showing its stored units.
  const modalReceiveConfiguration = chosenReceiveOption
    ? {
        label: receiveConfigurationOptionName(chosenReceiveOption),
        unitsPerVariant: chosenReceiveOption.unitsPerVariant,
      }
    : line.expectedReceiveVariantId && receiveOptions?.status !== "ready"
      ? {
          label: line.productName || line.sku || "Selected product",
          unitsPerVariant: expectedReceiveUnits,
        }
      : undefined;

  function handleQuotePopoverOpenChange(open: boolean): void {
    if (open) {
      setQuoteEditorDraft(createVendorQuoteEditorDraft(line, pricingDraft));
    } else {
      setQuoteEditorDraft(null);
    }
    setQuotePopoverOpen(open);
  }

  function updateQuoteEditorPricing(next: PoLinePricingEditorDraft): void {
    setQuoteEditorDraft((current) => current
      ? {
          ...current,
          pricing: next,
          pricingSource: "manual",
          ...(next.basis === "extended_total"
            ? { catalogWrite: undefined }
            : {}),
        }
      : current);
  }

  function updateQuoteEditorMetadata(next: PoLineQuoteMetadataDraft): void {
    setQuoteEditorDraft((current) => current
      ? { ...current, metadata: next, pricingSource: "manual" }
      : current);
  }

  function updateQuoteEditorCatalogWrite(enabled: boolean): void {
    setQuoteEditorDraft((current) => current
      ? {
          ...current,
          pricingSource: "manual",
          metadata:
            enabled && !current.metadata.quotedAt
              ? { ...current.metadata, quotedAt: new Date().toISOString().slice(0, 10) }
              : current.metadata,
          catalogWrite: enabled
            ? {
                mode: "upsert",
                ...(current.catalogWrite?.setPreferred
                  ? { setPreferred: true }
                  : {}),
              }
            : undefined,
        }
      : current);
  }

  function updateQuoteEditorPreferredSupplier(preferred: boolean): void {
    setQuoteEditorDraft((current) => current
      ? {
          ...current,
          pricingSource: "manual",
          catalogWrite: { mode: "upsert", setPreferred: preferred },
        }
      : current);
  }

  function applyQuoteEditorDraft(): void {
    if (!quoteEditorDraft || quoteEditorError) return;
    const patch = vendorQuoteEditorLinePatch(line, quoteEditorDraft);
    if (!patch) return;
    onChange(patch);
    handleQuotePopoverOpenChange(false);
  }

  const inputs = (
    <TableRow className={`ec-po-entry-row [&>td]:align-top ${pieceCosts.length ? "border-b-0" : "border-border"}`}>
      <TableCell className="ec-po-item">
        <span className="ec-po-caption">Product</span>
        <Popover open={popoverOpen} onOpenChange={setPopoverOpen}>
          <PopoverTrigger asChild>
            <Button type="button" variant="outline"
              title={line.sku || line.productName} className="h-9 min-h-9 w-full min-w-0 justify-between gap-1 px-2 text-left font-normal">
              <span className="truncate">
                {hasProduct ? line.sku || line.productName || "(unnamed)" : "Search product…"}
              </span>
              <ChevronsUpDown className="size-3.5 shrink-0 text-muted-foreground" />
            </Button>
          </PopoverTrigger>
          <PopoverContent className="w-[min(26rem,calc(100vw-2rem))] p-0" align="start">
            <Command shouldFilter={false}>
              <CommandInput
                placeholder="Search name or SKU..."
                value={productSearch}
                onValueChange={setProductSearch}
              />
              <CommandList>
                <CommandEmpty>No products found.</CommandEmpty>
                {vendorId && inCatalog.length > 0 && (
                  <CommandGroup heading={`In ${vendorName ?? "vendor"}'s catalog`}>
                    {inCatalog.slice(0, 30).map((row) => {
                      const key = `cat-${row.vendorProductId}`;
                      const hints: string[] = [];
                      const quoteStatus = vendorCatalogQuoteStatus(row);
                      if (row.packSize && row.packSize > 1) hints.push(`pack ${row.packSize}`);
                      if (row.moq && row.moq > 1) hints.push(`MOQ ${row.moq}`);
                      if (quoteStatus !== "usable" && quoteStatus !== "legacy") {
                        hints.push("quote review required");
                      }
                      return (
                        <CommandItem
                          key={key}
                          value={key}
                          onSelect={() => {
                            const hasReusableCatalogPricing =
                              isVendorCatalogQuoteReusable(row);
                            const catalogPricingDraft = createVendorCatalogPricingDraft({
                              ...row,
                              moq: Math.max(qty > 0 ? qty : 1, Number(row.moq) || 1),
                            });
                            const receiveConfiguration = catalogReceiveConfiguration(row);
                            onChange({
                              ...normalizedPricingPatch(
                                catalogPricingDraft,
                                hasReusableCatalogPricing ? "vendor_catalog" : "manual",
                              ),
                              productId: row.productId,
                              ...receiveConfiguration,
                              productName: row.productName,
                              sku: row.sku ?? null,
                              vendorProductId: row.vendorProductId,
                              vendorSku: row.vendorSku ?? null,
                              catalogWrite: undefined,
                              quoteReference: row.quoteReference ?? null,
                              quotedAt: row.quotedAt ?? null,
                              quoteValidUntil: row.quoteValidUntil ?? null,
                            });
                            setPopoverOpen(false);
                            setProductSearch("");
                          }}
                        >
                          <span className="mr-2 text-primary" aria-label="In vendor catalog" title="In vendor catalog">
                            ★
                          </span>
                          <span className="font-mono text-xs mr-2 text-muted-foreground">
                            {row.sku ?? "—"}
                          </span>
                          <span className="truncate flex-1">
                            {row.productName}
                            {row.variantName ? ` · ${row.variantName}` : ""}
                          </span>
                          <span className="ml-2 text-xs tabular-nums">
                            {formatVendorCatalogQuote(row)}
                            {hints.length > 0 && (
                              <span className="text-muted-foreground"> · {hints.join(", ")}</span>
                            )}
                          </span>
                        </CommandItem>
                      );
                    })}
                  </CommandGroup>
                )}
                {outOfCatalog.length > 0 && (
                  <CommandGroup heading={vendorId ? "All products (not in catalog)" : "All products"}
                  >
                    {outOfCatalog.slice(0, 30).map((row) => {
                      const key = `pv-${row.productId}-${row.productVariantId ?? "null"}`;
                      return (
                        <CommandItem
                          key={key}
                          value={key}
                          onSelect={() => {
                            const manualPricingDraft = createEmptyPoLinePricingDraft({
                              quantityPieces: String(qty > 0 ? qty : 1),
                            });
                            onChange({
                              productId: row.productId,
                              productVariantId: row.productVariantId ?? null,
                              expectedReceiveVariantId: row.productVariantId ?? null,
                              expectedReceiveUnitsPerVariant: 1,
                              productName: row.productName,
                              sku: row.sku ?? null,
                              vendorProductId: null,
                              vendorSku: null,
                              catalogWrite: undefined,
                              pricingDraft: manualPricingDraft,
                              hasExplicitPricing: false,
                              preserveLegacyPricing: false,
                              pricingSource: "manual",
                              quoteReference: null,
                              quotedAt: null,
                              quoteValidUntil: null,
                              unitCostMills: 0,
                              totalProductCostCents: 0,
                            });
                            setPopoverOpen(false);
                            setProductSearch("");
                          }}
                        >
                          <span className="font-mono text-xs mr-2 text-muted-foreground">
                            {row.sku ?? "—"}
                          </span>
                          <span className="truncate flex-1">
                            {row.productName}
                            {row.variantName ? ` · ${row.variantName}` : ""}
                          </span>
                          {vendorId && (
                            <span className="ml-2 text-xs text-muted-foreground italic">
                              not in catalog
                            </span>
                          )}
                        </CommandItem>
                      );
                    })}
                  </CommandGroup>
                )}
              </CommandList>
            </Command>
          </PopoverContent>
        </Popover>
        {/* Product description or validation error */}
        {error ? (
          <p className="mt-1 text-xs text-destructive" role="alert" data-testid={`error-line-${idx}`}>
            {quantityError ?? error}
          </p>
        ) : hasProduct ? (
          <p className="mt-1 text-xs text-muted-foreground">
            {line.productName || line.sku || ""}
          </p>
        ) : null}
        {line.vendorSku && <p className="mt-1 break-words text-xs text-muted-foreground">Supplier SKU {line.vendorSku}</p>}
        {line.notes && <details className="text-xs text-muted-foreground">
          <summary className="cursor-pointer py-2">Line notes</summary>
          <p className="whitespace-pre-wrap break-words">{line.notes}</p>
        </details>}
      </TableCell>

      <TableCell className="ec-po-quantity">
        <span className="ec-po-caption">Quantity</span>
        {hasProduct ? <>
          <Input
            type="text" inputMode="numeric"
            aria-label={`Line ${idx + 1} order quantity`}
            className="h-9 px-2 text-right tabular-nums"
            value={byPack ? displayed.uomQuantity : displayed.quantityPieces}
            onChange={event => changeQuantity(event.target.value)}
          />
          <div className="ec-po-hint">
            {byPack ? (caseQuote ? "Cases" : "Packs") : "Pieces"}
            {byPack && qty > 0 && <> · <span data-testid={`line-qty-${idx}`}>{qty.toLocaleString("en-US")} pcs</span></>}
          </div>
        </> : "—"}
      </TableCell>

      <TableCell className="ec-po-receive">
        <span className="ec-po-caption">Receive as</span>
        {!hasProduct ? "—" : receiveOptions?.status === "ready" && receiveOptions.options.length > 0 ? (
          <Select
            value={chosenReceiveOption ? String(chosenReceiveOption.variantId) : ""}
            onValueChange={(value) => {
              const option = receiveOptions.options.find(candidate => String(candidate.variantId) === value);
              if (option) onChange(receiveConfigurationLinePatch(option));
            }}
          >
            <SelectTrigger
              className="h-9 min-w-0 gap-1 px-2 text-sm [&>svg]:shrink-0"
              aria-label={`Receive line ${idx + 1} as ${chosenReceiveOption ? receiveConfigurationOptionLabel(chosenReceiveOption) : "unspecified"}`}
              aria-invalid={!chosenReceiveOption}
              title={chosenReceiveOption ? receiveConfigurationOptionLabel(chosenReceiveOption) : undefined}
              data-testid={`select-receive-as-${idx}`}
            >
              <SelectValue placeholder="Choose…">
                {chosenReceiveOption && receiveTriggerLabel(chosenReceiveOption)}
              </SelectValue>
            </SelectTrigger>
            <SelectContent className="max-w-[min(32rem,calc(100vw-2rem))]">
              {receiveOptions.options.map(option => (
                <SelectItem key={option.variantId} value={String(option.variantId)} className="whitespace-normal break-words">
                  {receiveConfigurationOptionLabel(option)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : (
          <div className="text-xs text-muted-foreground" data-testid={`receive-as-status-${idx}`}>
            {receiveOptions?.status === "error" ? "Couldn't load variants"
              : receiveOptions?.status === "ready" ? "No active variants" : "Loading…"}
          </div>
        )}
        {receiveAsSummary && <div className="ec-po-hint">{receiveAsSummary}</div>}
      </TableCell>

      <TableCell className="ec-po-price">
        <span className="ec-po-caption">Product price</span>
        {hasProduct && <div className="flex items-center gap-1">
          <div className="relative min-w-0 flex-1">
            <span aria-hidden="true" className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-muted-foreground">$</span>
            <Input
              type="text" inputMode="decimal"
              placeholder={view.needsNewPrice ? "New price" : byTotal ? "Enter total" : "Enter price"}
              aria-label={`Line ${idx + 1} ${amountLabel}`}
              data-testid={`input-inline-price-${idx}`}
              className="h-9 pl-5 pr-2 text-right tabular-nums"
              value={priceInputValue(displayed)}
              onChange={event => onChange(inlineQuotePatch(withPriceInput(displayed, event.target.value), line, new Date()))}
            />
          </div>
          <Popover
            open={quotePopoverOpen}
            onOpenChange={handleQuotePopoverOpenChange}
          >
            <PopoverTrigger asChild>
              <Button type="button" variant="ghost" size="icon" className="size-9 shrink-0 text-muted-foreground"
                title="Quote details" aria-label={`Edit vendor quote for line ${idx + 1}`}>
                <SlidersHorizontal className="size-4" />
              </Button>
            </PopoverTrigger>
            <PopoverContent
              align="end"
              collisionPadding={VENDOR_QUOTE_VIEWPORT_MARGIN_PX}
              onWheel={handleVendorQuoteWheel}
              className="w-[min(42rem,calc(100vw-2rem))] max-h-[min(calc(100dvh-2rem),var(--radix-popover-content-available-height))] overflow-y-auto overscroll-contain p-5 [scrollbar-gutter:stable]"
            >
              <div className="space-y-5">
                <div>
                  <div className="font-semibold">Vendor quote</div>
                  <p className="text-xs text-muted-foreground mt-1">
                    Preserve the quote exactly as the supplier issued it. Receiving configuration is separate.
                  </p>
                </div>

                {line.preserveLegacyPricing && (
                  <div className="ec-po-quote-notice space-y-2 text-sm">
                    <p>
                      This legacy line has no recorded quote basis. Review the values below, then select Update quote to confirm them.
                    </p>
                  </div>
                )}

                <PoLinePricingEditor
                  value={quoteEditorPricing}
                  onChange={updateQuoteEditorPricing}
                  receiveConfiguration={modalReceiveConfiguration}
                />
                {hasProduct && !modalReceiveConfiguration && (
                  <p
                    className="ec-po-quote-notice text-xs"
                    data-testid={`receive-as-missing-${idx}`}
                  >
                    Receive As isn't chosen yet. Pick it from the Receive As dropdown on the line; the purchase order can't be saved without it.
                  </p>
                )}

                <div className="border-t pt-4 space-y-3">
                  <div className="space-y-2">
                    <Label>Pricing source</Label>
                    <div className="rounded-md border bg-muted/30 px-3 py-2 text-sm">
                      {pricingSourceLabel(quoteEditorDraft?.pricingSource ?? line.pricingSource)}
                    </div>
                  </div>
                  {quoteEditorPricingEvaluation.normalized ? (
                    <PoLineQuoteMetadataEditor
                      value={quoteEditorMetadata}
                      onChange={updateQuoteEditorMetadata}
                    />
                  ) : (
                    <p className="ec-po-quote-notice text-xs">
                      Enter a valid vendor quote before adding quote reference or validity details.
                    </p>
                  )}
                </div>

                <div className="space-y-2 rounded-md border p-3">
                  <div className="flex items-center gap-2">
                    <Checkbox
                      id={`supplier-price-${line.clientId}`}
                      checked={
                        !!quoteEditorDraft?.catalogWrite &&
                        quoteEditorPricing.basis !== "extended_total"
                      }
                      onCheckedChange={(value) =>
                        updateQuoteEditorCatalogWrite(value === true)
                      }
                      disabled={
                        !quoteEditorPricingEvaluation.normalized ||
                        quoteEditorPricing.basis === "extended_total"
                      }
                    />
                    <Label
                      htmlFor={`supplier-price-${line.clientId}`}
                      className="text-sm cursor-pointer select-none"
                    >
                      Update supplier price with this quote
                    </Label>
                  </div>
                  {quoteEditorDraft?.catalogWrite && quoteEditorPricing.basis !== "extended_total" && (
                    <>
                      {!quoteEditorMetadata.quotedAt && (
                        <p className="text-xs text-destructive ml-6" role="alert">
                          Enter a quote date to save this reusable supplier price.
                        </p>
                      )}
                      <div className="flex items-center gap-2 ml-6">
                        <Checkbox
                          id={`preferred-supplier-${line.clientId}`}
                          checked={quoteEditorDraft.catalogWrite.setPreferred === true}
                          onCheckedChange={(value) =>
                            updateQuoteEditorPreferredSupplier(value === true)
                          }
                        />
                        <Label
                          htmlFor={`preferred-supplier-${line.clientId}`}
                          className="text-sm cursor-pointer select-none text-muted-foreground"
                        >
                          Set as preferred supplier for this product
                        </Label>
                      </div>
                    </>
                  )}
                  {quoteEditorPricing.basis === "extended_total" && (
                    <p className="text-xs text-muted-foreground ml-6">
                      A quantity-specific total remains on this PO and cannot become a reusable supplier price.
                    </p>
                  )}
                </div>

                <div className="sticky bottom-0 z-10 -mx-5 -mb-5 flex flex-col gap-3 border-t bg-popover/95 p-4 backdrop-blur sm:flex-row sm:items-center sm:justify-between">
                  {quoteEditorError ? (
                    <p className="text-sm text-destructive" role="alert">
                      Cannot apply: {quoteEditorError}
                    </p>
                  ) : (
                    <p className="text-sm text-muted-foreground" role="status">
                      Changes are not added to the purchase order until you apply them.
                    </p>
                  )}
                  <div className="flex shrink-0 justify-end gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => handleQuotePopoverOpenChange(false)}
                    >
                      Cancel
                    </Button>
                    <Button
                      type="button"
                      disabled={!quoteEditorDraft || Boolean(quoteEditorError)}
                      onClick={applyQuoteEditorDraft}
                    >
                      {line.hasExplicitPricing || line.preserveLegacyPricing
                        ? "Update quote"
                        : "Apply quote"}
                    </Button>
                  </div>
                </div>
              </div>
            </PopoverContent>
          </Popover>
        </div>}
        {hasProduct && <div className="ec-po-basis" role="group" aria-label={`Line ${idx + 1} price entry`}>
          {modes.map(({ basis, label }) => (
            <Button key={basis} type="button" size="sm" variant="ghost" className="min-h-7 px-1"
              aria-pressed={displayed.basis === basis}
              disabled={basis !== displayed.basis && !viewFor(basis)}
              title={basis === "per_purchase_uom" && pack
                ? `Enter whole packs of ${pack.pieces.toLocaleString("en-US")} pieces`
                : basis === "extended_total" ? "Product total before packaging" : "Price for one piece"}
              onClick={() => { if (basis !== displayed.basis) setPriceSelection({ source: pricingDraft, basis }); }}>
              {label}
            </Button>
          ))}
        </div>}
        {view.needsNewPrice && <p className="ec-po-hint" role="status">
          {formatCents(totalProduct)} kept. Enter a new price to replace the quote.
        </p>}
        {line.preserveLegacyPricing && <p className="ec-po-hint">Review legacy quote</p>}
      </TableCell>

      <TableCell className="ec-po-packaging">
        <span className="ec-po-caption">Packaging total</span>
        <div className="relative min-w-0">
          <span aria-hidden="true" className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-muted-foreground">$</span>
          <PackagingTotalInput
            cents={packaging}
            error={line.packagingError}
            onChange={onChange}
            ariaLabel={`Line ${idx + 1} packaging total`}
          />
        </div>
      </TableCell>

      <TableCell className="ec-po-total">
        <span className="ec-po-caption">Line total</span>
        <div className="ec-po-amount font-semibold tabular-nums" data-testid={`line-total-${idx}`}>
          {lineTotalCents === null ? "—" : formatCents(lineTotalCents)}
        </div>
        {discountCents !== 0 && <p className="ec-po-hint">Discount {formatCents(discountCents)}</p>}
        {taxCents !== 0 && <p className="ec-po-hint">Tax {formatCents(taxCents)}</p>}
      </TableCell>

      <TableCell className="ec-po-remove">
        <Button type="button" variant="ghost" size="icon" onClick={onRemove}
          aria-label={`Remove line ${idx + 1}`} className="text-muted-foreground hover:text-destructive">
          <Trash2 className="size-4" />
        </Button>
      </TableCell>
    </TableRow>
  );
  if (!pieceCosts.length) return inputs;
  return (
    <>
      {inputs}
      <TableRow className="ec-po-cost-row border-border">
        <TableCell colSpan={7}>
          <dl
            className="ec-po-costs"
            aria-label={`Line ${idx + 1} costs per piece`}
            title="Each rate uses the corresponding line amount divided by ordered pieces. The total uses exact cents before rounding."
          >
            {pieceCosts.map(({ label, value }) => (
              <div key={label}>
                <dt>{label} / pc</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
        </TableCell>
      </TableRow>
    </>
  );
}
