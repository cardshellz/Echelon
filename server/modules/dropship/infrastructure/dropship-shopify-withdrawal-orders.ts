import { z } from "zod";
import type { WithdrawalResult, WithdrawalTarget } from "../application/dropship-withdrawal-provider";
import { requestShopifyAdmin, shopifyShop } from "./dropship-shopify-admin";

// read_orders covers 60 days. Bound nested query cost and total requests
// per claim. A truncated scan is never evidence that a disconnect is safe.
const ORDER_ACCESS_MS = 60 * 24 * 60 * 60 * 1000;
const ORDERS_PER_PAGE = 10;
const LINES_PER_ORDER = 15;
const MAX_PAGES = 5;
const recentOrders = `
  query DropshipWithdrawalOrders($filter: String!, $after: String, $orders: Int!, $lines: Int!) {
    shop { id myshopifyDomain }
    orders(first: $orders, after: $after, query: $filter, sortKey: CREATED_AT) {
      pageInfo { endCursor hasNextPage }
      nodes {
        createdAt cancelledAt displayFulfillmentStatus fulfillable
        lineItems(first: $lines) {
          nodes { sku unfulfilledQuantity variant { id } product { id } }
          pageInfo { hasNextPage }
        }
      }
    }
  }
`;
const line = z.object({
  unfulfilledQuantity: z.number().int().nonnegative().safe(),
  sku: z.string().nullable(),
  variant: z.object({ id: z.string().regex(/^gid:\/\/shopify\/ProductVariant\/[1-9][0-9]*$/) }).nullable(),
  product: z.object({ id: z.string().regex(/^gid:\/\/shopify\/Product\/[1-9][0-9]*$/) }).nullable(),
});
const page = z.object({
  shop: shopifyShop,
  orders: z.object({
    pageInfo: z.object({ endCursor: z.string().min(1).nullable(), hasNextPage: z.boolean() }),
    nodes: z.array(z.object({
      createdAt: z.string().datetime({ offset: true }),
      cancelledAt: z.string().datetime({ offset: true }).nullable(),
      displayFulfillmentStatus: z.string().min(1),
      fulfillable: z.boolean(),
      lineItems: z.object({
        nodes: z.array(line).nonempty(),
        pageInfo: z.object({ hasNextPage: z.literal(false) }),
      }),
    })),
  }),
});
type OrderTarget = Pick<WithdrawalTarget, "sku" | "externalListingId" | "externalOfferId">;
const incomplete = { kind: "review", code: "SHOPIFY_ORDER_SCAN_INCOMPLETE" } as const;

export async function checkRecentShopifyOrders(
  session: Parameters<typeof requestShopifyAdmin>[0],
  target: Pick<WithdrawalTarget, "shopDomain" | "accountId">,
  targets: readonly OrderTarget[],
  since: Date,
  now: Date,
): Promise<WithdrawalResult> {
  const age = since instanceof Date ? now.getTime() - since.getTime() : NaN;
  if (!(age >= 0 && age < ORDER_ACCESS_MS)) return { kind: "review", code: "SHOPIFY_ORDER_RANGE_INVALID" };
  const products = new Set(targets.map(row => row.externalListingId));
  const variants = new Set(targets.map(row => row.externalOfferId));
  const skus = new Set(targets.map(row => row.sku.toUpperCase()));
  // An unpaid order can predate disconnect and have no local intake yet.
  // Include unfinished orders throughout the grant, even if archived. Keep
  // every new order so its terminal status can be checked against its lines.
  const filter = `created_at:>='${since.toISOString()}' OR NOT fulfillment_status:fulfilled`;
  const cursors = new Set<string>();
  let after: string | null = null;
  for (let index = 0; index < MAX_PAGES; index++) {
    const result = page.safeParse(await requestShopifyAdmin(session, recentOrders, {
      filter, after, orders: ORDERS_PER_PAGE, lines: LINES_PER_ORDER,
    }));
    if (!result.success) return incomplete;
    const { shop, orders } = result.data;
    if (shop.id !== `gid://shopify/Shop/${target.accountId}` || shop.myshopifyDomain !== target.shopDomain) {
      return { kind: "review", code: "SHOPIFY_ACCOUNT_MISMATCH" };
    }
    for (const order of orders.nodes) {
      // Never infer completion from an archived/closed order, payment or a
      // cancellation request. Local fulfillment checks still run separately.
      const created = Date.parse(order.createdAt);
      if (!Number.isFinite(created) || created > now.getTime()) return incomplete;
      if (order.cancelledAt !== null) {
        const cancelled = Date.parse(order.cancelledAt);
        if (order.fulfillable || !(cancelled >= created && cancelled <= now.getTime())) return incomplete;
        continue;
      }
      if (order.displayFulfillmentStatus === "FULFILLED") {
        if (order.fulfillable || order.lineItems.nodes.some(item => item.unfulfilledQuantity !== 0)) return incomplete;
        continue;
      }
      for (const item of order.lineItems.nodes) {
        if ((item.variant && variants.has(item.variant.id)) || (item.product && products.has(item.product.id))
          || (item.sku && skus.has(item.sku.trim().toUpperCase()))) {
          return { kind: "review", code: "SHOPIFY_RECENT_ORDER_FOUND" };
        }
        if (!item.variant && !item.product) return incomplete;
      }
    }
    if (!orders.pageInfo.hasNextPage) return { kind: "confirmed", code: "SHOPIFY_NO_OPEN_MATCHING_ORDERS" };
    after = orders.pageInfo.endCursor;
    if (!orders.nodes.length || !after || cursors.has(after)) return incomplete;
    cursors.add(after);
  }
  return incomplete;
}
