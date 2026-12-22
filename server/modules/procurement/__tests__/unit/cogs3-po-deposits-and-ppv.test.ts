import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import express from "express";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import {
  canPayPoBill,
  canRecordPoAdvance,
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

describe("PO advance boundary", () => {
  const request = { amountCents: 300_000, paymentDate: "2026-11-28", paymentMethod: "wire" as const,
    referenceNumber: "WIRE-12", depositPercent: 30 };
  const receipt = { commandId: 3, httpStatus: 201, terminalState: "succeeded" as const, replayed: true,
    body: { id: 7, depositSummary: { unappliedDepositCents: 300_000 } } };
  const actor = sampleDescriptor.actorId;
  const commands = () => ({ recordPayment: vi.fn().mockResolvedValue(receipt), applyPayment: vi.fn().mockResolvedValue(receipt) });

  it.each([undefined, false, true])("delegates precisely one record even with legacy settlement %s", async settleAgainstPo => {
    const owner = commands();
    const service = createPoDepositService(undefined, owner);
    const body = { ...request, settleAgainstPo };
    const result = await service.recordPoDeposit(42, body, actor, sampleDescriptor);
    expect(result.commandResult).toBe(receipt);
    expect(owner.recordPayment).toHaveBeenCalledExactlyOnceWith({ advance: { purchaseOrderId: 42, request: body } }, sampleDescriptor);
    expect(owner.applyPayment).not.toHaveBeenCalled();
  });

  it("binds authenticated actor, reviewed payment, PO and invoice amounts to one explicit application", async () => {
    const owner = commands();
    const service = createPoDepositService(undefined, owner);
    const body = { expectedVersion: "a".repeat(64), allocations: [{ vendorInvoiceId: 12, appliedAmountCents: 200 }], reason: "Reviewed" };
    await expect(service.applyPoDepositToInvoices(42, 7, body, "different-user", sampleDescriptor)).rejects.toBeInstanceOf(PoDepositError);
    expect(owner.applyPayment).not.toHaveBeenCalled();
    await service.applyPoDepositToInvoices(42, 7, body, actor, sampleDescriptor);
    expect(owner.applyPayment).toHaveBeenCalledExactlyOnceWith(7, { application: body, depositPurchaseOrderId: 42 }, sampleDescriptor);
    expect(owner.recordPayment).not.toHaveBeenCalled();
  });

  it.each([{ amountCents: 0 }, { amountCents: Number.MAX_SAFE_INTEGER + 1 }, { amountCents: 2.5 },
    { paymentDate: "2026-02-29" }, { referenceNumber: "A".repeat(101) }, { bankAccountLabel: "B".repeat(101) },
    { allocations: [] }, { vendorId: 6 }])("rejects invalid advance input %j before send", async patch => {
    const owner = commands();
    await expect(createPoDepositService(undefined, owner).recordPoDeposit(42, { ...request, ...patch }, actor, sampleDescriptor)).rejects.toThrow();
    expect(owner.recordPayment).not.toHaveBeenCalled();
  });

  it.each(["draft", "pending_approval", "unknown"])("blocks bill payment on a %s order", status => {
    expect(canPayPoBill(status)).toBe(false);
  });

  it.each(["closed", "cancelled"])("preserves approved bill settlement but denies new advances after %s", status => {
    expect(canPayPoBill(status)).toBe(true);
    expect(canRecordPoAdvance(status, "cancelled")).toBe(false);
  });

  it.each(["draft", "pending_approval", "cancelled", "closed", "unknown"])("denies %s independent of shipping progress", status => {
    expect(canRecordPoAdvance(status, "received")).toBe(false);
  });

  it.each(["approved", "placed", "sent", "acknowledged", "partially_received", "received"])("allows %s unless physically closed", status => {
    expect(canPayPoBill(status)).toBe(true);
    expect(canRecordPoAdvance(status)).toBe(true);
    expect(canRecordPoAdvance(status, "cancelled")).toBe(false);
    expect(canRecordPoAdvance(status, "short_closed")).toBe(false);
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
          body: { id: 501, paymentNumber: "PAY-20261128-001", totalAmountCents: 300_000, depositSummary: stubSummary },
        },
      })),
      applyPoDepositToInvoices: vi.fn(),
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
      expect(settleRes.status).toBe(409);
      expect(await settleRes.json()).toMatchObject({ code: "PO_DEPOSIT_EXPLICIT_APPLICATION_REQUIRED" });
      expect(stubService.applyPoDepositToInvoices).not.toHaveBeenCalled();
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
