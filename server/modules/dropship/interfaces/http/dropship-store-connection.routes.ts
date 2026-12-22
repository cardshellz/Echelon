import type { Express, Request, Response } from "express";
import type { z } from "zod";
import {
  type DropshipStoreConnectionService,
} from "../../application/dropship-store-connection-service";
import {
  completeDropshipStoreConnectionOAuthInputSchema,
  disconnectDropshipStoreConnectionInputSchema,
  recheckDropshipWithdrawalInputSchema,
  startDropshipStoreConnectionOAuthInputSchema,
} from "../../application/dropship-store-connection-dtos";
import { DropshipError } from "../../domain/errors";
import { createDropshipStoreConnectionServiceFromEnv } from "../../infrastructure/dropship-store-connection.factory";
import {
  requireDropshipAuth,
  requireDropshipSensitiveActionProof,
} from "./dropship-auth.routes";
import { buildDropshipPortalOAuthRedirect, resolveDropshipOAuthPortal } from "./dropship-oauth-redirect";
import { logger } from "../../../../platform/observability/logger";

export function registerDropshipStoreConnectionRoutes(
  app: Express,
  service: DropshipStoreConnectionService = createDropshipStoreConnectionServiceFromEnv(),
): void {
  app.get("/api/dropship/store-connections", requireDropshipAuth, async (req, res) => {
    try {
      const result = await service.listForMember(req.session.dropship!.memberId);
      return res.json(result);
    } catch (error) {
      return sendDropshipStoreConnectionError(res, error);
    }
  });

  app.post(
    "/api/dropship/store-connections/oauth/start",
    requireDropshipAuth,
    requireDropshipSensitiveActionProof("connect_store"),
    async (req, res) => {
      try {
        const input = parseBody(startDropshipStoreConnectionOAuthInputSchema, req.body);
        const result = await service.startOAuth(req.session.dropship!.memberId, input);
        return res.status(202).json(result);
      } catch (error) {
        return sendDropshipStoreConnectionError(res, error);
      }
    },
  );

  app.get("/api/dropship/store-connections/oauth/callback", (req, res) =>
    handleDropshipOAuthCallback(req, res, { kind: "portal", service }));

  app.post(
    "/api/dropship/store-connections/oauth/complete",
    requireDropshipAuth,
    async (req, res) => {
      try {
        const input = parseBody(completeDropshipStoreConnectionOAuthInputSchema, req.body);
        const result = await service.completeOAuthCallback({
          ...input,
          expectedMemberId: req.session.dropship!.memberId,
        });
        return res.json(result);
      } catch (error) {
        return sendDropshipStoreConnectionError(res, error);
      }
    },
  );

  for (const action of ["disconnect", "recheck-withdrawal"] as const) {
    app.post(
      "/api/dropship/store-connections/:storeConnectionId/" + action,
      requireDropshipAuth,
      requireDropshipSensitiveActionProof("disconnect_store"),
      async (req, res) => {
        try {
          const storeConnectionId = parsePositiveInteger(req.params.storeConnectionId, "storeConnectionId");
          const input = action === "recheck-withdrawal"
            ? parseBody(recheckDropshipWithdrawalInputSchema, req.body)
            : parseBody(disconnectDropshipStoreConnectionInputSchema, req.body);
          const connection = await service.disconnect(req.session.dropship!.memberId, storeConnectionId, input);
          return res.json({ connection });
        } catch (error) {
          return sendDropshipStoreConnectionError(res, error);
        }
      },
    );
  }
}

export async function handleDropshipOAuthCallback(
  req: Request,
  res: Response,
  source: { kind: "portal"; service: DropshipStoreConnectionService }
    | { kind: "ebay"; createService: () => DropshipStoreConnectionService },
): Promise<void> {
  let portal: ReturnType<typeof resolveDropshipOAuthPortal>;
  try {
    portal = resolveDropshipOAuthPortal();
  } catch (error) {
    const code = error instanceof DropshipError ? error.code : "DROPSHIP_PORTAL_URL_INVALID";
    logger.error("dropship.oauth_redirect_unavailable", { code, source: source.kind });
    res.status(503).json({ error: { code, message: "Store authorization redirect is unavailable." } });
    return;
  }

  let returnTo: string | null = null;
  try {
    const input = parseDropshipOAuthCallbackQuery(req.query);
    const service = source.kind === "portal" ? source.service : source.createService();
    // Validate the signed path before exchange. Only reuse it for errors once it is safe.
    const signedPath = service.resolveOAuthCallbackReturnTo(input.state);
    const destination = buildDropshipPortalOAuthRedirect({ ...portal, status: "connected", returnTo: signedPath });
    returnTo = signedPath;
    if (source.kind === "ebay") {
      await service.completeOAuthCallback({ ...input, platform: "ebay" });
    } else {
      const sessionMemberId = req.session?.dropship?.memberId;
      if (!sessionMemberId) {
        throw new DropshipError("DROPSHIP_AUTH_REQUIRED", "Active .ops session is required to complete store authorization.");
      }
      await service.completeOAuthCallback({ ...input, expectedMemberId: sessionMemberId });
    }
    res.redirect(destination);
  } catch (error) {
    const code = error instanceof DropshipError ? error.code : "DROPSHIP_STORE_CONNECTION_INTERNAL_ERROR";
    logger.warn("dropship.oauth_callback_failed", { code, source: source.kind });
    res.redirect(buildDropshipPortalOAuthRedirect({ ...portal, status: "error", returnTo, errorCode: code }));
  }
}

function parseBody<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, body: unknown): T {
  const result = schema.safeParse(body);
  if (!result.success) {
    throw new DropshipError("DROPSHIP_INVALID_STORE_CONNECTION_REQUEST", "Dropship store connection request failed validation.", {
      issues: result.error.issues.map((issue) => ({
        path: issue.path.join("."),
        code: issue.code,
        message: issue.message,
      })),
    });
  }
  return result.data;
}

export function parseDropshipOAuthCallbackQuery(
  query: Request["query"],
): z.infer<typeof completeDropshipStoreConnectionOAuthInputSchema> {
  const normalized: Record<string, string> = {};
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined) {
      continue;
    }
    if (typeof value !== "string") {
      throw new DropshipError(
        "DROPSHIP_INVALID_STORE_CONNECTION_REQUEST",
        "Dropship OAuth callback query parameters must be single string values.",
        { key },
      );
    }
    const trimmed = value.trim();
    if (trimmed) {
      normalized[key] = trimmed;
    }
  }
  if (!normalized.state) {
    throw new DropshipError("DROPSHIP_INVALID_STORE_CONNECTION_REQUEST", "Required query parameter is missing.", {
      key: "state",
    });
  }
  return parseBody(completeDropshipStoreConnectionOAuthInputSchema, normalized);
}

function sendDropshipStoreConnectionError(res: Response, error: unknown): Response {
  if (error instanceof DropshipError) {
    return res.status(statusForDropshipStoreConnectionError(error.code)).json({
      error: {
        code: error.code,
        message: error.message,
        context: error.context,
      },
    });
  }

  logger.error("dropship.store_connection_routes", { message: "[DropshipStoreConnection] Unexpected store connection error:", error: error });
  return res.status(500).json({
    error: {
      code: "DROPSHIP_STORE_CONNECTION_INTERNAL_ERROR",
      message: "Dropship store connection request failed.",
    },
  });
}

function statusForDropshipStoreConnectionError(code: string): number {
  switch (code) {
    case "DROPSHIP_INVALID_STORE_CONNECTION_REQUEST":
    case "DROPSHIP_INVALID_OAUTH_RETURN_TO":
    case "DROPSHIP_STORE_PLATFORM_UNSUPPORTED":
    case "DROPSHIP_SHOP_DOMAIN_REQUIRED":
    case "DROPSHIP_INVALID_SHOP_DOMAIN":
    case "DROPSHIP_STORE_OAUTH_CODE_REQUIRED":
    case "DROPSHIP_INVALID_OAUTH_STATE":
    case "DROPSHIP_STORE_OAUTH_STATE_MISMATCH":
    case "DROPSHIP_STORE_OAUTH_TARGET_REQUIRED":
    case "DROPSHIP_STORE_OAUTH_TARGET_UNEXPECTED":
    case "DROPSHIP_SHOPIFY_HMAC_REQUIRED":
    case "DROPSHIP_SHOPIFY_HMAC_INVALID":
      return 400;
    case "DROPSHIP_AUTH_REQUIRED":
      return 401;
    case "DROPSHIP_ENTITLEMENT_REQUIRED":
    case "DROPSHIP_VENDOR_NOT_CONNECTABLE":
    case "DROPSHIP_STORE_OAUTH_SESSION_MISMATCH":
      return 403;
    case "DROPSHIP_SHOPIFY_REFRESH_IDENTITY_UNVERIFIED":
    case "DROPSHIP_SHOPIFY_SHOP_IDENTITY_INVALID":
    case "DROPSHIP_SHOPIFY_SANDBOX_WEBHOOK_INVALID":
    case "DROPSHIP_WITHDRAWAL_CONFLICT":
    case "DROPSHIP_WITHDRAWAL_CONSENT_REQUIRED":
      return 409;
    case "DROPSHIP_STORE_CONNECTION_NOT_FOUND":
      return 404;
    case "DROPSHIP_STORE_OAUTH_ACCOUNT_MISMATCH":
    case "DROPSHIP_STORE_OAUTH_TARGET_MISMATCH":
    case "DROPSHIP_STORE_OAUTH_TARGET_CHANGED":
    case "DROPSHIP_STORE_CONNECTION_LIMIT_REACHED":
    case "DROPSHIP_PLATFORM_NOT_ENABLED_FOR_LAUNCH":
      return 409;
    case "DROPSHIP_OAUTH_STATE_EXPIRED":
      return 410;
    case "DROPSHIP_EBAY_OAUTH_NOT_CONFIGURED":
    case "DROPSHIP_SHOPIFY_OAUTH_NOT_CONFIGURED":
    case "DROPSHIP_OAUTH_STATE_SECRET_REQUIRED":
    case "DROPSHIP_TOKEN_VAULT_NOT_CONFIGURED":
    case "DROPSHIP_TOKEN_KEY_INVALID":
    case "DROPSHIP_EBAY_TOKEN_EXCHANGE_FAILED":
    case "DROPSHIP_SHOPIFY_TRANSPORT_FAILED":
    case "DROPSHIP_SHOPIFY_HTTP_ERROR":
    case "DROPSHIP_SHOPIFY_GRAPHQL_ERROR":
    case "DROPSHIP_SHOPIFY_RESPONSE_INVALID":
    case "DROPSHIP_SHOPIFY_API_VERSION_INVALID":
    case "DROPSHIP_SHOPIFY_TOKEN_EXCHANGE_FAILED":
      return 503;
    default:
      return 500;
  }
}

function parsePositiveInteger(value: string | undefined, key: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new DropshipError("DROPSHIP_INVALID_STORE_CONNECTION_REQUEST", "Route parameter must be a positive integer.", {
      key,
      value,
    });
  }
  return parsed;
}
