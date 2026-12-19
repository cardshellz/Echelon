/** Snapshot captured under the store lock. The remote account must still match on every read. */
export interface WithdrawalTarget {
  readonly vendorId: number;
  readonly storeConnectionId: number;
  readonly listingId: number;
  readonly productId: number;
  readonly productVariantId: number;
  readonly platform: "ebay" | "shopify";
  readonly accountId: string;
  readonly environment: "production" | "sandbox";
  readonly shopDomain: string | null;
  readonly marketplaceId: string | null;
  readonly externalListingId: string;
  readonly externalOfferId: string;
  readonly sku: string;
  readonly lastPushJobId?: number | null;
  readonly lastPushJobItemId?: number | null;
  /** A prior attempt may already have reached the marketplace. Never submit another write. */
  readonly verifyOnly: boolean;
}

export interface WithdrawalResult {
  readonly kind: "confirmed" | "retry" | "review";
  readonly code: string;
}

export interface WithdrawalProvider {
  checkOrders?(
    target: WithdrawalTarget,
    since: Date,
    storeTargets: readonly WithdrawalTarget[],
  ): Promise<WithdrawalResult>;
  /** Only invoke authorizeSend after checking ownership and immediately before mutation. */
  withdraw(target: WithdrawalTarget, authorizeSend: () => Promise<boolean>): Promise<WithdrawalResult>;
}
