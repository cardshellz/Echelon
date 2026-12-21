"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { vendorRedactedWalletLedgerEntrySchema } = require("../../../shared/dropship/vendor-portal-redaction.ts");
const { adaptWalletView } = require("../../../client/src/lib/dropship-wallet-view-adapter.ts");
const { orderIntakeIdFromSearch } = require("../../../client/src/lib/dropship-wallet-order-link.ts");
const { directWalletOrderId, returnOrderSource } = require("../../../shared/dropship/wallet-order-link.ts");

const timestamp = "2026-09-15T00:00:00.000Z";

// Each order used 800 cents for goods and 200 for shipping from 2,000 cents of cash.
// Keep all public ledger facts fixed except which order each debit belongs to.
function debit(ledgerEntryId, intakeId, balanceAfterCents) {
  return vendorRedactedWalletLedgerEntrySchema.parse({
    ledgerEntryId,
    type: "order_debit",
    status: "settled",
    amountCents: -1000,
    currency: "USD",
    availableBalanceAfterCents: balanceAfterCents,
    pendingBalanceAfterCents: 0,
    referenceType: "order_intake",
    referenceId: String(intakeId),
    metadata: { wholesaleSubtotalCents: 800, shippingCents: 200, feesCents: 0, totalDebitCents: 1000 },
    createdAt: timestamp,
    settledAt: timestamp,
  });
}

function vendorActivity(firstOrder, secondOrder) {
  const wallet = {
    account: {
      walletAccountId: 1, vendorId: 1, availableBalanceCents: 0, pendingBalanceCents: 0,
      currency: "USD", status: "active", createdAt: timestamp, updatedAt: timestamp,
    },
    autoReload: null,
    fundingMethods: [],
    recentLedger: [debit(502, secondOrder, 0), debit(501, firstOrder, 1000)],
    cardFundingFeeBps: 300,
    usdcBaseDepositAddress: null,
  };
  return adaptWalletView({ wallet }).recentLedger;
}

test("U08 preserves the amounts and balances of equal cash debits", () => {
  const rows = vendorActivity(101, 102);
  assert.deepEqual(rows.map(row => row.amountCents), [-1000, -1000]);
  assert.deepEqual(rows.map(row => row.availableBalanceAfterCents), [0, 1000]);
});

test("U08 swapping equal-value orders must change the seller's activity", () => {
  // A necessary condition for order links. Do not expose raw internal references.
  assert.notDeepEqual(vendorActivity(101, 102), vendorActivity(102, 101),
    "Seller-facing rows lost the distinction between the two orders");
});

test("U08 only canonical intake references on known settled posting types link to an order", () => {
  const posting = { type: "order_debit", status: "settled", referenceType: "order_intake", referenceId: "101" };
  for (const referenceId of [0, 1, null, "0", "-1", "+1", "0101", " 101", "1e2", "100.0", "2147483648", "pi_101"]) {
    assert.equal(directWalletOrderId({ ...posting, referenceId }), null);
  }
  for (const [type, referenceType] of [
    ["order_debit", "order_intake"],
    ["advance_fee", "order_intake_advance_fee"],
    ["rewards_spent", "order_intake_rewards"],
    ["refund_credit", "order_marketplace_cancel_refund"],
    ["rewards_reinstated", "order_marketplace_cancel_rewards"],
  ]) {
    assert.equal(directWalletOrderId({ ...posting, type, referenceType }), 101);
    assert.equal(directWalletOrderId({ ...posting, type, referenceType, status: "pending" }), null);
    assert.equal(directWalletOrderId({ ...posting, type: "funding", referenceType }), null);
  }
  assert.equal(orderIntakeIdFromSearch("?intakeId=2147483647"), 2147483647);
  for (const search of ["", "?intakeId=1&intakeId=2", "?intakeId=1.2", "?intakeId=2147483648", "?intakeId=+1"]) {
    assert.equal(orderIntakeIdFromSearch(search), null);
  }
});

test("U08 rejects mismatched return roles and preserves exact settlement identities", () => {
  const credit = { type: "return_credit", status: "settled", referenceType: "return_case_vendor_settlement" };
  for (const referenceId of ["1:fee", "1:credit:credit", "0:credit", "01:credit", "9223372036854775808:credit"]) {
    assert.equal(returnOrderSource({ ...credit, referenceId }), null);
  }
  assert.deepEqual(returnOrderSource({ ...credit, referenceId: "9223372036854775807:credit" }),
    { kind: "settlement", id: "9223372036854775807" });
  assert.deepEqual(returnOrderSource({ ...credit, type: "insurance_pool_credit", referenceType: "dropship_rma_no_inspection",
    referenceId: "7:no-inspection-credit" }), { kind: "rma", id: "7" });
});
