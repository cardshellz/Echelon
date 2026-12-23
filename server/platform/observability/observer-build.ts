import { compareObserverRevisions, normalizeAuditCommit as commit } from "@shared/types/technical-audit";
export { compareObserverRevisions } from "@shared/types/technical-audit";
/** This literal is supplied by the production bundler from the same built catalog. */
declare const __ECHELON_PACKAGED_SOURCE_COMMIT__: string;
export function resolveObserverBuild(env: Readonly<Record<string, string | undefined>>, packaged?: string) {
  const release = env.HEROKU_RELEASE_VERSION;
  const packagedCommit = commit(packaged);
  const candidates = [
    { value: commit(env.HEROKU_BUILD_COMMIT), source: "heroku_build_commit" as const },
    { value: commit(env.HEROKU_SLUG_COMMIT), source: "heroku_slug_commit" as const },
    { value: commit(env.SOURCE_VERSION), source: "source_version" as const },
  ];
  const selected = candidates.find(candidate => candidate.value);
  const known = [packagedCommit, ...candidates.map(candidate => candidate.value)].filter((v): v is string => !!v);
  const conflict = known.some(a => known.some(b => compareObserverRevisions(a,b) === "mismatch"));
  const runtimeReportedCommit = selected?.value;
  return {
    sourceCommit: conflict ? "unknown" : packagedCommit ?? runtimeReportedCommit ?? "unknown",
    sourceCommitProvenance: conflict ? "conflict" as const : packagedCommit ? "packaged_build" as const : selected?.source ?? "unknown" as const,
    packagedSourceCommit: packagedCommit ?? "unknown",
    runtimeReportedCommit: runtimeReportedCommit ?? "unknown",
    runtimeCommitSource: selected?.source ?? "unknown" as const,
    packagedRuntimeComparison: conflict ? "mismatch" as const : compareObserverRevisions(packagedCommit,runtimeReportedCommit),
    releaseVersion: release && /^v[0-9]{1,12}$/.test(release) ? release : "unknown",
  };
}
export function workflowObserverBuild() {
  return resolveObserverBuild(process.env, typeof __ECHELON_PACKAGED_SOURCE_COMMIT__ === "string" ? __ECHELON_PACKAGED_SOURCE_COMMIT__ : undefined);
}
