import { drizzle } from "drizzle-orm/node-postgres";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as schema from "@shared/schema";
import { preparePoAdvance } from "../../application/po-advance";
import { readPoDepositHeader } from "../../infrastructure/po-deposit.repository";

vi.mock("../../infrastructure/po-deposit.repository", () => ({ readPoDepositHeader: vi.fn() }));

const tx = drizzle.mock({ schema });
const header = {
  id: 42, poNumber: "TEST-42", status: "approved", physicalStatus: "draft",
  vendorId: 5, currency: "USD", totalCents: 200_000,
};

function prepare(amountCents: number, depositPercent?: number | null) {
  return preparePoAdvance(tx, {
    purchaseOrderId: header.id,
    request: { expectedVendorId: header.vendorId, paymentDate: "2026-12-15", paymentMethod: "wire",
      referenceNumber: "WIRE-42", amountCents, depositPercent },
  }, "operator");
}

afterEach(() => vi.resetAllMocks());

describe("PO advance eligibility against the locked order", () => {
  it.each([
    { change: { status: "draft" }, code: "PO_DEPOSIT_PO_NOT_APPROVED" },
    { change: { status: "cancelled" }, code: "PO_DEPOSIT_PO_NOT_APPROVED" },
    { change: { physicalStatus: "cancelled" }, code: "PO_DEPOSIT_PO_NOT_APPROVED" },
    { change: { status: "closed" }, code: "PO_DEPOSIT_PO_NOT_APPROVED" },
    { change: { physicalStatus: "short_closed" }, code: "PO_DEPOSIT_PO_NOT_APPROVED" },
    { change: { currency: "EUR" }, code: "PO_DEPOSIT_CURRENCY_UNSUPPORTED" },
    { change: { vendorId: header.vendorId + 1 }, code: "PO_DEPOSIT_VENDOR_CHANGED" },
  ])("refuses an advance after the order changes to $change", async ({ change, code }) => {
    vi.mocked(readPoDepositHeader).mockResolvedValue({ ...header, ...change });
    await expect(prepare(60_000, 30)).rejects.toMatchObject({ code });
    expect(readPoDepositHeader).toHaveBeenCalledExactlyOnceWith(tx, header.id, true);
  });
});

describe("PO advance percentage against the locked order", () => {
  it.each([
    { totalCents: 200_000, depositPercent: 30, requested: 1, expected: 60_000 },
    { totalCents: 240_000, depositPercent: 30, requested: 60_000, expected: 72_000 },
    { totalCents: 199, depositPercent: 50, requested: 99, expected: 100 },
    { totalCents: 0, depositPercent: 100, requested: 1, expected: 0 },
    { totalCents: 1, depositPercent: 1, requested: 1, expected: 0 },
  ])("rejects $requested cents when $depositPercent% of $totalCents cents is $expected", async row => {
    vi.mocked(readPoDepositHeader).mockResolvedValue({ ...header, totalCents: row.totalCents });
    await expect(prepare(row.requested, row.depositPercent)).rejects.toMatchObject({
      statusCode: 409, code: "PO_DEPOSIT_AMOUNT_CHANGED",
      details: { purchaseOrderId: header.id, depositPercent: row.depositPercent, expectedAmountCents: row.expected },
    });
    expect(readPoDepositHeader).toHaveBeenCalledExactlyOnceWith(tx, header.id, true);
  });

  it.each([
    [200_000, 30, 60_000],
    [199, 50, 100],
    [Number.MAX_SAFE_INTEGER, 50, 4_503_599_627_370_496],
    [Number.MAX_SAFE_INTEGER, 100, Number.MAX_SAFE_INTEGER],
  ])("preserves exact integer rounding on %i cents at %i percent", async (totalCents, percent, expected) => {
    vi.mocked(readPoDepositHeader).mockResolvedValue({ ...header, totalCents });
    await expect(prepare(expected, percent)).resolves.toMatchObject({ totalAmountCents: expected, allocations: [] });
    expect(readPoDepositHeader).toHaveBeenCalledExactlyOnceWith(tx, header.id, true);
  });

  it.each([undefined, null])("retains an explicit amount with no percentage claim (%s)", async percent => {
    vi.mocked(readPoDepositHeader).mockResolvedValue(header);
    await expect(prepare(header.totalCents + 1, percent)).resolves.toMatchObject({
      totalAmountCents: header.totalCents + 1, allocations: [],
    });
  });

  it.each([0, -1, 1.5, 101, Number.NaN])("rejects invalid percentage %s before looking up a PO", async percent => {
    await expect(prepare(1, percent)).rejects.toMatchObject({ name: "ZodError" });
    expect(readPoDepositHeader).not.toHaveBeenCalled();
  });
});
