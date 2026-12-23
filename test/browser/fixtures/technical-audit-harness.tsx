import React from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AuthProvider } from "../../../client/src/lib/auth";
import { SettingsProvider } from "../../../client/src/lib/settings";
import { TooltipProvider } from "../../../client/src/components/ui/tooltip";
import { Toaster } from "../../../client/src/components/ui/toaster";
import { getQueryFn } from "../../../client/src/lib/queryClient";
import FlowMonitor from "../../../client/src/pages/FlowMonitor";
import "../../../client/src/index.css";
const client = new QueryClient({defaultOptions: {queries: {queryFn:getQueryFn({on401:"throw"}), retry:false}}});
createRoot(document.getElementById("root")!).render(<QueryClientProvider client={client}><AuthProvider><SettingsProvider><TooltipProvider>
  <FlowMonitor /><Toaster />
</TooltipProvider></SettingsProvider></AuthProvider></QueryClientProvider>);
