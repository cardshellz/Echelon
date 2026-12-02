import type { Express, Request, Response } from "express";
import { z } from "zod";
import { requirePermission } from "../../../../routes/middleware";
import { ChannelPricingError } from "../../domain/channel-pricing.domain";
import {
  createChannelPriceGuardrailsService,
  type ChannelPriceGuardrailsService,
} from "../../application/channel-price-guardrails.service";
import { sendChannelPricingError } from "./channel-pricing.error";

export function registerChannelPriceGuardrailsRoutes(
  app: Express,
  service: ChannelPriceGuardrailsService = createChannelPriceGuardrailsService(),
): void {
  const routeId = z.coerce.number().int().positive().max(2_147_483_647);
  const actorId = (req: Request): string =>
    z.string().trim().min(1).max(200).parse(req.session?.user?.id);

  app.get(
    "/api/channel-pricing/guardrails",
    requirePermission("channels", "view"),
    requirePermission("inventory", "view"),
    async (_req: Request, res: Response) => {
      try {
        const report = await service.getReport();
        res.json(report);
      } catch (error) {
        sendChannelPricingError(res, error, "channel_price_guardrails_read");
      }
    },
  );

  app.put(
    "/api/channel-pricing/guardrails/channels/:channelId/variants/:variantId",
    requirePermission("channels", "edit"),
    requirePermission("inventory", "view"),
    async (req: Request, res: Response) => {
      try {
        const channelId = routeId.parse(req.params.channelId);
        const variantId = routeId.parse(req.params.variantId);
        const saved = await service.saveVariantChannelPrice(
          channelId,
          variantId,
          req.body,
          actorId(req),
          new Date(),
        );
        res.json(saved);
      } catch (error) {
        if (
          error instanceof ChannelPricingError &&
          error.code === "CHANNEL_PRICE_BELOW_LANDED_COST"
        ) {
          res.status(409).json({
            code: error.code,
            error: error.message,
            landedCostMills:
              typeof error.context.landedCostMills === "number"
                ? error.context.landedCostMills
                : null,
          });
          return;
        }
        sendChannelPricingError(res, error, "channel_price_guardrails_save_price");
      }
    },
  );

  app.delete(
    "/api/channel-pricing/guardrails/channels/:channelId/variants/:variantId",
    requirePermission("channels", "edit"),
    requirePermission("inventory", "view"),
    async (req: Request, res: Response) => {
      try {
        z.object({}).strict().parse(req.body ?? {});
        const channelId = routeId.parse(req.params.channelId);
        const variantId = routeId.parse(req.params.variantId);
        const deleted = await service.clearVariantChannelPrice(
          channelId,
          variantId,
          actorId(req),
          new Date(),
        );
        res.json({ deleted });
      } catch (error) {
        sendChannelPricingError(res, error, "channel_price_guardrails_clear_price");
      }
    },
  );

  app.get(
    "/api/channel-pricing/guardrails/channels/:channelId/rules",
    requirePermission("channels", "view"),
    async (req: Request, res: Response) => {
      try {
        const channelId = routeId.parse(req.params.channelId);
        const rules = await service.listChannelRules(channelId);
        res.json({ rules });
      } catch (error) {
        sendChannelPricingError(res, error, "channel_price_guardrails_list_rules");
      }
    },
  );

  app.put(
    "/api/channel-pricing/guardrails/channels/:channelId/rules",
    requirePermission("channels", "edit"),
    async (req: Request, res: Response) => {
      try {
        const channelId = routeId.parse(req.params.channelId);
        const rule = await service.saveChannelRule(
          channelId,
          req.body,
          actorId(req),
          new Date(),
        );
        res.json({ rule });
      } catch (error) {
        sendChannelPricingError(res, error, "channel_price_guardrails_save_rule");
      }
    },
  );

  app.delete(
    "/api/channel-pricing/guardrails/channels/:channelId/rules/:ruleId",
    requirePermission("channels", "edit"),
    async (req: Request, res: Response) => {
      try {
        const channelId = routeId.parse(req.params.channelId);
        const ruleId = routeId.parse(req.params.ruleId);
        const body = z.object({ expected: z.unknown().optional() }).strict().parse(req.body ?? {});
        const deleted = await service.deleteChannelRule(
          channelId,
          ruleId,
          actorId(req),
          body.expected,
          new Date(),
        );
        res.json({ deleted });
      } catch (error) {
        sendChannelPricingError(res, error, "channel_price_guardrails_delete_rule");
      }
    },
  );
}
