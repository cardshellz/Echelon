import { z } from "zod";
import {
  denyDevelopmentOrder,
  readShopifyDevelopmentOrder,
  SHOPIFY_TEST_ORDER_LINE_LIMIT,
  type ShopifyOrderProofInput,
} from "./dropship-shopify-order-verification";

const quantity = z.number().int().positive().safe();
const decimalId = z.union([z.string().regex(/^[1-9][0-9]*$/), z.number().int().positive().safe()]).transform(String);
const lineId = z.string().regex(/^gid:\/\/shopify\/LineItem\/[1-9][0-9]*$/);
// Preserve exact identity, including null for unrelated lines without a SKU.
const sku = z.string().min(1).max(120).refine(value => value === value.trim()).nullable();
const signedLine = z.object({
  id: decimalId.optional(),
  admin_graphql_api_id: lineId.optional(),
  product_id: decimalId.nullish(),
  variant_id: decimalId.nullish(),
  sku,
  quantity,
  current_quantity: quantity.optional(),
});
const signedOrder = z.object({
  test: z.literal(true),
  financial_status: z.literal("paid"),
  cancelled_at: z.null().optional(),
  line_items: z.array(signedLine).min(1).max(SHOPIFY_TEST_ORDER_LINE_LIMIT),
});
const reference = z.object({ id: z.string() }).nullable();
const observedOrder = z.object({
  test: z.literal(true),
  displayFinancialStatus: z.literal("PAID"),
  cancelledAt: z.null(),
  lineItems: z.object({
    pageInfo: z.object({ hasNextPage: z.literal(false) }),
    nodes: z.array(z.object({
      id: lineId, sku, quantity, currentQuantity: quantity, product: reference, variant: reference,
    })).min(1).max(SHOPIFY_TEST_ORDER_LINE_LIMIT),
  }),
});

export interface VerifiedShopifyTestOrder {
  lines: Array<{ sku: string | null; quantity: number }>;
}

/** Caller authenticates the raw webhook body and selects the approved store.
 * Neither the topic nor the shop header proves ownership or payment. */
export async function verifyShopifyTestOrder(input: ShopifyOrderProofInput): Promise<VerifiedShopifyTestOrder> {
  const signed = signedOrder.safeParse(input.order);
  if (!signed.success || (input.order.id === undefined && input.order.admin_graphql_api_id === undefined)) {
    denyDevelopmentOrder();
  }
  const expected = new Map<string, z.infer<typeof signedLine>>();
  for (const line of signed.data.line_items) {
    const gid = line.id === undefined ? line.admin_graphql_api_id : `gid://shopify/LineItem/${line.id}`;
    if (!gid || expected.has(gid)
      || (line.admin_graphql_api_id !== undefined && line.admin_graphql_api_id !== gid)
      || (line.current_quantity !== undefined && line.current_quantity !== line.quantity)) denyDevelopmentOrder();
    expected.set(gid, line);
  }

  const observed = observedOrder.safeParse(await readShopifyDevelopmentOrder(input, "testOrder"));
  if (!observed.success) denyDevelopmentOrder();
  const lines: VerifiedShopifyTestOrder["lines"] = [];
  for (const node of observed.data.lineItems.nodes) {
    const line = expected.get(node.id);
    if (!line || node.sku !== line.sku || node.quantity !== line.quantity || node.currentQuantity !== line.quantity
      || node.product?.id !== (line.product_id ? `gid://shopify/Product/${line.product_id}` : undefined)
      || node.variant?.id !== (line.variant_id ? `gid://shopify/ProductVariant/${line.variant_id}` : undefined)) {
      denyDevelopmentOrder();
    }
    expected.delete(node.id);
    lines.push({ sku: node.sku, quantity: node.quantity });
  }
  if (expected.size !== 0) denyDevelopmentOrder();
  return { lines };
}
