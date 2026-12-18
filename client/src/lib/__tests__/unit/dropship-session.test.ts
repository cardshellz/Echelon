import { describe, expect, it, vi } from "vitest";
import { isCancelledError } from "@tanstack/react-query";
import { DropshipSession } from "../../dropship-session";
import { portalTransport } from "../../dropship-browser-session";
import type { DropshipSessionPrincipal } from "../../dropship-auth";
import { queryClient } from "../../queryClient";

const timestamp = "2026-12-18T12:00:00.000Z";
const principal: DropshipSessionPrincipal = {
  authIdentityId: 1, memberId: "first", cardShellzEmail: "first@example.invalid",
  hasPasskey: false, authMethod: "password", entitlementStatus: "active", authenticatedAt: timestamp,
};
const other = { ...principal, authIdentityId: 2, memberId: "second", cardShellzEmail: "second@example.invalid" };
const proof = { method: "email_mfa" as const, verifiedAt: timestamp, expiresAt: "2026-12-18T13:00:00.000Z" };
const key = ["/api/dropship/settings"];

// The unit workflow runs Node 20. Keep request ordering under the test's
// control without depending on newer Promise APIs or elapsed time.
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

async function signedIn() {
  const session = new DropshipSession();
  await session.refresh(0, async () => ({ principal, sensitiveProofs: { connect_store: proof } }));
  return session;
}

describe("vendor session isolation", () => {
  const origin = "https://portal.invalid";
  const wallet = "/api/dropship/wallet";

  it("pins only vendor traffic to the displayed member and prevents forwarded credentials", async () => {
    const session = await signedIn();
    const calls: RequestInit[] = [];
    const fetcher = portalTransport(origin, session, async (_url, init) => {
      calls.push(init ?? {});
      return new Response(null, { status: 204 });
    });
    await fetcher(wallet, { method: "POST", headers: { "X-Dropship-Member-Id": "second", "Idempotency-Key": "one" } });
    await fetcher(new Request(origin + wallet, { headers: { "Idempotency-Key": "two" } }));
    await fetcher("https://other.invalid" + wallet);
    await fetcher("/api/dropship/admin/wallet/manual-credit");
    await fetcher("/api/staff");
    expect(calls.map(call => new Headers(call.headers).get("X-Dropship-Member-Id")))
      .toEqual(["first", "first", null, null, null]);
    expect(calls.slice(0, 2).map(call => new Headers(call.headers).get("Idempotency-Key"))).toEqual(["one", "two"]);
    expect(calls[0]).toMatchObject({ method: "POST", redirect: "error" });
  });

  it("permits anonymous sign-in but refuses a wallet write without a member", async () => {
    const session = new DropshipSession();
    const send = vi.fn().mockResolvedValue(new Response("{}"));
    const fetcher = portalTransport(origin, session, send);
    await fetcher("/api/dropship/auth/me");
    await expect(fetcher(wallet, { method: "PUT" })).rejects.toThrow("Vendor session required");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each([401, 409])("locks on confirmed session loss (%s) and blocks reads, writes and old completions", async status => {
    const session = await signedIn();
    const initial = session.snapshot();
    initial.cache.setQueryData(key, "old");
    const reply = deferred<Response>();
    const pending = portalTransport(origin, session, () => reply.promise)(wallet);
    const send = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 409 }))
      .mockResolvedValueOnce(new Response(null, { status, headers: { "X-Dropship-Session-Changed": "1" } }));
    const fetcher = portalTransport(origin, session, send);
    expect((await fetcher(wallet)).status).toBe(409);
    expect(session.snapshot()).toBe(initial);
    await expect(fetcher(wallet)).rejects.toThrow("Vendor session changed");
    expect(session.snapshot()).toMatchObject({ principal: null, sensitiveProofs: {}, logoutState: "changed" });
    expect(initial.cache.getQueryData(key)).toBeUndefined();
    await expect(fetcher(wallet, { method: "PUT" })).rejects.toThrow("Vendor session changed");
    expect(send).toHaveBeenCalledTimes(2);
    reply.resolve(new Response("old"));
    await expect(pending).rejects.toThrow("Vendor session changed");
  });

  it("never unlocks from a stale login or sign-out if a peer tab changes account", async () => {
    const guest = new DropshipSession();
    const login = deferred<{ principal: DropshipSessionPrincipal }>();
    const a = guest.signIn(0, () => login.promise);
    guest.lockForAccountChange();
    login.resolve({ principal });
    await expect(a).rejects.toThrow("Vendor session changed");
    expect(guest.snapshot()).toMatchObject({ principal: null, logoutState: "changed" });
    const session = await signedIn();
    const peer = await signedIn();
    const stop = session.onLocalAuthChange(() => peer.lockForAccountChange());
    const logout = deferred<{ success: boolean }>();
    const b = session.signOut(session.snapshot().generation, () => logout.promise);
    expect(peer.snapshot()).toMatchObject({ principal: null, logoutState: "changed" });
    expect(session.logoutMemberId).toBe("first");
    session.lockForAccountChange();
    logout.resolve({ success: true });
    await b;
    stop();
    expect(session.snapshot()).toMatchObject({ principal: null, logoutState: "changed" });
    expect(session.logoutMemberId).toBeNull();
  });

  it("separates the staff cache and cancels reads even if the vendor transport ignores abort", async () => {
    const session = await signedIn();
    const first = session.snapshot();
    expect(first.cache).not.toBe(queryClient);
    first.cache.setQueryData(key, "private");
    const response = deferred<string>();
    const late = first.cache.fetchQuery({ queryKey: ["orders"], queryFn: () => response.promise })
      .catch(error => isCancelledError(error));

    await session.signOut(first.generation, async () => ({ success: true }));
    const guest = session.snapshot();
    expect(guest.principal).toBeNull();
    expect(guest.sensitiveProofs).toEqual({});
    expect(first.cache.getQueryData(key)).toBeUndefined();
    await session.signIn(guest.generation, async () => ({ principal: other }));
    const second = session.snapshot();
    expect(second.cache.getQueryData(key)).toBeUndefined();
    second.cache.setQueryData(key, "current");
    first.cache.setQueryData(key, "late mutation callback");
    response.resolve("late orders");
    expect(await late).toBe(true);
    expect(second.cache.getQueryData(["orders"])).toBeUndefined();
    expect(second.cache.getQueryData(key)).toBe("current");
    expect(() => session.recordProof(first.generation, "connect_store", proof)).toThrow();
    expect(() => session.updatePrincipal(first.generation, principal)).toThrow();

    await session.signOut(second.generation, async () => ({ success: true }));
    await session.signIn(session.snapshot().generation, async () => ({ principal }));
    expect(session.snapshot().cache).not.toBe(first.cache);
    expect(session.snapshot().cache.getQueryData(key)).toBeUndefined();
    expect(session.snapshot().sensitiveProofs).toEqual({});
  });

  it("clears immediately on delayed logout, blocks sign-in on failure and permits a confirmed retry", async () => {
    const session = await signedIn();
    const reply = deferred<{ success: boolean }>();
    const pending = session.signOut(session.snapshot().generation, () => reply.promise);
    expect(session.snapshot()).toMatchObject({ principal: null, sensitiveProofs: {}, logoutState: "pending" });
    const duplicate = vi.fn();
    await session.signOut(session.snapshot().generation, duplicate);
    expect(duplicate).not.toHaveBeenCalled();
    reply.reject(new Error("session save failed"));
    await pending;
    expect(session.snapshot().logoutState).toBe("failed");
    await expect(session.signIn(session.snapshot().generation, duplicate)).rejects.toThrow();
    await session.refresh(session.snapshot().generation, duplicate);
    expect(duplicate).not.toHaveBeenCalled();
    await session.signOut(session.snapshot().generation, async () => ({ success: false }));
    expect(session.snapshot().logoutState).toBe("failed");
    await session.signOut(session.snapshot().generation, async () => ({ success: true }));
    expect(session.snapshot().logoutState).toBe("idle");
  });

  it("ignores a delayed auth/me and blocks simultaneous session replacements", async () => {
    const session = new DropshipSession();
    const stale = deferred<{ principal: DropshipSessionPrincipal }>();
    const login = deferred<{ principal: DropshipSessionPrincipal }>();
    const read = session.refresh(0, () => stale.promise);
    const signingIn = session.signIn(0, () => login.promise);
    await expect(session.signIn(0, async () => ({ principal }))).rejects.toThrow();
    login.resolve({ principal: other });
    await signingIn;
    stale.resolve({ principal });
    await read;
    expect(session.snapshot().principal).toEqual(other);
  });

  it("keeps drafts for same-session refresh and rotates on a refreshed identity or passkey timestamp", async () => {
    const session = await signedIn();
    const before = session.snapshot();
    await session.refresh(before.generation, async () => ({ principal: { ...principal } }));
    expect(session.snapshot().cache).toBe(before.cache);
    session.updatePrincipal(before.generation, { ...principal, hasPasskey: true, authenticatedAt: "2026-12-18T12:00:01Z" });
    expect(session.snapshot().cache).not.toBe(before.cache);
    const active = session.snapshot();
    await session.refresh(active.generation, async () => ({ principal: other }));
    expect(session.snapshot().cache).not.toBe(active.cache);
    await session.refresh(session.snapshot().generation, async () => ({ principal: { ...other, memberId: "" } }));
    expect(session.snapshot().principal).toBeNull();
  });
});
