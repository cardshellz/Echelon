import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { supplierDispatchCommand } from "@shared/procurement/po-dispatch";
import { executeDispatch } from "../../../../lib/supplier-dispatch-command";
import {
  defaultReceiveConfigurationOption,
  type ReceiveConfigurationOption,
} from "../../../../pages/PurchaseOrderEdit";
import { createEmptyPoLinePricingDraft } from "../../PoLinePricingEditor";

const eachOption: ReceiveConfigurationOption = {
  variantId: 101,
  sku: "SLV-EA",
  name: "Each",
  unitsPerVariant: 1,
};

const packOption: ReceiveConfigurationOption = {
  variantId: 102,
  sku: "SLV-P100",
  name: "Pack of 100",
  unitsPerVariant: 100,
};

const caseOption: ReceiveConfigurationOption = {
  variantId: 103,
  sku: "SLV-C1000",
  name: "Case of 1000",
  unitsPerVariant: 1000,
};

describe("UI-1 — Unified Purchasing Navigation & Fast Spreadsheet PO Composer", () => {
  it("consolidates Purchasing, Bills & Payments, Outbound Shipments, and Dropship Partners in AppShell", () => {
    const appShell = readFileSync(
      join(process.cwd(), "client/src/components/layout/AppShell.tsx"),
      "utf8",
    );
    const shipmentsSection = readFileSync(
      join(
        process.cwd(),
        "client/src/pages/purchase-order-detail/PoShipmentsAndReceiptsSection.tsx",
      ),
      "utf8",
    );

    expect(appShell).toContain('label: "Purchasing"');
    expect(appShell).toContain('label: "Bills & Payments", icon: Receipt, href: "/purchasing/bills"');
    expect(appShell).toContain('label: "Inventory Costs", icon: DollarSign, href: "/inventory/costs"');
    expect(appShell).toContain('label: "Outbound Shipments"');
    expect(appShell).toContain('label: "Partners & Stores"');
    expect(appShell).not.toContain('label: "Dropship Partners"');
    expect(appShell).not.toContain('label: "Accounts Payable"');
    expect(appShell).not.toContain('label: "All Vendors"');
    expect(shipmentsSection).not.toContain('href="/vendors"');
    expect(shipmentsSection).toContain('href="/suppliers"');
  });

  it("auto-selects Receive As from lone variant or matching purchase UOM pack size", () => {
    expect(defaultReceiveConfigurationOption([], null)).toBeNull();
    expect(defaultReceiveConfigurationOption([eachOption], null)).toEqual(eachOption);

    const caseQuote = createEmptyPoLinePricingDraft({
      basis: "per_purchase_uom",
      purchaseUom: "case",
      uomQuantity: "3",
      piecesPerUom: "1000",
      pricePerUomDollars: "25.00",
    });
    expect(
      defaultReceiveConfigurationOption([eachOption, packOption, caseOption], caseQuote),
    ).toEqual(caseOption);

    const pieceQuote = createEmptyPoLinePricingDraft({
      basis: "per_piece",
      quantityPieces: "500",
      unitPriceDollars: "0.025",
    });
    expect(
      defaultReceiveConfigurationOption([packOption, caseOption], pieceQuote),
    ).toEqual(packOption);
  });

  it("keeps external attestation out of editor saves and supplier email commands", async () => {
    const editor = readFileSync(join(process.cwd(), "client/src/pages/PurchaseOrderEdit.tsx"), "utf8");
    expect(editor).not.toContain("confirmedSentExternally");
    expect(editor).not.toContain("executeDispatch");
    const command = supplierDispatchCommand.parse({
      kind: "email", intent: "initial", reviewVersion: "a".repeat(64),
      documentId: 91, confirmed: true, toEmail: "vendor@example.invalid",
    });
    const key = "reviewed-email-91";
    const request = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({
      receipt: { id: 1, purchaseOrderId: 17, documentId: 91, emailId: 21, commandKey: key,
        kind: "email", recordedAt: "2026-12-01T00:00:00Z" },
      replayed: false,
    }, { status: 202 }));
    try {
      await executeDispatch({ poId: 17, key, command });
      expect(request).toHaveBeenCalledExactlyOnceWith("/api/purchase-orders/17/dispatches", {
        method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": key },
        body: JSON.stringify(command),
      });
      expect(supplierDispatchCommand.safeParse({ ...command, confirmedSentExternally: true }).success).toBe(false);
      expect(supplierDispatchCommand.safeParse({ ...command, evidenceReference: "Portal receipt" }).success).toBe(false);
    } finally {
      request.mockRestore();
    }
  });
});
