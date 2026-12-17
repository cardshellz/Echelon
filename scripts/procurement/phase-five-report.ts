/** Usage: tsx scripts/procurement/phase-five-report.ts <po-id> [<po-id> ...]
 * Only ECHELON_READONLY_DATABASE_URL is accepted. Exit 2 indicates an isolated
 * data issue, exit 1 rejects the entire run. No rows print before success.
 */
import { pathToFileURL } from "node:url";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { z } from "zod";
import * as schema from "@shared/schema";
import { workspaceId, workspaceVersion } from "@shared/procurement/workspace";
import { DATABASE_SESSION_OPTIONS, resolvePostgresPoolSslConfig } from "../../server/database-pool-config";
import { CostEvidenceError } from "../../server/modules/inventory/cost-evidence-values.api";
import {
  readWorkspaceWithCompletion, PurchaseWorkspaceError, PoFinancialEvidenceSourceError,
  SupplierCreditEvidenceError, type CompletionReader,
} from "../../server/modules/procurement/completion-report.api";

const MAX_ORDERS = 25;
const code = z.string().regex(/^[A-Z][A-Z0-9_]{0,95}$/);
const requestedIds = z.array(workspaceId).min(1).max(MAX_ORDERS)
  .refine(ids => new Set(ids).size === ids.length);

function reportConnection(raw: string) {
  const url = new URL(raw);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (!["postgresql:", "postgres:"].includes(url.protocol) || !url.hostname || !url.username
      || url.pathname.length < 2 || url.hash || [...url.searchParams.keys()].some(key => !["sslmode", "sslrootcert"].includes(key)))
    throw new Error("INVALID_REPORT_CONNECTION");
  const ssl = resolvePostgresPoolSslConfig(raw, {
    DATABASE_SSL: local ? process.env.DATABASE_SSL : "true",
    DATABASE_SSL_REJECT_UNAUTHORIZED: "true",
    DATABASE_SSL_CA: process.env.DATABASE_SSL_CA,
    PGSSLROOTCERT: process.env.PGSSLROOTCERT,
  });
  if (!local && !ssl?.rejectUnauthorized) throw new Error("REPORT_REQUIRES_TLS");
  // Do not let node-postgres merge URL parameters over startup restrictions.
  url.search = "";
  return new pg.Client({
    connectionString: url.toString(), ssl: ssl ?? false,
    connectionTimeoutMillis: 10_000, application_name: "procurement_phase_five_report",
    options: DATABASE_SESSION_OPTIONS + " -c default_transaction_read_only=on -c statement_timeout=30000 -c lock_timeout=2000",
  });
}

async function project(tx: CompletionReader, purchaseOrderId: number) {
  const workspace = await readWorkspaceWithCompletion(tx, purchaseOrderId);
  if (!workspace) return { purchaseOrderId, error: "PO_NOT_FOUND" } as const;
  const { snapshot, decision } = workspace;
  if (decision.purchaseOrderId !== purchaseOrderId || decision.evidence.workspaceVersion !== snapshot.version)
    throw new Error("REPORT_SCOPE_MISMATCH");
  const { completion, evidence } = decision;
  const { shipments, receipts, invoices, payments } = snapshot.sources;
  return {
    purchaseOrderId, state: completion.state, physical: completion.physical.state,
    financial: completion.financial.state, costing: completion.costing.state,
    counts: { lines: snapshot.order.lines.length, shipments: shipments.length, receipts: receipts.length,
      invoices: invoices.length, payments: payments.length },
    balances: snapshot.balances, totalCents: snapshot.order.totalCents,
    version: workspaceVersion.parse(decision.version), workspaceVersion: snapshot.version,
    matchVersion: workspaceVersion.nullable().parse(evidence.matchVersion),
    settlementVersion: workspaceVersion.nullable().parse(evidence.settlementVersion),
    valuationVersion: workspaceVersion.nullable().parse(evidence.valuationVersion),
    approvalId: z.number().int().positive().safe().nullable().parse(evidence.approvalId),
    issueCodes: z.array(code).parse(evidence.issueCodes),
  };
}

function isolatedIssue(error: unknown) {
  if (error instanceof z.ZodError) return "PO_EVIDENCE_INVALID";
  if (error instanceof CostEvidenceError || error instanceof PurchaseWorkspaceError
    || error instanceof PoFinancialEvidenceSourceError) return code.parse(error.code);
  if (error instanceof SupplierCreditEvidenceError) return code.parse(error.details.code);
  // SQL, connection and unknown implementation failures invalidate the entire
  // report, even if earlier orders were successfully projected.
  throw error;
}

export async function readPhaseFiveReport(rawIds: readonly string[], connection: string) {
  const ids = requestedIds.parse(rawIds).map(Number);
  const client = reportConnection(connection);
  try {
    await client.connect();
    return await drizzle(client, { schema }).transaction(async tx => {
      const proof = await tx.execute(sql`SELECT current_setting('transaction_read_only') AS current,
        current_setting('default_transaction_read_only') AS default_read_only,
        current_setting('transaction_isolation') AS isolation`);
      const settings = proof.rows[0];
      if (settings?.current !== "on" || settings.default_read_only !== "on" || settings.isolation !== "repeatable read")
        throw new Error("REPORT_SNAPSHOT_UNVERIFIED");
      const orders = [];
      for (const purchaseOrderId of ids) {
        try {
          // A nested Drizzle transaction is a savepoint on this same client.
          orders.push(await tx.transaction(row => project(row, purchaseOrderId)));
        } catch (error) {
          orders.push({ purchaseOrderId, error: isolatedIssue(error) });
        }
      }
      const isolated = orders.filter(row => "error" in row).length;
      return { requested: ids.length, projected: ids.length - isolated, isolated, orders };
    }, { isolationLevel: "repeatable read", accessMode: "read only" });
  } finally {
    await client.end();
  }
}

const connectionFailures = new Set([
  "ERR_INVALID_URL", "ENOENT", "EACCES", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH",
  "ECONNRESET", "ECONNABORTED", "ECONNREFUSED", "ETIMEDOUT", "EPIPE",
  "CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID", "CERT_REVOKED", "CERT_UNTRUSTED",
  "SELF_SIGNED_CERT_IN_CHAIN", "DEPTH_ZERO_SELF_SIGNED_CERT", "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "ERR_TLS_CERT_ALTNAME_INVALID",
  "ERR_TLS_HANDSHAKE_TIMEOUT", "ERR_SSL_WRONG_VERSION_NUMBER",
]);

export function reportFailure(error: unknown) {
  const failure = { code: "PHASE_FIVE_REPORT_FAILED" };
  // Drizzle may wrap a driver exception. Never log the wrapper's statement,
  // params, detail, message, host, or stack.
  for (const cause of [error, error instanceof Error ? error.cause : undefined]) {
    if (!(cause instanceof Error) || !("code" in cause) || typeof cause.code !== "string") continue;
    if (connectionFailures.has(cause.code)) return { ...failure, reason: cause.code };
    if (cause instanceof pg.DatabaseError && /^[A-Z0-9]{5}$/.test(cause.code))
      return { ...failure, sqlstate: cause.code };
  }
  return failure;
}

async function main() {
  try {
    const connection = process.env.ECHELON_READONLY_DATABASE_URL;
    if (!connection) throw new Error("MISSING_REPORT_CONNECTION");
    const report = await readPhaseFiveReport(process.argv.slice(2), connection);
    process.stdout.write(JSON.stringify(report) + "\n");
    if (report.isolated) process.exitCode = 2;
  } catch (error) {
    process.stderr.write(JSON.stringify(reportFailure(error)) + "\n");
    process.exitCode = 1;
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) void main();
