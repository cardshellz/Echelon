/**
 * Historical picked-custody repair. Read-only by default; execute requires one
 * explicit source, the exact reviewed hash, actor and reason. Only explicit provider-closure or confirmed-source review reads the provider; no provider writes,
 * WMS status changes, direct inventory counter writes or bulk execution.
 */
import type { Pool } from "pg";
import { canonicalJson } from "../shared/utils/canonical-json";
import type { ReadReviewedShipStationClosedOrder } from "../server/modules/shipping/reviewed-shipstation-closed-order.api";
import type { ReadReviewedShipStationConfirmedSource } from "../server/modules/shipping/reviewed-shipstation-confirmed-source.api";
import type { CanonicalClaimDispatchBeforeCommit } from "../server/modules/inventory-planning/inventory-availability-dispatch.port.api";

function fail(code: string, message: string): never { throw Object.assign(new Error(message), { code }); }

export interface Flags {
  help: boolean; mode: "dry-run" | "execute"; sourceItemId: number | null;
  actor: string | null; reason: string | null; reviewHash: string | null; limit: number; custodyOnly?: boolean; partitionMember?: boolean; postRefundCancelledSource?: boolean; shipStationClosedSource?: boolean; shipStationConfirmedSource?: boolean; shipStationConfirmedCancelledSource?: boolean;
}
export function parseFlags(argv: string[]): Flags {
  const allowed = new Set(["--help", "--dry-run", "--execute", "--custody-only", "--partition-member", "--post-refund-cancelled-source", "--shipstation-closed-source", "--shipstation-confirmed-source", "--shipstation-confirmed-cancelled-source"]);
  const keys = new Set<string>();
  for (const flag of argv) {
    const key = flag.split("=")[0];
    if (keys.has(key)) fail("INVALID_ARGUMENT", "Duplicate argument");
    keys.add(key);
    if (!allowed.has(flag) && !/^--(?:source-item-id|actor|reason|review-hash|limit)=.+$/.test(flag)) fail("INVALID_ARGUMENT", "Unknown or blank argument");
  }
  if (keys.has("--execute") && keys.has("--dry-run")) fail("INVALID_ARGUMENT", "Choose a single mode");
  const text = (key: string) => argv.find((flag) => flag.startsWith(key + "="))?.slice(key.length + 1).trim() || null;
  function integer(key: string, maximum: number): number | null {
    const value = text(key);
    if (value === null) return null;
    if (!/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) > maximum) fail("INVALID_ARGUMENT", "Invalid bounded integer");
    return Number(value);
  }
  const flags: Flags = { help: keys.has("--help"), mode: keys.has("--execute") ? "execute" : "dry-run",
    sourceItemId: integer("--source-item-id", 2_147_483_647), limit: integer("--limit", 200) ?? 50,
    actor: text("--actor"), reason: text("--reason"), reviewHash: text("--review-hash"), custodyOnly: keys.has("--custody-only"), partitionMember: keys.has("--partition-member"), postRefundCancelledSource: keys.has("--post-refund-cancelled-source"), shipStationClosedSource: keys.has("--shipstation-closed-source"), shipStationConfirmedSource: keys.has("--shipstation-confirmed-source"), shipStationConfirmedCancelledSource: keys.has("--shipstation-confirmed-cancelled-source") };
  if (flags.mode === "execute" && (!flags.sourceItemId || !flags.actor || !flags.reason || !flags.reviewHash || !/^[a-f0-9]{64}$/.test(flags.reviewHash))) {
    fail("INVALID_ARGUMENT", "Execute requires one source-item-id, actor, reason and the exact previously reviewed hash");
  }
  if (flags.mode === "dry-run" && flags.reviewHash) fail("INVALID_ARGUMENT", "Review hash is only used for execution");
  if (flags.sourceItemId && (!flags.actor || !flags.reason)) fail("INVALID_ARGUMENT", "Source preview requires the same actor and reason as any later execution");
  if (!flags.sourceItemId && (flags.actor || flags.reason || flags.custodyOnly)) fail("INVALID_ARGUMENT", "Actor and reason require a single exact source");
  if (flags.partitionMember && (!flags.sourceItemId || !flags.custodyOnly)) fail("INVALID_ARGUMENT","Partition-member review requires one exact source and custody-only policy");
  if(flags.postRefundCancelledSource&&(!flags.sourceItemId||!flags.custodyOnly||flags.partitionMember)) fail("INVALID_ARGUMENT","Post-refund repair requires one exact whole custody-only source");
  if(flags.shipStationClosedSource&&(!flags.sourceItemId||!flags.custodyOnly||flags.partitionMember||flags.postRefundCancelledSource)) fail("INVALID_ARGUMENT","Provider closed order repair requires one exact whole custody-only source");
  if((flags.shipStationConfirmedSource||flags.shipStationConfirmedCancelledSource)&&
    (!flags.sourceItemId||!flags.custodyOnly||flags.partitionMember||flags.postRefundCancelledSource||flags.shipStationClosedSource||
      (flags.shipStationConfirmedSource&&flags.shipStationConfirmedCancelledSource)))
    fail("INVALID_ARGUMENT","Confirmed provider source repair requires one exact whole physical custody-only source");
  return flags;
}

/** Delay service/DB dependencies until an actual admitted task is requested. */
export function createHistoricalDispatchTool(pool: Pick<Pool, "connect">, beforeCommit?: CanonicalClaimDispatchBeforeCommit, readClosedOrder?:ReadReviewedShipStationClosedOrder, readConfirmedSource?:ReadReviewedShipStationConfirmedSource) {
  return {
    async run(flags: Flags) {
      const worker = await import("./repair-historical-picked-dispatch-worker");
      return worker.createHistoricalDispatchTool(pool, beforeCommit, readClosedOrder, readConfirmedSource).run(flags);
    },
  };
}

async function main(argv: string[], usageCommand: string) {
  const flags = parseFlags(argv);
  if (flags.help) { console.log([
    `Usage: ${usageCommand} --dry-run [--limit=50]`,
    `       ${usageCommand} --dry-run --source-item-id=N --actor=IDENTITY --reason=TEXT`,
    `       ${usageCommand} --execute --source-item-id=N --actor=IDENTITY --reason=TEXT --review-hash=HASH`,
    "Optional --custody-only on both exact preview and execute binds a proof that the entire publication projection is unchanged. No new provider work.",
    "Optional --shipstation-confirmed-source requires direct exact closed provider and nonvoid shipment membership plus independently confirmed carrier possession; custody-only, no provider writes.",
    "Optional --shipstation-confirmed-cancelled-source additionally proves the original cancelled line projection, shipped request and current carrier evidence; no header changes.",
    "Optional --partition-member requires --custody-only and proves the entire shipped split line, then settles only the selected exact source.",
    "Optional --post-refund-cancelled-source requires --custody-only, independent exact shipped package proof and a later partial refund; it never reopens a cancelled header.",
    "Optional --shipstation-closed-source requires --custody-only and a fresh direct read of an exact shipped provider order with no shipment rows; never claims carrier possession or changes WMS headers.",
    "Execute uses the exact reviewed source, actor, reason and hash. No bulk execution or provider replay.",
  ].join("\n")); return; }
  const { pool } = await import("../server/db");
  try { console.log(canonicalJson(await createHistoricalDispatchTool(pool).run(flags))); }
  finally { await pool.end(); }
}
export function runHistoricalPickedDispatchCli(argv: string[], usageCommand: string): Promise<void> {
  return main(argv, usageCommand).catch((error: unknown) => {
    // Safe code/message only. Never log credentials, raw payloads or customer records.
    console.error(error && typeof error === "object" && "code" in error ? String(error.code) : "HISTORICAL_DISPATCH_FAILED");
    process.exitCode = 1;
  });
}
