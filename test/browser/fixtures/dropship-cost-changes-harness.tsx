import React from "react";
import { createRoot } from "react-dom/client";
import { DropshipAuthProvider } from "../../../client/src/lib/dropship-auth";
import { DropshipPortalProtectedRoute } from "../../../client/src/pages/dropship/DropshipPortalProtectedRoute";
import DropshipPortalCostChanges from "../../../client/src/pages/dropship/DropshipPortalCostChanges";
import "../../../client/src/index.css";

// Production waits for the authenticated session and its private query cache
// before mounting the page. The spec intercepts every API request.
createRoot(document.getElementById("root")!).render(
  <DropshipAuthProvider>
    <DropshipPortalProtectedRoute component={DropshipPortalCostChanges} />
  </DropshipAuthProvider>,
);
