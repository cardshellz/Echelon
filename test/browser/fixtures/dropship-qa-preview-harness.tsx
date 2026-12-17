import React from "react";
import { createRoot } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { queryClient } from "../../../client/src/lib/queryClient";
import PartnerLifecycleOpsTab from "../../../client/src/pages/dropship-admin/PartnerLifecycleOpsTab";
import "../../../client/src/index.css";

createRoot(document.getElementById("root")!).render(
  <QueryClientProvider client={queryClient}>
    <PartnerLifecycleOpsTab />
  </QueryClientProvider>,
);
