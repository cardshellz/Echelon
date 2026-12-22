import type { Express, Request, Response } from "express";
import { z } from "zod";
import {
  ORDER_EDIT_API,
  ORDER_EDIT_LINE_DISPLAY_HEADER,
  ORDER_EDIT_LINE_DISPLAY_VERSION,
  orderEditConnectionSchema,
  orderEditOperationSchema,
  orderEditOrdersSchema,
  orderEditOrderSchema,
  orderEditStateSchema,
  orderEditVariantsSchema,
  orderEditQuoteInputSchema,
  orderEditSettingsInputSchema,
  type OrderEditOperation,
} from "@shared/order-edits/order-edit.contract";
import type { OrderEditService } from "../application/order-edit.service";
import {
  ORDER_EDIT_CATALOG_HEADER,
  ORDER_EDIT_CATALOG_VERSION,
  type OrderEditCatalogMode,
  orderEditCatalogCategoriesInputSchema,
  orderEditCatalogCategoriesSchema,
  orderEditCatalogProductsInputSchema,
  orderEditCatalogProductsSchema,
  orderEditCatalogVariantsInputSchema,
  orderEditCatalogVariantsSchema,
} from "@shared/order-edits/order-edit-catalog";
import { OrderEditError } from "../domain/order-edit-error";
import { OrderEditProviderError } from "../application/order-edit-provider";
import { extractPublicOrderEditCodeErrorParams } from "@shared/order-edits/order-edit-code-errors";
import { customerOrderCancellationSchema } from "@shared/customer-account/order-cancellation";
import {
  ORDER_EDIT_PRICING_DISPLAY_HEADER,
  orderEditPricingDisplayVersionSchema,
  type OrderEditFinancials,
} from "@shared/order-edits/order-edit-financials";
import { orderEditResponsePresentation, orderEditOrderManagementPresentation } from "../application/order-edit-response-presentation";
import {
  orderEditPreviewInputSchema,
  orderEditPreviewScopeSchema,
  orderEditPreviewSchema,
  orderEditPreviewWarmSchema,
} from "@shared/order-edits/order-edit-preview";

const positiveId = z.coerce.number().int().positive().safe();
const operationId = z.string().uuid();
const searchQuery = z
  .object({
    connectionId: positiveId,
    search: z.string().trim().min(1).max(100),
  })
  .strict();
const emptyBody = z.object({}).strict();

function catalogMode(req: Request): OrderEditCatalogMode {
  // Existing open tabs expect only physical edit-ready options and strict DTOs.
  // Updated clients request the full available catalog and selection metadata.
  return req.get(ORDER_EDIT_CATALOG_HEADER) === ORDER_EDIT_CATALOG_VERSION
    ? "available"
    : "editable";
}

function sendLineDisplayResponse<
  T extends {
    lines: Array<{ variantId?: string | null; added?: boolean }>;
    financials?: OrderEditOperation["financials"] | OrderEditFinancials;
  },
>(req: Request, res: Response, response: T): void {
  // Older open tabs use strict line schemas. Only clients opting in receive
  // display metadata; financial amounts and command handling are identical.
  const presented = orderEditResponsePresentation(
    response,
    orderEditPricingDisplayVersionSchema.safeParse(
      req.get(ORDER_EDIT_PRICING_DISPLAY_HEADER),
    ).data,
  );
  res.json(
    req.get(ORDER_EDIT_LINE_DISPLAY_HEADER) === ORDER_EDIT_LINE_DISPLAY_VERSION
      ? presented
      : {
          ...presented,
          lines: presented.lines.map(
            ({ variantId: _variant, added: _added, ...line }) => line,
          ),
        },
  );
}

export interface OrderEditRouteDependencies {
  service: OrderEditService;
  hasPermission: (
    actorId: string,
    resource: string,
    action: string,
  ) => Promise<boolean>;
  report: (event: { code: string; method: string; route: string }) => void;
}

/** Staff session + current grants only. A storefront/customer session is never authority here. */
export function registerOrderEditRoutes(
  app: Express,
  dependencies: OrderEditRouteDependencies,
): void {
  const { service } = dependencies;
  const handle =
    (
      settings: boolean,
      work: (req: Request, res: Response, actorId: string) => Promise<void>,
      calculationOnly = false,
    ) =>
    async (req: Request, res: Response): Promise<void> => {
      res.setHeader("Cache-Control", "no-store");
      try {
        const actorId = req.session?.user?.id;
        if (!actorId)
          throw new OrderEditError(
            "ORDER_EDIT_AUTH_REQUIRED",
            "Staff sign-in is required.",
            401,
          );
        if (
          !(await dependencies.hasPermission(actorId, "orders", "edit")) ||
          (settings &&
            !(await dependencies.hasPermission(actorId, "settings", "edit")))
        ) {
          throw new OrderEditError(
            "ORDER_EDIT_PERMISSION_REQUIRED",
            "Order editing permission is required.",
            403,
          );
        }
        if (req.method !== "GET") {
          // Host comes from the request, never from a client-supplied forwarded host.
          // Browser JSON mutations must include their same-origin Origin header.
          const origin = req.get("Origin");
          let sameOrigin = false;
          try {
            sameOrigin =
              !!origin &&
              new URL(origin).origin === `${req.protocol}://${req.get("host")}`;
          } catch {
            /* Deny malformed origins. */
          }
          if (!sameOrigin || !req.is("application/json")) {
            throw new OrderEditError(
              "ORDER_EDIT_ORIGIN_REJECTED",
              "Open the order editor in this application before making changes.",
              403,
            );
          }
          if (!calculationOnly) operationId.parse(req.get("Idempotency-Key"));
        }
        await work(req, res, actorId);
      } catch (error) {
        const validation = error instanceof z.ZodError;
        const known =
          error instanceof OrderEditError ||
          error instanceof OrderEditProviderError;
        const code = validation
          ? "ORDER_EDIT_INVALID_REQUEST"
          : known
            ? error.code
            : "ORDER_EDIT_UNAVAILABLE";
        dependencies.report({
          code,
          method: req.method,
          route: req.route?.path ?? ORDER_EDIT_API,
        });
        const publicParams = known
          ? extractPublicOrderEditCodeErrorParams(
              code,
              error instanceof OrderEditError
                ? error.params
                : error.context,
            )
          : undefined;
        res
          .status(
            validation
              ? 400
              : error instanceof OrderEditError
                ? error.status
                : known
                  ? 409
                  : 503,
          )
          .json({
            error: {
              code,
              message: validation
                ? "The order edit request is invalid."
                : known
                  ? error.message
                  : "The order editor is unavailable. Check the saved operation before retrying.",
              ...(publicParams ? { params: publicParams } : {}),
            },
          });
      }
    };
  app.get(
    `${ORDER_EDIT_API}/state`,
    handle(false, async (_req, res) => {
      res.json(orderEditStateSchema.parse(await service.state()));
    }),
  );
  app.put(
    `${ORDER_EDIT_API}/settings/:connectionId`,
    handle(true, async (req, res, actor) => {
      res.json(
        orderEditConnectionSchema.parse(
          await service.settings(
            positiveId.parse(req.params.connectionId),
            orderEditSettingsInputSchema.parse(req.body),
            actor,
          ),
        ),
      );
    }),
  );
  app.get(
    `${ORDER_EDIT_API}/orders`,
    handle(false, async (req, res) => {
      const query = searchQuery.parse(req.query);
      res.json(
        orderEditOrdersSchema.parse(
          await service.orders(query.connectionId, query.search),
        ),
      );
    }),
  );
  app.get(
    `${ORDER_EDIT_API}/orders/:omsOrderId`,
    handle(false, async (req, res) => {
      const query = z
        .object({
          connectionId: positiveId,
          codeEntryVersion: z.literal("v1").optional(),
          managementVersion: z.enum(["v1", "v2"]).optional(),
        })
        .strict()
        .parse(req.query);
      res.json(
        orderEditResponsePresentation(
          orderEditOrderManagementPresentation(orderEditOrderSchema.parse(
            await service.order(
              query.connectionId,
              positiveId.parse(req.params.omsOrderId),
              query.codeEntryVersion,
            ),
          ), query.managementVersion),
          orderEditPricingDisplayVersionSchema.safeParse(
            req.get(ORDER_EDIT_PRICING_DISPLAY_HEADER),
          ).data,
        ),
      );
    }),
  );
  app.get(
    `${ORDER_EDIT_API}/variants`,
    handle(false, async (req, res) => {
      const query = searchQuery.parse(req.query);
      res.json(
        orderEditVariantsSchema.parse(
          await service.variants(query.connectionId, query.search),
        ),
      );
    }),
  );
  app.get(
    `${ORDER_EDIT_API}/catalog/categories`,
    handle(false, async (req, res) => {
      const { connectionId, ...input } = orderEditCatalogCategoriesInputSchema
        .extend({ connectionId: positiveId })
        .parse(req.query);
      res.json(
        orderEditCatalogCategoriesSchema.parse(
          await service.catalogCategories(connectionId, input),
        ),
      );
    }),
  );
  app.get(
    `${ORDER_EDIT_API}/catalog/products`,
    handle(false, async (req, res) => {
      const { connectionId, ...input } = orderEditCatalogProductsInputSchema
        .extend({ connectionId: positiveId })
        .parse(req.query);
      res.json(
        orderEditCatalogProductsSchema.parse(
          await service.catalogProducts(connectionId, input, catalogMode(req)),
        ),
      );
    }),
  );
  app.get(
    `${ORDER_EDIT_API}/catalog/variants`,
    handle(false, async (req, res, actor) => {
      const { connectionId, ...input } = orderEditCatalogVariantsInputSchema
        .innerType()
        .extend({ connectionId: positiveId })
        .parse(req.query);
      const validated = orderEditCatalogVariantsInputSchema.parse(input);
      res.json(
        orderEditCatalogVariantsSchema.parse(
          await service.catalogVariants(
            connectionId,
            validated,
            actor,
            catalogMode(req),
          ),
        ),
      );
    }),
  );
  app.post(
    `${ORDER_EDIT_API}/previews/warm`,
    handle(
      false,
      async (req, res, actor) => {
        res.json(
          orderEditPreviewWarmSchema.parse(
            await service.warmPreview(
              orderEditPreviewScopeSchema.parse(req.body),
              actor,
            ),
          ),
        );
      },
      true,
    ),
  );
  app.post(
    `${ORDER_EDIT_API}/previews`,
    handle(
      false,
      async (req, res, actor) => {
        sendLineDisplayResponse(
          req,
          res,
          orderEditPreviewSchema.parse(
            await service.preview(
              orderEditPreviewInputSchema.parse(req.body),
              actor,
            ),
          ),
        );
      },
      true,
    ),
  );
  app.post(
    `${ORDER_EDIT_API}/quotes`,
    handle(false, async (req, res, actor) => {
      const input = orderEditQuoteInputSchema.parse(req.body);
      if (input.requestKey !== req.get("Idempotency-Key"))
        throw new OrderEditError(
          "ORDER_EDIT_KEY_MISMATCH",
          "The quote request key does not match.",
          400,
        );
      sendLineDisplayResponse(
        req,
        res,
        orderEditOperationSchema.parse(await service.quote(input, actor)),
      );
    }),
  );
  app.get(
    `${ORDER_EDIT_API}/operations/:operationId`,
    handle(false, async (req, res) => {
      const query = z
        .object({ codeEntryVersion: z.literal("v1").optional() })
        .strict()
        .parse(req.query);
      sendLineDisplayResponse(
        req,
        res,
        orderEditOperationSchema.parse(
          await service.get(
            operationId.parse(req.params.operationId),
            query.codeEntryVersion,
          ),
        ),
      );
    }),
  );
  app.get(`${ORDER_EDIT_API}/cancellations/:operationId`, handle(false, async (req, res) => {
    z.object({}).strict().parse(req.query);
    if (!service.cancellations) throw new OrderEditError("ORDER_CANCELLATION_UNAVAILABLE", "Cancellation status is unavailable.", 503);
    res.json(customerOrderCancellationSchema.parse(await service.cancellations.staffGet(operationId.parse(req.params.operationId))));
  }));
  app.post(`${ORDER_EDIT_API}/cancellations/:operationId/reconcile`, handle(false, async (req, res, actor) => {
    emptyBody.parse(req.body);
    if (!service.cancellations) throw new OrderEditError("ORDER_CANCELLATION_UNAVAILABLE", "Cancellation status is unavailable.", 503);
    const id = operationId.parse(req.params.operationId);
    await service.cancellations.reconcile(id, actor);
    res.json(customerOrderCancellationSchema.parse(await service.cancellations.staffGet(id)));
  }));
  for (const action of ["commit", "reconcile", "abandon", "resume"] as const) {
    app.post(
      `${ORDER_EDIT_API}/operations/:operationId/${action}`,
      handle(false, async (req, res, actor) => {
        emptyBody.parse(req.body);
        const id = operationId.parse(req.params.operationId);
        const result =
          action === "commit"
            ? await service.commit(
                id,
                operationId.parse(req.get("Idempotency-Key")),
                actor,
              )
            : action === "reconcile"
              ? await service.reconcile(id, actor, {
                  canResolveShipmentReview: await dependencies.hasPermission(actor, "orders", "hold"),
                })
              : await service[action](id, actor);
        sendLineDisplayResponse(
          req,
          res,
          orderEditOperationSchema.parse(result),
        );
      }),
    );
  }
}
