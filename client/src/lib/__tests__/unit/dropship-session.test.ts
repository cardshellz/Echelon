import { describe, expect, it, vi } from "vitest";
import { isCancelledError } from "@tanstack/react-query";
import { DropshipSession } from "../../dropship-session";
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
