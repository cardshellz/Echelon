import express, { type Express } from "express";
import fs from "fs";
import path from "path";
import { applyOpsPortalBranding, isOpsPortalHost } from "./ops-portal-branding";

export function serveStatic(app: Express, distPath = path.resolve(__dirname, "public")) {
  if (!fs.existsSync(distPath)) {
    throw new Error(
      `Could not find the build directory: ${distPath}, make sure to build the client first`,
    );
  }

  // Echelon staff shell and dedicated .ops vendor shell (`ops.html`) are loaded
  // once at startup; if a synthetic test fixture only writes `index.html`, fall
  // back to `applyOpsPortalBranding(indexHtml)`.
  const indexHtml = fs.readFileSync(path.resolve(distPath, "index.html"), "utf-8");
  const opsHtmlPath = path.resolve(distPath, "ops.html");
  const opsPortalIndexHtml = fs.existsSync(opsHtmlPath)
    ? fs.readFileSync(opsHtmlPath, "utf-8")
    : applyOpsPortalBranding(indexHtml);

  // index: false so "/" falls through to the host-aware handler below instead
  // of express.static answering it with the unbranded index.html.
  app.use(express.static(distPath, { index: false }));

  // fall through to host-appropriate HTML entrypoint
  app.use("*", (req, res) => {
    res.type("html").send(isOpsPortalHost(req.hostname) ? opsPortalIndexHtml : indexHtml);
  });
}
