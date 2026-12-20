import { describe, expect, it } from "vitest";
import {
  decideDropshipCatalogOrderAvailability,
  evaluateDropshipCatalogExposure,
  type DropshipCatalogExposureRule,
  type DropshipCatalogVariantCandidate,
} from "../../domain/catalog-exposure";
import {
  DropshipCatalogExposureService,
  hashCatalogExposureRules,
  normalizeCatalogExposureRule,
  type DropshipCatalogExposureRepository,
  type DropshipCatalogExposureRuleRecord,
  type DropshipCatalogPreviewCandidate,
  type ReplaceDropshipCatalogExposureRulesRepositoryInput,
  type ReplaceDropshipCatalogExposureRulesRepositoryResult,
} from "../../application/dropship-catalog-exposure-service";
import type { PreviewDropshipCatalogExposureInput } from "../../application/dropship-catalog-dtos";

const now = new Date("2026-04-30T12:00:00.000Z");

const activeCandidate: DropshipCatalogVariantCandidate = {
  productId: 10,
  productVariantId: 20,
  productLineIds: [30],
  category: "Supplies",
  productIsActive: true,
  variantIsActive: true,
  variantUomType: "pack",
};

describe("dropship catalog exposure domain", () => {
  it("lets unsaved rules win without recording an ID, ignoring expired and unrelated rules", () => {
    const rules: DropshipCatalogExposureRule[] = [
      { id: 10, scopeType: "catalog", action: "include" },
      { id: 3, scopeType: "product_line", productLineId: 30, action: "include" },
      { scopeType: "catalog", action: "exclude" },
      { id: 4, scopeType: "catalog", action: "include", endsAt: now },
      { id: 5, scopeType: "variant", productVariantId: 21, action: "include" },
    ];
    expect(evaluateDropshipCatalogExposure(activeCandidate, rules, now)).toEqual({
      exposed: false, reason: "excluded_by_admin_rule", includeRuleIds: [10, 3], excludeRuleIds: [],
    });
  });

  it("requires at least one include rule before exposing a variant", () => {
    const decision = evaluateDropshipCatalogExposure(activeCandidate, [], now);

    expect(decision).toEqual({
      exposed: false,
      reason: "missing_include_rule",
      includeRuleIds: [],
      excludeRuleIds: [],
    });
  });

  it("exposes active variants through matching admin include rules", () => {
    const decision = evaluateDropshipCatalogExposure(
      activeCandidate,
      [{ id: 1, scopeType: "product_line", action: "include", productLineId: 30 }],
      now,
    );

    expect(decision.exposed).toBe(true);
    expect(decision.includeRuleIds).toEqual([1]);
  });

  it("lets later matching rules override earlier matching rules", () => {
    const rules: DropshipCatalogExposureRule[] = [
      { id: 1, scopeType: "catalog", action: "include" },
      { id: 2, scopeType: "variant", action: "exclude", productVariantId: 20 },
      { id: 3, scopeType: "product", action: "include", productId: 10 },
    ];

    const decision = evaluateDropshipCatalogExposure(activeCandidate, rules, now);

    expect(decision.exposed).toBe(true);
    expect(decision.reason).toBe("exposed");
    expect(decision.includeRuleIds).toEqual([1, 3]);
    expect(decision.excludeRuleIds).toEqual([2]);
  });

  it("blocks variants when a later hide rule overrides a broader expose rule", () => {
    const rules: DropshipCatalogExposureRule[] = [
      { id: 1, scopeType: "catalog", action: "include" },
      { id: 2, scopeType: "variant", action: "exclude", productVariantId: 20 },
    ];

    const decision = evaluateDropshipCatalogExposure(activeCandidate, rules, now);

    expect(decision.exposed).toBe(false);
    expect(decision.reason).toBe("excluded_by_admin_rule");
    expect(decision.includeRuleIds).toEqual([1]);
    expect(decision.excludeRuleIds).toEqual([2]);
  });

  it("blocks inactive products or variants even when rules include them", () => {
    const decision = evaluateDropshipCatalogExposure(
      { ...activeCandidate, variantIsActive: false },
      [{ id: 1, scopeType: "catalog", action: "include" }],
      now,
    );

    expect(decision.exposed).toBe(false);
    expect(decision.reason).toBe("inactive_product_or_variant");
  });

  it("honors rule effective windows deterministically from the injected clock", () => {
    const decision = evaluateDropshipCatalogExposure(
      activeCandidate,
      [{
        id: 1,
        scopeType: "catalog",
        action: "include",
        startsAt: new Date("2026-04-30T12:01:00.000Z"),
      }],
      now,
    );

    expect(decision.exposed).toBe(false);
    expect(decision.reason).toBe("missing_include_rule");
  });
});

describe("dropship catalog order availability", () => {
  const includeCatalog: DropshipCatalogExposureRule[] = [{ id: 1, scopeType: "catalog", action: "include" }];

  it("lets an order through for anything the catalog lets vendors list", () => {
    expect(decideDropshipCatalogOrderAvailability({
      subject: activeCandidate,
      customerSellable: true,
      rules: includeCatalog,
      now,
    })).toEqual({ available: true, reason: "exposed" });
  });

  it("refuses an order for what vendors could not list, naming the catalog's reason", () => {
    const decide = (overrides: Partial<Parameters<typeof decideDropshipCatalogOrderAvailability>[0]>) =>
      decideDropshipCatalogOrderAvailability({
        subject: activeCandidate,
        customerSellable: true,
        rules: includeCatalog,
        now,
        ...overrides,
      });

    expect(decide({ customerSellable: false })).toEqual({ available: false, reason: "not_customer_sellable" });
    expect(decide({ subject: { ...activeCandidate, variantIsActive: false } }))
      .toEqual({ available: false, reason: "inactive_product_or_variant" });
    expect(decide({ rules: [] })).toEqual({ available: false, reason: "missing_include_rule" });
    expect(decide({
      rules: [...includeCatalog, { id: 2, scopeType: "product", action: "exclude", productId: 10 }],
    })).toEqual({ available: false, reason: "excluded_by_admin_rule" });
  });

  it("reads the rules at the order's time: a rule that has ended no longer exposes", () => {
    const ended: DropshipCatalogExposureRule[] = [{
      id: 1,
      scopeType: "catalog",
      action: "include",
      endsAt: new Date("2026-04-30T11:59:59.000Z"),
    }];

    expect(decideDropshipCatalogOrderAvailability({
      subject: activeCandidate,
      customerSellable: true,
      rules: ended,
      now,
    })).toEqual({ available: false, reason: "missing_include_rule" });
  });
});

describe("DropshipCatalogExposureService", () => {
  it("normalizes and hashes rules independently of request order", () => {
    const first = [
      normalizeCatalogExposureRule({ scopeType: "catalog", action: "include", priority: 0 }),
      normalizeCatalogExposureRule({ scopeType: "variant", action: "exclude", productVariantId: 20, priority: 5 }),
    ];
    const second = [...first].reverse();

    expect(hashCatalogExposureRules(first)).toBe(hashCatalogExposureRules(second));
  });

  it("replaces active rules through an idempotent repository command", async () => {
    const repository = new FakeCatalogExposureRepository();
    const service = new DropshipCatalogExposureService({
      clock: { now: () => now },
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
      repository,
    });

    const result = await service.replaceRules({
      idempotencyKey: "catalog-rules-001",
      actor: { actorType: "admin", actorId: "admin-1" },
      rules: [
        { scopeType: "catalog", action: "include" },
        { scopeType: "category", action: "exclude", category: " Supplies " },
      ],
    });

    expect(result.revisionId).toBe(1001);
    expect(repository.lastReplace?.rules).toMatchObject([
      { scopeType: "catalog", action: "include", category: null },
      { scopeType: "category", action: "exclude", category: "Supplies" },
    ]);
    expect(repository.lastReplace?.now).toEqual(now);
  });

  it("rejects duplicate admin exposure rules before repository writes", async () => {
    const repository = new FakeCatalogExposureRepository();
    const service = new DropshipCatalogExposureService({
      clock: { now: () => now },
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
      repository,
    });

    await expect(service.replaceRules({
      idempotencyKey: "catalog-rules-002",
      actor: { actorType: "admin", actorId: "admin-1" },
      rules: [
        { scopeType: "catalog", action: "include" },
        { scopeType: "catalog", action: "include" },
      ],
    })).rejects.toThrow();
    expect(repository.lastReplace).toBeNull();
  });

  it("previews only the exposed rows when requested", async () => {
    const repository = new FakeCatalogExposureRepository();
    repository.rules = [{
      id: 1,
      revisionId: 1001,
      scopeType: "catalog",
      action: "include",
      productLineId: null,
      productId: null,
      productVariantId: null,
      category: null,
      priority: 0,
      isActive: true,
      startsAt: null,
      endsAt: null,
      notes: null,
      metadata: {},
      createdAt: now,
      updatedAt: now,
    }];
    repository.candidates = [
      makePreviewCandidate(20, true),
      makePreviewCandidate(21, false),
    ];
    const service = new DropshipCatalogExposureService({
      clock: { now: () => now },
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
      repository,
    });

    const result = await service.preview({ exposedOnly: true });

    expect(result.total).toBe(1);
    expect(result.rows[0].productVariantId).toBe(20);
    expect(result.rows[0].decision.exposed).toBe(true);
  });

  it("filters exposed product-line rows before paginating", async () => {
    const repository = new FakeCatalogExposureRepository();
    repository.rules = [{
      id: 1,
      revisionId: 1001,
      scopeType: "product_line",
      action: "include",
      productLineId: 30,
      productId: null,
      productVariantId: null,
      category: null,
      priority: 0,
      isActive: true,
      startsAt: null,
      endsAt: null,
      notes: null,
      metadata: {},
      createdAt: now,
      updatedAt: now,
    }];
    repository.candidates = [
      makePreviewCandidate(20, true, { productLineIds: [30], productLineNames: ["Allowed line"] }),
      makePreviewCandidate(21, true, { productLineIds: [99], productLineNames: ["Blocked line"] }),
      makePreviewCandidate(22, true, { productLineIds: [30], productLineNames: ["Allowed line"] }),
    ];
    const service = new DropshipCatalogExposureService({
      clock: { now: () => now },
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
      repository,
    });

    const result = await service.preview({ exposedOnly: true, page: 2, limit: 1 });

    expect(result.total).toBe(2);
    expect(result.page).toBe(2);
    expect(result.limit).toBe(1);
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0].productVariantId).toBe(22);
    expect(result.rows[0].decision.exposed).toBe(true);
  });

  it("previews hidden rows when requested", async () => {
    const repository = new FakeCatalogExposureRepository();
    repository.rules = [{
      id: 1,
      revisionId: 1001,
      scopeType: "product_line",
      action: "include",
      productLineId: 30,
      productId: null,
      productVariantId: null,
      category: null,
      priority: 0,
      isActive: true,
      startsAt: null,
      endsAt: null,
      notes: null,
      metadata: {},
      createdAt: now,
      updatedAt: now,
    }];
    repository.candidates = [
      makePreviewCandidate(20, true, { productLineIds: [30], productLineNames: ["Allowed line"] }),
      makePreviewCandidate(21, true, { productLineIds: [99], productLineNames: ["Hidden line"] }),
    ];
    const service = new DropshipCatalogExposureService({
      clock: { now: () => now },
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
      repository,
    });

    const result = await service.preview({ visibility: "hidden" });

    expect(result.total).toBe(1);
    expect(result.rows[0].productVariantId).toBe(21);
    expect(result.rows[0].decision.exposed).toBe(false);
  });

  it("passes inactive-only catalog status to the preview repository", async () => {
    const repository = new FakeCatalogExposureRepository();
    const service = new DropshipCatalogExposureService({
      clock: { now: () => now },
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
      repository,
    });

    await service.preview({ catalogStatus: "inactive" });

    expect(repository.lastPreviewInput?.catalogStatus).toBe("inactive");
  });
});

class FakeCatalogExposureRepository implements DropshipCatalogExposureRepository {
  rules: DropshipCatalogExposureRuleRecord[] = [];
  candidates: DropshipCatalogPreviewCandidate[] = [];
  lastReplace: ReplaceDropshipCatalogExposureRulesRepositoryInput | null = null;
  lastPreviewInput: PreviewDropshipCatalogExposureInput | null = null;

  async listRules(): Promise<DropshipCatalogExposureRuleRecord[]> {
    return this.rules;
  }

  async replaceRules(
    input: ReplaceDropshipCatalogExposureRulesRepositoryInput,
  ): Promise<ReplaceDropshipCatalogExposureRulesRepositoryResult> {
    this.lastReplace = input;
    this.rules = input.rules.map((rule, index) => ({
      ...rule,
      id: index + 1,
      revisionId: 1001,
      isActive: true,
      createdAt: input.now,
      updatedAt: input.now,
    }));
    return {
      revisionId: 1001,
      idempotentReplay: false,
      rules: this.rules,
    };
  }

  async listPreviewCandidates(input: PreviewDropshipCatalogExposureInput): Promise<DropshipCatalogPreviewCandidate[]> {
    this.lastPreviewInput = input;
    return this.candidates;
  }
}

function makePreviewCandidate(
  productVariantId: number,
  active: boolean,
  overrides: Partial<DropshipCatalogPreviewCandidate> = {},
): DropshipCatalogPreviewCandidate {
  return {
    ...activeCandidate,
    productVariantId,
    productSku: `P-${productVariantId}`,
    productName: `Product ${productVariantId}`,
    variantSku: `V-${productVariantId}`,
    variantName: `Variant ${productVariantId}`,
    productLineNames: ["Line"],
    variantIsActive: active,
    ...overrides,
  };
}
