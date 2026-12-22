import {
  shopifyTestOrderLines,
  shopifyTestOrderSchema,
  shopifyTestReceiptPanelSchema,
  type ShopifyTestOrder,
  type ShopifyTestReceiptPanel,
} from "../../../../shared/dropship/shopify-test-orders";
import { DropshipError } from "../domain/errors";
import type { ShopifyTestTarget } from "../domain/shopify-test-store";
import type { ShopifyIntakeGrant } from "./dropship-order-intake-service";
import type { DropshipClock, DropshipLogger } from "./dropship-ports";
import type { DropshipSourcePlatform } from "../../../../shared/schema/dropship.schema";

export interface RecordShopifyTestOrderInput {
  vendorId: number;
  storeConnectionId: number;
  grant: ShopifyIntakeGrant;
  externalOrderId: string;
  lines: ShopifyTestOrder["lines"];
  receivedAt: Date;
}

export interface DropshipShopifyTestOrderRepository {
  isEligible(vendorId: number): Promise<boolean>;
  record(input: RecordShopifyTestOrderInput): Promise<"recorded" | "duplicate" | "ineligible">;
  list(vendorId: number): Promise<ShopifyTestOrder[]>;
}

interface TestOrderStore {
  vendorId: number;
  storeConnectionId: number;
  platform: DropshipSourcePlatform;
  status: string;
  setupStatus?: string;
  shopDomain: string | null;
  accessTokenRef: string | null;
  partnerDevelopment?: boolean;
  externalAccountId: string | null;
}

export interface ShopifyTestDelivery {
  domain: string | null;
  shopId?: string;
  order: Record<string, unknown>;
}

interface ShopifyTestDependencies {
  target: ShopifyTestTarget;
  repository: DropshipShopifyTestOrderRepository;
  clock: DropshipClock;
  logger: DropshipLogger;
  findStore(domain: string): Promise<TestOrderStore | null>;
  verify(input: { store: TestOrderStore; order: Record<string, unknown>; orderGid: string }): Promise<{
    lines: ShopifyTestOrder["lines"];
  }>;
}

function reject(): never {
  throw new DropshipError("DROPSHIP_SANDBOX_ORDER_INVALID",
    "Shopify test delivery could not be verified.", { retryable: false });
}

function retry(): never {
  throw new DropshipError("DROPSHIP_SANDBOX_ORDER_CHECK_UNAVAILABLE",
    "Shopify test order verification is unavailable.", { retryable: true });
}

/** The only write port for this flow stores a receipt. Test orders cannot be
 * claimed by order processing, wallet, notification or fulfillment workers. */
export class DropshipShopifyTestOrderService {
  constructor(private readonly deps: ShopifyTestDependencies) {}

  async receive(input: ShopifyTestDelivery): Promise<"recorded" | "duplicate" | "ignored"> {
    const { target, repository, logger, clock } = this.deps;
    const { order } = input;
    if (input.domain !== target.shopDomain || order.test !== true || order.financial_status !== "paid"
      || (order.cancelled_at !== undefined && order.cancelled_at !== null)) return "ignored";
    if ((input.shopId !== undefined && input.shopId !== target.shopId)
      || (order.shop_id !== undefined && order.shop_id !== target.shopId
        && !(Number.isSafeInteger(order.shop_id) && String(order.shop_id) === target.shopId))
      || (order.shop_domain !== undefined && order.shop_domain !== target.shopDomain)
      || (order.myshopify_domain !== undefined && order.myshopify_domain !== target.shopDomain)) reject();

    const orderGid = order.admin_graphql_api_id ?? (
      typeof order.id === "string" || Number.isSafeInteger(order.id) ? "gid://shopify/Order/" + String(order.id) : null
    );
    if (!shopifyTestOrderSchema.shape.externalOrderId.safeParse(orderGid).success || typeof orderGid !== "string") reject();

    try {
      const store = await this.deps.findStore(target.shopDomain);
      if (!store || store.vendorId !== target.vendorId || store.shopDomain !== target.shopDomain
          || store.platform !== "shopify" || store.externalAccountId !== target.shopId
          || store.partnerDevelopment !== true || store.status !== "connected") reject();
      if (store.setupStatus !== "ready" || !store.accessTokenRef?.trim()) retry();
      if (!await repository.isEligible(target.vendorId)) reject();
      const observed = await this.deps.verify({ store, order, orderGid });
      const lines = shopifyTestOrderLines.safeParse(observed.lines);
      if (!lines.success) reject();
      const receivedAt = clock.now();
      const result = await repository.record({
        vendorId: target.vendorId, storeConnectionId: store.storeConnectionId, receivedAt,
        externalOrderId: orderGid, lines: lines.data,
        grant: { shopDomain: target.shopDomain, externalAccountId: target.shopId,
          partnerDevelopment: true, accessTokenRef: store.accessTokenRef },
      });
      if (result === "ineligible") retry();
      logger.info({ code: "DROPSHIP_SHOPIFY_TEST_RECEIPT", message: "Verified Shopify test delivery.",
        context: { vendorId: target.vendorId, storeConnectionId: store.storeConnectionId,
          externalOrderId: orderGid, result, receivedAt: receivedAt.toISOString() } });
      return result;
    } catch (error) {
      const refused = error instanceof DropshipError && error.code === "DROPSHIP_SANDBOX_ORDER_INVALID";
      logger.warn({ code: "DROPSHIP_SHOPIFY_TEST_DELIVERY_FAILED", message: "Shopify test delivery stopped.",
        context: { vendorId: target.vendorId, retryable: !refused } });
      if (refused) reject();
      retry();
    }
  }

  async panel(vendorId: number): Promise<ShopifyTestReceiptPanel | undefined> {
    const { target, repository, logger } = this.deps;
    if (vendorId !== target.vendorId) return undefined;
    try {
      if (!await repository.isEligible(vendorId)) return undefined;
      const orders = (await repository.list(vendorId)).filter(row => row.shopDomain === target.shopDomain);
      return shopifyTestReceiptPanelSchema.parse({ status: "available", orders });
    } catch {
      // A receipt read failure must not make real vendor orders inaccessible.
      logger.error({ code: "DROPSHIP_SHOPIFY_TEST_LIST_FAILED", message: "Unable to read test receipts.",
        context: { vendorId } });
      return { status: "unavailable" };
    }
  }
}
