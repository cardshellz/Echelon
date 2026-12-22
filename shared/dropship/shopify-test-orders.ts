import { z } from "zod";

// These are delivery receipts only. Never expose a live order ID, customer,
// payment or fulfillment fields, or an action URL through this contract.
export const shopifyTestOrderLines = z.array(z.object({
  sku: z.string().min(1).max(120).refine(value => value.trim() === value && !/[\u0000-\u001f]/.test(value)).nullable(),
  quantity: z.number().int().positive().safe(),
}).strict()).min(1).max(100);

export const shopifyTestOrderSchema = z.object({
  storeConnectionId: z.number().int().positive().safe(),
  shopDomain: z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/),
  externalOrderId: z.string().regex(/^gid:\/\/shopify\/Order\/[1-9][0-9]{0,19}$/),
  lines: shopifyTestOrderLines,
  receivedAt: z.string().datetime(),
}).strict();
export type ShopifyTestOrder = z.infer<typeof shopifyTestOrderSchema>;

export const shopifyTestReceiptPanelSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("available"), orders: z.array(shopifyTestOrderSchema).max(50) }).strict(),
  z.object({ status: z.literal("unavailable") }).strict(),
]);
export type ShopifyTestReceiptPanel = z.infer<typeof shopifyTestReceiptPanelSchema>;
