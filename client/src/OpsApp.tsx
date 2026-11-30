import React from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { queryClient } from "./lib/queryClient";
import { Toaster } from "@/components/ui/toaster";
import { TooltipProvider } from "@/components/ui/tooltip";
import DropshipPortalRouter, {
  OpsRouteSuspenseFallback,
} from "@/pages/dropship/DropshipPortalRouter";

/**
 * Dedicated `cardshellz.io` entry shell (`F-16` / Owner Decision #5).
 *
 * Mounts ONLY `.ops` vendor routes and providers — zero Echelon staff auth,
 * zero warehouse/OMS/procurement/AP route chunks, and zero staff PWA worker.
 */
export default function OpsApp() {
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <Toaster />
        <React.Suspense fallback={<OpsRouteSuspenseFallback fullScreen />}>
          <DropshipPortalRouter />
        </React.Suspense>
      </TooltipProvider>
    </QueryClientProvider>
  );
}
