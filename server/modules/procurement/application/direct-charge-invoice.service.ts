import { z } from "zod";
import {
  directChargeInvoiceIdSchema as id, directChargeInvoiceApprovalInputSchema, directChargeInvoiceOptionsSchema,
  directChargeInvoicePreviewInputSchema, directChargeInvoiceResultSchema, directChargeInvoiceSearchSchema,
  type DirectChargeInvoicePreviewInput,
} from "@shared/procurement/direct-charge-invoice";
import { createDrizzleFinancialCommandRepository } from "../../../platform/commands/command-results.repository";
import { hashHttpFinancialCommand } from "../../../platform/commands/http-command";
import {
  FinancialCommandError, runTransactionalFinancialCommand, type FinancialCommandDescriptor,
} from "../../../platform/commands/transactional-command.service";
import { readCommandAuthorityActor } from "../../identity/command-authority.api";
import { CostEvidenceError, lockInventoryCostGraph } from "../../inventory/cost-evidence.repository.api";
import { DirectChargeInvoiceError, reviewChargeBill } from "../domain/direct-charge-invoice";
import {
  auditDirectInvoiceLink, readDirectChargeBills, readDirectChargeOrder,
} from "../infrastructure/direct-charge-invoice.repository";
import type { AmendmentDatabase, AmendmentTransaction } from "../infrastructure/po-quantity-amendment.repository";
import { linkPoChargesInTransaction } from "./direct-charge-costing";
import { isAgentAccount, workspaceIdentity } from "./workspace/authority";

export function directChargeInvoiceScope(invoiceId: number) {
  return { method: "POST", routeTemplate: "/api/vendor-invoices/:id/direct-charges/approve",
    resourceKey: `vendor_invoice:${id.parse(invoiceId)}`, commandName: "ap.direct_charge_invoice.approve" };
}

async function authorize(tx: AmendmentTransaction, actorId: string, lock: boolean) {
  if (!actorId || actorId !== actorId.trim() || actorId.length > 100 || isAgentAccount(actorId)) {
    throw new DirectChargeInvoiceError("DIRECT_CHARGE_STAFF_REQUIRED", "A staff approver must confirm the invoice link.", 403);
  }
  const identity = workspaceIdentity(actorId);
  const actor = await readCommandAuthorityActor(tx, actorId, { lock });
  if (identity.actorType !== "user" || !actor.active || actor.userId !== actorId
    || !["purchasing:view", "purchasing:edit", "purchasing:approve"].every(grant => actor.permissions.includes(grant))) {
    throw new DirectChargeInvoiceError("DIRECT_CHARGE_APPROVAL_REQUIRED", "A purchasing approver with edit access must review this bill.", 403);
  }
}

async function review(tx: AmendmentTransaction, invoiceId: number, input: DirectChargeInvoicePreviewInput, actorId: string) {
  await lockInventoryCostGraph(tx);
  await authorize(tx, actorId, true);
  const { order, charges } = await readDirectChargeOrder(tx, input.purchaseOrderId, true);
  const { bills } = await readDirectChargeBills(tx, {}, invoiceId);
  if (bills.length !== 1) throw new DirectChargeInvoiceError("DIRECT_CHARGE_BILL_UNAVAILABLE",
    "Choose an approved standalone bill with verified payments and no other claims.");
  return reviewChargeBill(order, charges, input, bills[0], actorId);
}

export function createDirectChargeInvoiceService(database: AmendmentDatabase, clock: () => Date) {
  const repository = createDrizzleFinancialCommandRepository(database);
  const readOnly = { isolationLevel: "repeatable read", accessMode: "read only" } as const;
  return {
    async options(orderId: number, query: unknown, actorId: string) {
      const search = directChargeInvoiceSearchSchema.parse(query);
      return database.transaction(async tx => {
        await authorize(tx, actorId, false);
        const { charges } = await readDirectChargeOrder(tx, id.parse(orderId), false);
        const available = charges.filter(row => row.vendorInvoiceId === null && row.amountCents > 0);
        const unassigned = available.some(row => row.vendorId === null);
        const suppliers = new Set(available.map(row => row.vendorId));
        if (!available.length || (search.vendorId && !unassigned && !suppliers.has(search.vendorId))) {
          return directChargeInvoiceOptionsSchema.parse({ invoices: [], hasMore: false });
        }
        const { bills, hasMore } = await readDirectChargeBills(tx, search);
        const invoices = bills.map(row => row.option).filter(row => unassigned || suppliers.has(row.vendorId));
        return directChargeInvoiceOptionsSchema.parse({ invoices, hasMore });
      }, readOnly);
    },
    async preview(invoiceId: number, input: unknown, actorId: string) {
      const request = directChargeInvoicePreviewInputSchema.parse(input);
      return database.transaction(tx => review(tx, id.parse(invoiceId), request, actorId));
    },
    async approve(invoiceId: number, body: unknown, actorId: string, descriptor: FinancialCommandDescriptor) {
      const input = directChargeInvoiceApprovalInputSchema.parse(body);
      const scope = directChargeInvoiceScope(invoiceId);
      const requestHash = hashHttpFinancialCommand({ ...scope, params: { id: String(invoiceId) }, body });
      if (descriptor.actorType !== "user" || descriptor.actorId !== actorId || descriptor.method !== scope.method
        || descriptor.commandName !== scope.commandName || descriptor.routeTemplate !== scope.routeTemplate
        || descriptor.resourceKey !== scope.resourceKey || descriptor.requestHash !== requestHash) {
        throw new FinancialCommandError("The bill does not match this approval.", 400, "DIRECT_CHARGE_COMMAND_SCOPE");
      }
      // Replay skips the work transaction. Check the caller's current grants
      // before returning a saved receipt, then lock them again on a fresh write.
      await database.transaction(tx => authorize(tx, actorId, false), readOnly);
      const result = await runTransactionalFinancialCommand({
        descriptor, repository,
        classifyFailure(error) {
          if (error instanceof DirectChargeInvoiceError || error instanceof CostEvidenceError) {
            return { kind: "rejected", httpStatus: error instanceof CostEvidenceError ? 409 : error.statusCode,
              errorCode: error.code, errorMessage: error.message, body: { code: error.code, error: error.message } };
          }
          if (error instanceof z.ZodError) return { kind: "rejected", httpStatus: 422,
            errorCode: "DIRECT_CHARGE_SOURCE_INVALID", errorMessage: "Verify the original bill and charge evidence.",
            body: { code: "DIRECT_CHARGE_SOURCE_INVALID", error: "Verify the original bill and charge evidence." } };
          return { kind: "retryable", errorCode: "DIRECT_CHARGE_RETRY",
            errorMessage: "The link could not be confirmed. Retry this saved approval." };
        },
        work: async tx => {
          const preview = await review(tx, invoiceId, input, actorId);
          if (preview.previewVersion !== input.previewVersion) {
            throw new DirectChargeInvoiceError("DIRECT_CHARGE_STALE", "The bill or charges changed. Review them again.");
          }
          const at = clock();
          await linkPoChargesInTransaction(tx, input.purchaseOrderId, input.chargeIds, invoiceId, actorId, at, preview.vendorId);
          await auditDirectInvoiceLink(tx, {
            orderId: input.purchaseOrderId, invoiceId, actor: actorId, at, reason: input.reason,
            previewVersion: preview.previewVersion, commandKey: descriptor.idempotencyKey,
            before: preview.charges.map(row => ({ ...row, vendorInvoiceId: null })),
            after: preview.charges.map(row => ({ ...row, vendorInvoiceId: invoiceId, vendorId: preview.vendorId })),
          });
          return { httpStatus: 200, body: directChargeInvoiceResultSchema.parse({ linked: true, preview }),
            resultType: "vendor_invoice", resultId: invoiceId };
        },
      });
      if (result.terminalState === "succeeded") {
        const saved = directChargeInvoiceResultSchema.safeParse(result.body);
        if (!saved.success || saved.data.preview.invoiceId !== invoiceId || saved.data.preview.previewVersion !== input.previewVersion
          || saved.data.preview.purchaseOrderId !== input.purchaseOrderId
          || saved.data.preview.charges.length !== input.chargeIds.length
          || saved.data.preview.charges.some(row => !input.chargeIds.includes(row.id))) {
          throw new FinancialCommandError("Saved approval verification failed.", 503, "DIRECT_CHARGE_RESULT_INVALID");
        }
      }
      return result;
    },
  };
}
