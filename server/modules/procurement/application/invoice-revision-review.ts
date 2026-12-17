import { sql } from "drizzle-orm";
import { invoiceRevisionContextSchema, invoiceRevisionPreviewSchema, type InvoiceRevisionInput } from "@shared/procurement/invoice-revision";
import { lockInventoryCostGraph, costFingerprint } from "../../inventory/cost-evidence.repository.api";
import { readPurchaseApprovalActor } from "../../identity/purchase-approval-authority.api";
import { hasQuantityAmendmentAuthority } from "../domain/po-quantity-amendment.policy";
import { readCommandAuthorityActor } from "../../identity/command-authority.api";
import { billTotals, chargeBlock, InvoiceRevisionError, reviewInvoiceRevision } from "../domain/invoice-revision";
import { appendRevision, readRevisionBill, revisionHistory, revisionSnapshot, writeRevisedInvoiceLines } from "../infrastructure/invoice-revision.repository";
import type { AmendmentTransaction } from "../infrastructure/po-quantity-amendment.repository";
import { readShipmentBillingOwnership } from "../infrastructure/shipment-billing-ownership.repository";
import { recalculateCorrectedInvoiceFinancialsInTransaction } from "./ap-ledger.service";
import {
  PaymentCorrectionError, planPaymentCorrection, recordCorrectedPayments, voidPaymentForCorrection, type PaymentCorrectionReview,
} from "./payment-correction.service";
import {
  applyShipmentChargeRevision, readShipmentChargeRevisionSource, refreshShipmentChargeRevision,
  ShipmentChargeRevisionError, type ShipmentChargeRevisionSource,
} from "./shipment-charge-revision.service";
import type { ShipmentTrackingService } from "./shipment-tracking.service";
import { isAgentAccount, workspaceIdentity } from "./workspace/authority";

export type RevisionCosting = Pick<ShipmentTrackingService, "refreshChargeRevisionInTransaction">;

const chargePermission = "A current Administrator with purchasing approval must review changes to shipment charges.";

export async function authorizeRevision(tx: AmendmentTransaction, actorId: string, lock: boolean, changesCharges: boolean) {
  if (!actorId || actorId !== actorId.trim() || actorId.length > 100 || isAgentAccount(actorId)
    || workspaceIdentity(actorId).actorType !== "user") {
    throw new InvoiceRevisionError("REVISION_STAFF_REQUIRED", "A staff approver must review the invoice.", 403);
  }
  const actor = await readCommandAuthorityActor(tx, actorId, { lock });
  if (!actor.active || actor.userId !== actorId
      || !["purchasing:view", "purchasing:edit", "purchasing:approve"].every(grant => actor.permissions.includes(grant))) {
    throw new InvoiceRevisionError("REVISION_APPROVER_REQUIRED", "A purchasing approver with edit access must review this invoice.", 403);
  }
  // Use the same persisted authority as freight-invoice-costs and shipment
  // editing. Granting an AP payment role alone must never unlock costing.
  const canAdjustCharges = hasQuantityAmendmentAuthority(await readPurchaseApprovalActor(tx, actorId, { lock }));
  if (changesCharges && !canAdjustCharges) throw new InvoiceRevisionError("REVISION_CHARGE_AUTHORITY", chargePermission, 403);
  return { canAdjustCharges };
}

export async function loadRevision(tx: AmendmentTransaction, invoiceId: number, actorId: string, at: Date, input?: InvoiceRevisionInput) {
  const lock = input !== undefined;
  if (lock) await lockInventoryCostGraph(tx);
  const { canAdjustCharges } = await authorizeRevision(tx, actorId, lock, Boolean(input?.charges));
  const bill = await readRevisionBill(tx, invoiceId, lock);
  const { invoice, lines, vendorName } = bill;
  const history = await revisionHistory(tx, invoiceId);
  let payments: PaymentCorrectionReview | null = null;
  let shipment: ShipmentChargeRevisionSource | null = null;
  let paymentReason: string | null = null;
  let chargeReason = invoice.inboundShipmentId !== null && !canAdjustCharges ? chargePermission : null;
  try {
    if (!invoice.approvedAt || !bill.activeVendor) {
      throw new PaymentCorrectionError("REVISION_APPROVAL_REQUIRED", "Verify the active supplier and original invoice approval first.");
    }
    payments = await planPaymentCorrection(tx, { invoiceId, actorId, at, plan: input?.paymentPlan ?? { payments: [] } }, lock);
  } catch (error) {
    // Read-only history remains available when a later dispute or credit
    // prevents a new revision. Never downgrade a permission or storage error.
    if (input || !(error instanceof PaymentCorrectionError) || error.statusCode !== 409) throw error;
    paymentReason = error.message;
  }
  if (payments && canAdjustCharges && invoice.inboundShipmentId !== null) {
    try {
      shipment = await readShipmentChargeRevisionSource(tx, invoice.inboundShipmentId, invoiceId, lock);
    } catch (error) {
      if (!(error instanceof ShipmentChargeRevisionError) || error.statusCode !== 409 || input?.charges) throw error;
      chargeReason = error.message;
    }
  }
  const charges = shipment?.options ?? [];
  chargeReason = paymentReason ?? chargeReason ?? chargeBlock(bill, charges);
  if (input?.charges && chargeReason) throw new InvoiceRevisionError("REVISION_BILL_SOURCE", chargeReason);
  const previousId = history[0]?.revisionId ?? null;
  const sourceVersion = costFingerprint({ contract: 1, bill, previousId, actorId, shipment: shipment?.version, payments: payments?.sourceVersion });
  if (input && input.sourceVersion !== sourceVersion) stale();
  const context = invoiceRevisionContextSchema.parse({
    invoiceId, invoiceNumber: invoice.invoiceNumber, vendorId: invoice.vendorId, vendorName, shipmentId: invoice.inboundShipmentId,
    status: invoice.status, amountCents: invoice.invoicedAmountCents, paidCents: invoice.paidAmountCents, balanceCents: invoice.balanceCents,
    sourceVersion, lines: lines.map(row => ({
      invoiceLineId: row.id, description: row.description?.trim() || row.productName || `Line ${row.lineNumber}`,
      amountCents: row.lineTotalCents, chargeId: row.freightCostId,
    })), charges, payments: payments?.before ?? [], history,
    canReviseCharges: chargeReason === null, chargeReason, canCorrectPayments: paymentReason === null, paymentReason,
  });
  return { context, previousId, bill, payments, shipment };
}

function stale(): never {
  throw new InvoiceRevisionError("REVISION_STALE", "The bill, payment or shipment changed. Reload the invoice and review the changes again.");
}

async function verifyOwners(tx: AmendmentTransaction, shipment: ShipmentChargeRevisionSource,
  charges: NonNullable<InvoiceRevisionInput["charges"]>, ids: number[]) {
  const costs = shipment.costs.filter(cost => cost.vendorInvoiceId === shipment.invoiceId);
  const owners = await readShipmentBillingOwnership(tx, costs);
  if (costs.length !== charges.length) stale();
  for (const [index, row] of charges.entries()) {
    const owner = owners.get(ids[index]);
    if (owner?.state !== "billed" || owner.activeInvoiceId !== shipment.invoiceId
        || !owner.activeInvoiceLineId || (row.invoiceLineId !== null && owner.activeInvoiceLineId !== row.invoiceLineId)
        || !costs.some(cost => cost.id === ids[index] && cost.actualCents === row.amountCents)) stale();
  }
}

interface Confirmation {
  previewVersion: string;
  commandKey: string;
  affectedPurchaseOrderIds: Set<number>;
}

/** Preview and approval execute the identical AP and shipment operations.
 * Only a matching approval can append history and retain the transaction. */
async function executeRevision(tx: AmendmentTransaction, costing: RevisionCosting, invoiceId: number, actorId: string,
  at: Date, input: InvoiceRevisionInput, confirmation?: Confirmation) {
  const { bill, payments, shipment, previousId } = await loadRevision(tx, invoiceId, actorId, at, input);
  if (!payments) stale();
  const { charges, reason, evidenceReference } = input;
  const review = reviewInvoiceRevision(bill, shipment?.options ?? [], input, payments);
  const before = revisionSnapshot(bill, payments, charges ? shipment : null);
  await voidPaymentForCorrection(tx, payments, actorId, reason, at, confirmation);
  let impact = null;
  let refreshed = null;
  if (charges) {
    if (!shipment) stale();
    const applied = await applyShipmentChargeRevision(tx, shipment, { invoiceId, vendorId: bill.invoice.vendorId, actorId, at, charges, reason });
    await writeRevisedInvoiceLines(tx, bill, charges, applied.chargeIds, actorId, at);
    await recalculateCorrectedInvoiceFinancialsInTransaction(invoiceId, tx, actorId, at);
    impact = await refreshShipmentChargeRevision(tx, shipment, applied, costing);
    refreshed = await readShipmentChargeRevisionSource(tx, shipment.shipmentId, invoiceId);
    await verifyOwners(tx, refreshed, charges, applied.chargeIds);
  }
  const recordedPaymentIds = await recordCorrectedPayments(tx, payments, actorId, reason, at, confirmation);
  const updated = await readRevisionBill(tx, invoiceId);
  const settled = await planPaymentCorrection(tx, { invoiceId, actorId, at, plan: { payments: [] } });
  if (costFingerprint(review.after) !== costFingerprint(billTotals(updated.invoice))
      || updated.invoice.vendorId !== bill.invoice.vendorId || updated.invoice.invoiceNumber !== bill.invoice.invoiceNumber
      || (charges && (updated.lines.length !== charges.length || chargeBlock(updated, refreshed?.options ?? [])))) stale();

  // Sequence values allocated by a rolled-back preview cannot be part of the
  // reviewed economics. Existing identities and the complete plan are bound.
  const result = { invoiceId, invoiceNumber: bill.invoice.invoiceNumber, vendorName: bill.vendorName, ...review, impact };
  const previewVersion = costFingerprint({ actorId, input, result });
  const preview = invoiceRevisionPreviewSchema.parse({ ...result, previewVersion });
  if (confirmation && previewVersion !== confirmation.previewVersion) stale();
  const revisionId = await appendRevision(tx, {
    actorId, at, previousId, reason, evidenceReference, sourceVersion: input.sourceVersion, preview,
    commandKey: confirmation?.commandKey ?? "!preview!", retiredPaymentId: payments.plan.replacePaymentId ?? null,
    recordedPaymentIds, before, after: revisionSnapshot(updated, settled, refreshed),
  });
  return { preview, recordedPaymentIds, revisionId };
}

// The only unconfirmed call site is enclosed by an unconditional rollback.
// A preview exercises even the immutable journal and deferred database rules.
export async function previewRevision(tx: AmendmentTransaction, costing: RevisionCosting, invoiceId: number, actorId: string,
  at: Date, input: InvoiceRevisionInput) {
  await tx.execute(sql`SAVEPOINT ap_revision_preview`);
  try {
    return (await executeRevision(tx, costing, invoiceId, actorId, at, input)).preview;
  } finally {
    await tx.execute(sql`ROLLBACK TO SAVEPOINT ap_revision_preview`);
    await tx.execute(sql`RELEASE SAVEPOINT ap_revision_preview`);
  }
}

export function applyRevision(tx: AmendmentTransaction, costing: RevisionCosting, invoiceId: number, actorId: string,
  at: Date, input: InvoiceRevisionInput, confirmation: Confirmation) {
  if (!confirmation?.previewVersion || !confirmation.commandKey) stale();
  return executeRevision(tx, costing, invoiceId, actorId, at, input, confirmation);
}
