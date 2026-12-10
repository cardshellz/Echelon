import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import express from "express";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import {
  computeDepositAmountFromPercent,
  computeRemainingPoDepositBalanceCents,
} from "@shared/procurement/po-deposit";
import { createPoDepositService, PoDepositError } from "../../application/po-deposit.service";
import { registerPoDepositRoutes } from "../../interfaces/http/po-deposit.routes";
import { recomputeUnambiguousInvoiceLineCostEvidence } from "../../application/ap-ledger.service";
import type { FinancialCommandDescriptor } from "../../../../platform/commands/transactional-command.service";

vi.mock("../../../../routes/middleware", () => ({
  requirePermission: () => (_req: any, _res: any, next: any) => next(),
}));

const sampleDescriptor: FinancialCommandDescriptor = {
  actorType: "user",
  actorId: "admin-1",
  method: "POST",
  routeTemplate: "/api/purchase-orders/:id/deposits",
  resourceKey: "purchase_order:42",
  idempotencyKey: "11111111-2222-4333-8444-555555555555",
  requestHash: "a".repeat(64),
  commandName: "procurement.po.deposit.record",
  contractVersion: 1,
};

describe("COGS-3: PO Deposit Split-Payment Math", () => {
  it("computes exact 30% / 50% / 70% / 100% cent amounts and avoids 1-cent split drift", () => {
    // $10,000.00 PO -> $3,000.00 (30%) + $7,000.00 remaining
    expect(computeDepositAmountFromPercent(1_000_000, 30)).toBe(300_000);
    expect(computeDepositAmountFromPercent(1_000_000, 50)).toBe(500_000);
    expect(computeDepositAmountFromPercent(1_000_000, 70)).toBe(700_000);
    expect(computeDepositAmountFromPercent(1_000_000, 100)).toBe(1_000_000);
    expect(computeRemainingPoDepositBalanceCents(1_000_000, 300_000)).toBe(700_000);

    // Odd-cent PO ($10,000.01 = 1,000,001 cents): 30% = 300,000 cents, remaining = 700,001 cents (sum = exact 1,000,001!)
    const firstWire = computeDepositAmountFromPercent(1_000_001, 30);
    const secondWire = computeRemainingPoDepositBalanceCents(1_000_001, firstWire);
    expect(firstWire).toBe(300_000);
    expect(secondWire).toBe(700_001);
    expect(firstWire + secondWire).toBe(1_000_001);
  });
});

describe("COGS-3: PO Deposit Service & AP Command Delegation", () => {
  function buildInMemoryDb(options?: { poStatus?: string; currency?: string; linkedInvoiceIds?: number[] }) {
    const poRow = {
      id: 42,
      poNumber: "PO-20261128-042",
      vendorId: 7,
      status: options?.poStatus ?? "sent",
      currency: options?.currency ?? "USD",
      totalCents: 1_000_000,
    };
    const deposits: any[] = [];
    const payments = new Map<number, any>();
    const allocations: any[] = [];
    const linkedInvoices = new Set(options?.linkedInvoiceIds ?? [71]);

    const fakeDb: any = {
      select: (fields?: Record<string, unknown>) => ({
        from: (table: any) => {
          const tableName = table?.[Symbol.for("drizzle:Name")] ?? "";
          if (tableName === "purchase_orders") {
            return {
              where: async () => (poRow ? [poRow] : []),
            };
          }
          if (tableName === "po_deposits" && fields && "deposit" in fields) {
            return {
              innerJoin: () => ({
                where: () => ({
                  orderBy: async () =>
                    deposits.map((dep) => ({
                      deposit: dep,
                      payment: payments.get(dep.apPaymentId),
                    })),
                }),
              }),
            };
          }
          if (tableName === "po_deposits") {
            return {
              where: async () => deposits,
            };
          }
          if (tableName === "ap_payment_allocations") {
            return {
              leftJoin: () => ({
                where: () => ({
                  orderBy: async () => allocations,
                }),
              }),
            };
          }
          if (tableName === "vendor_invoice_po_links") {
            return {
              where: async () =>
                [...linkedInvoices].map((vendorInvoiceId) => ({ vendorInvoiceId })),
            };
          }
          return { where: async () => [] };
        },
      }),
      insert: () => ({
        values: (val: any) => ({
          onConflictDoUpdate: () => ({
            returning: async () => {
              const existingIdx = deposits.findIndex((d) => d.apPaymentId === val.apPaymentId);
              const saved = {
                id: existingIdx >= 0 ? deposits[existingIdx].id : deposits.length + 1,
                ...val,
                createdAt: new Date("2026-11-28T12:00:00.000Z"),
              };
              if (existingIdx >= 0) deposits[existingIdx] = saved;
              else deposits.push(saved);
              return [saved];
            },
          }),
        }),
      }),
      _payments: payments,
      _allocations: allocations,
    };

    return fakeDb;
  }

  it("records a 30% PO deposit via apPaymentCommands.recordPayment with zero upfront allocations and applies it to a linked PO bill", async () => {
    const fakeDb = buildInMemoryDb({ linkedInvoiceIds: [71] });
    const recordPayment = vi.fn(async (input: any) => {
      const paymentRow = {
        id: 501,
        paymentNumber: "PAY-20261128-001",
        vendorId: input.payment.vendorId,
        paymentDate: input.payment.paymentDate,
        paymentCalendarDate: input.payment.paymentCalendarDate,
        paymentMethod: input.payment.paymentMethod,
        referenceNumber: input.payment.referenceNumber,
        bankAccountLabel: input.payment.bankAccountLabel,
        totalAmountCents: input.payment.totalAmountCents,
        currency: "USD",
        status: "completed",
        voidedAt: null,
        notes: input.payment.notes,
        createdBy: input.payment.createdBy,
      };
      fakeDb._payments.set(501, paymentRow);
      return {
        commandId: 1,
        terminalState: "succeeded" as const,
        replayed: false,
        httpStatus: 201,
        body: { id: 501, paymentNumber: "PAY-20261128-001", totalAmountCents: 300_000 },
      };
    });

    const applyPayment = vi.fn(async (_paymentId: number, input: any) => {
      for (const alloc of input.application.allocations) {
        fakeDb._allocations.push({
          id: fakeDb._allocations.length + 1,
          apPaymentId: 501,
          vendorInvoiceId: alloc.vendorInvoiceId,
          appliedAmountCents: alloc.appliedAmountCents,
          invoiceVendorId: 7,
          invoiceCurrency: "USD",
          invoiceStatus: "approved",
        });
      }
      return {
        commandId: 2,
        terminalState: "succeeded" as const,
        replayed: false,
        httpStatus: 200,
        body: { command: "apply_payment", paymentId: 501 },
      };
    });

    const service = createPoDepositService(fakeDb, { recordPayment, applyPayment });

    const recorded = await service.recordPoDeposit(
      42,
      {
        amountCents: 300_000,
        depositPercent: 30,
        paymentDate: "2026-11-28",
        paymentMethod: "wire",
        referenceNumber: "WIRE-30PCT",
      },
      "admin-1",
      sampleDescriptor,
    );

    expect(recordPayment).toHaveBeenCalledTimes(1);
    expect(recordPayment.mock.calls[0][0].payment).toMatchObject({
      vendorId: 7,
      totalAmountCents: 300_000,
      currency: "USD",
      paymentCalendarDate: "2026-11-28",
      paymentMethod: "wire",
      referenceNumber: "WIRE-30PCT",
      allocations: [],
    });
    expect(recorded.summary).toMatchObject({
      purchaseOrderId: 42,
      totalDepositCents: 300_000,
      appliedDepositCents: 0,
      unappliedDepositCents: 300_000,
    });
    expect(recorded.summary?.deposits[0]).toMatchObject({
      apPaymentId: 501,
      depositPercent: 30,
      balanceState: "available",
      unappliedAmountCents: 300_000,
    });

    // Reject applying deposit to an unlinked invoice (#999)
    await expect(
      service.applyPoDepositToInvoices(
        42,
        501,
        {
          expectedVersion: recorded.summary!.deposits[0].balanceVersion,
          allocations: [{ vendorInvoiceId: 999, appliedAmountCents: 300_000 }],
          reason: "Attempt unlinked bill",
        },
        "admin-1",
        sampleDescriptor,
      ),
    ).rejects.toMatchObject({
      code: "PO_DEPOSIT_INVOICE_NOT_LINKED",
      statusCode: 409,
    } satisfies Partial<PoDepositError>);

    // Apply deposit to linked PO bill (#71)
    const applied = await service.applyPoDepositToInvoices(
      42,
      501,
      {
        expectedVersion: recorded.summary!.deposits[0].balanceVersion,
        allocations: [{ vendorInvoiceId: 71, appliedAmountCents: 300_000 }],
        reason: "Apply 30% deposit to supplier bill",
      },
      "admin-1",
      sampleDescriptor,
    );

    expect(applyPayment).toHaveBeenCalledTimes(1);
    expect(applied.summary).toMatchObject({
      totalDepositCents: 300_000,
      appliedDepositCents: 300_000,
      unappliedDepositCents: 0,
    });
    expect(applied.summary?.deposits[0].balanceState).toBe("fully_applied");
  });

  it("rejects recording deposits on cancelled or non-USD purchase orders", async () => {
    const noopCommands = { recordPayment: vi.fn(), applyPayment: vi.fn() };
    const cancelledService = createPoDepositService(
      buildInMemoryDb({ poStatus: "cancelled" }),
      noopCommands,
    );
    await expect(
      cancelledService.recordPoDeposit(
        42,
        { amountCents: 10_000, paymentDate: "2026-11-28", paymentMethod: "wire" },
        "admin-1",
        sampleDescriptor,
      ),
    ).rejects.toMatchObject({ code: "PO_DEPOSIT_PO_CANCELLED", statusCode: 409 });

    const nonUsdService = createPoDepositService(
      buildInMemoryDb({ currency: "EUR" }),
      noopCommands,
    );
    await expect(
      nonUsdService.recordPoDeposit(
        42,
        { amountCents: 10_000, paymentDate: "2026-11-28", paymentMethod: "wire" },
        "admin-1",
        sampleDescriptor,
      ),
    ).rejects.toMatchObject({ code: "PO_DEPOSIT_CURRENCY_UNSUPPORTED", statusCode: 422 });
    expect(noopCommands.recordPayment).not.toHaveBeenCalled();
  });

  it("auto-settles a 100% PO payment in one step when settleAgainstPo is true (no leftover unapplied deposit)", async () => {
    const fakeDb = buildInMemoryDb({ linkedInvoiceIds: [] });
    const recordPayment = vi.fn(async (input: any) => {
      const paymentRow = {
        id: 601,
        paymentNumber: "PAY-20261204-001",
        vendorId: input.payment.vendorId,
        paymentDate: input.payment.paymentDate,
        paymentCalendarDate: input.payment.paymentCalendarDate,
        paymentMethod: input.payment.paymentMethod,
        referenceNumber: input.payment.referenceNumber,
        bankAccountLabel: input.payment.bankAccountLabel,
        totalAmountCents: input.payment.totalAmountCents,
        currency: "USD",
        status: "completed",
        voidedAt: null,
        notes: input.payment.notes,
        createdBy: input.payment.createdBy,
      };
      fakeDb._payments.set(601, paymentRow);
      return {
        commandId: 10,
        terminalState: "succeeded" as const,
        replayed: false,
        httpStatus: 201,
        body: { id: 601, paymentNumber: "PAY-20261204-001", totalAmountCents: 175_450 },
      };
    });

    const applyPayment = vi.fn(async (_paymentId: number, input: any) => {
      for (const alloc of input.application.allocations) {
        fakeDb._allocations.push({
          id: fakeDb._allocations.length + 1,
          apPaymentId: 601,
          vendorInvoiceId: alloc.vendorInvoiceId,
          appliedAmountCents: alloc.appliedAmountCents,
          invoiceVendorId: 7,
          invoiceCurrency: "USD",
          invoiceStatus: "paid",
        });
      }
      return {
        commandId: 11,
        terminalState: "succeeded" as const,
        replayed: false,
        httpStatus: 200,
        body: { command: "apply_payment", paymentId: 601 },
      };
    });

    const ensurePoBill = vi.fn(async () => ({
      targets: [
        {
          invoiceId: 88,
          invoiceNumber: "INV-20261204-001",
          balanceCents: 175_450,
          created: true,
        },
      ],
      hasPendingReviewInvoices: false,
    }));

    const service = createPoDepositService(fakeDb, { recordPayment, applyPayment }, ensurePoBill);
    const recorded = await service.recordPoDeposit(
      42,
      {
        amountCents: 175_450,
        depositPercent: 100,
        paymentDate: "2026-12-04",
        paymentMethod: "wire",
        referenceNumber: "12065752995",
        settleAgainstPo: true,
      },
      "admin-1",
      sampleDescriptor,
    );

    expect(ensurePoBill).toHaveBeenCalledTimes(1);
    expect(applyPayment).toHaveBeenCalledTimes(1);
    expect(applyPayment.mock.calls[0][1].application.allocations).toEqual([
      { vendorInvoiceId: 88, appliedAmountCents: 175_450 },
    ]);
    expect(recorded.summary).toMatchObject({
      totalDepositCents: 175_450,
      appliedDepositCents: 175_450,
      unappliedDepositCents: 0,
    });
    expect(recorded.summary?.deposits[0].balanceState).toBe("fully_applied");
  });

  it("settles an existing unapplied PO deposit (like PO-20261204-001 / PAY-20261204-001) in 1 click via settlePoDepositAgainstPo", async () => {
    const fakeDb = buildInMemoryDb({ linkedInvoiceIds: [] });
    const recordPayment = vi.fn(async (input: any) => {
      fakeDb._payments.set(701, {
        id: 701,
        paymentNumber: "PAY-20261204-001",
        vendorId: input.payment.vendorId,
        paymentDate: input.payment.paymentDate,
        paymentCalendarDate: input.payment.paymentCalendarDate,
        paymentMethod: input.payment.paymentMethod,
        referenceNumber: input.payment.referenceNumber,
        bankAccountLabel: null,
        totalAmountCents: input.payment.totalAmountCents,
        currency: "USD",
        status: "completed",
        voidedAt: null,
        notes: input.payment.notes,
        createdBy: input.payment.createdBy,
      });
      return {
        commandId: 20,
        terminalState: "succeeded" as const,
        replayed: false,
        httpStatus: 201,
        body: { id: 701, paymentNumber: "PAY-20261204-001", totalAmountCents: 175_450 },
      };
    });
    const applyPayment = vi.fn(async (_paymentId: number, input: any) => {
      for (const alloc of input.application.allocations) {
        fakeDb._allocations.push({
          id: fakeDb._allocations.length + 1,
          apPaymentId: 701,
          vendorInvoiceId: alloc.vendorInvoiceId,
          appliedAmountCents: alloc.appliedAmountCents,
          invoiceVendorId: 7,
          invoiceCurrency: "USD",
          invoiceStatus: "paid",
        });
      }
      return {
        commandId: 21,
        terminalState: "succeeded" as const,
        replayed: false,
        httpStatus: 200,
        body: { command: "apply_payment", paymentId: 701 },
      };
    });
    const ensurePoBill = vi.fn(async () => ({
      targets: [
        {
          invoiceId: 91,
          invoiceNumber: "INV-20261204-002",
          balanceCents: 175_450,
          created: true,
        },
      ],
      hasPendingReviewInvoices: false,
    }));

    const service = createPoDepositService(fakeDb, { recordPayment, applyPayment }, ensurePoBill);
    await service.recordPoDeposit(
      42,
      {
        amountCents: 175_450,
        depositPercent: 100,
        paymentDate: "2026-12-04",
        paymentMethod: "wire",
        referenceNumber: "12065752995",
      },
      "admin-1",
      sampleDescriptor,
    );
    expect(applyPayment).not.toHaveBeenCalled();

    const settled = await service.settlePoDepositAgainstPo(
      42,
      701,
      { reason: "Settle PAY-20261204-001 directly against PO-20261204-001" },
      "admin-1",
      {
        ...sampleDescriptor,
        routeTemplate: "/api/purchase-orders/:id/deposits/:paymentId/settle-po",
        resourceKey: "purchase_order:42:deposit:701",
        commandName: "procurement.po.deposit.settle_po",
      },
    );

    expect(ensurePoBill).toHaveBeenCalledTimes(1);
    expect(applyPayment).toHaveBeenCalledTimes(1);
    expect(settled.summary).toMatchObject({
      totalDepositCents: 175_450,
      appliedDepositCents: 175_450,
      unappliedDepositCents: 0,
    });
    expect(settled.summary?.deposits[0].balanceState).toBe("fully_applied");

    // Replaying settle when already settled returns idempotent success without re-applying
    const replayed = await service.settlePoDepositAgainstPo(
      42,
      701,
      {},
      "admin-1",
      sampleDescriptor,
    );
    expect(replayed.commandResult.replayed).toBe(true);
    expect(applyPayment).toHaveBeenCalledTimes(1);
  });
});

describe("COGS-3: PO Deposit HTTP Routes", () => {
  it("serves GET /api/purchase-orders/:id/deposits and POST /api/purchase-orders/:id/deposits with Idempotency-Replayed header", async () => {
    const stubSummary = {
      purchaseOrderId: 42,
      currency: "USD",
      poTotalCents: 1_000_000,
      totalDepositCents: 300_000,
      appliedDepositCents: 0,
      unappliedDepositCents: 300_000,
      deposits: [],
    };
    const stubService = {
      getPoDeposits: vi.fn(async () => stubSummary),
      recordPoDeposit: vi.fn(async () => ({
        commandResult: {
          commandId: 3,
          terminalState: "succeeded" as const,
          replayed: false,
          httpStatus: 201,
          body: { id: 501, paymentNumber: "PAY-20261128-001", totalAmountCents: 300_000 },
        },
        summary: stubSummary,
      })),
      applyPoDepositToInvoices: vi.fn(),
      settlePoDepositAgainstPo: vi.fn(async () => ({
        commandResult: {
          commandId: 4,
          terminalState: "succeeded" as const,
          replayed: false,
          httpStatus: 200,
          body: { command: "apply_payment", paymentId: 501 },
        },
        summary: { ...stubSummary, appliedDepositCents: 300_000, unappliedDepositCents: 0 },
      })),
    };

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).session = { user: { id: "admin-1" } };
      next();
    });
    registerPoDepositRoutes(app, stubService as any);

    const server = createServer(app);
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      const getRes = await fetch(`${baseUrl}/api/purchase-orders/42/deposits`);
      expect(getRes.status).toBe(200);
      expect(await getRes.json()).toEqual(stubSummary);

      const postRes = await fetch(`${baseUrl}/api/purchase-orders/42/deposits`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": "22222222-3333-4444-8555-666666666666",
        },
        body: JSON.stringify({
          amountCents: 300_000,
          depositPercent: 30,
          paymentDate: "2026-11-28",
          paymentMethod: "wire",
        }),
      });
      expect(postRes.status).toBe(201);
      expect(postRes.headers.get("idempotency-replayed")).toBe("false");
      expect(await postRes.json()).toMatchObject({
        id: 501,
        paymentNumber: "PAY-20261128-001",
        depositSummary: stubSummary,
      });

      const settleRes = await fetch(`${baseUrl}/api/purchase-orders/42/deposits/501/settle-po`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": "33333333-4444-4555-8666-777777777777",
        },
        body: JSON.stringify({ reason: "Settle deposit directly against PO" }),
      });
      expect(settleRes.status).toBe(200);
      expect(await settleRes.json()).toMatchObject({
        command: "apply_payment",
        paymentId: 501,
        depositSummary: { appliedDepositCents: 300_000, unappliedDepositCents: 0 },
      });
    } finally {
      await new Promise<void>((done, reject) =>
        server.close((err) => (err ? reject(err) : done())),
      );
    }
  });
});

describe("COGS-3: Instant Invoice PPV Evidence Recomputation & Approval Tier Default", () => {
  it("recomputes 100% product costComponentEvidence when editing unit price on a pure-product PO invoice line", () => {
    const importedFromPo = {
      purchaseOrderLineId: 18,
      costComponentEvidence: {
        contractVersion: 1,
        packagingTreatment: "separate",
        source: "purchase_order_import",
        productMills: 25_000_000, // $250.00
        packagingMills: 0,
        adjustmentMills: 0,
      },
    };

    // Price edited from $2.50 -> $2.65 on 100 pcs ($265.00 = 26,500 cents -> 2,650,000 mills)
    expect(recomputeUnambiguousInvoiceLineCostEvidence(importedFromPo, 26_500)).toEqual({
      contractVersion: 1,
      packagingTreatment: "separate",
      source: "operator_review",
      productMills: 2_650_000,
      packagingMills: 0,
      adjustmentMills: 0,
    });
  });

  it("falls back to null when invoice line is unlinked, missing prior evidence, or has non-zero packaging/adjustments", () => {
    expect(
      recomputeUnambiguousInvoiceLineCostEvidence(
        { purchaseOrderLineId: null, costComponentEvidence: null },
        10_000,
      ),
    ).toBeNull();

    expect(
      recomputeUnambiguousInvoiceLineCostEvidence(
        {
          purchaseOrderLineId: 18,
          costComponentEvidence: {
            contractVersion: 1,
            packagingTreatment: "separate",
            source: "operator_review",
            productMills: 1_200_000,
            packagingMills: 100_000,
            adjustmentMills: 0,
          },
        },
        15_000,
      ),
    ).toBeNull();
  });

  it("uses apPaymentCommands exclusively in po-deposit.service.ts and defaults new approval tiers to admin in Settings.tsx", () => {
    const serviceSource = readFileSync(
      resolve(process.cwd(), "server/modules/procurement/application/po-deposit.service.ts"),
      "utf8",
    );
    expect(serviceSource).toContain("paymentCommands.recordPayment(");
    expect(serviceSource).toContain("paymentCommands.applyPayment(");
    expect(serviceSource).not.toContain("apLedger.recordPayment(");

    const settingsSource = readFileSync(
      resolve(process.cwd(), "client/src/pages/Settings.tsx"),
      "utf8",
    );
    expect(settingsSource).toContain('approverRole: "admin"');
  });
});
