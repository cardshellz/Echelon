import type { DropshipSession } from "./dropship-session";

const changeKey = "ops:session-changed:v1";
const changed = "invalidate";
const memberHeader = "X-Dropship-Member-Id";
const logout = "/api/dropship/auth/logout";

// The cookie remains the only authority. This precondition lets the API
// reject a request made by an old document with a newly replaced cookie.
export function portalTransport(
  origin: string, session: DropshipSession, send: typeof fetch,
): typeof fetch {
  return async (input, init) => {
    const request = input instanceof Request ? input : null;
    const url = new URL(request ? request.url : String(input), origin);
    if (url.origin !== origin || !url.pathname.startsWith("/api/dropship/") ||
        url.pathname.startsWith("/api/dropship/admin/")) {
      return send(input, init);
    }
    const before = session.snapshot();
    const signingOut = url.pathname === logout;
    const member = signingOut ? session.logoutMemberId : before.principal?.memberId;
    if (before.logoutState === "changed" || (!signingOut && before.logoutState !== "idle")) {
      throw new Error("Vendor session changed");
    }
    if (!member) {
      // Anonymous sign-in and enrollment are public. A retired component
      // must never start a wallet call using a new, unverified cookie.
      if (url.pathname.startsWith("/api/dropship/auth/") || url.pathname.startsWith("/api/dropship/subscription/")) {
        return send(input, init);
      }
      throw new Error("Vendor session required");
    }

    const headers = new Headers(init?.headers ?? request?.headers);
    headers.set(memberHeader, member);
    // Never forward a member precondition to a redirect target.
    const response = await send(input, { ...init, headers, redirect: "error" });
    if (before.generation !== session.snapshot().generation) throw new Error("Vendor session changed");
    if ((response.status === 409 || response.status === 401) && response.headers.get("X-Dropship-Session-Changed") === "1") {
      session.lockForAccountChange();
      throw new Error("Vendor session changed");
    }
    return response;
  };
}

function watchOtherTabs(host: Window, session: DropshipSession) {
  let channel: BroadcastChannel | undefined;
  const invalidate = () => session.lockForAccountChange();
  try {
    channel = new BroadcastChannel(changeKey);
    channel.onmessage = event => { if (event.data === changed) invalidate(); };
  } catch {
    // Private browser profiles may only permit storage events.
    console.warn("DROPSHIP_SESSION_CHANNEL_UNAVAILABLE");
  }
  const onStorage = (event: StorageEvent) => {
    if (event.key === changeKey && event.newValue === changed) invalidate();
  };
  host.addEventListener("storage", onStorage);
  const stop = session.onLocalAuthChange(() => {
    // Both signals carry only an invalidation. No session details are persisted.
    try { channel?.postMessage(changed); }
    catch { console.warn("DROPSHIP_SESSION_CHANNEL_SEND_FAILED"); }
    try {
      host.localStorage.setItem(changeKey, changed);
      host.localStorage.removeItem(changeKey);
    } catch {
      console.warn("DROPSHIP_SESSION_STORAGE_UNAVAILABLE");
    }
  });
  return () => {
    stop();
    host.removeEventListener("storage", onStorage);
    channel?.close();
  };
}

// The portal has one provider per document. Installing here covers both Vite
// entries and all vendor transports, including requests outside React Query.
export function attachPortalSession(
  host: Window, session: DropshipSession, read: Parameters<DropshipSession["refresh"]>[1],
) {
  const previous = host.fetch;
  const scoped = portalTransport(host.location.origin, session, previous.bind(host));
  host.fetch = scoped;
  const stop = watchOtherTabs(host, session);
  const document = host.document;
  let suspended = false;
  let check = 0;
  const root = document.getElementById("root");
  const conceal = () => {
    if (!session.snapshot().principal) return;
    check++;
    suspended = true;
    if (root) root.hidden = true;
  };
  const resume = async () => {
    if (!suspended || document.hidden) return;
    const attempt = ++check;
    const before = session.snapshot();
    try {
      if (before.principal) await session.refresh(before.generation, read);
    } finally {
      if (attempt === check) {
        suspended = false;
        if (root) root.hidden = false;
      }
    }
  };
  const visibility = () => {
    if (document.hidden) conceal();
    else void resume();
  };
  const show = (event: PageTransitionEvent) => {
    if (event.persisted) conceal();
    void resume();
  };
  document.addEventListener("visibilitychange", visibility);
  host.addEventListener("pagehide", conceal);
  host.addEventListener("pageshow", show);
  return () => {
    check++;
    if (suspended && root) root.hidden = false;
    document.removeEventListener("visibilitychange", visibility);
    host.removeEventListener("pagehide", conceal);
    host.removeEventListener("pageshow", show);
    stop();
    if (host.fetch === scoped) host.fetch = previous;
  };
}
