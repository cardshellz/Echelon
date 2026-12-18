import React from "react";
import { Redirect } from "wouter";
import { dropshipPortalPath, useDropshipAuth } from "@/lib/dropship-auth";

export function OpsRouteSuspenseFallback({ fullScreen = false }: { fullScreen?: boolean }) {
  return (
    <div className={`flex items-center justify-center ${fullScreen ? "min-h-screen bg-zinc-50" : "py-16"}`}>
      <div className="h-8 w-8 animate-spin rounded-full border-b-2 border-emerald-600" />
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
