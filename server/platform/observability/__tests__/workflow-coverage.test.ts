import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { workflowEventNames, workflowEventSchema } from "@shared/types/workflow-observability";

describe("observability rollout contract", () => {
  it("retains every system in the reviewed program scope", () => {
    const register = JSON.parse(readFileSync("docs/observability/workflow-coverage.json", "utf8"));
    const expected = [
      "Foundation & Controls", "Product & Catalog", "Procurement", "Inventory Control & Costing",
      "WMS Inbound", "Availability & Allocation", "Sales Channels & Listings", "Dropship/.ops", "OMS",
      "WMS Fulfillment", "Shipping Engine", "Returns & Reconciliation", "Customer Accounts & Membership",
      "Notifications", "Control Tower", "Unified Pricing",
    ];
    expect(register.workflows.map((w: {domain: string}) => w.domain)).toEqual(expected);
    const actualModules = readdirSync("server/modules", { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
    const registeredModules = [...new Set<string>(register.workflows.flatMap((workflow: {implementationModules: string[]}) => workflow.implementationModules))].sort();
    expect(registeredModules).toEqual(actualModules);
    for (const workflow of register.workflows) {
      expect(workflow.scope.length).toBeGreaterThan(0);
      // A later accepted status requires separate reviewed evidence and a gate
      // update, rather than setting a green badge in this register alone.
      expect(["pilot", "planned", "deferred"]).toContain(workflow.status);
    }
  });
  it("requires the event catalog and runtime schema to match", () => {
    expect(workflowEventSchema.options.map(option => option.shape.event.value)).toEqual([...workflowEventNames]);
  });
});
