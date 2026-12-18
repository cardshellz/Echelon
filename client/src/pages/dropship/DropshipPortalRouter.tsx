import React from "react";
import { Switch, Route, Redirect } from "wouter";
import {
  DropshipAuthProvider,
  dropshipPortalPath,
  isDropshipPortalHost,
  useDropshipAuth,
} from "@/lib/dropship-auth";
import { Button } from "@/components/ui/button";
import { loadChunkWithRetry } from "@/lib/chunk-loading";

export function OpsRouteSuspenseFallback({ fullScreen = false }: { fullScreen?: boolean }) {
  return (
    <div className={`flex items-center justify-center ${fullScreen ? "min-h-screen bg-zinc-50" : "py-16"}`}>
      <div className="h-8 w-8 animate-spin rounded-full border-b-2 border-emerald-600" />
    </div>
  );
}

function lazyOpsPage<T extends React.ComponentType<any>>(
  load: () => Promise<{ default: T }>,
): T {
  const LazyComponent = React.lazy(() => loadChunkWithRetry(load));
  function LazyPage(props: React.ComponentProps<T>) {
    return (
      <React.Suspense fallback={<OpsRouteSuspenseFallback />}>
        <LazyComponent {...props} />
      </React.Suspense>
    );
  }
  return LazyPage as unknown as T;
}

const DropshipPortalAuth = lazyOpsPage(() => import("@/pages/dropship/DropshipPortalAuth"));
const DropshipPortalPrivacy = lazyOpsPage(() => import("@/pages/dropship/DropshipPortalPrivacy"));
const DropshipPortalDashboard = lazyOpsPage(() => import("@/pages/dropship/DropshipPortalDashboard"));
const DropshipPortalHome = lazyOpsPage(() => import("@/pages/dropship/DropshipPortalHome"));
const DropshipPortalCatalog = lazyOpsPage(() => import("@/pages/dropship/DropshipPortalCatalog"));
const DropshipPortalNotifications = lazyOpsPage(() => import("@/pages/dropship/DropshipPortalNotifications"));
const DropshipPortalCostChanges = lazyOpsPage(() => import("@/pages/dropship/DropshipPortalCostChanges"));
const DropshipPortalOnboarding = lazyOpsPage(() => import("@/pages/dropship/DropshipPortalOnboarding"));
const DropshipPortalOrders = lazyOpsPage(() => import("@/pages/dropship/DropshipPortalOrders"));
const DropshipPortalReturns = lazyOpsPage(() => import("@/pages/dropship/DropshipPortalReturns"));
const DropshipPortalSettings = lazyOpsPage(() => import("@/pages/dropship/DropshipPortalSettings"));
const DropshipPortalWallet = lazyOpsPage(() => import("@/pages/dropship/DropshipPortalWallet"));

export function DropshipPortalProtectedRoute({ component: Component }: { component: React.ComponentType }) {
  const { isAuthenticated, isLoading } = useDropshipAuth();

  if (isLoading) {
    return <OpsRouteSuspenseFallback fullScreen />;
  }

  if (!isAuthenticated) {
    return <Redirect to={dropshipPortalPath("/login")} />;
  }

  return <Component />;
}

export default function DropshipPortalRouter() {
  return (
    <DropshipAuthProvider>
      <PortalRoutes />
    </DropshipAuthProvider>
  );
}

function PortalRoutes() {
  const { logoutState, logout } = useDropshipAuth();
  if (logoutState === "pending") {
    return <p role="status" className="p-6 text-center">Signing out…</p>;
  }
  if (logoutState === "failed") {
    return (
      <main className="mx-auto max-w-md space-y-4 p-6">
        <p role="alert">We couldn’t confirm sign-out. Your session may still be active. Try again before sharing this device.</p>
        <Button onClick={() => void logout()}>Retry sign-out</Button>
      </main>
    );
  }
  const portalRoot = isDropshipPortalHost() ? "" : "/dropship-portal";

  return (
    <Switch>
      <Route path={`${portalRoot}/login`} component={DropshipPortalAuth} />
      <Route path={`${portalRoot}/setup`} component={DropshipPortalAuth} />
      {/* Public on purpose: vendors read it before signing in, and payment
          providers reviewing our data use open it without an account. */}
      <Route path={`${portalRoot}/privacy`} component={DropshipPortalPrivacy} />
      <Route path={`${portalRoot}/home`}>
        <DropshipPortalProtectedRoute component={DropshipPortalHome} />
      </Route>
      <Route path={`${portalRoot}/onboarding`}>
        <DropshipPortalProtectedRoute component={DropshipPortalOnboarding} />
      </Route>
      <Route path={`${portalRoot}/dashboard`}>
        <DropshipPortalProtectedRoute component={DropshipPortalDashboard} />
      </Route>
      {/* One page for every step, so the vendor's work survives moving between them. */}
      <Route path={`${portalRoot}/catalog/:step?`}>
        <DropshipPortalProtectedRoute component={DropshipPortalCatalog} />
      </Route>
      <Route path={`${portalRoot}/orders`}>
        <DropshipPortalProtectedRoute component={DropshipPortalOrders} />
      </Route>
      <Route path={`${portalRoot}/wallet`}>
        <DropshipPortalProtectedRoute component={DropshipPortalWallet} />
      </Route>
      <Route path={`${portalRoot}/returns`}>
        <DropshipPortalProtectedRoute component={DropshipPortalReturns} />
      </Route>
      <Route path={`${portalRoot}/settings`}>
        <DropshipPortalProtectedRoute component={DropshipPortalSettings} />
      </Route>
      <Route path={`${portalRoot}/notifications`}>
        <DropshipPortalProtectedRoute component={DropshipPortalNotifications} />
      </Route>
      <Route path={`${portalRoot}/cost-changes`}>
        <DropshipPortalProtectedRoute component={DropshipPortalCostChanges} />
      </Route>
      <Route path={portalRoot || "/"}>
        <Redirect to={dropshipPortalPath("/home")} />
      </Route>
      <Route component={DropshipPortalAuth} />
    </Switch>
  );
}
