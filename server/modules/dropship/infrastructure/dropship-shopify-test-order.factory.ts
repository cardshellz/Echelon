import { pool } from "../../../db";
import { configuredShopifyTestStore } from "../domain/shopify-test-store";
import { isDropshipShopifyLaunchEnabled } from "../domain/store-connection";
import { resolveShopifyVendorOAuthConfig } from "../domain/shopify-oauth-config";
import { makeDropshipOrderIntakeLogger, systemDropshipOrderIntakeClock } from "../application/dropship-order-intake-service";
import {
  DropshipShopifyTestOrderService,
  type DropshipShopifyTestOrderRepository,
} from "../application/dropship-shopify-test-order-service";
import type { DropshipClock } from "../application/dropship-ports";
import { PgDropshipOrderIntakeSourceRepository, type DropshipOrderIntakeSourceRepository } from "./dropship-order-intake-source.repository";
import { PostgresDropshipShopifyTestOrderRepository } from "./dropship-shopify-test-order.repository";
import { verifyShopifyTestOrder } from "./dropship-shopify-test-order-verifier";
import type { ShopifyOrderReader } from "./dropship-shopify-order-verification";
import { verifyShopifyDropshipWebhookHmac } from "./dropship-shopify-webhook-security";

export interface ShopifyTestOptions {
  env?: NodeJS.ProcessEnv;
  clock?: DropshipClock;
  sourceRepository?: DropshipOrderIntakeSourceRepository;
  testRepository?: DropshipShopifyTestOrderRepository;
  shopifyOrderReader?: ShopifyOrderReader;
}

export function createShopifyTestOrders(options: ShopifyTestOptions = {}) {
  const env = options.env ?? process.env;
  const target = configuredShopifyTestStore(env);
  if (!target) return undefined;
  const source = options.sourceRepository ?? new PgDropshipOrderIntakeSourceRepository(undefined, env);
  const clock = options.clock ?? systemDropshipOrderIntakeClock;
  const service = new DropshipShopifyTestOrderService({
    target, clock, logger: makeDropshipOrderIntakeLogger(),
    repository: options.testRepository ?? new PostgresDropshipShopifyTestOrderRepository(pool),
    findStore: domain => source.findShopifyStoreConnectionByShopDomain(domain),
    verify: input => verifyShopifyTestOrder({
      ...input, shopId: target.shopId, shopDomain: target.shopDomain, env, clock, reader: options.shopifyOrderReader,
    }),
  });
  return {
    target,
    service,
    authenticates(rawBody: Buffer, hmacHeader: string): boolean {
      if (!isDropshipShopifyLaunchEnabled(env)) return false;
      // Other integrations on this host may have a different signing key.
      const { apiSecret } = resolveShopifyVendorOAuthConfig(env);
      return verifyShopifyDropshipWebhookHmac({ rawBody, hmacHeader, secrets: [apiSecret] });
    },
  };
}
