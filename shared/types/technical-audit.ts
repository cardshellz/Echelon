import { z } from "zod";

const item = z.string().min(1).max(512);
const file = z.string().regex(/^server\/[a-zA-Z0-9_./-]+$/).max(300);
const sourceIdentifier = z.string().regex(/^[A-Za-z_$][A-Za-z0-9_$]{0,127}$/);
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const outcome = z.enum(["completed", "rejected", "failed", "disconnected"]);
const modelFile = z.string().regex(/^verification\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+\.tla$/);
const modelConfiguration = z.string().regex(/^verification\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+\.cfg$/);
const verificationEvidenceSchema = z.union([
  z.object({kind:z.enum(["postgres","unit"]),file,caseName:item}).strict(),
  z.object({kind:z.literal("bounded_model"),file:modelFile,caseName:item,configuration:modelConfiguration}).strict(),
]);
const verificationRegisterSchema = z.object({
  version:z.literal(1), evidenceScope:item,
  domains:z.array(z.object({domain:item,acceptance:z.enum(["not_verified","deferred"]),
    requirements:z.array(z.object({invariant:item,remainingProof:item,
      evidence:z.array(verificationEvidenceSchema).max(25)}).strict()).min(1).max(25)}).strict()).max(100),
}).strict();
const sha256=z.string().regex(/^[a-f0-9]{64}$/);
const modelReceiptCheckBase={model:modelFile,configuration:modelConfiguration,modelSha256:sha256,configurationSha256:sha256};
const modelReceiptManifestSchema=z.object({version:z.literal(1),scope:z.literal("expected_results_not_execution"),artifactName:z.literal("bounded-model-receipt"),
  checks:z.array(z.discriminatedUnion("expected",[
    z.object({...modelReceiptCheckBase,expected:z.literal("pass")}).strict(),
    z.object({...modelReceiptCheckBase,expected:z.literal("violation"),invariant:z.string().regex(/^[A-Za-z][A-Za-z0-9_]*$/)}).strict(),
  ])).max(1000),
}).strict();
export const technicalAuditCatalogSchema = z.object({
  version: z.literal(1), source: z.literal("static_ast_inventory"), sourceCommit: z.string().regex(/^(?:unknown|[a-f0-9]{7,64})$/i), coverageRule: item,
  workflows: z.array(z.object({ owner: item, domain: item, status: z.enum(["pilot", "planned", "deferred"]),
    scope: z.array(item).max(100), implementationModules: z.array(item).max(100), auditStartingPoints: z.array(file).max(100) }).strict()).max(100),
  // Additive: earlier catalog artifacts have no verification register.
  verification: verificationRegisterSchema.optional(),
  modelReceiptManifest: modelReceiptManifestSchema.optional(),
  modules: z.array(z.object({ module: item, domains: z.array(item).max(100), sourceFiles: count,
    tests: z.object({ unit: count, integration: count, other: count }).strict(),
    publicInterfaces: z.array(file).max(1000), dependencies: z.array(z.object({
      module: item, references: count, interfaces: z.array(file).max(1000),
    }).strict()).max(1000) }).strict()).max(100),
  routes: z.array(z.object({ owner: item, file, method: item, template: item.nullable(),
    templateReference: sourceIdentifier.nullable().optional(),
    permissionHints: z.array(item).max(100),
    // Older packaged catalogs have no direct declaration inventory.
    middlewareDeclarations: z.array(z.object({
      shape: z.enum(["reference", "call", "spread", "array", "expression"]),
      name: sourceIdentifier.nullable(),
      capability: z.object({mode:z.enum(["single", "any"]), grants:z.array(item).max(100), unresolved:z.boolean(), argumentReferences:z.array(sourceIdentifier).max(100)}).strict().optional(),
    }).strict()).max(100).optional() }).strict()).max(10000),
  clientRoutes: z.array(z.object({template: item.nullable(), components: z.array(z.object({name:item,source:item.nullable()}).strict()).max(50), permissionHints: z.array(item).max(100)}).strict()).max(1000),
  jobs: z.array(z.object({ owner: item, file, name: item.nullable(), writableStateHints: z.array(item).max(100), deadLetterPolicyHint: item.nullable() }).strict()).max(1000),
  standaloneJobs: z.array(file).max(1000),
  limitations: z.array(item).max(20),
}).strict();
export type TechnicalAuditCatalog = z.infer<typeof technicalAuditCatalogSchema>;

export interface TechnicalAttempt {
  kind: "http" | "worker";
  name: string;
  correlationId: string | null;
  durationMs: number;
  outcome: z.infer<typeof outcome>;
  status: number | null;
}
export interface TechnicalAttemptGroup {
  kind: TechnicalAttempt["kind"];
  name: string;
  completed: number;
  rejected: number;
  failed: number;
  disconnected: number;
  totalDurationMs: number;
  maxDurationMs: number;
  /** Terminal observations in this process, not business acceptance or a persisted scheduler completion. */
  latestOutcome?: TechnicalAttempt["outcome"];
  latestObservedAt?: string;
  lastCompletedObservedAt?: string;
  lastNonSuccessObservedAt?: string;
}
export interface TechnicalJobWorkerObservation {
  source: "named_worker" | "advisory_lock_wrapper";
  group: TechnicalAttemptGroup;
}
export interface TechnicalAuditRuntime {
  scope: "current_web_process_only";
  since: string;
  observer: { sourceCommit: string; releaseVersion: string;
    sourceCommitProvenance?: "packaged_build" | "heroku_build_commit" | "heroku_slug_commit" | "source_version" | "unknown" | "conflict";
    packagedSourceCommit?: string; runtimeReportedCommit?: string; runtimeCommitSource?: string;
    packagedRuntimeComparison?: "matched" | "abbreviated_match" | "mismatch" | "unknown" };
  groups: TechnicalAttemptGroup[];
  recentNonSuccess: (TechnicalAttempt & { observedAt: string })[];
  overflowAttempts: number;
  logBackpressureSkips: number;
  registeredJobs: { name: string; cadenceMs: number; disabled: boolean; inFlight: boolean;
    lastOutcome: string; lastStartedAt: string | null; lastCompletedAt: string | null;
    runCount: number; errorCount: number; skippedLockHeldCount: number;
    /** Registry counters and wrapper counters are distinct and must never be summed. */
    lockHeldInProcess?: boolean;
    workerObservations?: TechnicalJobWorkerObservation[];
    durableLastSuccess?: { status: "not_queried" } }[];
}

export type RevisionComparison = "matched" | "abbreviated_match" | "mismatch" | "unknown";
export function normalizeAuditCommit(value: string | undefined): string | undefined {
  return value && /^[0-9a-f]{7,64}$/i.test(value) ? value.toLowerCase() : undefined;
}
export function compareObserverRevisions(left: string | undefined, right: string | undefined): RevisionComparison {
  const a = normalizeAuditCommit(left), b = normalizeAuditCommit(right);
  if (!a || !b) return "unknown";
  if (a !== b && !a.startsWith(b) && !b.startsWith(a)) return "mismatch";
  return a === b && (a.length === 40 || a.length === 64) ? "matched" : "abbreviated_match";
}
