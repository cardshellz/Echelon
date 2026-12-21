import { DropshipError } from "../domain/errors";

const EBAY_IDENTITY_URLS = {
  // Commerce Identity is hosted on eBay's apiz origin. The token, stores,
  // inventory, and fulfillment APIs intentionally remain on the api origin.
  sandbox: "https://apiz.sandbox.ebay.com/commerce/identity/v1/user/",
  production: "https://apiz.ebay.com/commerce/identity/v1/user/",
} as const;

interface EbaySellerIdentity {
  accountId: string | null;
  username: string | null;
  displayName: string | null;
}

export async function readEbaySellerIdentity(
  accessToken: string,
  environment: keyof typeof EBAY_IDENTITY_URLS,
  expectedSellerId: string | undefined,
  request: typeof fetch = fetch,
): Promise<EbaySellerIdentity> {
  let response: Response;
  let identity: unknown;
  try {
    response = await request(EBAY_IDENTITY_URLS[environment], {
      redirect: "error",
      headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
    if (response.ok) identity = await response.json();
  } catch {
    // Do not surface raw transport failures or a malformed provider payload.
    throw new DropshipError("DROPSHIP_EBAY_IDENTITY_UNAVAILABLE",
      "The eBay seller identity could not be read.", { retryable: true });
  }
  const record = identity && typeof identity === "object" && !Array.isArray(identity) ? identity : {};
  const username = "username" in record && typeof record.username === "string" && record.username ? record.username : null;
  const userId = "userId" in record && typeof record.userId === "string" && record.userId ? record.userId : null;
  if (!userId && !username) {
    throw new DropshipError("DROPSHIP_EBAY_STABLE_ACCOUNT_ID_REQUIRED",
      "eBay did not return the stable provider user ID required to identify this seller account.",
      { status: response.status, hasUsername: false, retryable: response.status >= 500 });
  }
  if (expectedSellerId !== undefined && userId !== expectedSellerId) {
    throw new DropshipError("DROPSHIP_EBAY_SANDBOX_SELLER_INVALID",
      "Authorize the approved eBay sandbox seller using its stable user ID.", { retryable: false });
  }
  return { accountId: userId, username, displayName: username ?? userId };
}
