import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { technicalAuditCatalogSchema } from "@shared/types/technical-audit";
import { createTechnicalAttemptObserver, recordTechnicalAttempt, technicalCorrelationId, technicalRouteTemplate } from "../technical-attempts";
import { logger } from "../logger";
import { runWithContext } from "../log-context";
import { observeRuntimeWork } from "../runtime-memory";

afterEach(() => vi.restoreAllMocks());
const correlationId = "00000000-0000-4000-8000-000000000100";
describe("codebase-wide technical audit", () => {
  it("generates a strict inventory of every module and actual route declarations", () => {
    const raw = execFileSync(process.execPath, ["scripts/observability/generate-audit-catalog.mjs", "--stdout"], { maxBuffer: 2_100_000, encoding: "utf8" });
    const catalog = technicalAuditCatalogSchema.parse(JSON.parse(raw));
    expect(catalog.modules.length).toBe(26);
    expect(catalog.workflows.length).toBe(16);
    expect(catalog.verification?.domains.map(row => row.domain)).toEqual(catalog.workflows.map(row => row.domain));
    expect(catalog.verification?.domains.filter(row => row.acceptance === "not_verified")).toHaveLength(15);
    expect(catalog.verification?.domains.find(row => row.domain === "Unified Pricing")).toMatchObject({acceptance:"deferred"});
    expect(catalog.verification?.domains.find(row => row.domain === "WMS Fulfillment")?.requirements.flatMap(req => req.evidence))
      .toEqual(expect.arrayContaining([expect.objectContaining({kind:"bounded_model",caseName:"NoStaleCommit"})]));
    const forged = JSON.parse(raw);
    forged.verification.domains[0].acceptance = "passed";
    expect(technicalAuditCatalogSchema.safeParse(forged).success).toBe(false);
    // An old catalog can still be read; it must not imply any formal acceptance.
    delete forged.verification;
    expect(technicalAuditCatalogSchema.safeParse(forged).success).toBe(true);

    expect(catalog.routes.length).toBeGreaterThan(1000);
    expect(catalog.jobs).toEqual(expect.arrayContaining([expect.objectContaining({name: "oms.fulfillment_sweeper_outbound", writableStateHints: ["oms.channel_fulfillment_commands", "oms.oms_orders.status"]})]));
    expect(catalog.clientRoutes).toEqual(expect.arrayContaining([expect.objectContaining({template: "/oms/flow-monitor", components: [expect.objectContaining({name:"FlowMonitor"})], permissionHints: ["requiredPermission:operations:view"]})]));
    expect(catalog.routes).toEqual(expect.arrayContaining([
      expect.objectContaining({template: "/api/operations/technical-audit/catalog", permissionHints: ["operations:view", "operations:view_technical"]}),
      expect.objectContaining({template: "/api/operations/diagnostics/picking/:orderId"}),
    ]));
    expect(catalog.routes.some(route => route.template === null)).toBe(true);
    expect(catalog.modules.some(module => module.dependencies.length > 0)).toBe(true);
    expect(catalog.workflows.filter(w => w.status !== "deferred").every(w => w.auditStartingPoints.length > 0)).toBe(true);
  }, 30_000);

  it("requires every model configuration to declare a positive or a specific negative-control result", () => {
    const raw = execFileSync(process.execPath, ["scripts/verification/run-bounded-models.mjs", "--check-manifest"], { encoding:"utf8" });
    expect(JSON.parse(raw)).toMatchObject({scope:"manifest_validation_not_model_execution"});
    expect(JSON.parse(raw).configurations).toBeGreaterThan(40);
  });

  it("bounds technical groups and retains only classified non-success without caller payloads", () => {
    const observer = createTechnicalAttemptObserver({groups: 1, recent: 1});
    const base = {kind: "http", name: "POST /api/orders/:id", correlationId, durationMs: 12, status: 409, outcome: "rejected"} as const;
    observer.record(base);
    observer.record({...base, name: "GET /api/other", outcome: "failed"});
    observer.record({...base, name: "POST /api/orders/:id", outcome: "completed", status: 200});
    expect(observer.snapshot()).toMatchObject({overflowAttempts: 1,
      groups: [{name: base.name, rejected: 1, completed: 1, totalDurationMs: 24}],
      recentNonSuccess: [{name: "GET /api/other", outcome: "failed"}]});
    observer.snapshot().groups[0].failed = 999;
    expect(observer.snapshot().groups[0].failed).toBe(0);
  });

  it("never echoes arbitrary correlation values or raw route metadata", () => {
    expect(technicalCorrelationId("customer@example.com")).toBeNull();
    expect(technicalRouteTemplate("/api/orders/:id")).toBe("/api/orders/:id");
    expect(technicalRouteTemplate("/api/orders?token=synthetic")).toBe("(unmatched or dynamic)");
    const sink = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    runWithContext({correlationId: "private-string", omsOrderId: "private-customer"}, () =>
      recordTechnicalAttempt({kind:"http", name:"GET /api/orders?token=synthetic", correlationId: "private-string",
        durationMs: 2, status: 500, outcome: "failed"}));
    expect(sink).toHaveBeenCalledOnce();
    const emitted = sink.mock.calls[0][1];
    expect(emitted).toMatchObject({name: "GET (unmatched or dynamic)", correlationId: null,
      omsOrderId: undefined, evidence: "transport_or_worker_completion_not_business_commit"});
    expect(JSON.stringify(emitted)).not.toMatch(/synthetic|private-string|private-customer/);
  });

  it("propagates worker correlation without consuming results, changing the promise, or capturing errors", async () => {
    const info = vi.spyOn(logger, "info").mockImplementation(() => {});
    const warning = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const promise = Promise.resolve({private: "synthetic-result"});
    expect(observeRuntimeWork("inventory.synthetic_job", () => promise)).toBe(promise);
    await promise;
    const error = new Error("synthetic-private-error");
    await expect(observeRuntimeWork("inventory.synthetic_job", () => Promise.reject(error))).rejects.toBe(error);
    expect(info.mock.calls.some(c => c[0] === "technical.attempt")).toBe(true);
    expect(warning.mock.calls.some(c => c[0] === "technical.attempt")).toBe(true);
    expect(JSON.stringify([...info.mock.calls, ...warning.mock.calls])).not.toMatch(/synthetic-result|synthetic-private-error/);
  });
});
