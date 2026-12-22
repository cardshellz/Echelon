import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import { canOfferWorkspaceReceipt } from "@shared/procurement/workspace";
import { costFingerprint } from "../../../inventory/cost-evidence-values.api";
import { reviewSupplierChange } from "../../application/po-supplier-review";
import { fetchInFlightPoAgingRows } from "../../infrastructure/in-flight-po-aging.repository";
import type { SupplierSource } from "../../infrastructure/po-supplier-change.repository";
import { readPurchasePlanningSupply } from "../../infrastructure/purchase-planning-receipt-supply.repository";
import { CANCELLABLE_FROM, VOIDABLE_FROM } from "../../purchasing/purchasing.types";

describe("existing orders recorded without dispatch", () => {
  it.each([
    ["approved", "draft", 100, false],
    ["placed", "placed", 100, true],
    ["placed", "shipped", 100, true],
    ["placed", "placed", null, false],
    ["placed", "placed", 0, false],
    ["placed", "cancelled", 100, false],
    ["placed", "short_closed", 100, false],
  ] as const)("checks receipt availability for %s / %s with %s open", (status, physicalStatus, open, allowed) => {
    expect(canOfferWorkspaceReceipt({ status, physicalStatus }, open)).toBe(allowed);
  });

  it("requires a void instead of ordinary cancellation", () => {
    expect(CANCELLABLE_FROM.has("placed")).toBe(false);
    expect(VOIDABLE_FROM.has("placed")).toBe(true);
  });

  it.each([
    { status: "placed", physicalStatus: "placed", supplierCommitted: false },
    { status: "approved", physicalStatus: "draft", supplierCommitted: true },
  ])("blocks a supplier swap for a current or historical commitment %j", ({ status, physicalStatus, supplierCommitted }) => {
    const updatedAt = new Date("2026-05-01T00:00:00Z");
    const source = {
      header: { status, physicalStatus, financialStatus: "unbilled", sentToVendorAt: null, vendorAckDate: null, updatedAt },
      history: [], lines: [], supplierCommitted, recommendation: false,
    } as unknown as SupplierSource;
    const request = { expectedUpdatedAt: updatedAt.toISOString(), vendorId: 2, reason: "Review a different supplier" };
    expect(() => reviewSupplierChange(source, request, "buyer", updatedAt)).toThrow(expect.objectContaining({
      statusCode: 409, details: { code: "PO_SUPPLIER_HISTORY_EXISTS" },
    }));
  });

  it("preserves outstanding version 2 supplier previews for orders without a commitment", () => {
    const updatedAt = new Date("2026-05-01T00:00:00Z");
    const source = {
      header: { id: 5, vendorId: 1, status: "approved", physicalStatus: "draft", financialStatus: "unbilled",
        currency: "USD", totalCents: 500, sentToVendorAt: null, vendorAckDate: null, updatedAt },
      vendor: { id: 2, active: 1, currency: "USD" }, history: [], recommendation: false,
      lines: [{ id: 1, lineNumber: 1, lineType: "fee", description: "Tooling", status: "open", productId: null,
        vendorProductId: null, orderQty: 1, lineTotalCents: 500, updatedAt }],
    };
    const request = { expectedUpdatedAt: updatedAt.toISOString(), vendorId: 2, reason: "Review a different supplier" };
    const previousVersion = costFingerprint({
      version: 2, source: { ...source, sent: false }, request, actorId: "buyer", lines: [], totalCents: 500,
    });
    const current = { ...source, supplierCommitted: false } as unknown as SupplierSource;
    expect(reviewSupplierChange(current, request, "buyer", updatedAt).preview.previewVersion).toBe(previousVersion);
  });

  it("keeps placed supply in both queries without treating approval as a delivery", async () => {
    const dialect = new PgDialect();
    const queries: unknown[][] = [];
    const db = { execute: async (query: SQL) => {
      queries.push(dialect.sqlToQuery(query).params);
      return { rows: [] };
    } };
    await readPurchasePlanningSupply(db);
    await fetchInFlightPoAgingRows(db);
    expect(queries[0]).toContainEqual(["approved", "placed", "sent", "acknowledged", "partially_received"]);
    expect(queries[1]).toContainEqual(["placed", "sent", "acknowledged", "partially_received"]);
  });
});
