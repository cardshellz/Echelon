import type { SHIPMENT_COST_ALLOCATION_METHODS } from "./shipment-cost-command";

export type AllocationMethod = (typeof SHIPMENT_COST_ALLOCATION_METHODS)[number];
const transportDefaults: Readonly<Record<string, AllocationMethod>> = Object.freeze({
  sea_fcl: "by_volume", sea_lcl: "by_volume", air: "by_chargeable_weight",
  ground: "by_weight", ltl: "by_weight", ftl: "by_weight", parcel: "by_weight", courier: "by_weight",
});
export const fixedChargeMethods: Readonly<Record<string, AllocationMethod>> = Object.freeze({
  duty: "by_value", tax: "by_value", tariff: "by_value",
  brokerage: "by_line_count", inspection: "by_line_count", platform_fee: "by_line_count",
});
export const chargeDefaults: Readonly<Record<string, AllocationMethod>> = Object.freeze({
  insurance: "by_value", port_handling: "by_quantity",
});

export function shipmentDefaultAllocation(mode: string | null | undefined): AllocationMethod {
  return mode && Object.hasOwn(transportDefaults, mode) ? transportDefaults[mode] : "by_volume";
}

/** A generic direct carrier bill has no known transport mode. Never infer ocean or air. */
export function defaultChargeMethod(type: string, transportMethod: string | null): string {
  return fixedChargeMethods[type] ?? chargeDefaults[type] ?? transportMethod ?? "by_value";
}
