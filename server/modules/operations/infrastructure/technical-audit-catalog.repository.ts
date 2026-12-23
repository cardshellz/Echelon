import { openSync, fstatSync, readFileSync, closeSync } from "node:fs";
import { technicalAuditCatalogSchema, type TechnicalAuditCatalog } from "@shared/types/technical-audit";
import { workflowObserverBuild, compareObserverRevisions } from "../../../platform/observability/observer-build";

const MAX_CATALOG_BYTES = 2_000_000;
let cached: TechnicalAuditCatalog | undefined;

/** The build creates this fixed artifact outside the public assets directory.
 * Never inspect the filesystem or evaluate user-specified source paths at runtime. */
export function readTechnicalAuditCatalog(): TechnicalAuditCatalog {
  if (cached) return cached;
  const fd = openSync("dist/technical-audit-catalog.json", "r");
  try {
    const metadata = fstatSync(fd);
    if (!metadata.isFile() || metadata.size > MAX_CATALOG_BYTES) throw new Error("Audit catalog unavailable");
    const input = readFileSync(fd, "utf8");
    if (Buffer.byteLength(input) > MAX_CATALOG_BYTES) throw new Error("Audit catalog unavailable");
    const parsed = technicalAuditCatalogSchema.parse(JSON.parse(input));
    const observer = workflowObserverBuild();
    if (observer.sourceCommitProvenance === "conflict" || compareObserverRevisions(parsed.sourceCommit, observer.sourceCommit) === "mismatch")
      throw new Error("Audit catalog revision mismatch");
    cached = parsed;
    return cached;
  } finally { closeSync(fd); }
}
