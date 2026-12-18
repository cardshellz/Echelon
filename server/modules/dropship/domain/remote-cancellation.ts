// A remote mutation may already have taken effect. Never submit it again on a timer or staff retry.
export const UNCONFIRMED_CANCELLATION = "DROPSHIP_MARKETPLACE_CANCELLATION_UNCONFIRMED";

export function cancellationNeedsReview(code: string, status: unknown): boolean {
  switch (code) {
    case UNCONFIRMED_CANCELLATION:
    case "DROPSHIP_EBAY_ORDER_CANCELLATION_NETWORK_ERROR":
    case "DROPSHIP_EBAY_ORDER_CANCELLATION_INVALID_RESPONSE":
    case "DROPSHIP_SHOPIFY_ORDER_CANCELLATION_INVALID_RESPONSE":
    case "DROPSHIP_SHOPIFY_ORDER_CANCELLATION_GRAPHQL_ERROR":
      return true;
    case "DROPSHIP_SHOPIFY_ORDER_CANCELLATION_HTTP_ERROR":
    case "DROPSHIP_EBAY_ORDER_CANCELLATION_HTTP_ERROR":
      return typeof status !== "number" || status >= 500 || status === 408;
    default:
      return false;
  }
}
