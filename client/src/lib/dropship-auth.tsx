import React, { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore } from "react";
import { attachPortalSession } from "./dropship-browser-session";
import { QueryClientProvider } from "@tanstack/react-query";
import { DropshipSession, type LogoutState } from "./dropship-session";
import {
  browserSupportsWebAuthn,
  platformAuthenticatorIsAvailable,
  startAuthentication,
  startRegistration,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
} from "@simplewebauthn/browser";
import { DropshipApiError } from "./dropship-ops-surface";

export type DropshipSensitiveAction =
  | "account_bootstrap"
  | "connect_store"
  | "disconnect_store"
  | "change_password"
  | "change_contact_email"
  | "password_reset"
  | "register_passkey"
  | "activate_account"
  | "add_funding_method"
  | "remove_funding_method"
  | "wallet_funding_high_value"
  | "manage_catalog_selection"
  | "bulk_listing_push"
  | "high_risk_order_acceptance"
  | "manage_notification_preferences";

export interface DropshipSessionPrincipal {
  authIdentityId: number;
  memberId: string;
  cardShellzEmail: string;
  hasPasskey: boolean;
  authMethod: "passkey" | "password" | "email_mfa" | "sso_handoff";
  entitlementStatus: "active" | "grace";
  authenticatedAt: string;
}

export interface DropshipAuthEmailStatus {
  status: "eligible_new" | "eligible_returning" | "ineligible";
  eligible: boolean;
  hasPassword: boolean;
  hasPasskey: boolean;
}

export interface DropshipPurchasableBillingOption {
  billingOptionId: string;
  planId: string;
  planName: string;
  displayName: string;
  billingInterval: "monthly" | "yearly";
  currency: string;
  retailPriceCents: number;
  effectivePriceCents: number;
  discountSourcePlanName: string | null;
  isDefault: boolean;
}

export interface DropshipSubscriptionOptionsResponse {
  emailVerified: boolean;
  verifiedEmail: string | null;
  activeStorefrontPlanName: string | null;
  options: DropshipPurchasableBillingOption[];
}

export interface DropshipSensitiveProof {
  method: "email_mfa" | "passkey";
  verifiedAt: string;
  expiresAt: string;
}

export type DropshipStepUpMethod = DropshipSensitiveProof["method"];

export function resolveDropshipSensitiveActionStepUp(
  principal: Pick<DropshipSessionPrincipal, "hasPasskey"> | null | undefined,
  action: DropshipSensitiveAction,
): DropshipStepUpMethod {
  void action;
  return principal?.hasPasskey ? "passkey" : "email_mfa";
}

export function isDropshipSensitiveProofActive(input: {
  principal: Pick<DropshipSessionPrincipal, "hasPasskey"> | null | undefined;
  action: DropshipSensitiveAction;
  proof: DropshipSensitiveProof | null | undefined;
  now?: number | Date;
}): boolean {
  if (!input.proof) return false;

  const expiresAt = new Date(input.proof.expiresAt).getTime();
  const now = input.now instanceof Date
    ? input.now.getTime()
    : input.now ?? Date.now();
  if (!Number.isFinite(expiresAt) || expiresAt <= now) {
    return false;
  }

  return input.proof.method === resolveDropshipSensitiveActionStepUp(input.principal, input.action);
}

interface DropshipAuthContextValue {
  principal: DropshipSessionPrincipal | null;
  sensitiveProofs: Partial<Record<DropshipSensitiveAction, DropshipSensitiveProof>>;
  isAuthenticated: boolean;
  isLoading: boolean;
  passkeysSupported: boolean;
  platformPasskeyAvailable: boolean;
  refetch: () => Promise<void>;
  logoutState: LogoutState;
  logout: () => Promise<void>;
  lookupAuthEmail: (email: string) => Promise<DropshipAuthEmailStatus>;
  startBootstrap: (email: string) => Promise<void>;
  completeBootstrap: (input: {
    email: string;
    verificationCode: string;
    password?: string;
  }) => Promise<DropshipSessionPrincipal>;
  loginWithPassword: (input: {
    email: string;
    password: string;
  }) => Promise<DropshipSessionPrincipal>;
  exchangeSsoHandoff: (token: string) => Promise<DropshipSessionPrincipal>;
  startPasswordReset: (email: string) => Promise<void>;
  completePasswordReset: (input: {
    email: string;
    verificationCode: string;
    password: string;
  }) => Promise<DropshipSessionPrincipal>;
  loginWithPasskey: (email?: string) => Promise<DropshipSessionPrincipal>;
  startEmailStepUp: (action: DropshipSensitiveAction) => Promise<number | null>;
  verifyEmailStepUp: (input: {
    action: DropshipSensitiveAction;
    verificationCode: string;
  }) => Promise<DropshipSensitiveProof>;
  registerPasskey: () => Promise<DropshipSessionPrincipal>;
  verifyPasskeyStepUp: (action: DropshipSensitiveAction) => Promise<DropshipSensitiveProof>;
  getSubscriptionOptions: (email?: string) => Promise<DropshipSubscriptionOptionsResponse>;
  startSubscriptionEmailVerification: (email: string) => Promise<void>;
  completeSubscriptionEmailVerification: (input: {
    email: string;
    verificationCode: string;
  }) => Promise<DropshipSubscriptionOptionsResponse>;
  startSubscriptionCheckout: (input: {
    email: string;
    billingOptionId: string;
    returnPath?: string;
  }) => Promise<{ checkoutUrl: string; sessionId: string }>;
  confirmSubscriptionCheckout: (sessionId: string) => Promise<DropshipSessionPrincipal>;
}

const DropshipAuthContext = createContext<DropshipAuthContextValue | null>(null);

export function DropshipAuthProvider({ children }: { children: React.ReactNode }) {
  const [session] = useState(() => new DropshipSession());
  useLayoutEffect(() => attachPortalSession(window, session, readSession), [session]);
  const { principal, sensitiveProofs, isLoading, logoutState, cache, generation } =
    useSyncExternalStore(session.subscribe, session.snapshot, session.snapshot);
  const [passkeysSupported, setPasskeysSupported] = useState(false);
  const [platformPasskeyAvailable, setPlatformPasskeyAvailable] = useState(false);

  useEffect(() => {
    setPasskeysSupported(browserSupportsWebAuthn());
    platformAuthenticatorIsAvailable()
      .then(setPlatformPasskeyAvailable)
      .catch(() => setPlatformPasskeyAvailable(false));
  }, []);

  const refetch = useCallback(() => session.refresh(generation, readSession), [session, generation]);

  useEffect(() => {
    // An SSO or checkout return can start signing in before this effect runs.
    // Bootstrap only once, never on a subsequent generation change.
    void session.refresh(0, readSession);
  }, [session]);

  const value = useMemo<DropshipAuthContextValue>(() => ({
    principal,
    sensitiveProofs,
    isAuthenticated: !!principal,
    isLoading,
    passkeysSupported,
    platformPasskeyAvailable,
    refetch,
    logoutState,
    logout: () => session.signOut(generation, () =>
      dropshipJson<{ success: boolean }>("/api/dropship/auth/logout", { method: "POST" })),
    lookupAuthEmail: async (email: string) => {
      return await dropshipJson<DropshipAuthEmailStatus>("/api/dropship/auth/email/status", {
        method: "POST",
        body: { email },
      });
    },
    startBootstrap: async (email: string) => {
      await dropshipJson("/api/dropship/auth/bootstrap/start", {
        method: "POST",
        body: {
          email,
          idempotencyKey: createIdempotencyKey("bootstrap"),
        },
      });
    },
    completeBootstrap: (input) => session.signIn(generation, async () => {
      return dropshipJson<{
        principal: DropshipSessionPrincipal;
        sensitiveProofs?: Partial<Record<DropshipSensitiveAction, DropshipSensitiveProof>>;
      }>(
        "/api/dropship/auth/bootstrap/complete",
        {
          method: "POST",
          body: input,
        },
      );
    }),
    loginWithPassword: (input) => session.signIn(generation, async () => {
      return dropshipJson<{ principal: DropshipSessionPrincipal }>(
        "/api/dropship/auth/login/password",
        {
          method: "POST",
          body: input,
        },
      );
    }),
    exchangeSsoHandoff: (token: string) => session.signIn(generation, async () => {
      return dropshipJson<{ principal: DropshipSessionPrincipal }>(
        "/api/dropship/auth/sso/exchange",
        {
          method: "POST",
          body: { token },
        },
      );
    }),
    startPasswordReset: async (email: string) => {
      await dropshipJson("/api/dropship/auth/password-reset/start", {
        method: "POST",
        body: {
          email,
          idempotencyKey: createIdempotencyKey("password-reset"),
        },
      });
    },
    completePasswordReset: (input) => session.signIn(generation, async () => {
      return dropshipJson<{ principal: DropshipSessionPrincipal }>(
        "/api/dropship/auth/password-reset/complete",
        {
          method: "POST",
          body: input,
        },
      );
    }),
    loginWithPasskey: (email?: string) => session.signIn(generation, async () => {
      const start = await dropshipJson<{ options: PublicKeyCredentialRequestOptionsJSON }>(
        "/api/dropship/auth/login/passkey/start",
        {
          method: "POST",
          body: email?.trim() ? { email: email.trim() } : {},
        },
      );
      const response = await startAuthentication({ optionsJSON: start.options });
      return dropshipJson<{ principal: DropshipSessionPrincipal }>(
        "/api/dropship/auth/login/passkey/complete",
        {
          method: "POST",
          body: { response },
        },
      );
    }),
    startEmailStepUp: async (action) => {
      session.assertActive(generation);
      const challenge = await dropshipJson<{ method: string; expiresAt?: string }>("/api/dropship/auth/sensitive-actions/challenge/start", {
        method: "POST",
        body: {
          action,
          idempotencyKey: createIdempotencyKey(action),
        },
      });
      session.assertActive(generation);
      const expiresAt = challenge?.method === "email_mfa" && typeof challenge.expiresAt === "string"
        ? Date.parse(challenge.expiresAt) : NaN;
      return Number.isFinite(expiresAt) ? expiresAt : null;
    },
    verifyEmailStepUp: async (input) => {
      session.assertActive(generation);
      const proof = await dropshipJson<DropshipSensitiveProof & { action: DropshipSensitiveAction }>(
        "/api/dropship/auth/sensitive-actions/challenge/verify",
        {
          method: "POST",
          body: input,
        },
      );
      if (proof.action !== input.action || proof.method !== "email_mfa") throw new Error("Unexpected email proof");
      session.recordProof(generation, proof.action, proof);
      return proof;
    },
    registerPasskey: async () => {
      session.assertActive(generation);
      const start = await dropshipJson<{ options: PublicKeyCredentialCreationOptionsJSON }>(
        "/api/dropship/auth/passkeys/register/start",
        { method: "POST" },
      );
      const response = await startRegistration({ optionsJSON: start.options });
      session.assertActive(generation);
      const data = await dropshipJson<{ principal: DropshipSessionPrincipal }>(
        "/api/dropship/auth/passkeys/register/complete",
        {
          method: "POST",
          body: { response },
        },
      );
      session.updatePrincipal(generation, data.principal);
      return data.principal;
    },
    verifyPasskeyStepUp: async (action) => {
      session.assertActive(generation);
      const start = await dropshipJson<{ options: PublicKeyCredentialRequestOptionsJSON }>(
        "/api/dropship/auth/sensitive-actions/passkey/start",
        {
          method: "POST",
          body: { action },
        },
      );
      const response = await startAuthentication({ optionsJSON: start.options });
      session.assertActive(generation);
      const proof = await dropshipJson<DropshipSensitiveProof & { action: DropshipSensitiveAction }>(
        "/api/dropship/auth/sensitive-actions/passkey/verify",
        {
          method: "POST",
          body: { action, response },
        },
      );
      if (proof.action !== action || proof.method !== "passkey") throw new Error("Unexpected passkey proof");
      session.recordProof(generation, proof.action, proof);
      return proof;
    },
    getSubscriptionOptions: async (email?: string) => {
      const qs = email?.trim() ? `?email=${encodeURIComponent(email.trim())}` : "";
      return await dropshipJson<DropshipSubscriptionOptionsResponse>(
        `/api/dropship/subscription/options${qs}`,
        { method: "GET" },
      );
    },
    startSubscriptionEmailVerification: async (email: string) => {
      await dropshipJson("/api/dropship/subscription/verify/start", {
        method: "POST",
        body: { email },
      });
    },
    completeSubscriptionEmailVerification: async (input) => {
      return await dropshipJson<DropshipSubscriptionOptionsResponse>(
        "/api/dropship/subscription/verify/complete",
        {
          method: "POST",
          body: input,
        },
      );
    },
    startSubscriptionCheckout: async (input) => {
      return await dropshipJson<{ checkoutUrl: string; sessionId: string }>(
        "/api/dropship/subscription/checkout/start",
        {
          method: "POST",
          body: input,
        },
      );
    },
    confirmSubscriptionCheckout: (sessionId: string) => session.signIn(generation, async () => {
      return dropshipJson<{
        principal: DropshipSessionPrincipal;
        sensitiveProofs?: Partial<Record<DropshipSensitiveAction, DropshipSensitiveProof>>;
      }>("/api/dropship/subscription/checkout/confirm", {
        method: "POST",
        body: { sessionId },
      });
    }),
  }), [
    session,
    generation,
    logoutState,
    isLoading,
    passkeysSupported,
    platformPasskeyAvailable,
    principal,
    refetch,
    sensitiveProofs,
  ]);

  return (
    <DropshipAuthContext.Provider value={value}>
      <QueryClientProvider key={generation} client={cache}>
        {children}
      </QueryClientProvider>
    </DropshipAuthContext.Provider>
  );
}

// A suspended document must not wait indefinitely with a blank portal.
const SESSION_CHECK_TIMEOUT_MS = 15_000;

function readSession() {
  return dropshipJson<{
    principal?: DropshipSessionPrincipal | null;
    sensitiveProofs?: Partial<Record<DropshipSensitiveAction, DropshipSensitiveProof>>;
  }>("/api/dropship/auth/me", { method: "GET", signal: AbortSignal.timeout(SESSION_CHECK_TIMEOUT_MS) });
}

export function useDropshipAuth() {
  const context = useContext(DropshipAuthContext);
  if (!context) {
    throw new Error("useDropshipAuth must be used within a DropshipAuthProvider");
  }
  return context;
}

export function isDropshipPortalHost(hostname = window.location.hostname): boolean {
  return hostname === "cardshellz.io" || hostname === "www.cardshellz.io";
}

export function dropshipPortalPath(path: string, hostname = window.location.hostname): string {
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  return isDropshipPortalHost(hostname) ? normalizedPath : `/dropship-portal${normalizedPath}`;
}

async function dropshipJson<T = unknown>(
  url: string,
  options: {
    method: "GET" | "POST";
    body?: unknown;
    signal?: AbortSignal;
  },
): Promise<T> {
  const response = await fetch(url, {
    method: options.method,
    signal: options.signal,
    headers: options.body ? { "Content-Type": "application/json" } : undefined,
    body: options.body ? JSON.stringify(options.body) : undefined,
    credentials: "include",
    cache: "no-store",
  });

  if (!response.ok) {
    throw await dropshipAuthError(response);
  }

  return await response.json();
}

/**
 * The server's refusal as a DropshipApiError, so a vendor page can show words
 * for its code (vendorErrorMessage) instead of the server's own message. The
 * message is still the server's, unchanged, for anything that reads it.
 */
async function dropshipAuthError(response: Response): Promise<DropshipApiError> {
  const text = await response.text();
  let message = response.statusText || "Request failed";
  let code: string | null = null;
  if (text) {
    try {
      const parsed: unknown = JSON.parse(text);
      const body = typeof parsed === "object" && parsed !== null ? parsed as Record<string, unknown> : {};
      const error = typeof body.error === "object" && body.error !== null ? body.error as Record<string, unknown> : null;
      const candidate = error?.message ?? body.message ?? (typeof body.error === "string" ? body.error : null);
      if (typeof candidate === "string" && candidate.trim()) message = candidate;
      if (typeof error?.code === "string" && error.code.trim()) code = error.code;
    } catch {
      // Not JSON: keep the text itself as the message, as before.
      message = text;
    }
  }
  return new DropshipApiError({ message, status: response.status, code });
}

function createIdempotencyKey(prefix: string): string {
  if (crypto.randomUUID) return `${prefix}:${crypto.randomUUID()}`;
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const suffix = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${prefix}:${suffix}`;
}
