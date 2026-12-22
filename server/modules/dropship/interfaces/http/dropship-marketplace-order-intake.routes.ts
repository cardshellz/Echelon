import type { Express, Request, Response } from "express";
import { DropshipError } from "../../domain/errors";
import { requireDropshipSandbox } from "../../domain/dropship-sandbox";
import { normalizeShopifyShopDomain } from "../../domain/store-connection";
import { sendDropshipNotificationSafely } from "../../application/dropship-notification-dispatch";
import { DROPSHIP_NOTIFICATION_EVENTS } from "../../application/dropship-notification-events";
import type {
  DropshipClock,
  DropshipLogger,
  DropshipNotificationSender,
} from "../../application/dropship-ports";
import { createDropshipPlatformLogger } from "../../application/dropship-platform-logger";
import type { DropshipOrderIntakeService } from "../../application/dropship-order-intake-service";
import { createDropshipOrderIntakeServiceFromEnv } from "../../infrastructure/dropship-order-intake.factory";
import { createShopifyTestOrders } from "../../infrastructure/dropship-shopify-test-order.factory";
import type { DropshipShopifyTestOrderRepository } from "../../application/dropship-shopify-test-order-service";
import { createDropshipNotificationServiceFromEnv } from "../../infrastructure/dropship-notification.factory";
import {
  shouldIgnoreShopifyTestOrder,
  verifyLiveShopifyOrder,
  verifySandboxShopifyOrder,
  type ShopifyOrderReader,
} from "../../infrastructure/dropship-shopify-order-verification";
import {
  PgDropshipOrderIntakeSourceRepository,
  type DropshipOrderIntakeSourceRepository,
} from "../../infrastructure/dropship-order-intake-source.repository";
import {
  buildShopifyDropshipOrderIntakeInput,
  shouldRecordShopifyDropshipOrder,
} from "../../infrastructure/dropship-shopify-order-intake.mapper";
import {
  assertSandboxShopifyWebhookIdentity,
  readShopifyUninstallIdentity,
  resolveShopifyDropshipWebhookSecrets,
  verifyShopifyDropshipWebhookHmac,
} from "../../infrastructure/dropship-shopify-webhook-security";
import { logger as platformLogger } from "../../../../platform/observability/logger";

type RawBodyRequest = Request & { rawBody?: unknown };

interface ShopifyWebhookConfig {
  env: NodeJS.ProcessEnv;
  liveSecrets?: readonly string[];
  clock: DropshipClock;
  reader?: ShopifyOrderReader;
  testOrders?: ReturnType<typeof createShopifyTestOrders>;
}

export function registerDropshipMarketplaceOrderIntakeRoutes(
  app: Express,
  deps: {
    orderIntakeService?: Pick<DropshipOrderIntakeService, "recordMarketplaceOrder">;
    sourceRepository?: DropshipOrderIntakeSourceRepository;
    notificationSender?: DropshipNotificationSender;
    shopifyWebhookSecrets?: readonly string[];
    shopifyOrderReader?: ShopifyOrderReader;
    testRepository?: DropshipShopifyTestOrderRepository;
    env?: NodeJS.ProcessEnv;
    clock?: DropshipClock;
  } = {},
): void {
  const orderIntakeService = deps.orderIntakeService ?? createDropshipOrderIntakeServiceFromEnv();
  const sourceRepository = deps.sourceRepository ?? new PgDropshipOrderIntakeSourceRepository(undefined, deps.env);
  const notificationSender = deps.notificationSender ?? createDropshipNotificationServiceFromEnv();
  const clock = deps.clock ?? { now: () => new Date() };
  const webhook = {
    env: deps.env ?? process.env, liveSecrets: deps.shopifyWebhookSecrets, clock, reader: deps.shopifyOrderReader,
    testOrders: createShopifyTestOrders({ ...deps, sourceRepository, clock }),
  };

  app.post("/api/dropship/webhooks/shopify/orders/paid", async (req, res) => {
    return handleShopifyOrderWebhook(req, res, {
      orderIntakeService,
      sourceRepository,
      requirePaid: true,
      webhook,
      topic: "orders/paid",
    });
  });

  app.post("/api/dropship/webhooks/shopify/orders/create", async (req, res) => {
    return handleShopifyOrderWebhook(req, res, {
      orderIntakeService,
      sourceRepository,
      requirePaid: true,
      webhook,
      topic: "orders/create",
    });
  });

  app.post("/api/dropship/webhooks/shopify/app/uninstalled", async (req, res) => {
    return handleShopifyAppUninstalledWebhook(req, res, {
      sourceRepository,
      notificationSender,
      webhook,
    });
  });
}

function authenticateShopifyWebhook(
  req: Request,
  config: ShopifyWebhookConfig,
  event: "order" | "uninstall",
): { payload: Record<string, unknown>; sandboxShopId: string | null } {
  const sandbox = requireDropshipSandbox(config.env);
  const secrets = !sandbox && config.liveSecrets !== undefined
    ? config.liveSecrets
    : resolveShopifyDropshipWebhookSecrets(config.env);
  if (secrets.length === 0) {
    throw new DropshipError("DROPSHIP_SHOPIFY_WEBHOOK_SECRET_REQUIRED",
      "Shopify dropship webhook secret is required.");
  }

  const rawBody = getRawBody(req);
  const hmacHeader = req.get("x-shopify-hmac-sha256");
  if (!rawBody || !hmacHeader || !verifyShopifyDropshipWebhookHmac({ rawBody, hmacHeader, secrets })) {
    throw new DropshipError("DROPSHIP_SHOPIFY_WEBHOOK_UNAUTHORIZED",
      "Shopify dropship webhook signature verification failed.");
  }

  // Classify and record the signed order, even if middleware rewrites req.body.
  const payload = parseWebhookBody(rawBody);
  const sandboxShopId = assertSandboxShopifyWebhookIdentity({
    shopDomain: req.get("x-shopify-shop-domain"),
    shopId: req.get("x-shopify-shop-id"),
    payload,
    event,
    env: config.env,
  });
  return { payload, sandboxShopId };
}

async function handleShopifyOrderWebhook(
  req: Request,
  res: Response,
  input: {
    orderIntakeService: Pick<DropshipOrderIntakeService, "recordMarketplaceOrder">;
    sourceRepository: DropshipOrderIntakeSourceRepository;
    requirePaid: boolean;
    webhook: ShopifyWebhookConfig;
    topic: string;
  },
): Promise<Response> {
  try {
    const { payload: order, sandboxShopId } = authenticateShopifyWebhook(req, input.webhook, "order");
    const headerDomain = req.get("x-shopify-shop-domain") ?? null;
    const testOrders = input.webhook.testOrders;
    if (shouldIgnoreShopifyTestOrder(order, sandboxShopId)) {
      // Only the configured app can sign receipts. Never fall through to
      // operational intake, including on duplicate, invalid or failed reads.
      if (testOrders && headerDomain === testOrders.target.shopDomain) {
        const rawBody = getRawBody(req);
        if (req.get("x-shopify-topic") !== input.topic || !rawBody ||
          !testOrders.authenticates(rawBody, req.get("x-shopify-hmac-sha256") ?? "")) {
          throw new DropshipError("DROPSHIP_SHOPIFY_WEBHOOK_UNAUTHORIZED",
            "The test delivery did not match the configured Shopify application.");
        }
        const action = await testOrders.service.receive({
          domain: headerDomain, shopId: req.get("x-shopify-shop-id"), order,
        });
        if (action !== "ignored") return res.status(200).json({ status: "test_receipt", action });
      }
      return ignoreShopifyOrderWebhook(res, input.topic, headerDomain, "test_order_requires_sandbox");
    }
    const decision = shouldRecordShopifyDropshipOrder({
      order,
      requirePaid: input.requirePaid,
    });
    if (!decision.record) {
      return ignoreShopifyOrderWebhook(res, input.topic, headerDomain, decision.reason);
    }

    const shopDomain = normalizeShopifyShopDomain(
      headerDomain ?? readString(order.shop_domain) ?? "",
    );
    const storeConnection = await input.sourceRepository.findShopifyStoreConnectionByShopDomain(shopDomain);
    if (!storeConnection) {
      return ignoreShopifyOrderWebhook(res, input.topic, shopDomain, "store_connection_not_found");
    }
    if (sandboxShopId === null && (storeConnection.partnerDevelopment || shopDomain === testOrders?.target.shopDomain)) {
      return ignoreShopifyOrderWebhook(res, input.topic, shopDomain, "development_shop_requires_sandbox");
    }

    const intake = buildShopifyDropshipOrderIntakeInput({ store: storeConnection, order });
    if (sandboxShopId !== null) {
      await verifySandboxShopifyOrder({
        store: storeConnection, shopDomain, shopId: sandboxShopId, orderGid: intake.externalOrderId, order,
        clock: input.webhook.clock, env: input.webhook.env, reader: input.webhook.reader,
      });
    } else {
      const verification = await verifyLiveShopifyOrder({
        store: storeConnection, shopDomain, shopId: storeConnection.externalAccountId ?? "",
        headerShopId: req.get("x-shopify-shop-id"), orderGid: intake.externalOrderId, order,
        clock: input.webhook.clock, env: input.webhook.env, reader: input.webhook.reader,
      });
      if (verification !== "verified") return ignoreShopifyOrderWebhook(res, input.topic, shopDomain, verification);
    }
    const result = await input.orderIntakeService.recordMarketplaceOrder(intake, {
      shopDomain, partnerDevelopment: storeConnection.partnerDevelopment,
      externalAccountId: storeConnection.externalAccountId,
      accessTokenRef: storeConnection.accessTokenRef,
    });
    return res.status(200).json({
      status: "recorded",
      action: result.action,
      intakeId: result.intake.intakeId,
      intakeStatus: result.intake.status,
    });
  } catch (error) {
    if (error instanceof DropshipError && (
      error.code === "DROPSHIP_SHOPIFY_INTAKE_GRANT_CHANGED" || error.code === "DROPSHIP_SHOPIFY_ORDER_TEST_INVALID"
      || error.code === "DROPSHIP_SHOPIFY_ORDER_OWNER_INVALID" || error.code === "DROPSHIP_SHOPIFY_ORDER_CHECK_UNAVAILABLE"
    )) {
      platformLogger.warn(error.code, { code: error.code, message: error.message, context: { ...error.context, topic: input.topic } });
    }
    return sendDropshipMarketplaceOrderIntakeError(res, error);
  }
}

async function handleShopifyAppUninstalledWebhook(
  req: Request,
  res: Response,
  input: {
    sourceRepository: DropshipOrderIntakeSourceRepository;
    notificationSender?: DropshipNotificationSender;
    webhook: ShopifyWebhookConfig;
  },
): Promise<Response> {
  try {
    const { payload, sandboxShopId } = authenticateShopifyWebhook(req, input.webhook, "uninstall");
    const shopDomain = normalizeShopifyShopDomain(
      req.get("x-shopify-shop-domain")
        ?? readString(payload.myshopify_domain)
        ?? "",
    );
    const topic = req.get("x-shopify-topic");
    const identity = readShopifyUninstallIdentity({
      payload, shopDomain, topic, headerShopId: req.get("x-shopify-shop-id"),
    });
    const testOrders = input.webhook.testOrders;
    const pinned = testOrders?.target.shopDomain === shopDomain;
    if (testOrders && (pinned || identity.signedShopId === testOrders.target.shopId)) {
      const rawBody = getRawBody(req);
      if (!pinned || identity.signedShopId !== testOrders.target.shopId || identity.signedShopDomain !== shopDomain
        || topic !== "app/uninstalled" || !rawBody
        || !testOrders.authenticates(rawBody, req.get("x-shopify-hmac-sha256") ?? "")) {
        throw new DropshipError("DROPSHIP_SHOPIFY_WEBHOOK_UNAUTHORIZED",
          "The uninstall did not match the configured Shopify application.", { retryable: false });
      }
    }
    const occurredAt = input.webhook.clock.now();
    const result = await input.sourceRepository.markShopifyStoreUninstalled({
      shopDomain, ...identity,
      ...(sandboxShopId === null ? {} : { sandboxShopId }),
      occurredAt,
      webhookId: req.get("x-shopify-webhook-id") ?? null,
    });
    if (!result.matched) {
      logShopifyWebhookIgnored({
        topic: "app/uninstalled",
        reason: "store_connection_not_found",
        shopDomain,
      });
      return res.status(202).json({ status: "ignored", reason: "store_connection_not_found" });
    }

    if (!pinned && result.changed && result.vendorId && result.storeConnectionId) {
      await notifyShopifyStoreUninstalled({
        notificationSender: input.notificationSender,
        vendorId: result.vendorId,
        storeConnectionId: result.storeConnectionId,
        shopDomain,
        webhookId: req.get("x-shopify-webhook-id") ?? null,
        previousStatus: result.previousStatus,
        occurredAt,
      });
    }

    return res.status(200).json({
      status: "disconnected",
      changed: result.changed,
      storeConnectionId: result.storeConnectionId,
      previousStatus: result.previousStatus,
    });
  } catch (error) {
    return sendDropshipMarketplaceOrderIntakeError(res, error);
  }
}

async function notifyShopifyStoreUninstalled(input: {
  notificationSender?: DropshipNotificationSender;
  vendorId: number;
  storeConnectionId: number;
  shopDomain: string;
  webhookId: string | null;
  previousStatus: string | null;
  occurredAt: Date;
}): Promise<void> {
  await sendDropshipNotificationSafely({
    notificationSender: input.notificationSender,
    logger: dropshipMarketplaceOrderIntakeRouteLogger,
  }, {
    vendorId: input.vendorId,
    eventType: DROPSHIP_NOTIFICATION_EVENTS.STORE_DISCONNECTED,
    critical: true,
    channels: ["email", "in_app"],
    title: "Store disconnected",
    message: `Your Shopify store ${input.shopDomain} was disconnected when the Card Shellz app was uninstalled. Listings may still be on sale. Check your Shopify products and open orders now. Set any remaining Card Shellz products to Draft to stop new sales.`,
    payload: {
      vendorId: input.vendorId,
      storeConnectionId: input.storeConnectionId,
      platform: "shopify",
      shopDomain: input.shopDomain,
      previousStatus: input.previousStatus,
      status: "disconnected",
      disconnectReason: "Shopify app uninstalled.",
      webhookId: input.webhookId,
      occurredAt: input.occurredAt.toISOString(),
    },
    idempotencyKey: `shopify-uninstall:${input.storeConnectionId}:${input.webhookId ?? input.shopDomain}`,
  }, {
    code: "DROPSHIP_SHOPIFY_UNINSTALL_NOTIFICATION_FAILED",
    message: "Dropship Shopify app uninstall notification failed after the store was disconnected.",
    context: {
      vendorId: input.vendorId,
      storeConnectionId: input.storeConnectionId,
      shopDomain: input.shopDomain,
      webhookId: input.webhookId,
    },
  });
}

function sendDropshipMarketplaceOrderIntakeError(res: Response, error: unknown): Response {
  if (error instanceof DropshipError) {
    return res.status(statusForDropshipMarketplaceOrderIntakeError(error.code)).json({
      error: {
        code: error.code,
        message: error.message,
        context: error.context,
      },
    });
  }

  platformLogger.error("dropship.marketplace_order_intake_routes", { message: "[DropshipMarketplaceOrderIntakeRoutes] Unexpected webhook error:", error: error });
  return res.status(500).json({
    error: {
      code: "DROPSHIP_MARKETPLACE_ORDER_INTAKE_INTERNAL_ERROR",
      message: "Dropship marketplace order intake webhook failed.",
    },
  });
}

function statusForDropshipMarketplaceOrderIntakeError(code: string): number {
  switch (code) {
    case "DROPSHIP_SANDBOX_MODE_INVALID":
    case "DROPSHIP_SANDBOX_ORDER_CHECK_UNAVAILABLE":
    case "DROPSHIP_SHOPIFY_ORDER_CHECK_UNAVAILABLE":
    case "DROPSHIP_SHOPIFY_INTAKE_GRANT_CHANGED":
    case "DROPSHIP_SHOPIFY_WEBHOOK_SECRET_REQUIRED":
      return 503;
    case "DROPSHIP_SHOPIFY_WEBHOOK_UNAUTHORIZED":
      return 401;
    case "DROPSHIP_SANDBOX_SHOP_INVALID":
    case "DROPSHIP_SANDBOX_GRANT_INVALID":
    case "DROPSHIP_SANDBOX_ORDER_INVALID":
    case "DROPSHIP_SHOPIFY_ORDER_OWNER_INVALID":
      return 403;
    case "DROPSHIP_SHOP_DOMAIN_REQUIRED":
    case "DROPSHIP_INVALID_SHOP_DOMAIN":
    case "DROPSHIP_SHOPIFY_ORDER_GID_INVALID":
    case "DROPSHIP_SHOPIFY_ORDER_ID_REQUIRED":
    case "DROPSHIP_SHOPIFY_ORDER_TEST_INVALID":
    case "DROPSHIP_SHOPIFY_ORDER_LINES_REQUIRED":
    case "DROPSHIP_SHOPIFY_ORDER_LINE_INVALID":
    case "DROPSHIP_SHOPIFY_ORDER_QUANTITY_INVALID":
    case "DROPSHIP_SHOPIFY_ORDER_MONEY_INVALID":
    case "DROPSHIP_SHOPIFY_ORDER_MONEY_UNSAFE":
    case "DROPSHIP_SHOPIFY_ORDER_SHIPPING_TOTAL_UNSAFE":
    case "DROPSHIP_SHOPIFY_ORDERED_AT_INVALID":
    case "DROPSHIP_SHOPIFY_WEBHOOK_BODY_INVALID":
    case "DROPSHIP_ORDER_INTAKE_INVALID_INPUT":
      return 400;
    case "DROPSHIP_SHOPIFY_STORE_CONNECTION_AMBIGUOUS":
      return 409;
    default:
      return 500;
  }
}

function getRawBody(req: Request): Buffer | null {
  const rawBody = (req as RawBodyRequest).rawBody;
  return Buffer.isBuffer(rawBody) && rawBody.length > 0 ? rawBody : null;
}

function parseWebhookBody(rawBody: Buffer): Record<string, unknown> {
  try {
    const parsed = JSON.parse(rawBody.toString("utf8")) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Normalize below.
  }
  throw new DropshipError(
    "DROPSHIP_SHOPIFY_WEBHOOK_BODY_INVALID",
    "Shopify dropship webhook body must be a JSON object.",
    { retryable: false },
  );
}

function readString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function ignoreShopifyOrderWebhook(res: Response, topic: string, shopDomain: string | null, reason: string): Response {
  logShopifyWebhookIgnored({ topic, shopDomain, reason });
  return res.status(202).json({ status: "ignored", reason });
}

function logShopifyWebhookIgnored(input: {
  topic: string;
  reason: string;
  shopDomain: string | null;
}): void {
  platformLogger.warn("DROPSHIP_SHOPIFY_ORDER_WEBHOOK_IGNORED", { code: "DROPSHIP_SHOPIFY_ORDER_WEBHOOK_IGNORED", message: "Shopify dropship order webhook was ignored.", context: input });
}

const dropshipMarketplaceOrderIntakeRouteLogger: DropshipLogger =
  createDropshipPlatformLogger("dropship.marketplace_order_intake_route");
