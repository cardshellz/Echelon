import { z } from "zod";
import { poSupplierChangeApplySchema, poSupplierChangeRequestSchema, poSupplierChangeResultSchema } from "@shared/procurement/po-supplier-change";
import { poAmendmentIdSchema } from "@shared/procurement/po-quantity-amendment";
import { createDrizzleFinancialCommandRepository } from "../../../platform/commands/command-results.repository";
import { FinancialCommandError, runTransactionalFinancialCommand, type FinancialCommandDescriptor } from "../../../platform/commands/transactional-command.service";
import { logger } from "../../../platform/observability/logger";
import { lockInventoryCostGraph } from "../../inventory/cost-evidence.repository.api";
import { readCommandAuthorityActor } from "../../identity/command-authority.api";
import { PurchasingError } from "../purchasing/purchasing.types";
import type { createPurchasingHeaderMutations } from "../purchasing/purchasing-header-mutations";
import type { AmendmentDatabase, AmendmentTransaction as Tx } from "../infrastructure/po-quantity-amendment.repository";
import { readSupplierSource, writeSupplierRevision } from "../infrastructure/po-supplier-change.repository";
import { reviewSupplierChange } from "./po-supplier-review";
import { assertNoPendingSupplierDispatch } from "./po-dispatch.service";
import { purchaseOrderDraftHeaderPatchSchema } from "./purchase-order-draft-header";

export const revisionCommands = {
  supplier: { method: "POST", routeTemplate: "/api/purchase-orders/:id/supplier-change/apply", commandName: "purchase_order.supplier_change" },
  charges: { method: "PATCH", routeTemplate: "/api/purchase-orders/:id/incoterms-charges", commandName: "purchase_order.charges" },
  header: { method: "PATCH", routeTemplate: "/api/purchase-orders/:id", commandName: "purchase_order.header" },
} as const;
type Action = keyof typeof revisionCommands;
type Owners = Pick<ReturnType<typeof createPurchasingHeaderMutations>, "updatePO" | "updateIncotermsAndCharges">;
const cents = z.number().int().safe().nonnegative().optional();
const charges = z.object({
  incoterms: z.string().max(10).nullable().optional(), discountCents: cents, taxCents: cents, shippingCostCents: cents,
  overReceiptTolerancePct: z.number().finite().optional(),
}).strict();
const reviewedAt = z.string().datetime({ offset: true });
const savedHeader = z.object({ id: poAmendmentIdSchema, status: z.literal("draft"), updatedAt: z.date() }).passthrough();

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new PurchasingError("Check the requested fields and reload the current PO version.", 400, {
    code: "INVALID_PO_REVISION", issues: result.error.issues,
  });
  return result.data;
}
async function requireEditor(tx: Tx, actorId: string, lock: boolean) {
  const actor = await readCommandAuthorityActor(tx, actorId, { lock });
  if (!actor.active || !actor.permissions.includes("purchasing:edit")) {
    throw new PurchasingError("A current purchase editing grant is required.", 403, { code: "PO_REVISION_FORBIDDEN" });
  }
  return actor;
}

export function createPoRevisionService(db: AmendmentDatabase, now: () => Date, owners: Owners) {
  const repository = createDrizzleFinancialCommandRepository(db);

  async function prepare(tx: Tx, poId: number, raw: unknown, actorId: string) {
    const request = parse(poSupplierChangeRequestSchema, raw);
    await lockInventoryCostGraph(tx);
    const actor = await requireEditor(tx, actorId, true);
    const source = await readSupplierSource(tx, poId, request.vendorId);
    if (source.header.status !== "draft" && !actor.permissions.includes("purchasing:approve")) {
      throw new PurchasingError("An approver must return this purchase to draft.", 403, { code: "PO_SUPPLIER_APPROVER_REQUIRED" });
    }
    await assertNoPendingSupplierDispatch(tx, poId);
    return { source, review: reviewSupplierChange(source, request, actorId, z.date().parse(now())) };
  }

  return {
    preview(id: number, raw: unknown, actorId: string) {
      const poId = parse(poAmendmentIdSchema, id);
      return db.transaction(async tx => (await prepare(tx, poId, raw, actorId)).review.preview);
    },
    async apply(action: Action, id: number, raw: unknown, actorId: string, descriptor: FinancialCommandDescriptor) {
      const poId = parse(poAmendmentIdSchema, id);
      const contract = revisionCommands[action];
      if (descriptor.actorType !== "user" || descriptor.actorId !== actorId || descriptor.method !== contract.method ||
          descriptor.commandName !== contract.commandName || descriptor.routeTemplate !== contract.routeTemplate ||
          descriptor.resourceKey !== `purchase_order:${poId}`) {
        throw new FinancialCommandError("The change does not match this PO or buyer.", 403, "PO_REVISION_SCOPE_INVALID");
      }
      // Replays must still pass the current account check. New mutations
      // repeat the check with locks in the business transaction.
      await db.transaction(tx => requireEditor(tx, actorId, false));
      return runTransactionalFinancialCommand<Tx, unknown>({
        repository, descriptor,
        classifyFailure(error) {
          const rejected = error instanceof PurchasingError ? error : error instanceof z.ZodError
            ? new PurchasingError("Review the stored PO and supplier evidence.", 409, { code: "PO_REVISION_SOURCE_INVALID" }) : null;
          const code = rejected?.details?.code ?? "PO_REVISION_FAILED";
          const event = { actorId, purchaseOrderId: poId, action, code };
          if (rejected && rejected.statusCode < 500) {
            logger.warn("po_revision_rejected", event);
            return { kind: "rejected", errorCode: code, errorMessage: rejected.message, httpStatus: rejected.statusCode,
              body: { error: rejected.message, details: rejected.details } };
          }
          logger.error("po_revision_failed", { ...event, errorType: error instanceof Error ? error.name : "unknown" });
          return { kind: "retryable", errorCode: code, errorMessage: "Unable to save changes. Retry the saved request." };
        },
        work: async tx => {
          if (action === "supplier") {
            const { previewVersion, ...request } = parse(poSupplierChangeApplySchema, raw);
            const { source, review } = await prepare(tx, poId, request, actorId);
            if (previewVersion !== review.preview.previewVersion) {
              throw new PurchasingError("The PO, catalog or terms changed. Review the new supplier again.", 409, { code: "PO_SUPPLIER_STALE" });
            }
            const { order, eventId } = await writeSupplierRevision(tx, source, review.change);
            const body = poSupplierChangeResultSchema.parse({ purchaseOrderId: poId, vendorId: order.vendorId, previewVersion,
              status: order.status, updatedAt: order.updatedAt.toISOString(), revisionNumber: order.revisionNumber });
            return { httpStatus: 200, resultType: "po_supplier_revision", resultId: eventId, body };
          }
          const { expectedUpdatedAt, ...patch } = parse(z.object({ expectedUpdatedAt: reviewedAt }).passthrough(), raw);
          await lockInventoryCostGraph(tx);
          await requireEditor(tx, actorId, true);
          const review = { tx, expectedUpdatedAt };
          const saved = action === "charges"
            ? await owners.updateIncotermsAndCharges(poId, parse(charges, patch), actorId, review)
            : await owners.updatePO(poId, parse(purchaseOrderDraftHeaderPatchSchema, patch), actorId, review);
          const body = savedHeader.parse(saved);
          if (body.id !== poId) throw new Error("Unexpected purchase order returned by revision owner");
          return { httpStatus: 200, resultType: "po_header", resultId: poId, body };
        },
      });
    },
  };
}
