import { z } from "zod";
import { SHIPMENT_COST_ALLOCATION_METHODS, shipmentCostResourceIdSchema, shipmentCostVersionSchema } from "@shared/procurement/shipment-cost-command";
import { financialCommandRepository } from "../../../platform/commands/command-results.repository";
import { FinancialCommandError, runTransactionalFinancialCommand, type FinancialCommandDescriptor } from "../../../platform/commands/transactional-command.service";
import { readCommandAuthorityActor } from "../../identity/command-authority.api";
import { lockInventoryCostGraph } from "../../inventory/cost-evidence.repository.api";
import { classifyShipmentCostCommandFailure } from "./shipment-cost-commands";
import { ShipmentTrackingError, type ShipmentTrackingService } from "./shipment-tracking.service";

export const allocationSwitchSchema = z.object({
  method: z.enum(SHIPMENT_COST_ALLOCATION_METHODS), expectedVersion: shipmentCostVersionSchema,
}).strict();
const resultSchema = z.object({
  shipmentId: shipmentCostResourceIdSchema,
  allocationMethod: z.enum(SHIPMENT_COST_ALLOCATION_METHODS),
  clearedChargeIds: z.array(shipmentCostResourceIdSchema),
  costSync: z.object({ synced: z.boolean(), lotsUpdated: z.number().int().safe().nonnegative() }).strict(),
}).strict();

export function allocationSwitchScope(id: number) {
  return { method: "POST", routeTemplate: "/api/inbound-shipments/:id/switch-allocation-method",
    resourceKey: "shipment:" + shipmentCostResourceIdSchema.parse(id), commandName: "procurement.shipment.allocation_switch" };
}

export function executeAllocationSwitch(service: Pick<ShipmentTrackingService, "switchAllocationMethod">,
  shipmentId: number, rawBody: unknown, actorId: string, descriptor: FinancialCommandDescriptor) {
  const command = allocationSwitchSchema.parse(rawBody);
  const scope = allocationSwitchScope(shipmentId);
  if (descriptor.actorType !== "user" || descriptor.actorId !== actorId || descriptor.commandName !== scope.commandName
    || descriptor.method !== scope.method || descriptor.routeTemplate !== scope.routeTemplate || descriptor.resourceKey !== scope.resourceKey) {
    throw new FinancialCommandError("Allocation request scope mismatch.", 500, "ALLOCATION_SCOPE_INVALID");
  }
  return runTransactionalFinancialCommand({
    repository: financialCommandRepository, descriptor, classifyFailure: classifyShipmentCostCommandFailure,
    work: async tx => {
      await lockInventoryCostGraph(tx);
      const actor = await readCommandAuthorityActor(tx, actorId);
      if (!actor.active || !actor.permissions.includes("purchasing:approve")) {
        throw new ShipmentTrackingError("Purchase approval permission is required.", 403, { code: "CHARGE_APPROVAL_REQUIRED" });
      }
      const result = await service.switchAllocationMethod(shipmentId, command.method, actorId, command.expectedVersion, tx);
      return { httpStatus: 200, body: resultSchema.parse({ shipmentId, allocationMethod: result.allocationMethod,
        clearedChargeIds: result.clearedChargeIds, costSync: { synced: result.costSync.synced, lotsUpdated: result.costSync.lotsUpdated } }) };
    },
  });
}
