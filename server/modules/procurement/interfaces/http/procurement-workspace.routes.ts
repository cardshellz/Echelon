import type { Express, Request, Response } from "express";
import { createHash } from "node:crypto";
import { z } from "zod";
import { purchaseApprovalInputSchema } from "@shared/procurement/purchase-approval-command";
import { lineComponentPreference, lineCostPreference, orderProgressPreference, workspaceId, workspaceCommandError, workspaceCommandKey } from "@shared/procurement/workspace";
import { FinancialCommandError } from "../../../../platform/commands/transactional-command.service";
import { logger } from "../../../../platform/observability/logger";
import type { PurchasingService } from "../../application/purchasing.service";
import { PurchasingError } from "../../purchasing/purchasing.types";
import { ProcurementSettingsError } from "../../domain/procurement-settings.policy";
import { PurchaseApprovalAuthorityError } from "../../domain/purchase-order-approval.policy";
import { workspaceSession, WorkspaceAuthorityError } from "../../application/workspace/authority";

const base = "/api/v1/procurement";
const quotedVersion = z.string().regex(/^"[a-f0-9]{64}"$/);
type WorkspaceServices = Pick<PurchasingService, "workspaceApproval" | "readWorkspaceOrder">;

function fail(status: number, code: string, message: string): never {
  throw new FinancialCommandError(message, status, code);
}

function parseRequest(req: Request) {
  const identity = workspaceSession(req);
  if (Object.keys(req.query).length || (req.method === "GET" && (req.headers["transfer-encoding"] || Number(req.headers["content-length"]) > 0))) {
    fail(400, "WORKSPACE_REQUEST_INVALID", "This request does not accept extra parameters.");
  }
  return identity;
}

function readId(req: Request) {
  const id = workspaceId.safeParse(req.params.id);
  if (!id.success) fail(400, "WORKSPACE_ORDER_INVALID", "Invalid purchase order identifier.");
  return id.data;
}

function errorResponse(req: Request, res: Response, error: unknown) {
  const key = workspaceCommandKey.safeParse(req.params.key ?? req.get("Idempotency-Key"));
  const known = error instanceof FinancialCommandError || error instanceof WorkspaceAuthorityError ||
    error instanceof ProcurementSettingsError || error instanceof PurchasingError || error instanceof PurchaseApprovalAuthorityError;
  const conflict = error instanceof FinancialCommandError && error.code === "FINANCIAL_COMMAND_IDEMPOTENCY_KEY_REUSED";
  const pending = error instanceof FinancialCommandError && error.code === "FINANCIAL_COMMAND_IN_PROGRESS";
  const status = conflict ? 409 : pending ? 202 : known ? error.statusCode : 503;
  const code = known ? ("code" in error ? error.code : error.details?.code ?? "WORKSPACE_REVIEW_REQUIRED") : "WORKSPACE_UNAVAILABLE";
  const correlationId = createHash("sha256").update([req.method, req.path, key.data, code].join("|")).digest("hex");
  const details = { event: "procurement.workspace.request_failed", status, code, correlationId,
    errorType: error instanceof Error ? error.name : typeof error };
  if (status >= 500) logger.error(details.event, details);
  else logger.warn(details.event, details);
  const retryable = status === 503 || pending;
  if (retryable) res.setHeader("Retry-After", "2");
  if (pending && key.success) res.setHeader("Location", base + "/commands/" + encodeURIComponent(key.data));
  const message = !known || status >= 500 ? "The result is unavailable. Check the saved request before retrying."
    : status === 403 ? "You do not have permission for this action." : error.message;
  return res.status(status).json(workspaceCommandError.parse({
    code, message, commandKey: key.data ?? null, outcome: pending ? "pending" : status >= 500 ? "unknown" : "rejected",
    retryable, context: {}, correlationId,
  }));
}

export function registerProcurementWorkspace(app: Express, services: WorkspaceServices) {
  app.get(base + "/orders/:id", async (req, res) => {
    res.setHeader("Cache-Control", "private, no-store");
    try {
      const identity = parseRequest(req);
      res.vary("Prefer");
      const preference = req.get("Prefer");
      const costs = preference === orderProgressPreference ? "progress"
        : preference === lineComponentPreference ? "components" : preference === lineCostPreference;
      const view = await services.readWorkspaceOrder(identity, readId(req), costs);
      if (!view) fail(404, "WORKSPACE_ORDER_NOT_FOUND", "Purchase order unavailable.");
      if (view.lineCosts && costs && preference) res.setHeader("Preference-Applied", preference);
      res.setHeader("ETag", '"' + view.version + '"');
      return res.json(view);
    } catch (error) {
      return errorResponse(req, res, error);
    }
  });

  app.post(base + "/orders/:id/approve", async (req, res) => {
    res.setHeader("Cache-Control", "private, no-store");
    try {
      const identity = parseRequest(req);
      const orderId = readId(req);
      const key = workspaceCommandKey.safeParse(req.get("Idempotency-Key"));
      if (!key.success || req.get("X-Idempotency-Key") !== undefined) {
        fail(400, "WORKSPACE_KEY_INVALID", "Supply one valid Idempotency-Key.");
      }
      if (!req.get("If-Match")) fail(428, "WORKSPACE_VERSION_REQUIRED", "Review the order before approving.");
      const version = quotedVersion.safeParse(req.get("If-Match"));
      if (!version.success) fail(400, "WORKSPACE_VERSION_INVALID", "Supply the exact order ETag.");
      const review = purchaseApprovalInputSchema.safeParse(req.body);
      if (!review.success) fail(400, "WORKSPACE_REVIEW_INVALID", "Provide the exact reviewed terms and optional notes.");
      const result = await services.workspaceApproval.execute({
        identity, orderId, review: review.data, key: key.data, version: version.data.slice(1, -1),
      });
      res.setHeader("Idempotency-Replayed", String(result.replayed));
      return res.status(result.status).json(result.body);
    } catch (error) {
      return errorResponse(req, res, error);
    }
  });

  app.get(base + "/commands/:key", async (req, res) => {
    res.setHeader("Cache-Control", "private, no-store");
    try {
      const identity = parseRequest(req);
      const key = workspaceCommandKey.safeParse(req.params.key);
      if (!key.success) fail(400, "WORKSPACE_KEY_INVALID", "Invalid command key.");
      const result = await services.workspaceApproval.recover(identity, key.data);
      if (result.status === 202) res.setHeader("Retry-After", "2");
      return res.status(result.status).json(result.body);
    } catch (error) {
      return errorResponse(req, res, error);
    }
  });
}
