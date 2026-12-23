import express from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import { db } from "../../../../db";
import * as audit from "../../../../infrastructure/auditLogger";
import * as mutations from "../../infrastructure/catalog-route-mutations.repository";
import * as packaging from "../../../inventory-planning/catalog-packaging-model-sync.api";
import { registerProductRoutes } from "../../interfaces/http/catalog.routes";

afterEach(() => vi.restoreAllMocks());

async function run({ active = false, parent = true, sku = "PACK", conflict = false } = {}) {
  const app = express();
  app.locals.services = {} as typeof app.locals.services;
  const post = vi.spyOn(app, "post");
  await registerProductRoutes(app);
  const handler = post.mock.calls.find(args => String(args[0]) === "/api/product-variants/:id/reactivate")?.at(-1) as any;
  const feeds = vi.spyOn(mutations, "deactivateVariantChannelFeedsInTx").mockResolvedValue(undefined);
  const log = vi.spyOn(audit, "persistAuditEvent").mockResolvedValue(undefined);
  vi.spyOn(packaging, "syncProductPackagingTransformationModelBestEffort").mockImplementation(async () => undefined as never);
  const set = vi.fn(() => ({ where: () => ({ returning: async () => [{ id: 9, isActive: true }] }) }));
  const reads = [[{ active: parent, status: parent ? "active" : "archived" }],
    [{ id: 9, productId: 8, sku, isActive: active }], conflict ? [{ id: 10 }] : []];
  const tx = {
    execute: vi.fn(),
    select: () => ({ from: () => ({ where: () => {
      const rows = reads.shift();
      return Object.assign(Promise.resolve(rows), { for: async () => rows });
    } }) }),
    update: () => ({ set }),
  };
  vi.spyOn(db, "transaction").mockImplementation(async work => work(tx as never));
  const response = { status: vi.fn().mockReturnThis(), json: vi.fn() };
  await handler({ params: { id: "9" }, session: { user: { id: "operator" } },
    body: { productId: 8, sku: "PACK" } }, response);
  return { response, feeds, log, set };
}

describe("Reactivate SKU", () => {
  it("restores the existing SKU with feeds off and audits the operator", async () => {
    const { response, feeds, set, log } = await run();
    expect(response.json).toHaveBeenCalledWith({ id: 9, sku: "PACK", isActive: true });
    expect(feeds).toHaveBeenCalledWith(expect.anything(), 9);
    expect(set).toHaveBeenCalledWith({ isActive: true, updatedAt: expect.any(Date) });
    expect(log).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      actor: "user:operator", target: "product_variant:9", action: "catalog.variant_reactivated",
    }));
  });

  it.each([{ parent: false }, { sku: "RENAMED" }, { conflict: true }, { active: true }])(
    "does not modify a blocked or already active SKU: %j", async input => {
      const { response, feeds, set, log } = await run(input);
      if ("active" in input) expect(response.json).toHaveBeenCalledWith(expect.objectContaining({ isActive: true }));
      else expect(response.status).toHaveBeenCalledWith(409);
      expect(set).not.toHaveBeenCalled();
      expect(feeds).not.toHaveBeenCalled();
      expect(log).not.toHaveBeenCalled();
    });
});
