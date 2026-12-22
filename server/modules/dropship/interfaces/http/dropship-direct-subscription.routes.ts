import { createHmac, randomInt, timingSafeEqual } from "crypto";
import type { Express, Request, Response } from "express";
import type {} from "express-session";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { logger as platformLogger } from "../../../../platform/observability/logger";
import type { DropshipDirectSubscriptionService } from "../../application/dropship-direct-subscription-service";
import { createDropshipDirectSubscriptionServiceFromEnv } from "../../infrastructure/dropship-direct-subscription.factory";
import type { DropshipAuthEmailSender, DropshipAuthIdentityRepository } from "../../application/dropship-auth-service";
import type { DropshipClock } from "../../application/dropship-ports";
import type { DropshipVendorProvisioningService } from "../../application/dropship-vendor-provisioning-service";
import { normalizeCardShellzEmail, type DropshipSessionPrincipal } from "../../domain/auth";
import { DropshipError } from "../../domain/errors";
import { dropshipSandboxOrigin } from "../../domain/dropship-sandbox";
import { SmtpDropshipAuthEmailSender } from "../../infrastructure/dropship-auth-email.sender";
import { PgDropshipAuthIdentityRepository } from "../../infrastructure/dropship-auth.repository";
import { createDropshipVendorProvisioningServiceFromEnv } from "../../infrastructure/dropship-vendor-provisioning.factory";
import { buildBootstrapEmailSensitiveProofs, requireExpectedDropshipMember } from "./dropship-auth.routes";

const CHALLENGE_TTL_MS = 10 * 60 * 1000;
const VERIFIED_CHECKOUT_EMAIL_TTL_MS = 2 * 60 * 60 * 1000;
const MAX_CHALLENGE_ATTEMPTS = 5;

export interface SerializedSubscriptionEmailChallenge {
  email: string;
  challengeHash: string;
  expiresAt: string;
  attempts: number;
}

export interface SerializedVerifiedCheckoutEmail {
  email: string;
  verifiedAt: string;
  expiresAt: string;
}

declare module "express-session" {
  interface SessionData {
    dropshipSubscriptionEmailChallenge?: SerializedSubscriptionEmailChallenge;
    dropshipVerifiedCheckoutEmail?: SerializedVerifiedCheckoutEmail;
  }
}

const subscriptionRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  message: {
    error: {
      code: "DROPSHIP_AUTH_RATE_LIMITED",
      message: "Too many dropship subscription requests.",
    },
  },
  standardHeaders: true,
  legacyHeaders: false,
});

const verifyStartSchema = z.object({
  email: z.string().trim().min(3).max(254),
});

const verifyCompleteSchema = z.object({
  email: z.string().trim().min(3).max(254),
  verificationCode: z.string().trim().regex(/^\d{6}$/),
});

const checkoutStartSchema = z.object({
  email: z.string().trim().min(3).max(254),
  billingOptionId: z.string().trim().min(1).max(128),
  returnPath: z.string().trim().max(128).optional(),
});

const checkoutConfirmSchema = z.object({
  sessionId: z.string().trim().min(5).max(255),
});

export interface DropshipDirectSubscriptionRouteDeps {
  directSubscriptionService?: DropshipDirectSubscriptionService;
  emailSender?: DropshipAuthEmailSender;
  authIdentities?: Pick<
    DropshipAuthIdentityRepository,
    "upsertEmailVerifiedIdentity" | "touchLastLogin"
  >;
  vendorProvisioningService?: DropshipVendorProvisioningService;
  clock?: DropshipClock;
  generateCode?: () => string;
  challengeSecret?: string;
}

export function registerDropshipDirectSubscriptionRoutes(
  app: Express,
  deps: DropshipDirectSubscriptionRouteDeps = {},
): void {
  const directSubscriptionService =
    deps.directSubscriptionService ?? createDropshipDirectSubscriptionServiceFromEnv();
  const emailSender = deps.emailSender ?? new SmtpDropshipAuthEmailSender();
  const authIdentities = deps.authIdentities ?? new PgDropshipAuthIdentityRepository();
  const vendorProvisioningService =
    deps.vendorProvisioningService ?? createDropshipVendorProvisioningServiceFromEnv();
  const clock: DropshipClock = deps.clock ?? { now: () => new Date() };
  const generateCode =
    deps.generateCode ?? (() => randomInt(0, 1_000_000).toString().padStart(6, "0"));

  const getChallengeSecret = (): string => {
    const secret = (
      deps.challengeSecret
      ?? process.env.DROPSHIP_AUTH_CHALLENGE_SECRET
      ?? process.env.SESSION_SECRET
      ?? ""
    ).trim();
    if (!secret) {
      throw new DropshipError(
        "DROPSHIP_SUBSCRIPTION_CHALLENGE_NOT_CONFIGURED",
        "Dropship subscription email verification secret is not configured.",
      );
    }
    return secret;
  };

  app.get("/api/dropship/subscription/options", requireExpectedDropshipMember, subscriptionRateLimiter, async (req, res) => {
    try {
      const requestedEmail = typeof req.query.email === "string" ? req.query.email.trim() : undefined;
      const verifiedEmail = resolveVerifiedEmailForRequest(req, requestedEmail, clock.now());
      const result = await directSubscriptionService.listPurchasableOptions(verifiedEmail);
      return res.json(result);
    } catch (error) {
      return sendDirectSubscriptionError(res, error);
    }
  });

  app.post("/api/dropship/subscription/verify/start", requireExpectedDropshipMember, subscriptionRateLimiter, async (req, res) => {
    try {
      const input = parseRequestBody(verifyStartSchema, req.body);
      const normalizedEmail = normalizeCardShellzEmail(input.email);
      const now = clock.now();
      const expiresAt = new Date(now.getTime() + CHALLENGE_TTL_MS);
      const code = generateCode();
      const challengeHash = hashSubscriptionEmailChallenge(
        getChallengeSecret(),
        normalizedEmail,
        code,
      );

      req.session.dropshipSubscriptionEmailChallenge = {
        email: normalizedEmail,
        challengeHash,
        expiresAt: expiresAt.toISOString(),
        attempts: 0,
      };
      await saveSession(req);

      try {
        await emailSender.sendVerificationCode({
          toEmail: normalizedEmail,
          code,
          action: "activate_account",
          expiresAt,
        });
      } catch (deliveryError) {
        throw new DropshipError(
          "DROPSHIP_AUTH_EMAIL_DELIVERY_FAILED",
          "Failed to send verification code email.",
          { cause: deliveryError instanceof Error ? deliveryError.message : String(deliveryError) },
        );
      }

      return res.status(202).json({
        accepted: true,
        expiresAt: expiresAt.toISOString(),
      });
    } catch (error) {
      return sendDirectSubscriptionError(res, error);
    }
  });

  app.post("/api/dropship/subscription/verify/complete", requireExpectedDropshipMember, subscriptionRateLimiter, async (req, res) => {
    try {
      const input = parseRequestBody(verifyCompleteSchema, req.body);
      const normalizedEmail = normalizeCardShellzEmail(input.email);
      const now = clock.now();
      const stored = req.session.dropshipSubscriptionEmailChallenge;

      if (!stored || stored.email !== normalizedEmail) {
        throw new DropshipError(
          "DROPSHIP_INVALID_EMAIL_CHALLENGE",
          "Verification code challenge was not found for this email.",
        );
      }

      const expiresAtMs = new Date(stored.expiresAt).getTime();
      if (!Number.isFinite(expiresAtMs) || expiresAtMs <= now.getTime()) {
        delete req.session.dropshipSubscriptionEmailChallenge;
        await saveSession(req).catch(() => undefined);
        throw new DropshipError(
          "DROPSHIP_INVALID_EMAIL_CHALLENGE",
          "Verification code has expired.",
        );
      }

      if (stored.attempts >= MAX_CHALLENGE_ATTEMPTS) {
        delete req.session.dropshipSubscriptionEmailChallenge;
        await saveSession(req).catch(() => undefined);
        throw new DropshipError(
          "DROPSHIP_INVALID_EMAIL_CHALLENGE",
          "Too many invalid verification attempts.",
        );
      }

      const candidateHash = hashSubscriptionEmailChallenge(
        getChallengeSecret(),
        normalizedEmail,
        input.verificationCode,
      );

      if (!hashesEqual(stored.challengeHash, candidateHash)) {
        req.session.dropshipSubscriptionEmailChallenge = {
          ...stored,
          attempts: stored.attempts + 1,
        };
        await saveSession(req).catch(() => undefined);
        throw new DropshipError(
          "DROPSHIP_INVALID_EMAIL_CHALLENGE",
          "Verification code is invalid.",
        );
      }

      delete req.session.dropshipSubscriptionEmailChallenge;
      req.session.dropshipVerifiedCheckoutEmail = {
        email: normalizedEmail,
        verifiedAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + VERIFIED_CHECKOUT_EMAIL_TTL_MS).toISOString(),
      };
      await saveSession(req);

      const options = await directSubscriptionService.listPurchasableOptions(normalizedEmail);
      return res.json(options);
    } catch (error) {
      return sendDirectSubscriptionError(res, error);
    }
  });

  app.post("/api/dropship/subscription/checkout/start", requireExpectedDropshipMember, subscriptionRateLimiter, async (req, res) => {
    try {
      const input = parseRequestBody(checkoutStartSchema, req.body);
      const normalizedEmail = normalizeCardShellzEmail(input.email);
      const now = clock.now();
      const verifiedEmail = resolveVerifiedEmailForRequest(req, normalizedEmail, now);

      if (!verifiedEmail) {
        throw new DropshipError(
          "DROPSHIP_SUBSCRIPTION_EMAIL_VERIFICATION_REQUIRED",
          "Verify your email with a 6-digit code before starting subscription checkout.",
        );
      }

      const origin = resolveSafeRequestOrigin(req);
      const loginPath = resolveSafeLoginReturnPath(req, input.returnPath);
      const checkout = await directSubscriptionService.createSubscriptionCheckoutSession({
        verifiedEmail,
        billingOptionId: input.billingOptionId,
        successUrl: `${origin}${loginPath}?subscription_session_id={CHECKOUT_SESSION_ID}`,
        cancelUrl: `${origin}${loginPath}`,
      });

      return res.json(checkout);
    } catch (error) {
      return sendDirectSubscriptionError(res, error);
    }
  });

  app.post("/api/dropship/subscription/checkout/confirm", requireExpectedDropshipMember, subscriptionRateLimiter, async (req, res) => {
    try {
      const input = parseRequestBody(checkoutConfirmSchema, req.body);
      const now = clock.now();
      const expectedEmail = resolveVerifiedEmailForRequest(req, undefined, now);

      if (!expectedEmail) {
        throw new DropshipError(
          "DROPSHIP_SUBSCRIPTION_EMAIL_VERIFICATION_REQUIRED",
          "Your verified checkout session expired. Enter your email to sign in to your new .ops account.",
        );
      }

      const activated = await directSubscriptionService.confirmCheckoutSession({
        sessionId: input.sessionId,
        expectedEmail,
      });

      const authIdentity = await authIdentities.upsertEmailVerifiedIdentity({
        memberId: activated.memberId,
        cardShellzEmail: activated.cardShellzEmail,
        verifiedAt: now,
      });
      await authIdentities.touchLastLogin(authIdentity.authIdentityId, now);

      const principal: DropshipSessionPrincipal = {
        authIdentityId: authIdentity.authIdentityId,
        memberId: activated.memberId,
        cardShellzEmail: activated.cardShellzEmail,
        hasPasskey: Boolean(authIdentity.passkeyEnrolledAt),
        authMethod: "email_mfa",
        entitlementStatus: "active",
        authenticatedAt: now.toISOString(),
      };

      const provisioned = await vendorProvisioningService.provisionForMember(principal.memberId);
      const sensitiveProofs = buildBootstrapEmailSensitiveProofs(principal, now);

      await regenerateSessionIfSupported(req);
      req.session.dropship = principal;
      req.session.dropshipSensitiveProofs = sensitiveProofs;
      await saveSession(req);

      return res.json({
        principal,
        vendor: provisioned.vendor,
        sensitiveProofs,
        subscription: activated,
      });
    } catch (error) {
      return sendDirectSubscriptionError(res, error);
    }
  });
}

function resolveVerifiedEmailForRequest(
  req: Request,
  requestedEmail: string | undefined,
  now: Date,
): string | null {
  const normalizedRequested = requestedEmail ? tryNormalizeEmail(requestedEmail) : null;
  if (requestedEmail && !normalizedRequested) {
    return null;
  }

  const sessionPrincipalEmail = req.session?.dropship?.cardShellzEmail
    ? tryNormalizeEmail(req.session.dropship.cardShellzEmail)
    : null;
  if (
    sessionPrincipalEmail &&
    (!normalizedRequested || sessionPrincipalEmail === normalizedRequested)
  ) {
    return sessionPrincipalEmail;
  }

  const verifiedCheckout = req.session?.dropshipVerifiedCheckoutEmail;
  if (verifiedCheckout) {
    const expiresAtMs = new Date(verifiedCheckout.expiresAt).getTime();
    const verifiedEmail = tryNormalizeEmail(verifiedCheckout.email);
    if (
      verifiedEmail &&
      Number.isFinite(expiresAtMs) &&
      expiresAtMs > now.getTime() &&
      (!normalizedRequested || verifiedEmail === normalizedRequested)
    ) {
      return verifiedEmail;
    }
  }

  return null;
}

function tryNormalizeEmail(raw: string): string | null {
  try {
    return normalizeCardShellzEmail(raw);
  } catch {
    return null;
  }
}

function hashSubscriptionEmailChallenge(secret: string, email: string, code: string): string {
  return createHmac("sha256", secret)
    .update(`dropship_subscription_verify:${email}:${code}`)
    .digest("hex");
}

function hashesEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function resolveSafeRequestOrigin(req: Request): string {
  const sandbox = dropshipSandboxOrigin();
  if (sandbox) return sandbox;
  const hostHeader = (req.get("x-forwarded-host") || req.get("host") || "")
    .split(",")[0]
    ?.trim()
    .toLowerCase();
  if (!hostHeader || !/^[a-z0-9.-]+(?::\d{1,5})?$/.test(hostHeader)) {
    return "https://cardshellz.io";
  }
  const forwardedProto = (req.get("x-forwarded-proto") || "")
    .split(",")[0]
    ?.trim()
    .toLowerCase();
  const isLocal =
    hostHeader.startsWith("localhost") || hostHeader.startsWith("127.0.0.1");
  const protocol =
    forwardedProto === "https" || (!isLocal && req.protocol !== "http")
      ? "https"
      : req.protocol === "https"
        ? "https"
        : "http";
  return `${protocol}://${hostHeader}`;
}

function resolveSafeLoginReturnPath(req: Request, requestedPath?: string): string {
  if (requestedPath === "/login" || requestedPath === "/dropship-portal/login") {
    return requestedPath;
  }
  const host = (req.hostname || "").toLowerCase();
  return host === "cardshellz.io" || host === "www.cardshellz.io"
    ? "/login"
    : "/dropship-portal/login";
}

function parseRequestBody<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, body: unknown): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    throw new DropshipError(
      "DROPSHIP_INVALID_AUTH_REQUEST",
      "Dropship subscription request failed validation.",
      {
        issues: parsed.error.issues.map((issue) => ({
          path: issue.path.join("."),
          code: issue.code,
          message: issue.message,
        })),
      },
    );
  }
  return parsed.data;
}

function sendDirectSubscriptionError(res: Response, error: unknown): Response {
  if (error instanceof DropshipError) {
    return res.status(httpStatusForSubscriptionError(error.code)).json({
      error: {
        code: error.code,
        message: error.message,
      },
    });
  }

  platformLogger.error("dropship.direct_subscription_routes", {
    message: "[DropshipDirectSubscription] Unhandled route error",
    error,
  });
  return res.status(500).json({
    error: {
      code: "DROPSHIP_SUBSCRIPTION_INTERNAL_ERROR",
      message: "Dropship subscription request failed.",
    },
  });
}

function httpStatusForSubscriptionError(code: string): number {
  switch (code) {
    case "DROPSHIP_INVALID_AUTH_REQUEST":
    case "INVALID_CARD_SHELLZ_EMAIL":
    case "DROPSHIP_SUBSCRIPTION_SESSION_INVALID":
    case "DROPSHIP_SUBSCRIPTION_CHECKOUT_INCOMPLETE":
    case "DROPSHIP_SUBSCRIPTION_NOT_ACTIVE":
      return 400;
    case "DROPSHIP_INVALID_EMAIL_CHALLENGE":
      return 401;
    case "DROPSHIP_SUBSCRIPTION_EMAIL_VERIFICATION_REQUIRED":
    case "DROPSHIP_SUBSCRIPTION_SESSION_EMAIL_MISMATCH":
      return 403;
    case "DROPSHIP_SUBSCRIPTION_OPTION_NOT_FOUND":
    case "DROPSHIP_MEMBER_NOT_FOUND":
      return 404;
    case "DROPSHIP_SUBSCRIPTION_ALREADY_ACTIVE":
    case "DROPSHIP_SUBSCRIPTION_RECONCILIATION_REQUIRED":
    case "DROPSHIP_SUBSCRIPTION_STATE_CONFLICT":
      return 409;
    case "DROPSHIP_SUBSCRIPTION_CHECKOUT_BUSY":
    case "DROPSHIP_SUBSCRIPTION_ACCESS_SYNC_PENDING":
    case "DROPSHIP_AUTH_EMAIL_DELIVERY_FAILED":
    case "DROPSHIP_STRIPE_SECRET_NOT_CONFIGURED":
    case "DROPSHIP_STRIPE_WEBHOOK_SECRET_NOT_CONFIGURED":
    case "DROPSHIP_SUBSCRIPTION_CHALLENGE_NOT_CONFIGURED":
      return 503;
    default:
      return 500;
  }
}

function regenerateSessionIfSupported(req: Request): Promise<void> {
  if (typeof req.session.regenerate !== "function") {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    req.session.regenerate((error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

function saveSession(req: Request): Promise<void> {
  return new Promise((resolve, reject) => {
    req.session.save((error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}
