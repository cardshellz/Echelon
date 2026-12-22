import { type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Transaction } from "../../application/purchase-workspace-read";
import { readWorkspaceLandedCosts } from "../../application/workspace-landed-costs";
import * as tax from "../../infrastructure/purchase-tax-costs.repository";

const header = { currency: "USD", totalCents: 1000, taxCents: null, shippingCostCents: null, discountCents: null };
const product = { id: 21, orderQty: 10, lineTotalCents: 1000, lineType: "product", status: "closed" };
const detailed = { ...product, totalProductCostCents: 900, packagingCostCents: 125, discountCents: 25, taxCents: 0 };
const basis = {
  id: product.id, purchase_order_id: 5, order_qty: 10, received_qty: 8, status: "closed",
  total_product_cost_cents: 1000, currency: "USD",
};
const charge = {
  id: 41, purchase_order_id: 5, cost_type: "freight", currency: "USD",
  amount_cents: 125, allocation_method: "by_quantity",
};
type Row = Record<string, unknown>;
interface Sources {
  total?: number;
  shipment?: "split" | "incomplete" | "unverified" | "unassigned" | "zero" | "missing" | "partial" | "excess" | "duty";
  direct?: Row[] | null;
  products?: Row[];
  taxRows?: Row[];
}

// Run the actual owner queries against one read-only snapshot with no pool or
// transaction method. Unexpected SQL (including any write) fails the test.
function snapshot(sources: Sources = {}) {
  const linked = {
    id: 11, inbound_shipment_id: 3, purchase_order_line_id: 21,
    qty_shipped: sources.shipment === "partial" ? 7 : sources.shipment === "excess" ? 9 : 8, shipment_status: "closed",
  };
  function records(sql: string): Row[] {
    if (sql.startsWith("SELECT currency,total_cents")) {
      return [{ currency: "USD", total_cents: sources.total ?? 1000, tax_active: !!sources.taxRows }];
    }
    if (sql.startsWith("SELECT line.id,line.inbound_shipment_id,line.purchase_order_line_id")) return sources.shipment ? [linked] : [];
    if (sql.startsWith("SELECT cost.id,cost.inbound_shipment_id")) return [{
      id: 31, inbound_shipment_id: 3, cost_type: sources.shipment === "duty" ? "duty" : "freight",
      currency: "USD", estimated_cents: 100, actual_cents: null,
      vendor_id: null, vendor_invoice_id: sources.shipment === "unverified" ? 9 : null,
      allocation_method: "by_quantity", cost_status: "estimated",
    }];
    if (sql.startsWith("WITH selected AS") || sql.startsWith("SELECT line.id,line.supplier_credit_id")) return [];
    if (sql.startsWith("SELECT allocation.shipment_cost_id")) {
      const remaining = { shipment_cost_id: 31, inbound_shipment_line_id: 12, purchase_order_id: 6, allocated_cents: 100 };
      if (sources.shipment === "unassigned") return [remaining];
      if (sources.shipment === "zero" || sources.shipment === "missing") return [
        { shipment_cost_id: 31, inbound_shipment_line_id: 11, purchase_order_id: 5, allocated_cents: sources.shipment === "zero" ? 0 : null },
        remaining,
      ];
      return [
        { shipment_cost_id: 31, inbound_shipment_line_id: 11, purchase_order_id: 5, allocated_cents: 23 },
        { shipment_cost_id: 31, inbound_shipment_line_id: 12, purchase_order_id: 6, allocated_cents: sources.shipment === "incomplete" ? 76 : 77 },
      ];
    }
    if (sql.startsWith("SELECT line.id,line.qty_shipped,revision.contract")) return [{ ...linked, contract: null }];
    if (sql.startsWith("SELECT line.id,line.inbound_shipment_id,line.sku")) return [];
    if (sql.startsWith("SELECT line.id,line.order_qty,line.line_type")) return sources.taxRows ?? [];
    if (sql.startsWith("SELECT to_regclass")) return [{ rel: sources.direct === null ? null : "procurement.po_landed_costs" }];
    if (sql.startsWith("SELECT c.*, v.name AS vendor_name")) return sources.direct ?? [];
    if (sql.startsWith("SELECT line.id, line.purchase_order_id,")) return sources.products ?? [basis];
    throw new Error("Unexpected workspace SQL " + sql);
  }
  const dialect = new PgDialect();
  const execute = vi.fn(async (query: SQL) => {
    const sql = dialect.sqlToQuery(query).sql.replace(/\s+/g, " ").trim();
    expect(sql).not.toMatch(/\b(UPDATE|DELETE|INSERT|LOCK|TRUNCATE)\b/i);
    return { rows: records(sql) };
  });
  return { reader: { execute } as unknown as Transaction, execute };
}

afterEach(() => vi.restoreAllMocks());

describe("unit cost components", () => {
  const supplier = { source: "order", pieces: 8, productCents: 900, packagingCents: 125, adjustmentCents: -25 };

  it("uses the closed-short quantity and only the saved shipment share plus the direct charge", async () => {
    const { reader } = snapshot({ shipment: "split", direct: [charge] });
    const result = await readWorkspaceLandedCosts(reader, 5, header, [detailed], true);
    expect(result.components?.get(21)).toEqual({ ...supplier, status: "estimate", inboundCents: 148, landedCents: 1148 });
  });

  it.each<Sources>([
    {}, { shipment: "partial" }, { shipment: "unassigned" }, { shipment: "duty" },
    { direct: [{ ...charge, cost_type: "duty" }] },
    { shipment: "unassigned", direct: [charge] },
  ])("leaves missing or partial freight unknown even if the shipment as a whole reconciles %#", async sources => {
    const { reader } = snapshot(sources);
    const result = await readWorkspaceLandedCosts(reader, 5, header, [detailed], true);
    expect(result.components?.get(21)).toEqual({
      ...supplier, status: "shipping_pending", inboundCents: null, landedCents: null,
    });
  });

  it.each<Sources>([
    { shipment: "zero" }, { direct: [{ ...charge, amount_cents: 0 }] },
  ])("recognizes an explicit zero freight allocation %#", async sources => {
    const { reader } = snapshot(sources);
    const result = await readWorkspaceLandedCosts(reader, 5, header, [detailed], true);
    expect(result.components?.get(21)).toEqual({ ...supplier, status: "estimate", inboundCents: 0, landedCents: 1000 });
  });

  it.each<Sources>([
    { direct: null }, { shipment: "missing" }, { shipment: "incomplete" }, { shipment: "unverified" },
  ])("preserves only the recorded split on unavailable or invalid evidence %#", async sources => {
    const { reader } = snapshot(sources);
    const result = await readWorkspaceLandedCosts(reader, 5, header, [detailed], true);
    expect(result.components?.get(21)).toEqual({
      ...supplier, pieces: 10, status: "review_required", inboundCents: null, landedCents: null,
    });
    expect(result.issue).toBeTruthy();
  });

  it("flags excess assigned pieces for review instead of waiting for freight", async () => {
    const { reader } = snapshot({ shipment: "excess" });
    const result = await readWorkspaceLandedCosts(reader, 5, header, [detailed], true);
    expect(result.components?.get(21)).toEqual({
      ...supplier, status: "review_required", inboundCents: null, landedCents: null,
    });
  });

  it("never infers packaging from residuals or accepts stale defaults", async () => {
    for (const row of [product, { ...detailed, packagingCostCents: 0 }, { ...detailed, totalProductCostCents: 901 }]) {
      const { reader } = snapshot({ direct: [charge] });
      const result = await readWorkspaceLandedCosts(reader, 5, header, [row], true);
      expect(result.components?.get(21)).toEqual({
        source: "order", pieces: 8, status: "review_required", productCents: null, packagingCents: null,
        adjustmentCents: null, inboundCents: null, landedCents: null,
      });
    }
  });

  it("does not claim exact landed rates from offsetting unallocated fees or cancelled lines", async () => {
    const { reader } = snapshot({ direct: [charge] });
    const result = await readWorkspaceLandedCosts(reader, 5, header, [
      detailed, { ...product, id: 22, lineType: "discount", lineTotalCents: -60 },
      { ...product, id: 23, lineType: "fee", lineTotalCents: 60 },
      { ...product, id: 24, status: "cancelled" },
    ], true);
    expect(result.components?.get(21)).toEqual({ ...supplier, status: "review_required", inboundCents: 125, landedCents: null });
    expect(result.components?.get(24)).toEqual({
      source: "order", pieces: null, status: "cancelled", productCents: null, packagingCents: null,
      adjustmentCents: null, inboundCents: null, landedCents: null,
    });
    expect(result.components?.size).toBe(2);
  });

  it("rejects a default zero PO split when another line activates the tax owner", async () => {
    const { reader } = snapshot({ taxRows: [], direct: [charge] });
    vi.spyOn(tax, "readPurchaseTaxSelection").mockResolvedValue({
      costs: {
        inventoryLandedCents: 0, supplierInventoryCents: 0, shipmentInventoryCents: 0,
        recoverableSupplierTaxCents: 0, recoverableShipmentTaxCents: 0, reason: null,
        lines: [{ purchaseOrderLineId: 21, supplierInventoryCents: 0, shipmentInventoryCents: 0, inventoryLandedCents: 0, pieces: 10 }],
      },
      components: new Map([[21, { source: "order", productCents: 0, packagingCents: 0 }]]),
    });
    const legacy = { ...product, totalProductCostCents: 0, packagingCostCents: 0 };
    const result = await readWorkspaceLandedCosts(reader, 5, header, [legacy], true);
    expect(result.components?.get(21)).toMatchObject({
      status: "review_required", productCents: null, packagingCents: null, landedCents: null,
    });
  });

  it("respects the selected supplier and does not add PO adjustments on top of the billed split", async () => {
    const { reader } = snapshot({ taxRows: [], direct: [charge] });
    vi.spyOn(tax, "readPurchaseTaxSelection").mockResolvedValue({
      costs: {
        inventoryLandedCents: 925, supplierInventoryCents: 925, shipmentInventoryCents: 0,
        recoverableSupplierTaxCents: 75, recoverableShipmentTaxCents: 0, reason: null,
        lines: [{ purchaseOrderLineId: 21, supplierInventoryCents: 925, shipmentInventoryCents: 0, inventoryLandedCents: 925, pieces: 10 }],
      },
      components: new Map([[21, { source: "invoice", productCents: 800, packagingCents: 125 }]]),
    });
    const result = await readWorkspaceLandedCosts(reader, 5, header, [detailed], true);
    expect(result.components?.get(21)).toEqual({
      source: "invoice", pieces: 8, productCents: 800, packagingCents: 125, status: "estimate", adjustmentCents: 0,
      inboundCents: 125, landedCents: 1050,
    });
  });
});

describe("workspace landed cost estimates", () => {
  it("uses saved shipment shares, direct allocations and closed short coverage without spreading order adjustments", async () => {
    const { reader } = snapshot({ total: 1040, shipment: "split", direct: [charge] });
    const result = await readWorkspaceLandedCosts(reader, 5, { ...header, totalCents: 1040 }, [
      product,
      { ...product, id: 22, lineType: "discount", lineTotalCents: -20, orderQty: 1 },
      { ...product, id: 23, lineType: "fee", lineTotalCents: 60, orderQty: 1 },
      { ...product, id: 24, status: "cancelled", lineTotalCents: null },
    ]);
    expect(result).toEqual({ lines: new Map([[21, { totalCents: 1148, pieces: 8 }]]), issue: null, adjustmentCents: 40 });
  });

  it("distinguishes a verified zero cost from missing evidence, including zero direct shares", async () => {
    const { reader } = snapshot({ total: 0 });
    const result = await readWorkspaceLandedCosts(reader, 5, { ...header, totalCents: 0 }, [{ ...product, lineTotalCents: 0 }]);
    expect(result).toEqual({ lines: new Map([[21, { totalCents: 0, pieces: 8 }]]), issue: null, adjustmentCents: 0 });
  });

  it("retains the supplier tax owner's selection and adds the direct bill once", async () => {
    const { reader } = snapshot({ taxRows: [], direct: [charge] });
    const selected = vi.spyOn(tax, "readPurchaseTaxCosts").mockResolvedValue({
      inventoryLandedCents: 925, supplierInventoryCents: 925, shipmentInventoryCents: 0,
      recoverableSupplierTaxCents: 75, recoverableShipmentTaxCents: 0, reason: null,
      lines: [{ purchaseOrderLineId: 21, supplierInventoryCents: 925, shipmentInventoryCents: 0, inventoryLandedCents: 925, pieces: 10 }],
    });
    const result = await readWorkspaceLandedCosts(reader, 5, header, [product]);
    expect(selected).toHaveBeenCalledWith(reader, 5, expect.objectContaining({ complete: true }));
    expect(result).toEqual({ lines: new Map([[21, { totalCents: 1050, pieces: 8 }]]), issue: null, adjustmentCents: 0 });
  });

  it.each<[Sources, RegExp]>([
    [{ direct: null }, /history is unavailable/],
    [{ direct: [{ ...charge, allocation_method: "by_volume" }] }, /need allocation/],
    [{ direct: [{ ...charge, amount_cents: "9007199254740992" }] }, /saved amounts/],
    [{ products: [] }, /active products/],
    [{ shipment: "incomplete" }, /shipment charge allocation/],
    [{ shipment: "unverified" }, /linked invoices/],
    [{ total: 999 }, /order total/],
    [{ taxRows: Array.from({ length: 501 }, (_, i) => ({ id: i + 1, line_type: "product" })) }, /review limit/],
  ])("withholds all estimates for incomplete or unsupported cost evidence %#", async (sources, reason) => {
    const { reader } = snapshot(sources);
    const result = await readWorkspaceLandedCosts(reader, 5, header, [product]);
    expect(result).toEqual({ lines: new Map(), issue: expect.stringMatching(reason), adjustmentCents: null });
  });

  it("keeps combined shipment overflow out of the overview even when the order alone is representable", async () => {
    const total = Number.MAX_SAFE_INTEGER;
    const { reader } = snapshot({ total, shipment: "split" });
    const result = await readWorkspaceLandedCosts(reader, 5, { ...header, totalCents: total }, [{ ...product, lineTotalCents: total }]);
    expect(result).toEqual({ lines: new Map(), issue: expect.stringMatching(/saved amounts/), adjustmentCents: null });
  });

  it("reads the entire direct charge scope in a fixed number of queries regardless of line count", async () => {
    async function read(count: number) {
      const lines = Array.from({ length: count }, (_, index) => ({ ...product, id: index + 1 }));
      const total = count * product.lineTotalCents;
      const { reader, execute } = snapshot({ total, products: lines.map(({ id }) => ({ ...basis, id })) });
      const result = await readWorkspaceLandedCosts(reader, 5, { ...header, totalCents: total }, lines);
      expect(result.issue).toBeNull();
      expect(result.lines.size).toBe(count);
      return execute.mock.calls.length;
    }
    expect(await read(501)).toBe(await read(1));
  });

  it("avoids secondary reads for unsupported currencies, unknown totals or no active products", async () => {
    const { reader, execute } = snapshot();
    expect((await readWorkspaceLandedCosts(reader, 5, { ...header, currency: "EUR" }, [product])).issue).toMatch(/USD/);
    expect((await readWorkspaceLandedCosts(reader, 5, { ...header, totalCents: null }, [product])).issue).toMatch(/amounts/);
    expect((await readWorkspaceLandedCosts(reader, 5, header, [{ ...product, status: "cancelled" }])).lines.size).toBe(0);
    expect(execute).not.toHaveBeenCalled();
  });

  it("propagates database failures even if they resemble a classified cost error", async () => {
    const { reader, execute } = snapshot();
    const error = Object.assign(new Error("Database disconnected"), { code: "COST_REVIEW_LIMIT" });
    execute.mockRejectedValueOnce(error);
    await expect(readWorkspaceLandedCosts(reader, 5, header, [product])).rejects.toBe(error);
  });
});
