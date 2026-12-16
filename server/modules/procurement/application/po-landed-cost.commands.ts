import { financialCommandRepository } from "../../../platform/commands/command-results.repository";
import { hashHttpFinancialCommand } from "../../../platform/commands/http-command";
import { readCommandAuthorityActor } from "../../identity/command-authority.api";
import { lockInventoryCostGraph } from "../../inventory/cost-application-public.api";
import {
  runTransactionalFinancialCommand, type FinancialCommandDescriptor,
} from "../../../platform/commands/transactional-command.service";
import { createPoLandedCostService, PoLandedCostError } from "./po-landed-cost.service";
import { defaultChargeMethod } from "@shared/procurement/charge-allocation-policy";

type ChargeCommand = {
  operation: "create" | "update" | "delete";
  poId: number;
  chargeId: number | null;
  actorId: string;
  body: unknown;
  previewVersion?: string;
};

export function poChargeScope(command: ChargeCommand) {
  const { operation, poId, chargeId } = command;
  return {
    actorType: "service" as const, actorId: "procurement.po-charge",
    method: operation === "create" ? "POST" : operation === "update" ? "PATCH" : "DELETE",
    routeTemplate: operation === "create" ? "/api/purchase-orders/:id/landed-costs" : "/api/purchase-orders/:id/landed-costs/:chargeId",
    resourceKey: chargeId === null ? "po:" + poId : "po:" + poId + "/charge:" + chargeId,
    commandName: "procurement.po_charge." + operation,
  };
}

export function requiresChargeApproval(command: ChargeCommand) {
  if (command.operation !== "create") return true;
  const body = command.body;
  if (!body || typeof body !== "object" || !("allocationMethod" in body)) return false;
  return !("costType" in body) || typeof body.costType !== "string" || body.allocationMethod !== defaultChargeMethod(body.costType, null);
}

export async function executePoCharge(command: ChargeCommand, descriptor: FinancialCommandDescriptor) {
  const scope = poChargeScope(command);
  if (descriptor.actorType !== scope.actorType || descriptor.actorId !== scope.actorId ||
      descriptor.commandName !== scope.commandName || descriptor.routeTemplate !== scope.routeTemplate ||
      descriptor.resourceKey !== scope.resourceKey || descriptor.method !== scope.method) {
    throw new PoLandedCostError("Charge scope mismatch.", 500, "CHARGE_SCOPE_INVALID");
  }
  // One command namespace across operators. Replaying a key must also match
  // the authenticated actor and the allocation version supplied as a header.
  const requestHash = hashHttpFinancialCommand({
    ...scope, body: { rawRequestHash: descriptor.requestHash, actorId: command.actorId,
      previewVersion: command.previewVersion ?? null, input: command.body },
  });
  return runTransactionalFinancialCommand({
    repository: financialCommandRepository, descriptor: { ...descriptor, requestHash },
    classifyFailure(error) {
      if (error instanceof PoLandedCostError && error.statusCode < 500) {
        return { kind: "rejected", httpStatus: error.statusCode, errorCode: error.code, errorMessage: error.message,
          body: { code: error.code, error: error.message, details: error.details ?? null } };
      }
      return { kind: "retryable", errorCode: "PO_CHARGE_RETRY", errorMessage: "The freight command did not commit. Retry with the same key." };
    },
    async work(tx) {
      // Use the financial command transaction for both the receipt and the bill.
      const service = createPoLandedCostService(tx);
      const { poId, chargeId, actorId, body, operation } = command;
      await lockInventoryCostGraph(tx);
      const authority = await readCommandAuthorityActor(tx, actorId);
      if (!authority.active || !authority.permissions.includes("purchasing:edit"))
        throw new PoLandedCostError("Current purchasing edit permission is required.", 403, "CHARGE_EDIT_REQUIRED");
      if (requiresChargeApproval(command) && !authority.permissions.includes("purchasing:approve"))
        throw new PoLandedCostError("Current purchasing approval is required to change or override charges.", 403, "CHARGE_APPROVAL_REQUIRED");
      if (operation === "create") {
        return { httpStatus: 201, body: await service.addPoLandedCost(poId, body, actorId, command.previewVersion) };
      }
      if (chargeId === null) throw new PoLandedCostError("Select a charge.", 400, "CHARGE_REQUIRED");
      return { httpStatus: 200, body: operation === "update"
        ? await service.updatePoLandedCost(poId, chargeId, body, actorId, command.previewVersion)
        : await service.removePoLandedCost(poId, chargeId, actorId, body) };
    },
  });
}
