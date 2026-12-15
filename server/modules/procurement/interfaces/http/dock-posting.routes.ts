import type { Express, Request, Response } from "express";
import { z } from "zod";
import { dockCommandError, dockId, dockPost } from "@shared/procurement/dock-posting";
import { workspaceCommandKey } from "@shared/procurement/workspace";
import { logger } from "../../../../platform/observability/logger";
import { commandDigest } from "../../application/command-identity";
import { dockFailure } from "../../application/dock-posting-errors";
import { workspaceSession } from "../../application/workspace/authority";
import { ReceivingEntryError } from "../../domain/receiving-entry";
import type { ReceivingService } from "../../application/receiving.service";

const base = "/api/v1/receiving";
const pathId = z.string().regex(/^[1-9][0-9]{0,9}$/).transform(Number).pipe(dockId);
const tag = z.string().regex(/^"[a-f0-9]{64}"$/);
export type PostedDelivery = Awaited<ReturnType<ReceivingService["closeInTransaction"]>>["result"];

function invalid(): never {
  throw new ReceivingEntryError("RECEIVING_REQUEST_INVALID", "Review the receipt identifier and posting request.", 400);
}

function parse(req: Request, res: Response) {
  res.setHeader("Cache-Control", "private, no-store");
  const identity = workspaceSession(req);
  if (Object.keys(req.query).length || (req.method === "GET" &&
      (req.headers["transfer-encoding"] || Number(req.headers["content-length"]) > 0))) invalid();
  const receiving: ReceivingService = req.app.locals.services.receiving;
  return { identity, service: receiving.dockPosting };
}

function fail(req: Request, res: Response, error: unknown) {
  const reason = dockFailure(error);
  const key = workspaceCommandKey.safeParse(req.params.key ?? req.get("Idempotency-Key"));
  const code = reason?.code ?? "RECEIVING_UNAVAILABLE";
  const pending = code === "FINANCIAL_COMMAND_IN_PROGRESS";
  const status = pending ? 202 : code === "FINANCIAL_COMMAND_IDEMPOTENCY_KEY_REUSED" ? 409 : reason?.status ?? 503;
  const correlationId = commandDigest([req.method, req.path, key.data ?? null, code]);
  const context = { code, status, correlationId, errorType: error instanceof Error ? error.name : typeof error };
  if (status >= 500) logger.error("procurement.receiving.unavailable", context);
  else logger.warn("procurement.receiving.request_failed", context);
  const retryable = pending || status >= 500;
  if (retryable) res.setHeader("Retry-After", "2");
  return res.status(status).json(dockCommandError.parse({
    code: pending ? "RECEIVING_COMMAND_PENDING" : code,
    message: reason?.message ?? "Receiving is unavailable. Check any saved posting before retrying.",
    outcome: pending ? "pending" : retryable ? "unknown" : "rejected",
    retryable, commandKey: key.data ?? null, context: {}, correlationId,
  }));
}

export function registerDockPostingRoutes(app: Express, notify: (req: Request, id: number, posted: PostedDelivery) => void) {
  app.get(base + "/orders/:id/destinations", async (req, res) => {
    try {
      const { identity, service } = parse(req, res);
      const id = pathId.safeParse(req.params.id);
      if (!id.success) invalid();
      return res.json(await service.destinations(identity, id.data));
    } catch (error) { return fail(req, res, error); }
  });

  app.get(base + "/orders/:id/review", async (req, res) => {
    try {
      const { identity, service } = parse(req, res);
      const id = pathId.safeParse(req.params.id);
      if (!id.success) invalid();
      const review = await service.review(identity, id.data);
      res.setHeader("ETag", '"' + review.reviewVersion + '"');
      return res.json(review);
    } catch (error) { return fail(req, res, error); }
  });

  app.post(base + "/orders/:id/post", async (req, res) => {
    try {
      const { identity, service } = parse(req, res);
      const id = pathId.safeParse(req.params.id);
      const key = workspaceCommandKey.safeParse(req.get("Idempotency-Key"));
      const match = tag.safeParse(req.get("If-Match"));
      const body = dockPost.safeParse(req.body);
      if (!req.get("If-Match")) throw new ReceivingEntryError("RECEIVING_REVIEW_REQUIRED", "Review this delivery before posting.", 428);
      if (!id.success || !key.success || !match.success || !body.success) invalid();
      const result = await service.execute({ identity, id: id.data, key: key.data, version: match.data.slice(1, -1), body: body.data },
        posted => notify(req, id.data, posted));
      res.setHeader("Idempotency-Replayed", String(result.replayed));
      res.setHeader("Location", base + "/commands/" + encodeURIComponent(key.data));
      return res.status(result.status).json(result.body);
    } catch (error) { return fail(req, res, error); }
  });

  app.get(base + "/commands/:key", async (req, res) => {
    try {
      const { identity, service } = parse(req, res);
      const key = workspaceCommandKey.safeParse(req.params.key);
      if (!key.success) invalid();
      const result = await service.recover(identity, key.data);
      if (result.status === 202) res.setHeader("Retry-After", "2");
      return res.status(result.status).json(result.body);
    } catch (error) { return fail(req, res, error); }
  });
}
