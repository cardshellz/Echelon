import pg from "pg";
import { readFileSync } from "node:fs";

export function releasePool(
  name: "stage0" | "stage0_fixtures" | "stage0_ebay_sync" | "stage0_fulfillment" | "stage0_identity" | "stage0_funding",
): pg.Pool {
  if (!("stage0Guard" in globalThis) || process.env.ECHELON_TEST_DATABASE_DISPOSABLE !== "true") {
    throw new Error("Use the isolated release runner");
  }
  const url = new URL(process.env.ECHELON_TEST_DATABASE_URL ?? "");
  if (url.hostname !== "127.0.0.1" || !url.port || url.protocol !== "postgresql:"
      || url.pathname !== "/stage0" || url.username !== "stage0" || url.search || url.hash) {
    throw new Error("Unexpected release database");
  }
  url.pathname = "/" + name;
  return new pg.Pool({ connectionString: url.href, ssl: false, connectionTimeoutMillis: 3000, statement_timeout: 5000 });
}

export function migration(name: string, from?: string, until?: string): string {
  const sql = readFileSync("migrations/" + name, "utf8").replaceAll("\r", "");
  const start = from ? sql.indexOf(from) : 0;
  const end = until ? sql.indexOf(until, start) : sql.length;
  if (start < 0 || end <= start) throw new Error("Missing DDL in " + name);
  return sql.slice(start, end);
}
