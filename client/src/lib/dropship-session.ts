import { QueryClient } from "@tanstack/react-query";
import { queryClient } from "./queryClient";
import type {
  DropshipSensitiveAction, DropshipSensitiveProof, DropshipSessionPrincipal,
} from "./dropship-auth";

type Proofs = Partial<Record<DropshipSensitiveAction, DropshipSensitiveProof>>;
type SessionResponse = { principal: DropshipSessionPrincipal; sensitiveProofs?: Proofs };
type SessionRead = { principal?: DropshipSessionPrincipal | null; sensitiveProofs?: Proofs };
export type LogoutState = "idle" | "pending" | "failed" | "changed";

function portalCache(): QueryClient {
  // Inherit the application's retry and refetch rules, never its cache.
  return new QueryClient({ defaultOptions: queryClient.getDefaultOptions() });
}

function sameSession(a: DropshipSessionPrincipal | null, b: DropshipSessionPrincipal | null) {
  return a?.authIdentityId === b?.authIdentityId && a?.memberId === b?.memberId &&
    a?.authenticatedAt === b?.authenticatedAt;
}

function assertPrincipal(value: DropshipSessionPrincipal) {
  if (!Number.isSafeInteger(value?.authIdentityId) || value.authIdentityId <= 0 ||
      typeof value.memberId !== "string" || !value.memberId.trim() ||
      typeof value.authenticatedAt !== "string" || !Number.isFinite(Date.parse(value.authenticatedAt))) {
    throw new Error("Invalid vendor session");
  }
}

interface Snapshot {
  cache: QueryClient;
  generation: number;
  principal: DropshipSessionPrincipal | null;
  sensitiveProofs: Proofs;
  logoutState: LogoutState;
  isLoading: boolean;
}

/** One store per mounted portal. Every login starts a new generation, even
 * when the same vendor returns within one clock tick. Late writes from old
 * components hold only the retired QueryClient and generation. */
export class DropshipSession {
  private current: Snapshot = {
    cache: portalCache(), generation: 0, principal: null, sensitiveProofs: {},
    logoutState: "idle", isLoading: true,
  };
  private readonly listeners = new Set<() => void>();
  private readSequence = 0;
  private signingIn = false;
  private signingOutMember: string | null = null;
  private readonly changes = new Set<() => void>();

  onLocalAuthChange(listener: () => void) {
    this.changes.add(listener);
    return () => { this.changes.delete(listener); };
  }

  private announceAuthChange() {
    this.changes.forEach(notify => notify());
  }

  // A peer can invalidate access but never supply an identity or a proof.
  // Retire this document until the user explicitly opens a fresh portal.
  lockForAccountChange() {
    if (this.current.logoutState === "changed") return;
    this.signingOutMember = null;
    this.replace(null, {}, "changed");
  }

  get logoutMemberId() {
    return this.signingOutMember;
  }

  snapshot = () => this.current;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private publish(changes: Partial<Snapshot>) {
    this.current = { ...this.current, ...changes };
    this.listeners.forEach((listener) => listener());
  }

  private replace(principal: DropshipSessionPrincipal | null, sensitiveProofs: Proofs, logoutState: LogoutState = "idle") {
    this.readSequence++;
    const previous = this.current;
    this.publish({
      cache: portalCache(), generation: previous.generation + 1,
      principal, sensitiveProofs, logoutState, isLoading: false,
    });
    // clear() destroys queries (cancelling retries and signal-aware fetches).
    // Isolation does not depend on a transport honoring cancellation.
    previous.cache.clear();
  }

  async refresh(generation: number, read: () => Promise<SessionRead>) {
    if (generation !== this.current.generation || this.signingIn || this.current.logoutState !== "idle") return;
    const sequence = ++this.readSequence;
    let data: SessionRead;
    try {
      data = await read();
      if (data.principal != null) assertPrincipal(data.principal);
    } catch {
      // Includes the expected unauthenticated response on a public login page.
      data = { principal: null };
    }
    if (sequence !== this.readSequence) return;
    const principal = data.principal ?? null;
    const sensitiveProofs = principal ? data.sensitiveProofs ?? {} : {};
    if (sameSession(this.current.principal, principal)) {
      this.publish({ principal, sensitiveProofs, isLoading: false });
    } else {
      this.replace(principal, sensitiveProofs);
    }
  }

  async signIn(generation: number, request: () => Promise<SessionResponse>) {
    if (generation !== this.current.generation || this.signingIn || this.current.logoutState !== "idle") {
      throw new Error("Vendor session changed");
    }
    this.signingIn = true;
    this.readSequence++;
    this.announceAuthChange();
    try {
      const data = await request();
      this.announceAuthChange();
      if (generation !== this.current.generation) throw new Error("Vendor session changed");
      assertPrincipal(data.principal);
      this.replace(data.principal, data.sensitiveProofs ?? {});
      return data.principal;
    } finally {
      this.signingIn = false;
      if (this.current.isLoading) this.publish({ isLoading: false });
    }
  }

  async signOut(generation: number, request: () => Promise<{ success: boolean }>) {
    if (generation !== this.current.generation || this.signingIn ||
        !["idle", "failed"].includes(this.current.logoutState)) return;
    // Hide private state immediately. Do not offer another login until the
    // server confirms that the session cookie can no longer resume this user.
    this.signingOutMember = this.current.principal?.memberId ?? this.signingOutMember;
    this.replace(null, {}, "pending");
    const pendingGeneration = this.current.generation;
    this.announceAuthChange();
    try {
      const result = await request();
      if (pendingGeneration !== this.current.generation) return;
      if (result?.success === true) {
        this.signingOutMember = null;
        this.announceAuthChange();
      }
      this.publish({ logoutState: result?.success === true ? "idle" : "failed" });
    } catch {
      if (pendingGeneration === this.current.generation) this.publish({ logoutState: "failed" });
    }
  }

  assertActive(generation: number) {
    if (generation !== this.current.generation || !this.current.principal || this.signingIn) {
      throw new Error("Vendor session changed");
    }
  }

  recordProof(generation: number, action: DropshipSensitiveAction, proof: DropshipSensitiveProof) {
    this.assertActive(generation);
    this.publish({ sensitiveProofs: { ...this.current.sensitiveProofs, [action]: proof } });
  }

  updatePrincipal(generation: number, principal: DropshipSessionPrincipal) {
    this.assertActive(generation);
    assertPrincipal(principal);
    const previous = this.current.principal;
    if (previous?.authIdentityId !== principal.authIdentityId || previous.memberId !== principal.memberId) {
      throw new Error("Vendor session changed");
    }
    // Passkey registration issues a new authentication timestamp.
    if (!sameSession(previous, principal)) {
      this.announceAuthChange();
      this.replace(principal, {});
      return;
    }
    this.publish({ principal });
  }
}
