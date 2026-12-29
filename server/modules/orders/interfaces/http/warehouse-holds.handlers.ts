import type { Request, Response } from "express";
import { z } from "zod";
import { AppError, ValidationError } from "@shared/errors";
import { holdId, placeHoldSchema, reviewHoldSchema } from "@shared/types/warehouse-holds";
import { getRequestStaffAccess } from "../../../../routes/middleware";
import { hasAssignedSystemRole } from "../../../identity/staff-authority.api";
import { broadcastOrdersUpdated } from "../../../../websocket";
import { logger } from "../../../../platform/observability/logger";
import type { warehouseHolds } from "../../application/warehouse-holds.service";

const pathId = z
  .string()
  .regex(/^[1-9]\d*$/)
  .transform(Number)
  .pipe(holdId);
const paging = z
  .object({
    page: z.coerce.number().int().nonnegative().max(100000).default(0),
    summary: z.enum(["true", "false"]).optional(),
  })
  .strict();

function handle(
  run: (req: Request, res: Response) => Promise<void>,
): (req: Request, res: Response) => Promise<void> {
  return async (req, res) => {
    try {
      await run(req, res);
    } catch (error) {
      const known = error instanceof AppError && error.isOperational;
      const code = known ? error.code : "HOLD_REQUEST_FAILED";
      logger.error("orders.warehouse_hold", {
        code,
        actor: req.session.user?.id,
        orderId: req.params.id,
        itemId: req.params.itemId,
        errorType: error instanceof Error ? error.name : "unknown",
      });
      res
        .status(known ? error.statusCode : 500)
        .json({
          code,
          error: known ? error.message : "Could not verify the hold. Refresh before making another decision.",
        });
    }
  };
}
function checkedId(value: unknown) {
  const parsed = pathId.safeParse(value);
  if (!parsed.success) throw new ValidationError("Invalid hold target.");
  return parsed.data;
}

export function holdHandlers(
  service: ReturnType<typeof warehouseHolds>,
  reserve: (id: number) => Promise<unknown>,
) {
  const change = (operation: "place" | "release" | "review", line: boolean) =>
    handle(async (req, res) => {
      const actorId = req.session.user?.id;
      if (!actorId) throw new AppError("Authentication required.", "AUTH_REQUIRED", 401);
      const orderId = checkedId(req.params.id);
      const itemId = line ? checkedId(req.params.itemId) : null;
      const parsed = (operation === "place" ? placeHoldSchema : reviewHoldSchema).safeParse(req.body);
      if (!parsed.success)
        throw new ValidationError(
          "Open the hold review, select a reason or decision and confirm the current scope.",
        );
      const input = parsed.data;
      if (
        "action" in input &&
        (operation === "release") !== (input.action === "release" || input.action === "override")
      ) {
        throw new ValidationError("Decision does not match this action.");
      }
      const result = await service.change({ actorId, orderId, itemId, input });
      if (!result.replayed) {
        if (operation === "release" && !line) {
          // The transactional outbox already owns every push, including never-pushed shipments.
          try {
            await reserve(orderId);
          } catch (error) {
            logger.error("orders.hold_reservation_recheck", {
              orderId,
              actorId,
              errorType: error instanceof Error ? error.name : "unknown",
            });
          }
        }
        broadcastOrdersUpdated();
      }
      res.json(result);
    });
  return {
    change,
    detail: handle(async (req, res) => {
      const access = await getRequestStaffAccess(req);
      if (!access) throw new AppError("Authentication required.", "AUTH_REQUIRED", 401);
      const authority = hasAssignedSystemRole(access, ["admin"])
        ? "admin"
        : hasAssignedSystemRole(access, ["lead"])
          ? "lead"
          : null;
      res.json(await service.detail(checkedId(req.params.id), access.permissions, authority));
    }),
    list: handle(async (req, res) => {
      const query = paging.safeParse(req.query);
      if (!query.success) throw new ValidationError("Invalid hold queue page.");
      res.json(await service.page(query.data.page, query.data.summary === "true"));
    }),
  };
}
