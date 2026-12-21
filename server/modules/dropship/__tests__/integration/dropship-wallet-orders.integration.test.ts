import pg from "pg";
import { describe, expect, it } from "vitest";
import { adaptWalletView } from "../../../../../client/src/lib/dropship-wallet-view-adapter";
import { vendorRedactedWalletLedgerEntrySchema } from "../../../../../shared/dropship/vendor-portal-redaction";
import type { DropshipWalletLedgerRecord } from "../../application/dropship-wallet-service";
import { linkVendorLedgerOrders } from "../../infrastructure/dropship-wallet-orders.reader";

const url = process.env.ECHELON_TEST_DATABASE_URL;
const disposable = process.env.ECHELON_TEST_DATABASE_DISPOSABLE === "true";
const stamp = new Date("2026-09-18T12:00:00Z");

function posting(
  ledgerEntryId: number,
  type: DropshipWalletLedgerRecord["type"],
  referenceType: string,
  referenceId: string,
  amountCents: number,
  balance: number,
): DropshipWalletLedgerRecord {
  return {
    ledgerEntryId, vendorId: 7, walletAccountId: 11, type, referenceType, referenceId,
    status: "settled", amountCents, currency: "USD", availableBalanceAfterCents: balance,
    pendingBalanceAfterCents: 0, rewardsBalanceAfterCents: 0, fundingMethodId: null,
    idempotencyKey: "internal-only", externalTransactionId: "internal-only",
    metadata: { requestHash: "internal-only" }, createdAt: stamp, settledAt: stamp,
  };
}

describe.skipIf(!disposable || !url)("U08 vendor wallet order identity", () => {
  it("keeps postings unique, links only owned orders and preserves the balance through a partial return", async () => {
    if (!url || !disposable || [process.env.DATABASE_URL, process.env.EXTERNAL_DATABASE_URL].includes(url)
      || new URL(url).hostname !== "127.0.0.1" || !("stage0Guard" in globalThis)) {
      throw new Error("Expected the isolated Stage 0 database");
    }
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try {
      await client.query("BEGIN");
      // A private transaction and independent schema avoid modifying any other suite's fixtures.
      const schema = "wallet_activity_" + process.pid;
      const qualify = (sql: string) => sql.replaceAll("dropship.", schema + ".").replaceAll("returns.", schema + ".");
      await client.query(`CREATE SCHEMA ${schema};
        CREATE TABLE ${schema}.dropship_order_intake (
          id integer PRIMARY KEY, vendor_id integer, external_order_number text, oms_order_id bigint);
        CREATE TABLE ${schema}.dropship_rmas (id integer PRIMARY KEY, vendor_id integer, intake_id integer, oms_order_id bigint);
        CREATE TABLE ${schema}.return_case_vendor_settlements (id bigint PRIMARY KEY, vendor_id integer, return_case_id bigint);
        CREATE TABLE ${schema}.return_cases (id bigint PRIMARY KEY, oms_order_id bigint, vendor_id integer, business_context text);
        INSERT INTO ${schema}.dropship_order_intake VALUES
          (101,7,'A-101',21), (102,7,'B-102',22), (103,8,'PRIVATE',23), (104,7,'C',24), (105,7,'D',24);
        INSERT INTO ${schema}.dropship_rmas VALUES (201,7,101,21), (202,7,NULL,24), (203,8,101,21), (204,7,101,22);
        INSERT INTO ${schema}.return_cases VALUES (301,22,7,'dropship'), (302,22,8,'dropship'), (303,22,NULL,'retail');
        INSERT INTO ${schema}.return_case_vendor_settlements VALUES
          (9007199254740993,7,301), (401,8,301), (402,7,302), (403,7,303);`);
      const tx = { query: (sql: string, params: unknown[]) => client.query(qualify(sql), params) } as Pick<pg.PoolClient, "query">;
      // The two $10 debits already include shipping. A separate fee and
      // partial credit affect cash once each. Preserve newest-first ordering.
      const entries = [
        posting(5, "return_fee", "return_case_vendor_settlement", "9007199254740993:fee", -10, 3230),
        posting(4, "return_credit", "dropship_rma", "201:credit", 250, 3240),
        posting(3, "advance_fee", "order_intake_advance_fee", "102", -10, 2990),
        posting(2, "order_debit", "order_intake", "102", -1000, 3000),
        posting(1, "order_debit", "order_intake", "101", -1000, 4000),
      ];
      const rows = await linkVendorLedgerOrders(tx, 7, entries);
      const recentLedger = rows.map(row => vendorRedactedWalletLedgerEntrySchema.parse(row));
      expect(JSON.stringify(recentLedger)).not.toContain("internal-only");
      expect(recentLedger.every(row => !("referenceId" in row))).toBe(true);
      const view = adaptWalletView({ wallet: {
        account: { walletAccountId: 11, vendorId: 7, availableBalanceCents: 3230, pendingBalanceCents: 0,
          currency: "USD", status: "active", createdAt: stamp.toISOString(), updatedAt: stamp.toISOString() },
        autoReload: null, fundingMethods: [], recentLedger, cardFundingFeeBps: 300, usdcBaseDepositAddress: null,
      } });
      expect(view.recentLedger.map(entry => entry.orderLink?.intakeId)).toEqual([102, 101, 102, 102, 101]);
      expect(view.recentLedger.map(entry => entry.orderLink?.orderNumber)).toEqual(["B-102", "A-101", "B-102", "B-102", "A-101"]);
      let balance = 5000;
      for (const entry of [...view.recentLedger].reverse()) {
        balance += entry.amountCents;
        expect(entry.availableBalanceAfterCents).toBe(balance);
      }
      expect(balance).toBe(view.account.availableBalanceCents);
      const unrelated = await linkVendorLedgerOrders(tx, 7, [
        posting(6, "order_debit", "order_intake", "103", -1000, 0),
        posting(7, "return_credit", "dropship_rma", "202:credit", 10, 0),
        posting(8, "return_credit", "dropship_rma", "203:credit", 10, 0),
        posting(9, "return_credit", "dropship_rma", "204:credit", 10, 0),
        posting(10, "return_credit", "return_case_vendor_settlement", "401:credit", 20, 0),
        posting(11, "funding", "stripe_payment_intent", "101", 20, 0),
        posting(12, "return_credit", "return_case_vendor_settlement", "402:credit", 20, 0),
        posting(13, "return_credit", "return_case_vendor_settlement", "403:credit", 20, 0),
      ]);
      expect(unrelated.map(row => vendorRedactedWalletLedgerEntrySchema.parse(row).orderLink))
        .toEqual([null, null, null, null, null, null, null, null]);
      await expect(linkVendorLedgerOrders(tx, 8, entries)).rejects.toMatchObject({ code: "DROPSHIP_WALLET_VENDOR_MISMATCH" });
    } finally {
      try { await client.query("ROLLBACK"); } finally { await client.end(); }
    }
  });
});
