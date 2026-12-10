import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../infrastructure/shipment-billing-ownership.repository", () => ({
  readInvoiceSourceCapabilities: vi.fn(async () => {
    const verified = { allowed: true, code: "AP_INVOICE_SOURCE_VERIFIED", reason: "Fixture verified." };
    return { purchaseOrderLinks: verified, approval: verified, payment: verified, freightSourceLineIds: [] };
  }),
  readShipmentBillingOwnership: vi.fn(async () => new Map()),
}));

vi.mock("../../../inventory/infrastructure/cost-evidence.repository", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../inventory/infrastructure/cost-evidence.repository")>()),
  lockInventoryCostGraph: vi.fn(async () => undefined),
}));

vi.mock("../../../../platform/document-numbering/document-number.repository", () => ({
  allocateDocumentNumber: vi.fn(async () => "PAY-20261210-099"),
  readSuggestedInvoiceNumber: vi.fn(),
}));

const tables = vi.hoisted(() => ({
  apPayments: { id: "ap_payments.id", referenceNumber: "ap_payments.reference_number" },
  apPaymentAllocations: {
    id: "ap_payment_allocations.id",
    apPaymentId: "ap_payment_allocations.ap_payment_id",
    vendorInvoiceId: "ap_payment_allocations.vendor_invoice_id",
    appliedAmountCents: "ap_payment_allocations.applied_amount_cents",
  },
  vendorInvoices: {
    id: "vendor_invoices.id",
    vendorId: "vendor_invoices.vendor_id",
    currency: "vendor_invoices.currency",
    status: "vendor_invoices.status",
    balanceCents: "vendor_invoices.balance_cents",
    invoicedAmountCents: "vendor_invoices.invoiced_amount_cents",
    paidAmountCents: "vendor_invoices.paid_amount_cents",
    creditedAmountCents: "vendor_invoices.credited_amount_cents",
    updatedAt: "vendor_invoices.updated_at",
  },
  vendorInvoicePoLinks: {
    id: "vendor_invoice_po_links.id",
    vendorInvoiceId: "vendor_invoice_po_links.vendor_invoice_id",
    purchaseOrderId: "vendor_invoice_po_links.purchase_order_id",
  },
  purchaseOrders: {
    id: "purchase_orders.id",
    status: "purchase_orders.status",
    financialStatus: "purchase_orders.financial_status",
    firstInvoicedAt: "purchase_orders.first_invoiced_at",
    firstPaidAt: "purchase_orders.first_paid_at",
    fullyPaidAt: "purchase_orders.fully_paid_at",
  },
  poStatusHistory: { id: "po_status_history.id" },
  vendorInvoiceLines: { id: "vendor_invoice_lines.id" },
  vendorInvoiceAttachments: { id: "vendor_invoice_attachments.id" },
  purchaseOrderLines: { id: "purchase_order_lines.id" },
  vendors: { id: "vendors.id" },
  inboundFreightCosts: { id: "inbound_freight_costs.id" },
  inboundShipments: { id: "inbound_shipments.id" },
  auditEvents: { id: "audit_events.id" },
}));

const mocks = vi.hoisted(() => ({
  db: { select: vi.fn(), insert: vi.fn(), transaction: vi.fn() },
  readPoFinancialEvidenceSourcesWithClient: vi.fn(),
  detectFinancialExceptions: vi.fn(),
}));

vi.mock("../../../../db", () => ({ db: mocks.db }));
vi.mock("@shared/schema", () => tables);
vi.mock("../../infrastructure/po-financial-evidence.repository", () => ({
  readPoFinancialEvidenceSourcesWithClient: mocks.readPoFinancialEvidenceSourcesWithClient,
}));
vi.mock("../../application/po-exceptions.service", () => ({
  detectMatchMismatch: vi.fn(),
  detectFinancialExceptions: mocks.detectFinancialExceptions,
}));
vi.mock("../../../inventory/application/cogs.service", () => ({ COGSService: class {} }));
vi.mock("../../application/purchase-cost-application.service", () => ({
  reconcilePurchaseCostEvidence: vi.fn(),
}));

function makeSelectChain(result: unknown[]) {
  const chain: any = {};
  chain.from = vi.fn(() => chain);
  chain.innerJoin = vi.fn(() => chain);
  chain.leftJoin = vi.fn(() => chain);
  chain.where = vi.fn(() => chain);
  chain.for = vi.fn(() => chain);
  chain.orderBy = vi.fn(() => chain);
  chain.limit = vi.fn(() => Promise.resolve(result));
  chain.offset = vi.fn(() => chain);
  chain.then = (resolve: (v: unknown[]) => unknown, reject: (r: unknown) => unknown) =>
    Promise.resolve(result).then(resolve, reject);
  return chain;
}

function buildTx(
  selectResults: unknown[][],
  duplicateRows: Record<string, unknown>[],
  returnedPayment = { id: 301, paymentNumber: "PAY-20261210-099" },
) {
  const queue = [...selectResults];
  return {
    select: vi.fn((projection: any) => {
      if (
        projection?.payment === tables.apPayments &&
        projection?.amount === tables.apPaymentAllocations.appliedAmountCents
      ) {
        return makeSelectChain([]);
      }
      return makeSelectChain(queue.shift() ?? []);
    }),
    execute: vi.fn(async (query: unknown) => {
      const text = JSON.stringify(query);
      if (text.includes("target_pos")) {
        return { rows: duplicateRows };
      }
      return { rows: [] };
    }),
    insert: vi.fn((table: unknown) => ({
      values: vi.fn(() => {
        if (table === tables.apPayments) {
          return { returning: vi.fn(() => Promise.resolve([returnedPayment])) };
        }
        return Promise.resolve([]);
      }),
    })),
    update: vi.fn(() => ({
      set: vi.fn(() => ({
        where: vi.fn(() => Promise.resolve([])),
      })),
    })),
  };
}

describe("AP duplicate wire/reference guardrail on same PO (PO-20260910-001 regression)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.detectFinancialExceptions.mockResolvedValue(undefined);
    mocks.db.select.mockReturnValue(makeSelectChain([]));
    mocks.db.insert.mockReturnValue({ values: vi.fn(() => Promise.resolve([])) });
  });

  it("rejects recording a duplicate wire reference + amount on a bill belonging to the same PO with 409 AP_PAYMENT_DUPLICATE_REFERENCE_ON_PO", async () => {
    const { recordPayment } = await import("../../application/ap-ledger.service");

    const tx = buildTx(
      [
        [
          {
            id: 162,
            vendorId: 8,
            currency: "USD",
            status: "approved",
            invoicedAmountCents: 1942500,
            paidAmountCents: 0,
            creditedAmountCents: 0,
            balanceCents: 1942500,
          },
        ],
      ],
      [
        {
          payment_id: 203,
          payment_number: "PAY-20261109-001",
          invoice_number: "INV-20261109-001",
          po_number: "PO-20260910-001",
        },
      ],
    );

    mocks.db.transaction.mockImplementation(async (cb: any) => cb(tx));

    await expect(
      recordPayment(
        {
          vendorId: 8,
          paymentDate: new Date("2026-09-10T00:00:00.000Z"),
          paymentCalendarDate: "2026-09-10",
          paymentMethod: "wire",
          referenceNumber: "3234976253ES",
          totalAmountCents: 388500,
          allocations: [{ vendorInvoiceId: 162, appliedAmountCents: 388500 }],
          createdBy: "buyer-1",
        },
        { now: new Date("2026-12-10T18:00:00.000Z") },
      ),
    ).rejects.toMatchObject({
      statusCode: 409,
      details: expect.objectContaining({
        code: "AP_PAYMENT_DUPLICATE_REFERENCE_ON_PO",
        existingPaymentNumber: "PAY-20261109-001",
        existingInvoiceNumber: "INV-20261109-001",
        poNumber: "PO-20260910-001",
      }),
    });

    expect(tx.insert).not.toHaveBeenCalled();
  });

  it("allows split wires with the same reference number when applied to a different PO", async () => {
    const { recordPayment } = await import("../../application/ap-ledger.service");

    mocks.readPoFinancialEvidenceSourcesWithClient.mockResolvedValue(
      new Map([
        [
          149,
          {
            purchaseOrderId: 149,
            vendorId: 8,
            currency: "USD",
            invoices: [
              {
                id: 170,
                vendorId: 8,
                currency: "USD",
                status: "paid",
                invoicedAmountCents: 388500,
                paidAmountCents: 388500,
                balanceCents: 0,
                links: [{ purchaseOrderId: 149, purchaseOrderVendorId: 8, purchaseOrderCurrency: "USD" }],
                lines: [{ id: 1, purchaseOrderLineId: 300, purchaseOrderId: 149, freightCostId: null, lineTotalCents: 388500 }],
                payments: [
                  {
                    allocationId: 1,
                    paymentId: 301,
                    paymentVendorId: 8,
                    paymentCurrency: "USD",
                    paymentStatus: "completed",
                    appliedAmountCents: 388500,
                  },
                ],
              },
            ],
          },
        ],
      ]),
    );

    const tx = buildTx(
      [
        [
          {
            id: 170,
            vendorId: 8,
            currency: "USD",
            status: "approved",
            invoicedAmountCents: 388500,
            paidAmountCents: 0,
            creditedAmountCents: 0,
            balanceCents: 388500,
          },
        ],
        [
          {
            id: 170,
            vendorId: 8,
            currency: "USD",
            status: "approved",
            invoicedAmountCents: 388500,
            paidAmountCents: 0,
            creditedAmountCents: 0,
            balanceCents: 388500,
          },
        ],
        [{ total: 388500 }],
        [{ purchaseOrderId: 149 }],
        [
          {
            status: "sent",
            financialStatus: "invoiced",
            firstInvoicedAt: new Date(),
            firstPaidAt: null,
            fullyPaidAt: null,
          },
        ],
        [{ id: 170, vendorId: 8, currency: "USD", invoicedAmountCents: 388500, paidAmountCents: 388500, creditedAmountCents: 0, balanceCents: 0, status: "paid" }],
      ],
      [],
    );

    mocks.db.transaction.mockImplementation(async (cb: any) => cb(tx));

    const result = await recordPayment(
      {
        vendorId: 8,
        paymentDate: new Date("2026-09-10T00:00:00.000Z"),
        paymentCalendarDate: "2026-09-10",
        paymentMethod: "wire",
        referenceNumber: "3234976253ES",
        totalAmountCents: 388500,
        allocations: [{ vendorInvoiceId: 170, appliedAmountCents: 388500 }],
        createdBy: "buyer-1",
      },
      { now: new Date("2026-12-10T18:00:00.000Z") },
    );

    expect(result).toEqual({ id: 301, paymentNumber: "PAY-20261210-099" });
    expect(tx.insert).toHaveBeenCalledWith(tables.apPayments);
  });
});
