import { type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Transaction } from "../../application/purchase-workspace-read";
import { readWorkspaceLandedCosts } from "../../application/workspace-landed-costs";
import * as tax from "../../infrastructure/purchase-tax-costs.repository";

const header = { currency: "USD", totalCents: 1000, taxCents: null, shippingCostCents: null, discountCents: null };
const product = { id: 21, orderQty: 10, lineTotalCents: 1000, lineType: "product", status: "closed" };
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
  shipment?: "split" | "incomplete" | "unverified";
  direct?: Row[] | null;
  products?: Row[];
  taxRows?: Row[];
}

// Run the actual owner queries against one read-only snapshot with no pool or
// transaction method. Unexpected SQL (including any write) fails the test.
function snapshot(sources: Sources = {}) {
  const linked = { id: 11, inbound_shipment_id: 3, purchase_order_line_id: 21, qty_shipped: 8, shipment_status: "closed" };
  function records(sql: string): Row[] {
    if (sql.startsWith("SELECT currency,total_cents")) {
      return [{ currency: "USD", total_cents: sources.total ?? 1000, tax_active: !!sources.taxRows }];
    }
    if (sql.startsWith("SELECT line.id,line.inbound_shipment_id,line.purchase_order_line_id")) return sources.shipment ? [linked] : [];
    if (sql.startsWith("SELECT cost.id,cost.inbound_shipment_id")) return [{
      id: 31, inbound_shipment_id: 3, cost_type: "freight", currency: "USD", estimated_cents: 100, actual_cents: null,
      vendor_id: null, vendor_invoice_id: sources.shipment === "unverified" ? 9 : null,
      allocation_method: "by_quantity", cost_status: "estimated",
    }];
    if (sql.startsWith("WITH selected AS") || sql.startsWith("SELECT line.id,line.supplier_credit_id")) return [];
    if (sql.startsWith("SELECT allocation.shipment_cost_id")) {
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
