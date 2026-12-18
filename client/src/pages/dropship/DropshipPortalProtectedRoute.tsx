import React from "react";
import { Redirect } from "wouter";
import { dropshipPortalPath, useDropshipAuth } from "@/lib/dropship-auth";

export function OpsRouteSuspenseFallback({ fullScreen = false }: { fullScreen?: boolean }) {
  return (
    <div className={`flex items-center justify-center ${fullScreen ? "min-h-screen bg-background" : "py-16"}`}>
      <div role="status" aria-label="Loading" className="h-8 w-8 animate-spin rounded-full border-b-2 border-primary" />
    </div>
  );
}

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
