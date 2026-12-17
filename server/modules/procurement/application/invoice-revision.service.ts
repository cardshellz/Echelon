import { z } from "zod";
import { invoiceRevisionApprovalSchema, invoiceRevisionInputSchema, invoiceRevisionResultSchema } from "@shared/procurement/invoice-revision";
import { shipmentCostResourceIdSchema as id } from "@shared/procurement/shipment-cost-command";
import { MoneyInputError } from "@shared/money-read";
import { createDrizzleFinancialCommandRepository } from "../../../platform/commands/command-results.repository";
import { hashHttpFinancialCommand } from "../../../platform/commands/http-command";
import {
  FinancialCommandError, runTransactionalFinancialCommand, type FinancialCommandDescriptor, type FinancialCommandFailureDisposition,
} from "../../../platform/commands/transactional-command.service";
import { logger } from "../../../platform/observability/logger";
import { CostEvidenceError } from "../../inventory/cost-evidence.repository.api";
import { InvoiceRevisionError } from "../domain/invoice-revision";
import type { AmendmentDatabase } from "../infrastructure/po-quantity-amendment.repository";
import { ApLedgerError } from "./ap-ledger.service";
import { applyRevision, authorizeRevision, loadRevision, previewRevision, type RevisionCosting } from "./invoice-revision-review";
import { PaymentCorrectionError } from "./payment-correction.service";
import { enqueueInvoiceRevisionAlerts } from "../infrastructure/invoice-revision-alerts.repository";
import { ShipmentChargeRevisionError } from "./shipment-charge-revision.service";
import { ShipmentTrackingError } from "./shipment-tracking.service";
import { WorkspaceAuthorityError } from "./workspace/authority";

export function invoiceRevisionScope(invoiceId: number) {
  return { method: "POST", routeTemplate: "/api/vendor-invoices/:id/revisions/approve",
    resourceKey: `vendor_invoice:${id.parse(invoiceId)}`, commandName: "ap.invoice_revision.approve" };
}

export function revisionFailure(error: unknown): FinancialCommandFailureDisposition {
  let status = 503, code = "REVISION_RETRY", message = "The revision could not be confirmed. Retry this same request.";
  if (error instanceof InvoiceRevisionError || error instanceof PaymentCorrectionError || error instanceof ShipmentChargeRevisionError
      || error instanceof WorkspaceAuthorityError || error instanceof CostEvidenceError) {
    status = error instanceof CostEvidenceError ? 409 : error.statusCode;
    code = error.code;
    message = error.message;
  } else if (error instanceof ApLedgerError || error instanceof ShipmentTrackingError) {
    status = error.statusCode;
    code = String(error.details?.code ?? "REVISION_SOURCE");
    message = error.message;
  } else if (error instanceof MoneyInputError || error instanceof z.ZodError) {
    status = 409;
    code = "REVISION_INVALID_EVIDENCE";
    message = "Reconcile the recorded invoice, payment and shipment evidence before continuing.";
  }
  if (status >= 500) return { kind: "retryable", errorCode: "REVISION_RETRY", errorMessage: "The revision could not be confirmed. Retry this same request." };
  return { kind: "rejected", httpStatus: status, errorCode: code, errorMessage: message, body: { code, error: message } };
}

function invalid(): never {
  throw new InvoiceRevisionError("REVISION_INPUT", "Check every charge, payment, reason and evidence reference.", 400);
}

export function createInvoiceRevisionService(database: AmendmentDatabase, costing: RevisionCosting, clock: () => Date) {
  const repository = createDrizzleFinancialCommandRepository(database);
  return {
    async context(invoiceId: number, actorId: string) {
      return database.transaction(async tx => (await loadRevision(tx, id.parse(invoiceId), actorId, clock())).context,
        { isolationLevel: "repeatable read", accessMode: "read only" });
    },
    async preview(invoiceId: number, body: unknown, actorId: string) {
      const request = invoiceRevisionInputSchema.safeParse(body);
      if (!request.success) invalid();
      return database.transaction(tx => previewRevision(tx, costing, id.parse(invoiceId), actorId, clock(), request.data));
    },
    async approve(invoiceId: number, body: unknown, actorId: string, descriptor: FinancialCommandDescriptor) {
      const validated = invoiceRevisionApprovalSchema.safeParse(body);
      if (!validated.success) invalid();
      const { previewVersion, approvalConfirmed: _approved, ...input } = validated.data;
      const scope = invoiceRevisionScope(invoiceId);
      const requestHash = hashHttpFinancialCommand({ ...scope, params: { id: String(invoiceId) }, body });
      if (descriptor.actorType !== "user" || descriptor.actorId !== actorId || descriptor.method !== scope.method
        || descriptor.commandName !== scope.commandName || descriptor.routeTemplate !== scope.routeTemplate
        || descriptor.resourceKey !== scope.resourceKey || descriptor.requestHash !== requestHash) {
        throw new FinancialCommandError("The approval does not match this invoice.", 400, "REVISION_SCOPE_INVALID");
      }
      // A saved command skips work. Verify current access on replay as well.
      await database.transaction(tx => authorizeRevision(tx, actorId, false, input.charges !== null), { accessMode: "read only" });
      const result = await runTransactionalFinancialCommand({
        repository, descriptor,
        classifyFailure(error) {
          const failure = revisionFailure(error);
          const details = { invoiceId, actorId, code: failure.errorCode, errorType: error instanceof Error ? error.name : "unknown" };
          if (failure.kind === "retryable") logger.error("procurement.invoice_revision.failed", details);
          else logger.warn("procurement.invoice_revision.rejected", details);
          return failure;
        },
        work: async tx => {
          const affectedPurchaseOrderIds = new Set<number>();
          const reviewed = await applyRevision(tx, costing, invoiceId, actorId, clock(), input,
            { previewVersion, commandKey: descriptor.idempotencyKey, affectedPurchaseOrderIds });
          const receipt = invoiceRevisionResultSchema.parse(reviewed);
          await enqueueInvoiceRevisionAlerts(tx, receipt.revisionId, affectedPurchaseOrderIds);
          return { httpStatus: 200, body: receipt, resultType: "ap_invoice_revision", resultId: receipt.revisionId };
        },
      });
      if (result.terminalState === "succeeded") {
        const saved = invoiceRevisionResultSchema.safeParse(result.body);
        if (!saved.success || saved.data.preview.invoiceId !== invoiceId || saved.data.preview.previewVersion !== previewVersion
          || saved.data.recordedPaymentIds.length !== input.paymentPlan.payments.length) {
          throw new FinancialCommandError("Saved invoice revision verification failed.", 503, "REVISION_RECEIPT_INVALID");
        }
      }
      return result;
    },
  };
}
