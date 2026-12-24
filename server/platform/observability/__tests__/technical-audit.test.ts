import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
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
    const linkedModels = new Set(catalog.verification?.domains.flatMap(row => row.requirements.flatMap(req =>
      req.evidence.flatMap(evidence => evidence.kind === "bounded_model" ? [evidence.configuration] : []))) ?? []);
    const manifest = JSON.parse(readFileSync("verification/model-checks.json", "utf8")) as {checks: {expected:string, configuration:string}[]};
    expect([...linkedModels].sort()).toEqual(manifest.checks.filter(check => check.expected === "pass").map(check => check.configuration).sort());
    expect(catalog.modelReceiptManifest).toMatchObject({version:1,scope:"expected_results_not_execution",artifactName:"bounded-model-receipt"});
    expect(catalog.modelReceiptManifest?.checks.map(({modelSha256,configurationSha256,...check})=>check)).toEqual(manifest.checks);
    for(const check of catalog.modelReceiptManifest?.checks??[]){
      expect(check.modelSha256).toBe(createHash("sha256").update(readFileSync(check.model)).digest("hex"));
      expect(check.configurationSha256).toBe(createHash("sha256").update(readFileSync(check.configuration)).digest("hex"));
    }
    const badModel=JSON.parse(raw);badModel.modelReceiptManifest.checks[0].expected="passed";
    expect(technicalAuditCatalogSchema.safeParse(badModel).success).toBe(false);
    const forged = JSON.parse(raw);
    forged.verification.domains[0].acceptance = "passed";
    expect(technicalAuditCatalogSchema.safeParse(forged).success).toBe(false);
    // An old catalog can still be read; it must not imply any formal acceptance.
    delete forged.verification;
    delete forged.modelReceiptManifest;
    expect(technicalAuditCatalogSchema.safeParse(forged).success).toBe(true);

    expect(catalog.routes.length).toBeGreaterThan(1000);
    expect(catalog.jobs).toEqual(expect.arrayContaining([expect.objectContaining({name: "oms.fulfillment_sweeper_outbound", writableStateHints: ["oms.channel_fulfillment_commands", "oms.oms_orders.status"]})]));
    expect(catalog.clientRoutes).toEqual(expect.arrayContaining([expect.objectContaining({template: "/oms/flow-monitor", components: [expect.objectContaining({name:"FlowMonitor"})], permissionHints: ["requiredPermission:operations:view"]})]));
    expect(catalog.routes).toEqual(expect.arrayContaining([
      expect.objectContaining({template: "/api/operations/technical-audit/catalog", permissionHints: ["operations:view", "operations:view_technical"]}),
      expect.objectContaining({template: "/api/operations/diagnostics/picking/:orderId"}),
    ]));
    expect(catalog.routes).toEqual(expect.arrayContaining([
      expect.objectContaining({template: "/api/settings/order-combining", middlewareDeclarations: [
        {shape:"reference", name:"requireAuth"},
        {shape:"call", name:"requireAnyPermission", capability:{mode:"any", grants:["picking:view","picking:manage_settings","orders:view"], unresolved:false, argumentReferences:[]}},
      ]}),
      expect.objectContaining({template:null, templateReference:"INVENTORY_RUNTIME_AUTHORITY_READOUT_PATH", file:expect.stringContaining("inventory-runtime-authority.routes.ts"), middlewareDeclarations:[
        {shape:"call",name:"requireAnyPermission",capability:{mode:"any",grants:[],unresolved:true,argumentReferences:["INVENTORY_RUNTIME_AUTHORITY_GRANTS"]}},
      ]}),
      expect.objectContaining({template:"/api/receiving",method:"GET",middlewareDeclarations:[{shape:"reference",name:"requireReceivingRead"}]}),
      expect.objectContaining({template:"/api/shipping/packing/queue",middlewareDeclarations:[{shape:"reference",name:"requireAuth"}]}),
      expect.objectContaining({template:"/api/operations/technical-audit/catalog",middlewareDeclarations:[
        {shape:"call",name:"requirePermission",capability:{mode:"single",grants:["operations:view"],unresolved:false,argumentReferences:[]}},
        {shape:"call",name:"requirePermission",capability:{mode:"single",grants:["operations:view_technical"],unresolved:false,argumentReferences:[]}},
      ]}),
    ]));
    expect(catalog.routes.every(route => Array.isArray(route.middlewareDeclarations))).toBe(true);
    // Existing artifacts provide no middleware details; do not manufacture access facts.
    for (const route of forged.routes) { delete route.middlewareDeclarations; delete route.templateReference; }
    expect(technicalAuditCatalogSchema.safeParse(forged).success).toBe(true);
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
