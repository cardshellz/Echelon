import { z } from "zod";
import { receiptSegmentCost, receiptCostSegmentSchema } from "./receipt-cost-segments";

/** Mills are 1/100 of a cent in the existing inventory owners. */
export const COST_COMPONENTS = ["product", "packaging", "landed"] as const;
export const COST_SOURCE_EVIDENCE_STATES = ["estimated", "confirmed", "unknown", "review_required"] as const;
export const COST_APPLICATION_STATES = ["pending", "applied", "retry_required", "review_required"] as const;
export const COST_READINESS_STATES = [
  "estimated", "awaiting_source", "ready_to_apply", "applied", "retry_required", "review_required",
] as const;

const POSTGRES_INTEGER_MAX = 2_147_483_647;
const MAX_SOURCE_REFERENCES = 1_000;
const resourceId = z.number().int().positive().max(POSTGRES_INTEGER_MAX);
const positiveInteger = z.number().int().positive().safe();
const nonnegativeInteger = z.number().int().nonnegative().safe();

// Never coerce JSON strings, booleans or null into an economic amount. Negative
// source credits remain negative; compatibility with a posting owner is separate.
export const costMillsSchema = z.number().int().safe();
export const costComponentSchema = z.enum(COST_COMPONENTS);
export const costFingerprintSchema = z.string().regex(/^[0-9a-f]{64}$/);
export const costCurrencySchema = z.string().regex(/^[A-Z]{3}$/);
/** Financial amount retained for an unexplained historical quantity. It is not
 * an inventory addition, write-off or a second charge to a customer order. */
export const unresolvedCostQuantitySchema = z.object({
  inventoryLotId: resourceId,
  allocationId: positiveInteger,
  lotNumber: z.string().min(1).max(200),
  originalQuantity: positiveInteger,
  onHandQuantityAtReview: nonnegativeInteger,
  recordedOutflowQuantityAtReview: nonnegativeInteger,
  quantity: positiveInteger,
  component: costComponentSchema,
  amountMills: nonnegativeInteger,
}).strict().superRefine((value, context) => {
  if (![value.originalQuantity, value.onHandQuantityAtReview, value.recordedOutflowQuantityAtReview, value.quantity].every(Number.isSafeInteger)) return;
  if (BigInt(value.originalQuantity) !== BigInt(value.onHandQuantityAtReview)
    + BigInt(value.recordedOutflowQuantityAtReview) + BigInt(value.quantity)) {
    context.addIssue({ code: "custom", message: "Unresolved quantity must reconcile to its recorded snapshot" });
  }
});
export type UnresolvedCostQuantity = z.infer<typeof unresolvedCostQuantitySchema>;
export const costIssueSchema = z.object({
  code: z.string().regex(/^[A-Z][A-Z0-9_]{0,99}$/),
  message: z.string().trim().min(1).max(2_000),
  unresolvedQuantity: unresolvedCostQuantitySchema.optional(),
  costLinksAlreadyReviewed: z.literal(true).optional(),
  orderCostReview: z.object({
    orderId: resourceId,
    orderCostId: resourceId,
    inventoryLotId: resourceId,
    quantity: nonnegativeInteger,
    status: z.string().nullable(),
  }).strict().optional(),
}).strict();

export const costSourceScopeSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("purchase_order_line"),
    purchaseOrderId: resourceId,
    purchaseOrderLineId: resourceId,
  }).strict(),
  z.object({
    kind: z.literal("shipment_line"),
    purchaseOrderId: resourceId,
    purchaseOrderLineId: resourceId,
    inboundShipmentId: resourceId,
    inboundShipmentLineId: resourceId,
  }).strict(),
]);

export const costSourceReferenceSchema = z.object({
  kind: z.enum(["purchase_order_line", "vendor_invoice_line", "supplier_credit_line", "shipment_cost", "manual_override"]),
  documentId: resourceId,
  lineId: resourceId,
  // The source owner fingerprints the captured immutable economic inputs. A
  // mutable row ID, timestamp, or equal numeric price is not a source version.
  version: costFingerprintSchema,
}).strict();

export const costManualOverrideSchema = z.object({
  actorId: z.string().trim().min(1).max(200),
  reason: z.string().trim().min(1).max(2_000),
  recordedAt: z.string().datetime({ offset: true }),
}).strict();

/** An explicit disposition, never a zero denominator passed to a unit allocator.
 * The inventory owner separately proves that these goods were never recognized. */
export const costInventoryEffectSchema = z.object({
  kind: z.literal("none"),
  reason: z.literal("full_quarantine_return"),
  returnedBasePieces: positiveInteger,
  returns: z.array(z.object({
    supplierCreditLineId: resourceId,
    returnDispositionId: resourceId,
    observationId: resourceId,
    receivingLineId: resourceId,
    quantity: positiveInteger,
    unitsPerVariant: positiveInteger,
  }).strict()).min(1).max(MAX_SOURCE_REFERENCES),
}).strict().superRefine((effect, context) => {
  if (!Number.isSafeInteger(effect.returnedBasePieces)
    || effect.returns.some(row => !Number.isSafeInteger(row.quantity) || !Number.isSafeInteger(row.unitsPerVariant))) return;
  if (new Set(effect.returns.map(row => row.supplierCreditLineId)).size !== effect.returns.length
    || effect.returns.reduce((sum, row) => sum + BigInt(row.quantity) * BigInt(row.unitsPerVariant), BigInt(0)) !== BigInt(effect.returnedBasePieces)) {
    context.addIssue({ code: "custom", message: "Returned source identities and exact base-piece quantity must reconcile" });
  }
});
export const costInventoryEffectProofSchema = z.object({
  contractVersion: z.literal(1),
  purchaseOrderLineId: resourceId,
  inventoryEffect: costInventoryEffectSchema,
  evidenceFingerprint: costFingerprintSchema,
}).strict();
export type CostInventoryEffect = z.infer<typeof costInventoryEffectSchema>;
export type CostInventoryEffectProof = z.infer<typeof costInventoryEffectProofSchema>;

export const costSourceRevisionSchema = z.object({
  contractVersion: z.literal(1),
  revision: positiveInteger,
  fingerprint: costFingerprintSchema,
  component: costComponentSchema,
  scope: costSourceScopeSchema,
  sources: z.array(costSourceReferenceSchema).min(1).max(MAX_SOURCE_REFERENCES),
  // Unknown historical currency is readable, but cannot be applied as USD.
  currency: costCurrencySchema.nullable(),
  totalMills: costMillsSchema.nullable(),
  // The exact extended amount belongs to this many base pieces, not cartons or
  // today's catalog variant factor. Unknown history must retain null.
  basePieces: nonnegativeInteger.nullable(),
  // A shipment can cover only part of a PO. Its own denominator cannot be
  // used to distribute the PO's entire freight bill a second time.
  directLanded: z.object({
    fingerprint: costFingerprintSchema,
    totalMills: nonnegativeInteger,
    basePieces: positiveInteger,
  }).strict().optional(),
  receiptCostSegments: z.array(receiptCostSegmentSchema).min(1).max(2001).optional(),
  inventoryEffect: costInventoryEffectSchema.optional(),
  evidence: z.enum(COST_SOURCE_EVIDENCE_STATES),
  packagingTreatment: z.enum(["separate", "included_in_product", "combined", "not_applicable", "unknown"]),
  issue: costIssueSchema.nullable(),
  manualOverride: costManualOverrideSchema.nullable(),
}).strict().superRefine((source, context) => {
  if (source.directLanded && (source.component !== "landed" || source.scope.kind !== "shipment_line" || source.currency !== "USD")) {
    context.addIssue({ code: "custom", message: "Direct freight can only supplement a USD shipment allocation." });
  }
  if (source.receiptCostSegments) {
    if (source.scope.kind !== "purchase_order_line" || source.component === "landed" || source.inventoryEffect
      || source.totalMills === null || source.basePieces === null || !Number.isSafeInteger(source.basePieces)) {
      context.addIssue({ code: "custom", message: "Receipt cost intervals require a supported supplier source." });
    } else {
      try {
        const amount = receiptSegmentCost(source.receiptCostSegments, 0, source.basePieces);
        if (amount.totalMills !== source.totalMills || (source.evidence === "confirmed") !== (amount.provisionalPieces === 0))
          context.addIssue({ code: "custom", message: "Receipt costs must conserve the exact total and provisional coverage." });
      } catch { context.addIssue({ code: "custom", message: "Receipt cost intervals must cover the complete source exactly once." }); }
    }
  }
  if (source.inventoryEffect) {
    const returnSourceIds = new Set(source.sources.filter(row => row.kind === "supplier_credit_line").map(row => row.lineId));
    if (source.scope.kind !== "purchase_order_line" || source.component === "landed"
      || source.evidence !== "confirmed" || source.currency !== "USD" || source.totalMills !== 0 || source.basePieces !== 0
      || source.issue !== null || source.manualOverride !== null
      || !source.sources.some(row => row.kind === "vendor_invoice_line")
      || source.sources.some(row => row.kind !== "vendor_invoice_line" && row.kind !== "supplier_credit_line")
      || source.inventoryEffect.returns.some(row => !returnSourceIds.has(row.supplierCreditLineId))) {
      context.addIssue({ code: "custom", message: "No-inventory-effect evidence requires exact, fully credited invoice sources and zero amount and quantity" });
    }
  } else if (source.basePieces === 0) {
    context.addIssue({ code: "custom", path: ["basePieces"], message: "An allocatable source requires a positive base-piece denominator" });
  }
  const knownAmount = source.evidence === "estimated" || source.evidence === "confirmed";
  if (knownAmount && (source.totalMills === null || source.basePieces === null)) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: source.totalMills === null ? ["totalMills"] : ["basePieces"],
      message: "Estimated or confirmed evidence requires an explicit amount and base-piece denominator",
    });
  }
  if ((source.evidence === "unknown" || source.evidence === "review_required") && source.issue === null) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["issue"],
      message: "Unresolved source evidence requires an actionable reason",
    });
  }
  const hasManualSource = source.sources.some((reference) => reference.kind === "manual_override");
  if (hasManualSource !== (source.manualOverride !== null)) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["manualOverride"],
      message: "A manual override requires both a versioned source and explicit actor, reason, and time",
    });
  }
  const sourceKeys = new Set<string>();
  for (const [index, reference] of source.sources.entries()) {
    const key = `${reference.kind}:${reference.documentId}:${reference.lineId}`;
    if (sourceKeys.has(key)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["sources", index],
        message: "A source line can appear only once in a revision",
      });
    }
    sourceKeys.add(key);
  }
});

export const costApplicationEvidenceSchema = z.object({
  inventoryLotId: resourceId,
  component: costComponentSchema,
  sourceRevision: positiveInteger,
  sourceFingerprint: costFingerprintSchema,
  applicationVersion: nonnegativeInteger,
  state: z.enum(COST_APPLICATION_STATES),
  issue: costIssueSchema.nullable(),
}).strict().superRefine((application, context) => {
  if (application.state === "applied" && application.applicationVersion === 0) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["applicationVersion"], message: "Applied evidence requires a persisted positive application version" });
  }
  if ((application.state === "retry_required" || application.state === "review_required") && application.issue === null) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["issue"], message: "An unsuccessful application requires an actionable reason" });
  }
});

export const costReadinessSchema = z.object({
  state: z.enum(COST_READINESS_STATES),
  sourceEvidence: z.enum(COST_SOURCE_EVIDENCE_STATES),
  applicationState: z.enum(["not_requested", ...COST_APPLICATION_STATES]),
  currentRevisionApplied: z.boolean(),
  issues: z.array(costIssueSchema),
}).strict();

export const costComponentAmountsSchema = z.object({
  productMills: costMillsSchema,
  packagingMills: costMillsSchema,
  landedMills: costMillsSchema,
}).strict();

export type CostComponent = z.infer<typeof costComponentSchema>;
export type CostSourceScope = z.infer<typeof costSourceScopeSchema>;
export type CostSourceReference = z.infer<typeof costSourceReferenceSchema>;
export type CostSourceRevision = z.infer<typeof costSourceRevisionSchema>;
export type CostApplicationEvidence = z.infer<typeof costApplicationEvidenceSchema>;
export type CostIssue = z.infer<typeof costIssueSchema>;
export type CostReadiness = z.infer<typeof costReadinessSchema>;
export type CostComponentAmounts = z.infer<typeof costComponentAmountsSchema>;
