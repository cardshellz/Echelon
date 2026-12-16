import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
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
  startEmailStepUp: (action: DropshipSensitiveAction) => Promise<void>;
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
  const [principal, setPrincipal] = useState<DropshipSessionPrincipal | null>(null);
  const [sensitiveProofs, setSensitiveProofs] = useState<
    Partial<Record<DropshipSensitiveAction, DropshipSensitiveProof>>
  >({});
  const [isLoading, setIsLoading] = useState(true);
  const [passkeysSupported, setPasskeysSupported] = useState(false);
  const [platformPasskeyAvailable, setPlatformPasskeyAvailable] = useState(false);

  useEffect(() => {
    setPasskeysSupported(browserSupportsWebAuthn());
    platformAuthenticatorIsAvailable()
      .then(setPlatformPasskeyAvailable)
      .catch(() => setPlatformPasskeyAvailable(false));
  }, []);

  const refetch = useCallback(async () => {
    try {
      const data = await dropshipJson<{
        principal?: DropshipSessionPrincipal;
        sensitiveProofs?: Partial<Record<DropshipSensitiveAction, DropshipSensitiveProof>>;
      }>("/api/dropship/auth/me", { method: "GET" });
      setPrincipal(data.principal ?? null);
      setSensitiveProofs(data.sensitiveProofs ?? {});
    } catch {
      setPrincipal(null);
      setSensitiveProofs({});
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    refetch();
  }, [refetch]);

  const value = useMemo<DropshipAuthContextValue>(() => ({
    principal,
    sensitiveProofs,
    isAuthenticated: !!principal,
    isLoading,
    passkeysSupported,
    platformPasskeyAvailable,
    refetch,
    logout: async () => {
      await dropshipJson("/api/dropship/auth/logout", { method: "POST" }).catch(() => undefined);
      setPrincipal(null);
      setSensitiveProofs({});
    },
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
    completeBootstrap: async (input) => {
      const data = await dropshipJson<{
        principal: DropshipSessionPrincipal;
        sensitiveProofs?: Partial<Record<DropshipSensitiveAction, DropshipSensitiveProof>>;
      }>(
        "/api/dropship/auth/bootstrap/complete",
        {
          method: "POST",
          body: input,
        },
      );
      setPrincipal(data.principal);
      setSensitiveProofs(data.sensitiveProofs ?? {});
      return data.principal;
    },
    loginWithPassword: async (input) => {
      const data = await dropshipJson<{ principal: DropshipSessionPrincipal }>(
        "/api/dropship/auth/login/password",
        {
          method: "POST",
          body: input,
        },
      );
      setPrincipal(data.principal);
      setSensitiveProofs({});
      return data.principal;
    },
    exchangeSsoHandoff: async (token: string) => {
      const data = await dropshipJson<{ principal: DropshipSessionPrincipal }>(
        "/api/dropship/auth/sso/exchange",
        {
          method: "POST",
          body: { token },
        },
      );
      setPrincipal(data.principal);
      setSensitiveProofs({});
      return data.principal;
    },
    startPasswordReset: async (email: string) => {
      await dropshipJson("/api/dropship/auth/password-reset/start", {
        method: "POST",
        body: {
          email,
          idempotencyKey: createIdempotencyKey("password-reset"),
        },
      });
    },
    completePasswordReset: async (input) => {
      const data = await dropshipJson<{ principal: DropshipSessionPrincipal }>(
        "/api/dropship/auth/password-reset/complete",
        {
          method: "POST",
          body: input,
        },
      );
      setPrincipal(data.principal);
      setSensitiveProofs({});
      return data.principal;
    },
    loginWithPasskey: async (email?: string) => {
      const start = await dropshipJson<{ options: PublicKeyCredentialRequestOptionsJSON }>(
        "/api/dropship/auth/login/passkey/start",
        {
          method: "POST",
          body: email?.trim() ? { email: email.trim() } : {},
        },
      );
      const response = await startAuthentication({ optionsJSON: start.options });
      const data = await dropshipJson<{ principal: DropshipSessionPrincipal }>(
        "/api/dropship/auth/login/passkey/complete",
        {
          method: "POST",
          body: { response },
        },
      );
      setPrincipal(data.principal);
      setSensitiveProofs({});
      return data.principal;
    },
    startEmailStepUp: async (action) => {
      await dropshipJson("/api/dropship/auth/sensitive-actions/challenge/start", {
        method: "POST",
        body: {
          action,
          idempotencyKey: createIdempotencyKey(action),
        },
      });
    },
    verifyEmailStepUp: async (input) => {
      const proof = await dropshipJson<DropshipSensitiveProof & { action: DropshipSensitiveAction }>(
        "/api/dropship/auth/sensitive-actions/challenge/verify",
        {
          method: "POST",
          body: input,
        },
      );
      setSensitiveProofs((current) => ({
        ...current,
        [proof.action]: proof,
      }));
      return proof;
    },
    registerPasskey: async () => {
      const start = await dropshipJson<{ options: PublicKeyCredentialCreationOptionsJSON }>(
        "/api/dropship/auth/passkeys/register/start",
        { method: "POST" },
      );
      const response = await startRegistration({ optionsJSON: start.options });
      const data = await dropshipJson<{ principal: DropshipSessionPrincipal }>(
        "/api/dropship/auth/passkeys/register/complete",
        {
          method: "POST",
          body: { response },
        },
      );
      setPrincipal(data.principal);
      return data.principal;
    },
    verifyPasskeyStepUp: async (action) => {
      const start = await dropshipJson<{ options: PublicKeyCredentialRequestOptionsJSON }>(
        "/api/dropship/auth/sensitive-actions/passkey/start",
        {
          method: "POST",
          body: { action },
        },
      );
      const response = await startAuthentication({ optionsJSON: start.options });
      const proof = await dropshipJson<DropshipSensitiveProof & { action: DropshipSensitiveAction }>(
        "/api/dropship/auth/sensitive-actions/passkey/verify",
        {
          method: "POST",
          body: { action, response },
        },
      );
      setSensitiveProofs((current) => ({
        ...current,
        [proof.action]: proof,
      }));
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
    confirmSubscriptionCheckout: async (sessionId: string) => {
      const data = await dropshipJson<{
        principal: DropshipSessionPrincipal;
        sensitiveProofs?: Partial<Record<DropshipSensitiveAction, DropshipSensitiveProof>>;
      }>("/api/dropship/subscription/checkout/confirm", {
        method: "POST",
        body: { sessionId },
      });
      setPrincipal(data.principal);
      setSensitiveProofs(data.sensitiveProofs ?? {});
      return data.principal;
    },
  }), [
    isLoading,
    passkeysSupported,
    platformPasskeyAvailable,
    principal,
    refetch,
    sensitiveProofs,
  ]);

  return (
    <DropshipAuthContext.Provider value={value}>
      {children}
    </DropshipAuthContext.Provider>
  );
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
  },
): Promise<T> {
  const response = await fetch(url, {
    method: options.method,
    headers: options.body ? { "Content-Type": "application/json" } : undefined,
    body: options.body ? JSON.stringify(options.body) : undefined,
    credentials: "include",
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
