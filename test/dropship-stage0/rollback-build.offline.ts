// Imported before application code. Fail even if an adapter catches a blocked operation.
export function unexpectedIo(): never {
  process.exitCode = 1;
  throw new Error("The offline build contract attempted unexpected I/O");
}
Object.defineProperty(globalThis, "fetch", { value: unexpectedIo, writable: false, configurable: false });
Object.defineProperty(globalThis, "WebSocket", { value: unexpectedIo, writable: false, configurable: false });

// The application accepts injected dependencies. No default database, credentials, payments,
// or platform logger should be initialized for a refusal.
export const pool = Object.freeze({ query: unexpectedIo, connect: unexpectedIo });
export {
  unexpectedIo as createDropshipPlatformLogger,
  unexpectedIo as PgDropshipMarketplaceCredentialRepository,
  unexpectedIo as StripeDropshipFundingProvider,
  unexpectedIo as rejectVendorPaymentHoldsOnSuspensionWithClient,
  unexpectedIo as forfeitRemainingWalletRewardsWithClient,
  unexpectedIo as planVendorWalletClosureSettlementWithClient,
  unexpectedIo as settleVendorWalletForClosureWithClient,
};
