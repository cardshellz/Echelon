import { insertAuditEventSql } from "../../../infrastructure/transactional-audit";
import { recordShipmentCostRevisions } from "./shipment-cost-revisions";
import { chargeIdentityConflicts } from "../domain/charge-identity";
import { fixedChargeMethods } from "@shared/procurement/charge-allocation-policy";
import { costFingerprint } from "../../inventory/cost-evidence-values.api";
import {
  type PoLandedCostRecord,
  type PoLandedCostCreateInput,
  poLandedCostCreateSchema,
  poLandedCostDeleteSchema,
  poLandedCostPatchSchema,
  poLandedCostsResponseSchema,
  type PoLandedCostsResponse,
} from "@shared/procurement/po-landed-cost";
import { COGSService } from "../../inventory/cogs.service.api";
import {
  applyCostRevision,
  costInteger,
  lockInventoryCostGraph,
  type CostApplicationOptions,
  type CostComponentWriter,
  type CostEvidenceTransaction,
  type CostRevisionApplicationResult,
  type RecordedCostRevision,
} from "../../inventory/cost-application-public.api";
import { recordCostRevision } from "../infrastructure/cost-source-revision.repository";
import {
  allocatePoLandedCostsAcrossLines,
  buildPoLandedCostRevisionInputs,
} from "../domain/po-landed-cost-allocation";
import {
  deletePoLandedCostRecord,
  hasActiveInboundShipmentForPo,
  hasPoLandedCostsTable,
  insertPoLandedCostRecord,
  linkedFreightShipments,
  lockPurchaseOrderForLandedCosts,
  readPoIdForPurchaseOrderLine,
  readPoLandedCostRecords,
  readPoProductLinesForLandedCosts,
  readPurchaseOrderHeaderForLandedCosts,
  updatePoLandedCostRecord,
} from "../infrastructure/po-landed-cost.repository";

export class PoLandedCostError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number = 400,
    public readonly code: string = "PO_LANDED_COST_ERROR",
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "PoLandedCostError";
  }
}

type TransactionalDb = CostEvidenceTransaction & {
  transaction<T>(fn: (tx: CostEvidenceTransaction) => Promise<T>): Promise<T>;
};

export async function recordPoLandedCostRevisionForLine(
  tx: CostEvidenceTransaction,
  purchaseOrderId: number,
  purchaseOrderLineId: number,
  actorId: string,
  now: Date,
): Promise<RecordedCostRevision | null> {
  if (!(await hasPoLandedCostsTable(tx))) return null;
  // A link cannot cancel a PO-level bill. Shipment receipts also use this
  // revision, but distribute it over the purchase interval exactly once.
  const charges = await readPoLandedCostRecords(tx, purchaseOrderId);
  if (charges.length === 0) return null;
  const lines = await readPoProductLinesForLandedCosts(tx, purchaseOrderId);
  const proposals = buildPoLandedCostRevisionInputs(purchaseOrderId, lines, charges);
  const matching = proposals.find((p) => p.lineId === purchaseOrderLineId);
  if (!matching) return null;
  return recordCostRevision(tx, matching.input, actorId, now, matching.sourceEvidence);
}

export async function reconcilePoLandedCostForLine(
  tx: CostEvidenceTransaction,
  purchaseOrderLineId: number,
  writer: CostComponentWriter,
  actorId: string,
  now: Date,
  options: CostApplicationOptions = {},
): Promise<{ revision: RecordedCostRevision; application: CostRevisionApplicationResult } | null> {
  if (!(await hasPoLandedCostsTable(tx))) return null;
  const purchaseOrderId = await readPoIdForPurchaseOrderLine(tx, purchaseOrderLineId);
  if (purchaseOrderId === null) return null;
  const revision = await recordPoLandedCostRevisionForLine(
    tx,
    purchaseOrderId,
    purchaseOrderLineId,
    actorId,
    now,
  );
  if (!revision) return null;
  const application = await applyCostRevision(tx, revision, writer, actorId, now, options);
  return { revision, application };
}

async function applyAllPoLandedCostRevisionsInTx(
  tx: CostEvidenceTransaction,
  purchaseOrderId: number,
  actorId: string,
  now: Date,
  linkedShipments: readonly number[] = [],
): Promise<{
  lotsUpdated: number;
  cogsRowsUpdated: number;
  totalCogsDeltaCents: number;
  costApplications: CostRevisionApplicationResult[];
}> {
  const lines = await readPoProductLinesForLandedCosts(tx, purchaseOrderId);
  if (lines.length === 0) {
    return { lotsUpdated: 0, cogsRowsUpdated: 0, totalCogsDeltaCents: 0, costApplications: [] };
  }
  const charges = await readPoLandedCostRecords(tx, purchaseOrderId);
  const proposals = buildPoLandedCostRevisionInputs(purchaseOrderId, lines, charges);
  const writer = new COGSService(tx as any);
  const costApplications: CostRevisionApplicationResult[] = [];
  for (const proposal of proposals) {
    const revision = await recordCostRevision(
      tx,
      proposal.input,
      actorId,
      now,
      proposal.sourceEvidence,
    );
    const application = await applyCostRevision(tx, revision, writer, actorId, now);
    costApplications.push(application);
  }
  // A direct bill is owned by the PO even after assignment. Recompute only
  // that order's shipment roots. Other orders sharing the load remain untouched.
  for (const shipmentId of linkedShipments) {
    const { revisions } = await recordShipmentCostRevisions(tx, shipmentId, actorId, now, { purchaseOrderId });
    for (const revision of revisions) {
      costApplications.push(await applyCostRevision(tx, revision, writer, actorId, now));
    }
  }
  return {
    lotsUpdated: costApplications.reduce((sum, r) => sum + r.lotsUpdated, 0),
    cogsRowsUpdated: costApplications.reduce((sum, r) => sum + r.cogsRowsUpdated, 0),
    totalCogsDeltaCents: costInteger(
      costApplications
        .reduce((sum, r) => sum + BigInt(r.totalCogsDeltaCents), BigInt(0))
        .toString(),
      "totalCogsDeltaCents",
      -Number.MAX_SAFE_INTEGER,
    ),
    costApplications,
  };
}

// Enforce today's policy on the proposed bill only. Historical allocations
// retain their recorded basis until an operator reviews a correction.
function validateProposedCharge(records: readonly PoLandedCostRecord[], input: PoLandedCostCreateInput, excludeId?: number) {
  const fixed = fixedChargeMethods[input.costType];
  if (fixed && input.allocationMethod !== fixed) {
    const method = fixed === "by_value" ? "product value" : "an equal split across lines";
    throw new PoLandedCostError(
      `Allocate ${input.costType.replaceAll("_", " ")} using ${method}.`,
      422, "PO_CHARGE_METHOD_FIXED", { costType: input.costType, requiredMethod: fixed },
    );
  }
  const duplicate = records.find(charge => charge.id !== excludeId && chargeIdentityConflicts(
    { ...charge, reference: charge.invoiceNumber }, { ...input, reference: input.invoiceNumber },
  ));
  if (duplicate) throw new PoLandedCostError(
    "This bill may already be recorded. Review the existing charge or provide distinct bill references.",
    409, "PO_CHARGE_DUPLICATE", { chargeId: duplicate.id });
}

function editableCharge(records: readonly PoLandedCostRecord[], id: number): PoLandedCostRecord {
  const row = records.find(charge => charge.id === id);
  if (!row) throw new PoLandedCostError("PO landed cost charge not found.", 404, "CHARGE_NOT_FOUND");
  if (row.vendorInvoiceId !== null) throw new PoLandedCostError("Review this invoice-linked bill in Accounts Payable.", 409, "PO_CHARGE_AP_OWNED");
  return row;
}

async function auditCharge(tx: CostEvidenceTransaction, actor: string, timestamp: Date,
  before: PoLandedCostRecord | null, after: PoLandedCostRecord | null) {
  const charge = after ?? before;
  if (!charge) throw new Error("Missing charge audit identity");
  await insertAuditEventSql(tx, {
    timestamp, actor, action: "procurement.po_charge." + (!before ? "created" : after ? "updated" : "removed"),
    target: "po_charge:" + charge.id, changesJson: JSON.stringify({ before, after }),
    contextJson: JSON.stringify({ purchaseOrderId: charge.purchaseOrderId }),
  });
}

export function createPoLandedCostService(
  db: TransactionalDb,
  clock: () => Date = () => new Date(),
) {
  async function getPoLandedCosts(purchaseOrderId: number): Promise<PoLandedCostsResponse> {
    costInteger(purchaseOrderId, "purchaseOrderId", 1);
    return db.transaction(async (tx) => {
      const po = await readPurchaseOrderHeaderForLandedCosts(tx, purchaseOrderId);
      if (!po) {
        throw new PoLandedCostError("Purchase order not found.", 404, "PO_NOT_FOUND");
      }
      if (po.currency !== "USD") {
        throw new PoLandedCostError("PO landed costs require a USD purchase order.", 409, "PO_CURRENCY_UNSUPPORTED");
      }
      const shipmentInfo = await hasActiveInboundShipmentForPo(tx, purchaseOrderId);
      const charges = await readPoLandedCostRecords(tx, purchaseOrderId);
      const lines = await readPoProductLinesForLandedCosts(tx, purchaseOrderId);
      const allocated = allocatePoLandedCostsAcrossLines(purchaseOrderId, lines, charges);
      return poLandedCostsResponseSchema.parse({
        purchaseOrderId,
        currency: "USD",
        hasActiveInboundShipment: shipmentInfo.hasShipment,
        totalCents: allocated.totalCents,
        freightCents: allocated.freightCents,
        dutyCents: allocated.dutyCents,
        otherCents: allocated.otherCents,
        charges,
        pendingChargeIds: allocated.pendingChargeIds,
        lineAllocations: allocated.lineAllocations,
      });
    });
  }

  async function previewPoLandedCost(purchaseOrderId: number, rawBody: unknown) {
    const parsed = poLandedCostCreateSchema.safeParse(rawBody);
    if (!parsed.success) throw new PoLandedCostError("Review the amount and allocation method.", 400, "PO_LANDED_COST_INPUT_INVALID");
    return db.transaction(async tx => {
      await lockInventoryCostGraph(tx);
      const po = await lockPurchaseOrderForLandedCosts(tx, purchaseOrderId);
      if (!po || po.status === "cancelled" || po.currency !== "USD") {
        throw new PoLandedCostError("Review the purchase order and its currency.", 409, "PO_UNAVAILABLE");
      }
      const charges = await readPoLandedCostRecords(tx, purchaseOrderId);
      validateProposedCharge(charges, parsed.data);
      const lines = await readPoProductLinesForLandedCosts(tx, purchaseOrderId);
      if (!lines.length) throw new PoLandedCostError("Add a product line first.", 409, "PO_NO_PRODUCT_LINES");
      const allocated = allocatePoLandedCostsAcrossLines(purchaseOrderId, lines, [{ id: 1, ...parsed.data }]);
      return { version: costFingerprint({ lines, input: parsed.data, charges }), pending: allocated.pendingChargeIds.length > 0,
        lines: allocated.lineAllocations.map(line => ({ lineId: line.purchaseOrderLineId, sku: line.sku, cents: line.totalAllocatedCents })) };
    });
  }

  async function addPoLandedCost(
    purchaseOrderId: number,
    rawBody: unknown,
    actorId: string,
    previewVersion?: string,
  ): Promise<PoLandedCostsResponse & { revaluation: { lotsUpdated: number; cogsRowsUpdated: number; totalCogsDeltaCents: number } }> {
    costInteger(purchaseOrderId, "purchaseOrderId", 1);
    if (!actorId || !actorId.trim()) {
      throw new PoLandedCostError("An authenticated user is required.", 401, "ACTOR_REQUIRED");
    }
    const parsedInput = poLandedCostCreateSchema.safeParse(rawBody);
    if (!parsedInput.success) {
      throw new PoLandedCostError(
        parsedInput.error.issues[0]?.message ?? "Invalid landed cost input.",
        400,
        "PO_LANDED_COST_INPUT_INVALID",
        { issues: parsedInput.error.issues },
      );
    }
    const input = parsedInput.data;
    const now = clock();

    return db.transaction(async (tx) => {
      await lockInventoryCostGraph(tx);
      const po = await lockPurchaseOrderForLandedCosts(tx, purchaseOrderId);
      if (!po) {
        throw new PoLandedCostError("Purchase order not found.", 404, "PO_NOT_FOUND");
      }
      if (po.status === "cancelled") {
        throw new PoLandedCostError("Cannot add landed costs to a cancelled purchase order.", 409, "PO_CANCELLED");
      }
      if (po.currency !== "USD") {
        throw new PoLandedCostError("PO landed costs require a USD purchase order.", 409, "PO_CURRENCY_UNSUPPORTED");
      }
      const shipmentInfo = await hasActiveInboundShipmentForPo(tx, purchaseOrderId);
      if (shipmentInfo.hasShipment) {
        throw new PoLandedCostError(
          `This PO is linked to Inbound Shipment ${shipmentInfo.firstShipmentNumber || `#${shipmentInfo.firstShipmentId}`}. Attach freight or duty charges to that shipment so container allocations stay synchronized.`,
          409,
          "PO_HAS_ACTIVE_SHIPMENT",
          {
            shipmentId: shipmentInfo.firstShipmentId,
            shipmentNumber: shipmentInfo.firstShipmentNumber,
          },
        );
      }

      const lines = await readPoProductLinesForLandedCosts(tx, purchaseOrderId);
      if (lines.length === 0) {
        throw new PoLandedCostError("Add at least one product line to this PO before recording landed costs.", 409, "PO_NO_PRODUCT_LINES");
      }

      const existing = await readPoLandedCostRecords(tx, purchaseOrderId);
      validateProposedCharge(existing, input);
      if (previewVersion && previewVersion !== costFingerprint({ lines, input, charges: existing })) {
        throw new PoLandedCostError("The allocation changed. Review it again.", 409, "CHARGE_PREVIEW_STALE");
      }
      const inserted = await insertPoLandedCostRecord(tx, purchaseOrderId, input, actorId, now);
      await auditCharge(tx, actorId, now, null, inserted);
      const revaluation = await applyAllPoLandedCostRevisionsInTx(tx, purchaseOrderId, actorId, now);
      const charges = await readPoLandedCostRecords(tx, purchaseOrderId);
      const allocated = allocatePoLandedCostsAcrossLines(purchaseOrderId, lines, charges);

      return {
        ...poLandedCostsResponseSchema.parse({
          purchaseOrderId,
          currency: "USD",
          hasActiveInboundShipment: false,
          totalCents: allocated.totalCents,
          freightCents: allocated.freightCents,
          dutyCents: allocated.dutyCents,
          otherCents: allocated.otherCents,
          charges,
          pendingChargeIds: allocated.pendingChargeIds,
          lineAllocations: allocated.lineAllocations,
        }),
        revaluation: {
          lotsUpdated: revaluation.lotsUpdated,
          cogsRowsUpdated: revaluation.cogsRowsUpdated,
          totalCogsDeltaCents: revaluation.totalCogsDeltaCents,
        },
      };
    });
  }

  async function planPoLandedChange(tx: CostEvidenceTransaction, purchaseOrderId: number, chargeId: number, rawBody: unknown) {
    const patch = poLandedCostPatchSchema.safeParse(rawBody);
    if (!patch.success) throw new PoLandedCostError("Review the charge fields.", 400, "PO_LANDED_COST_INPUT_INVALID");
    const po = await lockPurchaseOrderForLandedCosts(tx, purchaseOrderId);
    if (!po) throw new PoLandedCostError("Purchase order not found.", 404, "PO_NOT_FOUND");
    if (po.status === "cancelled" || po.currency !== "USD") {
      throw new PoLandedCostError("Review the purchase order status and currency.", 409, "PO_UNAVAILABLE");
    }
    const shipments = await linkedFreightShipments(tx, purchaseOrderId);
    if (shipments.length && Object.keys(patch.data).some(key => key !== "allocationMethod")) {
      throw new PoLandedCostError("Only the allocation method can change on a linked direct charge.", 409, "PO_HAS_ACTIVE_SHIPMENT");
    }
    const charges = await readPoLandedCostRecords(tx, purchaseOrderId);
    const before = editableCharge(charges, chargeId);
    const candidate = { ...before, ...patch.data };
    validateProposedCharge(charges, candidate, chargeId);
    const lines = await readPoProductLinesForLandedCosts(tx, purchaseOrderId);
    if (!lines.length) throw new PoLandedCostError("Add a product line first.", 409, "PO_NO_PRODUCT_LINES");
    const allocated = allocatePoLandedCostsAcrossLines(purchaseOrderId, lines, [candidate]);
    return { before, patch: patch.data, shipments, preview: {
      version: costFingerprint({ chargeId, lines, charges, patch: patch.data, shipments }),
      pending: allocated.pendingChargeIds.length > 0,
      lines: allocated.lineAllocations.map(line => ({ lineId: line.purchaseOrderLineId, sku: line.sku, cents: line.totalAllocatedCents })),
    } };
  }

  async function previewPoLandedChange(purchaseOrderId: number, chargeId: number, rawBody: unknown) {
    return db.transaction(async tx => {
      await lockInventoryCostGraph(tx);
      return (await planPoLandedChange(tx, purchaseOrderId, chargeId, rawBody)).preview;
    });
  }

  async function updatePoLandedCost(
    purchaseOrderId: number,
    chargeId: number,
    rawBody: unknown,
    actorId: string,
    previewVersion?: string,
  ): Promise<PoLandedCostsResponse & { revaluation: { lotsUpdated: number; cogsRowsUpdated: number; totalCogsDeltaCents: number } }> {
    costInteger(purchaseOrderId, "purchaseOrderId", 1);
    costInteger(chargeId, "chargeId", 1);
    if (!actorId || !actorId.trim()) {
      throw new PoLandedCostError("An authenticated user is required.", 401, "ACTOR_REQUIRED");
    }
    const now = clock();
    return db.transaction(async (tx) => {
      await lockInventoryCostGraph(tx);
      const { before, patch, shipments, preview } = await planPoLandedChange(tx, purchaseOrderId, chargeId, rawBody);
      if (previewVersion !== preview.version) {
        throw new PoLandedCostError("The bill or product data changed. Review the split again.", 409, "CHARGE_PREVIEW_STALE");
      }
      if (patch.allocationMethod && preview.pending) {
        throw new PoLandedCostError("Supply the missing data or choose another method.", 409, "ALLOCATION_BASIS_MISSING");
      }
      const updated = await updatePoLandedCostRecord(tx, purchaseOrderId, chargeId, patch, now);
      if (!updated) {
        throw new PoLandedCostError("PO landed cost charge not found.", 404, "CHARGE_NOT_FOUND");
      }
      await auditCharge(tx, actorId, now, before, updated);

      const revaluation = await applyAllPoLandedCostRevisionsInTx(tx, purchaseOrderId, actorId, now, shipments);
      const lines = await readPoProductLinesForLandedCosts(tx, purchaseOrderId);
      const charges = await readPoLandedCostRecords(tx, purchaseOrderId);
      const allocated = allocatePoLandedCostsAcrossLines(purchaseOrderId, lines, charges);

      return {
        ...poLandedCostsResponseSchema.parse({
          purchaseOrderId,
          currency: "USD",
          hasActiveInboundShipment: shipments.length > 0,
          totalCents: allocated.totalCents,
          freightCents: allocated.freightCents,
          dutyCents: allocated.dutyCents,
          otherCents: allocated.otherCents,
          charges,
          pendingChargeIds: allocated.pendingChargeIds,
          lineAllocations: allocated.lineAllocations,
        }),
        revaluation: {
          lotsUpdated: revaluation.lotsUpdated,
          cogsRowsUpdated: revaluation.cogsRowsUpdated,
          totalCogsDeltaCents: revaluation.totalCogsDeltaCents,
        },
      };
    });
  }

  async function removePoLandedCost(
    purchaseOrderId: number,
    chargeId: number,
    actorId: string,
    rawBody: unknown,
  ): Promise<PoLandedCostsResponse & { revaluation: { lotsUpdated: number; cogsRowsUpdated: number; totalCogsDeltaCents: number } }> {
    costInteger(purchaseOrderId, "purchaseOrderId", 1);
    costInteger(chargeId, "chargeId", 1);
    if (!actorId || !actorId.trim()) {
      throw new PoLandedCostError("An authenticated user is required.", 401, "ACTOR_REQUIRED");
    }
    const request = poLandedCostDeleteSchema.safeParse(rawBody);
    if (!request.success) {
      throw new PoLandedCostError("Review the saved charge before removing it.", 400, "PO_CHARGE_VERSION_REQUIRED");
    }
    const now = clock();

    return db.transaction(async (tx) => {
      await lockInventoryCostGraph(tx);
      const po = await lockPurchaseOrderForLandedCosts(tx, purchaseOrderId);
      if (!po) {
        throw new PoLandedCostError("Purchase order not found.", 404, "PO_NOT_FOUND");
      }
      const before = editableCharge(await readPoLandedCostRecords(tx, purchaseOrderId), chargeId);
      if (before.updatedAt !== request.data.expectedUpdatedAt) {
        throw new PoLandedCostError("This charge changed. Reload and review it before removing it.", 409, "PO_CHARGE_CHANGED");
      }
      if (po.status === "cancelled" || (await hasActiveInboundShipmentForPo(tx, purchaseOrderId)).hasShipment) {
        throw new PoLandedCostError("Review the existing charge before removing costs from a linked or cancelled order.", 409, "PO_CHARGE_SCOPE_LOCKED");
      }
      const deleted = await deletePoLandedCostRecord(tx, purchaseOrderId, chargeId);
      if (!deleted) {
        throw new PoLandedCostError("PO landed cost charge not found.", 404, "CHARGE_NOT_FOUND");
      }
      await auditCharge(tx, actorId, now, before, null);

      const revaluation = await applyAllPoLandedCostRevisionsInTx(tx, purchaseOrderId, actorId, now);
      const lines = await readPoProductLinesForLandedCosts(tx, purchaseOrderId);
      const charges = await readPoLandedCostRecords(tx, purchaseOrderId);
      const allocated = allocatePoLandedCostsAcrossLines(purchaseOrderId, lines, charges);

      return {
        ...poLandedCostsResponseSchema.parse({
          purchaseOrderId,
          currency: "USD",
          hasActiveInboundShipment: false,
          totalCents: allocated.totalCents,
          freightCents: allocated.freightCents,
          dutyCents: allocated.dutyCents,
          otherCents: allocated.otherCents,
          charges,
          pendingChargeIds: allocated.pendingChargeIds,
          lineAllocations: allocated.lineAllocations,
        }),
        revaluation: {
          lotsUpdated: revaluation.lotsUpdated,
          cogsRowsUpdated: revaluation.cogsRowsUpdated,
          totalCogsDeltaCents: revaluation.totalCogsDeltaCents,
        },
      };
    });
  }

  return {
    getPoLandedCosts,
    previewPoLandedCost,
    previewPoLandedChange,
    addPoLandedCost,
    updatePoLandedCost,
    removePoLandedCost,
  };
}
