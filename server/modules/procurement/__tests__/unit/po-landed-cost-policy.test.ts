import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PoLandedCostRecord } from "@shared/procurement/po-landed-cost";
import type { CostEvidenceTransaction } from "../../../inventory/cost-application-public.api";
import { createPoLandedCostService } from "../../application/po-landed-cost.service";
import {
  insertPoLandedCostRecord, readPoLandedCostRecords, updatePoLandedCostRecord,
} from "../../infrastructure/po-landed-cost.repository";

vi.mock("../../infrastructure/po-landed-cost.repository", () => {
  const order = { id: 4, currency: "USD", status: "approved" };
  return {
    lockPurchaseOrderForLandedCosts: async () => order,
    readPurchaseOrderHeaderForLandedCosts: async () => order,
    linkedFreightShipments: async () => [],
    hasActiveInboundShipmentForPo: async () => ({ hasShipment: false }),
    readPoProductLinesForLandedCosts: async () => [1, 2].map(id => ({
      id, purchaseOrderId: 4, currency: "USD", sku: null, productName: null,
      orderQty: 1, receivedQty: 0, status: "open", totalProductCostCents: id * 100,
    })),
    readPoLandedCostRecords: vi.fn(),
    insertPoLandedCostRecord: vi.fn(),
    updatePoLandedCostRecord: vi.fn(),
  };
});

const instant = "2026-10-01T12:00:00.000Z";
const tx: CostEvidenceTransaction = { execute: async () => ({ rows: [] }) };
const service = createPoLandedCostService({
  ...tx,
  transaction: async work => work(tx),
}, () => new Date(instant));
const saved: PoLandedCostRecord = {
  id: 8, purchaseOrderId: 4, amountCents: 750, currency: "USD", costType: "duty", allocationMethod: "by_value",
  description: null, vendorId: null, vendorInvoiceId: null, invoiceNumber: null, vendorName: null,
  costDate: null, notes: null, createdBy: "buyer", createdAt: instant, updatedAt: instant,
};

describe("direct charge allocation policy", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(readPoLandedCostRecords).mockResolvedValue([]);
  });

  it.each([
    ["duty", "by_value"], ["tax", "by_value"], ["tariff", "by_value"],
    ["brokerage", "by_line_count"], ["inspection", "by_line_count"], ["platform_fee", "by_line_count"],
  ])("enforces %s on preview and create even without a preview header", async (costType, requiredMethod) => {
    const request = { costType, amountCents: 750, allocationMethod: "by_quantity" };
    const failure = { statusCode: 422, code: "PO_CHARGE_METHOD_FIXED", details: { costType, requiredMethod } };
    await expect(service.previewPoLandedCost(4, request)).rejects.toMatchObject(failure);
    await expect(service.addPoLandedCost(4, request, "buyer")).rejects.toMatchObject(failure);
    expect(insertPoLandedCostRecord).not.toHaveBeenCalled();
    const preview = await service.previewPoLandedCost(4, { costType, amountCents: 750 });
    expect(preview.lines.map(line => line.cents)).toEqual(requiredMethod === "by_value" ? [250, 500] : [375, 375]);
  });

  it.each([{ allocationMethod: "by_quantity" }, { costType: "brokerage" }])(
    "validates the effective charge on both change paths for %o", async patch => {
      vi.mocked(readPoLandedCostRecords).mockResolvedValue([saved]);
      const failure = { code: "PO_CHARGE_METHOD_FIXED" };
      await expect(service.previewPoLandedChange(4, saved.id, patch)).rejects.toMatchObject(failure);
      await expect(service.updatePoLandedCost(4, saved.id, patch, "buyer", "a".repeat(64))).rejects.toMatchObject(failure);
      expect(updatePoLandedCostRecord).not.toHaveBeenCalled();
    },
  );

  it("preserves a historical allocation while previewing an explicit correction", async () => {
    vi.mocked(readPoLandedCostRecords).mockResolvedValue([{ ...saved, allocationMethod: "by_quantity" }]);
    const review = await service.previewPoLandedChange(4, saved.id, { allocationMethod: "by_value" });
    expect(review.lines.map(line => line.cents)).toEqual([250, 500]);
    const original = await service.getPoLandedCosts(4);
    expect(original.lineAllocations.map(line => line.totalAllocatedCents)).toEqual([375, 375]);
    expect(updatePoLandedCostRecord).not.toHaveBeenCalled();
  });

  it("keeps insurance configurable when the proposed method differs from its default", async () => {
    const review = await service.previewPoLandedCost(4, { costType: "insurance", allocationMethod: "by_quantity", amountCents: 750 });
    expect(review.lines.map(line => line.cents)).toEqual([375, 375]);
  });
});
