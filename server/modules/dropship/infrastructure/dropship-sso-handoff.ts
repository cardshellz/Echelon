import { createHmac, timingSafeEqual } from "crypto";
import { z } from "zod";
import { DropshipError } from "../domain/errors";
import { normalizeCardShellzEmail } from "../domain/auth";
import type {
  DropshipSsoHandoffClaims,
  DropshipSsoHandoffVerifier,
} from "../application/dropship-auth-service";

export const DROPSHIP_SSO_HANDOFF_ISSUER = "shellz-club-app";
export const DROPSHIP_SSO_HANDOFF_AUDIENCE = "cardshellz-ops";
export const DROPSHIP_SSO_HANDOFF_MAX_TTL_SECONDS = 60;
export const DROPSHIP_SSO_HANDOFF_MIN_SECRET_LENGTH = 32;

const ssoHandoffPayloadSchema = z.object({
  iss: z.literal(DROPSHIP_SSO_HANDOFF_ISSUER),
  aud: z.literal(DROPSHIP_SSO_HANDOFF_AUDIENCE),
  memberId: z.string().trim().min(1).max(255),
  email: z.string().trim().email().max(255),
  jti: z.string().trim().min(16).max(128).regex(/^[A-Za-z0-9_-]+$/),
  iat: z.number().int().positive(),
  exp: z.number().int().positive(),
}).strict();

export type DropshipSsoHandoffPayload = z.infer<typeof ssoHandoffPayloadSchema>;

/**
 * Signs a short-lived (`<=60s`) Option A SSO handoff token matching the exact
 * wire format produced by `shellz-club-app` (`<payloadB64Url>.<sigB64Url>`).
 */
export function signDropshipSsoHandoffToken(
  payload: DropshipSsoHandoffPayload,
  secret: string,
): string {
  assertValidSsoSecret(secret);
  const parsed = ssoHandoffPayloadSchema.parse({
    ...payload,
    email: normalizeCardShellzEmail(payload.email),
  });
  if (parsed.exp <= parsed.iat || parsed.exp - parsed.iat > DROPSHIP_SSO_HANDOFF_MAX_TTL_SECONDS) {
    throw new DropshipError(
      "DROPSHIP_SSO_TOKEN_TTL_INVALID",
      "SSO handoff token lifetime must be between 1 and 60 seconds.",
    );
  }
  const payloadB64Url = Buffer.from(JSON.stringify(parsed), "utf8").toString("base64url");
  const sigB64Url = createHmac("sha256", secret).update(payloadB64Url).digest("base64url");
  return `${payloadB64Url}.${sigB64Url}`;
}

export class HmacDropshipSsoHandoffVerifier implements DropshipSsoHandoffVerifier {
  constructor(private readonly secret: string) {}

  verify(input: { token: string; now: Date }): DropshipSsoHandoffClaims {
    assertValidSsoSecret(this.secret);
    const trimmed = input.token.trim();
    const parts = trimmed.split(".");
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      throw new DropshipError("DROPSHIP_SSO_TOKEN_INVALID", "Invalid Card Shellz sign-in token.");
    }
    const [payloadB64Url, sigB64Url] = parts;
    if (!/^[A-Za-z0-9_-]+$/.test(payloadB64Url) || !/^[A-Za-z0-9_-]+$/.test(sigB64Url)) {
      throw new DropshipError("DROPSHIP_SSO_TOKEN_INVALID", "Invalid Card Shellz sign-in token.");
    }

    const expectedSig = createHmac("sha256", this.secret).update(payloadB64Url).digest();
    let providedSig: Buffer;
    try {
      providedSig = Buffer.from(sigB64Url, "base64url");
    } catch {
      throw new DropshipError("DROPSHIP_SSO_TOKEN_INVALID", "Invalid Card Shellz sign-in token.");
    }
    if (providedSig.length !== expectedSig.length || !timingSafeEqual(providedSig, expectedSig)) {
      throw new DropshipError("DROPSHIP_SSO_TOKEN_INVALID", "Invalid Card Shellz sign-in token.");
    }

    let rawJson: unknown;
    try {
      rawJson = JSON.parse(Buffer.from(payloadB64Url, "base64url").toString("utf8"));
    } catch {
      throw new DropshipError("DROPSHIP_SSO_TOKEN_INVALID", "Invalid Card Shellz sign-in token.");
    }

    const parsed = ssoHandoffPayloadSchema.safeParse(rawJson);
    if (!parsed.success) {
      throw new DropshipError("DROPSHIP_SSO_TOKEN_INVALID", "Invalid Card Shellz sign-in token.");
    }
    const claims = parsed.data;
    if (claims.exp <= claims.iat || claims.exp - claims.iat > DROPSHIP_SSO_HANDOFF_MAX_TTL_SECONDS) {
      throw new DropshipError("DROPSHIP_SSO_TOKEN_INVALID", "Invalid Card Shellz sign-in token.");
    }

    const nowSec = Math.floor(input.now.getTime() / 1000);
    // Reject future-dated tokens with >5s clock skew and any expired token.
    if (claims.iat > nowSec + 5) {
      throw new DropshipError("DROPSHIP_SSO_TOKEN_INVALID", "Invalid Card Shellz sign-in token.");
    }
    if (claims.exp <= nowSec) {
      throw new DropshipError("DROPSHIP_SSO_TOKEN_EXPIRED", "Your Card Shellz sign-in link has expired. Please try again.");
    }

    return {
      jti: claims.jti,
      memberId: claims.memberId,
      email: normalizeCardShellzEmail(claims.email),
      issuedAt: new Date(claims.iat * 1000),
      expiresAt: new Date(claims.exp * 1000),
    };
  }
}

function assertValidSsoSecret(secret: string): void {
  if (typeof secret !== "string" || secret.trim().length < DROPSHIP_SSO_HANDOFF_MIN_SECRET_LENGTH) {
    throw new DropshipError(
      "DROPSHIP_SSO_NOT_CONFIGURED",
      "Card Shellz SSO handoff is not configured.",
    );
  }
}
