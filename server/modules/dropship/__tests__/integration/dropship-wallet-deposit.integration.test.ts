import pg from "pg";
import type Stripe from "stripe";
import { describe, expect, it, vi } from "vitest";
import { DropshipWalletService } from "../../application/dropship-wallet-service";
import type { DropshipVendorProvisioningService } from "../../application/dropship-vendor-provisioning-service";
import { StripeDropshipFundingProvider } from "../../infrastructure/dropship-stripe-funding.provider";
import { PgDropshipWalletRepository } from "../../infrastructure/dropship-wallet.repository";

vi.mock("../../../../db", () => ({ pool: {}, db: {} }));

const url = process.env.ECHELON_TEST_DATABASE_URL;
const disposable = process.env.ECHELON_TEST_DATABASE_DISPOSABLE === "true";

describe.skipIf(!url || !disposable)("U05 checkout ownership and ledger evidence", () => {
  it("reads the exact Stripe credit even outside the recent page and follows disputes without posting again", async () => {
    if (!url || !disposable || [process.env.DATABASE_URL, process.env.EXTERNAL_DATABASE_URL].includes(url)
      || new URL(url).hostname !== "127.0.0.1" || !("stage0Guard" in globalThis)) {
      throw new Error("Expected the guarded, disposable Stage 0 database.");
    }
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try {
      await client.query("BEGIN");
      // Only the read projection is needed. Qualify its tables inside this
      // private transaction so rehearsals share no fixtures or business rows.
      const schema = "wallet_deposit_" + process.pid;
      const query = (sql: string, params?: unknown[]) => client.query(sql.replaceAll("dropship.", schema + "."), params);
      await query(`CREATE SCHEMA ${schema};
        CREATE TABLE dropship.dropship_vendors (id integer PRIMARY KEY, member_id varchar(255) UNIQUE);
        CREATE TABLE dropship.dropship_wallet_ledger (
          id integer PRIMARY KEY, vendor_id integer, wallet_account_id integer, type text,
          status text, amount_cents bigint, currency text, reference_type text, reference_id text,
          metadata jsonb, UNIQUE(reference_type, reference_id));
        INSERT INTO dropship.dropship_vendors VALUES (10,'member-one'),(11,'member-two');
        INSERT INTO dropship.dropship_wallet_ledger VALUES
          (1,10,20,'order_debit','settled',-1000,'USD','order_intake','1','{}'),
          (2,10,20,'funding','settled',25000,'USD','stripe_payment_intent','pi_other','{}'),
          (3,11,21,'funding','settled',25000,'USD','stripe_payment_intent','pi_foreign','{}');`);
      const repository = new PgDropshipWalletRepository({ query } as unknown as pg.Pool);
      const checkout = {
        id: "cs_test_card", mode: "payment", payment_intent: "pi_card", status: "complete",
        payment_status: "paid", amount_total: 25_750, currency: "usd",
        metadata: {
          member_id: "member-one", dropship_vendor_id: "10", type: "dropship_wallet_funding",
          requested_rail: "stripe_card", wallet_credit_cents: "25000", card_fee_cents: "750", card_fee_bps: "300",
        },
      };
      const retrieve = vi.fn().mockResolvedValue(checkout);
      const fundingProvider = new StripeDropshipFundingProvider({
        stripeClient: { checkout: { sessions: { retrieve } } } as unknown as Stripe,
      });
      const service = new DropshipWalletService({
        repository, fundingProvider, vendorProvisioning: {} as DropshipVendorProvisioningService,
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        clock: { now: () => new Date("2026-09-18T12:00:00Z") },
      });
      const read = () => service.getDepositStatusForMember("member-one", checkout.id);
      await expect(service.getDepositStatusForMember("member-two", checkout.id)).rejects.toMatchObject({
        code: "DROPSHIP_DEPOSIT_NOT_FOUND",
      });
      retrieve.mockResolvedValueOnce({ ...checkout, metadata: { ...checkout.metadata, dropship_vendor_id: "11" } });
      await expect(read()).rejects.toMatchObject({ code: "DROPSHIP_DEPOSIT_NOT_FOUND" });
      retrieve.mockResolvedValueOnce({ ...checkout, payment_intent: "pi_foreign" });
      expect((await read()).status).toBe("pending");
      expect((await read()).status).toBe("pending");
      await query(`INSERT INTO dropship.dropship_wallet_ledger VALUES
        (4,10,20,'funding','pending',25000,'USD','stripe_payment_intent','pi_card',
          '{"rail":"stripe_card","cardFeeCents":750,"chargedCents":25750}');
        INSERT INTO dropship.dropship_wallet_ledger
          SELECT id,10,20,'order_debit','settled',-100,'USD','order_intake',id::text,'{}'
          FROM generate_series(5,60) AS id;`);
      expect((await read()).status).toBe("processing");
      await query("UPDATE dropship.dropship_wallet_ledger SET status = 'settled' WHERE id = 4");
      for (const result of await Promise.all([read(), read()])) {
        expect(result).toEqual({
          status: "settled", attempt: {
            providerSessionId: "cs_test_card", rail: "stripe_card", currency: "USD",
            amountCents: 25_000, cardFeeCents: 750, chargedCents: 25_750,
          },
        });
      }
      await query(`INSERT INTO dropship.dropship_wallet_ledger VALUES
        (61,10,20,'funding_reversal','settled',-25000,'USD','stripe_dispute','dp_one','{"fundingLedgerEntryId":4}'),
        (62,10,20,'funding_reinstated','settled',25000,'USD','stripe_dispute_reinstated','dp_other','{"reversalLedgerEntryId":61}')`);
      expect((await read()).status).toBe("reversed");
      await query(`INSERT INTO dropship.dropship_wallet_ledger VALUES
        (63,10,20,'funding_reinstated','settled',25000,'USD','stripe_dispute_reinstated','dp_one','{"reversalLedgerEntryId":61}')`);
      expect((await read()).status).toBe("settled");
      // A late ACH failure leaves its original funding row settled. Even a
      // dispute reinstatement with a colliding reference cannot restore it.
      await query(`INSERT INTO dropship.dropship_wallet_ledger VALUES
        (64,10,20,'funding','settled',25000,'USD','stripe_payment_intent','pi_ach','{"rail":"stripe_ach"}'),
        (65,10,20,'funding_reversal','settled',-25000,'USD','stripe_payment_failed','64',
          '{"providerPaymentIntentId":"pi_ach","fundingLedgerEntryId":64,"lateSettlementFailure":true}'),
        (66,10,20,'funding_reinstated','settled',25000,'USD','stripe_dispute_reinstated','64','{"reversalLedgerEntryId":65}')`);
      retrieve.mockResolvedValueOnce({
        ...checkout, id: "cs_test_ach", payment_intent: "pi_ach", amount_total: 25_000,
        metadata: {
          member_id: "member-one", dropship_vendor_id: "10", type: "dropship_wallet_funding", requested_rail: "stripe_ach",
        },
      });
      expect((await service.getDepositStatusForMember("member-one", "cs_test_ach")).status).toBe("reversed");
      expect((await read()).status).toBe("settled");
      expect((await query("SELECT count(*)::int AS rows FROM dropship.dropship_wallet_ledger")).rows[0]).toEqual({ rows: 66 });
    } finally {
      try { await client.query("ROLLBACK"); } finally { await client.end(); }
    }
  });
});
