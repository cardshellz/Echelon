"use strict";

// Offline release check for U05. A ledger entry for another operation must not
// acknowledge a pending card checkout. No database, provider or server is used.
const assert = require("node:assert/strict");
const test = require("node:test");
const {
  buildPendingStripe,
  resolveStripeReturn,
} = require("../../../client/src/lib/dropship-wallet-flow.ts");

function pendingCardDeposit() {
  const before = {
    account: { availableBalanceCents: 4250, pendingBalanceCents: 0 },
    recentLedger: [],
    fundingMethods: [],
  };
  const pending = buildPendingStripe({
    rail: "stripe_card",
    purpose: "deposit",
    wallet: before,
    startedAt: new Date("2026-09-18T12:00:00Z"),
    expiresAt: "2026-09-18T13:00:00Z",
  });
  return { before, pending };
}

test("U05 keeps a card deposit pending when the wallet is unchanged", () => {
  const { before, pending } = pendingCardDeposit();
  assert.equal(resolveStripeReturn(pending, before), null);
});

test("U05 rejects an unrelated settled order debit as proof of a card deposit", () => {
  const { before, pending } = pendingCardDeposit();
  const after = {
    ...before,
    account: { ...before.account, availableBalanceCents: 3250 },
    recentLedger: [{
      ledgerEntryId: 100,
      type: "order_debit",
      status: "settled",
      amountCents: -1000,
      currency: "USD",
      availableBalanceAfterCents: 3250,
      pendingBalanceAfterCents: 0,
    }],
  };
  assert.equal(resolveStripeReturn(pending, after), null);
});
