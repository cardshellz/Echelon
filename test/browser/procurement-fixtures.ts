import { staffAuthorityFixture } from "./fixtures/staff-authority.fixture";
import { SYSTEM_ROLES } from "../../server/modules/identity/domain/identity.domain";
import { relationshipFixture } from "../fixtures/document-relationships";
import { invoiceSourceFixture, unbilledOwnershipFixture } from "../fixtures/invoice-source";
import type { Page } from "@playwright/test";
import type { ProcurementWorkspace } from "../../shared/procurement/workspace";

export async function mockOrderOverview(page: Page, id: number, poNumber: string, status: string, totalCents = 12500) {
  const version = "8".repeat(64);
  await page.route("**/api/v1/procurement/orders/" + id, route => route.fulfill({
    headers: { ETag: '"' + version + '"' },
    json: {
      version, approvalReview: null,
      order: { id: String(id), poNumber, vendorId: "2", vendorName: "Test vendor", status,
        physicalStatus: status, financialStatus: "unbilled", currency: "USD", totalCents, lines: [] },
      balances: { orderedPieces: 0, receivedPieces: 0, cancelledPieces: 0, openPieces: 0, assignedPieces: 0,
        unassignedPieces: 0, pendingPutawayPieces: 0, billedCents: 0, paidCents: 0, creditedCents: 0,
        outstandingCents: 0, advanceCents: 0, unappliedAdvanceCents: 0 },
      sources: { shipments: [], receipts: [], invoices: [], payments: [] },
      costing: { status: "no_requests", pendingCount: 0 }, exceptions: [],
      primaryActionId: "review",
      actions: [{ id: "review", owner: "purchasing", label: "Open purchase order", href: "/purchase-orders/" + id + "?tab=lifecycle" }],
    } satisfies ProcurementWorkspace,
  }));
}

// Deliberately fictional documents. Empty receiving list proves detail loading
// is independent of list pagination/filtering. Mutations fail every test.
export const po = (id: number) => ({ id, poNumber: `TEST-PO-${id}`, status: "acknowledged", physicalStatus: "acknowledged", financialStatus: "unpaid", vendorId: 2, vendor: { name: "Test vendor" }, lines: [], subtotalCents: 10000, totalCents: 10000 });
const shipment = { id: 42, shipmentNumber: "TEST-SHIP-42", status: "booked", mode: "sea_fcl", purchaseOrderId: 17, lines: [{ id: 1, purchaseOrderId: 99, purchaseOrderLineId: 1, sku: "TEST-SKU", productName: "Test product", qtyShipped: 10, cartonCount: 1 }], costs: [{ billingOwnership: { ...unbilledOwnershipFixture(), state: "billed", activeInvoiceId: 71, activeInvoiceLineId: 51, activeInvoiceLineIds: [51], referencedInvoiceIds: [71], canCreateInvoice: false, canLinkExistingLine: false }, derivedStatus: "paid", id: 1, costType: "freight", description: "Test freight", estimatedCents: 10000, actualCents: 10000, linkedInvoice: { id: 71, invoiceNumber: "TEST-INV-71", status: "paid" } }], statusHistory: [] };
const invoice = { sourceCapabilities: invoiceSourceFixture("shipment"), currency: "USD", invoiceDate: "2026-10-19T00:00:00.000Z", id: 71, invoiceNumber: "TEST-INV-71", vendorId: 2, vendorName: "Test vendor", inboundShipmentId: 42, shipmentNumber: "TEST-SHIP-42", status: "paid", invoicedAmountCents: 10000, balanceCents: 0, hasSupplierCreditHistory: false, paidAmountCents: 10000, creditedAmountCents: 0, settledAmountCents: 10000, lines: [], poLinks: [{ id: 1, purchaseOrderId: 99, poNumber: "TEST-PO-99" }], attachments: [], payments: [] };
export const receipt = (id: number) => ({ reversalCapability: { allowed: true, code: null, reason: null }, id, receiptNumber: `TEST-RECEIPT-${id}`, createdAt: "2026-09-01T12:00:00Z", status: "closed", purchaseOrderId: 99, inboundShipmentId: 42, lines: [], vendorId: 2, vendorName: "Test vendor" });

export async function installFixtures(page: Page, options: { permissions?: readonly string[] } = {}) {
  // Match the actual seeded administrator grant catalog. Restricted/negative
  // scenarios explicitly override this actor instead of relying on a role label.
  const permissions = options.permissions ?? SYSTEM_ROLES.admin.permissions;
  const failures: string[] = [];
  page.on("pageerror", (error) => failures.push(error.message));
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    if (request.method() !== "GET") {
      failures.push(`Unexpected mutation: ${request.method()} ${request.url()}`);
      return route.abort();
    }
    const path = new URL(request.url()).pathname;
    let json: unknown = [];
    if (/^\/api\/procurement\/relationships\/(purchase|shipment|receipt)\/\d+$/.test(path)) {
      const parts = path.split("/");
      json = relationshipFixture({ kind: parts[4] as "purchase" | "shipment" | "receipt", id: Number(parts[5]) });
    }
    else if (path === "/api/auth/me") json = staffAuthorityFixture({ user: { id: "test-user", username: "test", role: "admin" }, permissions, systemRoles: ["admin"] });
    else if (path === "/api/warehouse-holds" && new URL(request.url()).searchParams.get("summary") === "true") {
      json = { total: 0, overdue: 0, rows: [] };
    }
    else if (path === "/api/settings/procurement") json = { useNewPoEditor: true };
    else if (/^\/api\/purchase-orders\/\d+\/financial-evidence$/.test(path)) json = {
      purchaseOrderId: Number(path.split("/")[3]), currency: "USD", state: "complete",
      invoicedAmountCents: 0, paidAmountCents: 0, creditedAmountCents: 0, settledAmountCents: 0, outstandingAmountCents: 0,
      invoiceCount: 0, reviewReasons: [],
    };
    else if (/^\/api\/purchase-orders\/\d+\/landed-costs$/.test(path)) json = {
      purchaseOrderId: Number(path.split("/")[3]), currency: "USD", hasActiveInboundShipment: false,
      totalCents: 0, freightCents: 0, dutyCents: 0, otherCents: 0, charges: [], lineAllocations: [], pendingChargeIds: [],
    };
    else if (/^\/api\/purchase-orders\/\d+\/deposits$/.test(path)) json = {
      purchaseOrderId: Number(path.split("/")[3]), currency: "USD", poTotalCents: 10000,
      totalDepositCents: 0, appliedDepositCents: 0, unappliedDepositCents: 0, deposits: [],
    };
    else if (/^\/api\/purchase-orders\/\d+\/cost-reporting$/.test(path)) json = {
      purchaseOrderId: Number(path.split("/")[3]), configuration: "not_configured", deliveries: [], unqueuedEventCount: 0, truncated: false,
    };
    else if (/^\/api\/inbound-shipments\/\d+\/receiving-setup$/.test(path)) json = {
      shipmentId: Number(path.split("/")[3]), ready: false, issueCount: 0, lines: [],
    };
    else if (/^\/api\/inbound-shipments\/\d+\/tracking$/.test(path)) json = {
      pollingEnabled: false, providers: [
        { provider: "searates", configured: false, setup: "SeaRates credentials required." },
        { provider: "shipstation", configured: false, setup: "ShipStation credentials required." },
      ], references: [],
    };
    else if (/^\/api\/purchase-orders\/\d+\/shipment-cost-summary$/.test(path)) json = {
      currency:"USD",shipmentCount:0,chargeCount:0,freightCents:0,dutyCents:0,otherCents:0,totalCents:0,
      poAmountCents:10000,combinedCostCents:10000,estimatedCents:0,unallocatedChargeCount:0,unsupportedCurrencyCount:0,
      appliedLines:0,reviewLines:0,pendingLines:0,inventoryCosting:"no_costs",
    };
    else if (/^\/api\/purchase-orders\/\d+\/shipment-costs$/.test(path)) json = {
      summary: {
        currency: "USD", shipmentCount: 0, chargeCount: 0, freightCents: 0, dutyCents: 0, otherCents: 0, totalCents: 0,
        poAmountCents: 10000, combinedCostCents: 10000, estimatedCents: 0, unallocatedChargeCount: 0, unsupportedCurrencyCount: 0,
        appliedLines: 0, reviewLines: 0, pendingLines: 0, inventoryCosting: "no_costs",
      },
      supplier: { freightCents: 0, dutyCents: 0 },
      totals: { freightCents: 0, dutyCents: 0, combinedCostCents: 10000 }, lines: [],
    };
    else if (/^\/api\/purchase-orders\/(17|99)$/.test(path)) json = po(Number(path.split("/").at(-1)));
    else if (/\/purchase-orders\/\d+\/shipments$/.test(path)) json = [shipment];
    else if (/\/purchase-orders\/\d+\/receipts$/.test(path)) json = { receipts: [{ id: 1, receivingOrderId: 31, purchaseOrderLineId: 1, qtyReceived: 10 }] };
    else if (/\/purchase-orders\/\d+\/invoices$/.test(path)) json = { invoices: [invoice] };
    else if (/\/purchase-orders\/\d+\/exceptions$/.test(path)) json = { exceptions: [] };
    else if (/\/purchase-orders\/\d+\/quantity-amendment\/history$/.test(path)) json = { entries: [], nextCursor: null };
    else if (/\/purchase-orders\/\d+\/history$/.test(path)) json = { history: [] };
    else if (/\/purchase-orders\/\d+\/dispatches\/history$/.test(path)) {
      json = { purchaseOrderId: Number(path.split("/")[3]), entries: [] };
    }
    else if (path === "/api/purchase-orders") json = { purchaseOrders: [], total: 0 };
    else if (["/api/purchase-orders/work-list", "/api/ap-payments/work-list", "/api/vendor-invoices/work-list"].includes(path)) json = { items: [], total: 0, limit: Number(new URL(request.url()).searchParams.get("limit") ?? 50), offset: Number(new URL(request.url()).searchParams.get("offset") ?? 0), nextOffset: null };
    else if (path === "/api/inbound-shipments/42") json = shipment;
    else if (/^\/api\/inbound-shipments\/\d+\/cost-review$/.test(path)) json = {
      shipmentId: Number(path.split("/")[3]), lines: [],
    };
    else if (path === "/api/inbound-shipments/42/allocation-status") json = { issues: [], costs: [], status: "allocated", blockerCount: 0, warningCount: 0, lineCount: 1, allocatableCostCount: 1, effectiveCostCents: 10000, unallocatedCents: 0 };
    else if (path === "/api/inbound-shipments/42/invoices") json = { invoices: [invoice], summary: { invoiceCount: 1, activeInvoiceCount: 1, totalInvoicedCents: 10000, totalPaidCents: 10000, outstandingCents: 0 } };
    else if (path === "/api/cogs/unit-margins") json = {
      plans: [],
      summary: {
        totalProducts: 0, costedProducts: 0, uncostedProducts: 0,
        totalOnHandValueCents: 0, totalOnHandBasePieces: 0,
        landedPendingLots: 0, landedPendingValueCents: 0,
      },
      products: [],
    };
    else if (path === "/api/vendor-invoices/71") json = invoice;
    else if (/^\/api\/vendor-invoices\/\d+\/transition-history$/.test(path)) json = [];
    else if (/^\/api\/v1\/receiving\/orders\/\d+\/destinations$/.test(path)) json = {
      receivingOrderId: Number(path.split("/")[5]), defaultDock: { id: 5, code: "RCV-01" },
      destinations: [{ id: 5, code: "RCV-01", locationType: "receiving", primaryForLineIds: [] }],
    };
    else if (/^\/api\/receiving\/\d+\/quarantine$/.test(path)) json = {
      receivingOrderId: Number(path.split("/")[3]), warehouseId: 1,
      canRecord: { allowed: true, reason: null }, canAcceptAll: { allowed: true, reason: null }, observations: [],
    };
    else if (/^\/api\/receiving\/\d+$/.test(path)) json = receipt(Number(path.split("/").at(-1)));
    else if (path.endsWith("/validation-warnings")) json = { warnings: [] };
    else if (path.endsWith("/reversals")) json = { reversals: [] };
    await route.fulfill({ json });
  });
  return failures;
}
