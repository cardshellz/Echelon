export interface StoreOAuthCallbackStatus {
  kind: "connected" | "error";
  errorCode: string | null;
}

export function readStoreOAuthCallbackStatus(search: string): StoreOAuthCallbackStatus | null {
  const params = new URLSearchParams(search);
  const status = params.get("storeConnection");
  if (status === "connected") {
    return { kind: "connected", errorCode: null };
  }
  if (status === "error") {
    return { kind: "error", errorCode: params.get("error") };
  }
  return null;
}

export function storeOAuthCallbackMessage(
  status: StoreOAuthCallbackStatus,
  connectedStoreName?: string | null,
): string {
  if (status.kind === "connected") {
    return "Store connection completed.";
  }

  const storeTarget = connectedStoreName?.trim()
    ? `the eBay account that owns ${connectedStoreName.trim()}`
    : "the eBay account for the connected store";

  switch (status.errorCode) {
    case "DROPSHIP_STORE_OAUTH_ACCOUNT_MISMATCH":
      // The callback has no platform. Another connected store cannot identify the attempted authorization.
      return "That account does not match the selected store. Sign in to the original account and try again.";
    case "DROPSHIP_STORE_CONNECTION_LIMIT_REACHED":
      return "Check your store connections in Settings. Each platform can have one store within your plan limit.";
    case "DROPSHIP_STORE_OAUTH_LEGACY_ACCOUNT_MISMATCH":
      return `The authorization was not saved because a different eBay account was used. Sign in to ${storeTarget}, or choose Change eBay store if you intended to replace it.`;
    case "DROPSHIP_STORE_OAUTH_ENVIRONMENT_MISMATCH":
    case "DROPSHIP_STORE_OAUTH_IDENTITY_SCHEME_MISMATCH":
      return "The marketplace returned an incompatible account identity. Retry once, then contact support if the problem continues.";
    case "DROPSHIP_STORE_OAUTH_DECLINED":
      return "Store authorization was cancelled. No connection changes were saved.";
    case "DROPSHIP_EBAY_TOKEN_EXCHANGE_FAILED":
    case "DROPSHIP_EBAY_STABLE_ACCOUNT_ID_REQUIRED":
      return "eBay did not complete account authorization. No connection changes were saved; retry the authorization.";
    case "DROPSHIP_OAUTH_STATE_EXPIRED":
      return "The store authorization request expired. Start the authorization again.";
    case "DROPSHIP_INVALID_OAUTH_STATE":
    case "DROPSHIP_STORE_OAUTH_STATE_MISMATCH":
    case "DROPSHIP_STORE_OAUTH_TARGET_REQUIRED":
    case "DROPSHIP_STORE_OAUTH_TARGET_UNEXPECTED":
      return "The store authorization request could not be verified. Start the authorization again.";
    case "DROPSHIP_STORE_OAUTH_TARGET_MISMATCH":
    case "DROPSHIP_STORE_OAUTH_TARGET_CHANGED":
      return "The authorization was not saved because the selected store connection changed or is no longer available. Refresh the page and start again from that store's card.";
    default:
      // The error code is for Card Shellz support, not the vendor; the message is the same with or without one.
      return "Store connection failed. No connection changes were saved.";
  }
}
