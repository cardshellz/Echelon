import { PgDialect } from "drizzle-orm/pg-core";

const dialect = new PgDialect();

/** Existing tests that mock SQL for unrelated health/recovery checks must
 * explicitly supply the transactional writeback observation, not accidentally
 * report a SQL error or arbitrary count row as a healthy observer. */
export function withWritebackObserver<T extends { execute: (...args: any[]) => any; transaction?: (...args: any[]) => any }>(
  db: T,
  observe: (text: string, params: unknown[]) => unknown = () => ({ rows: [{ summary: [], exceptions: [], shopify_exceptions: [] }] }),
  observeCanonical: (text: string, params: unknown[]) => unknown = () => ({ rows: [{canonical_summary: {scopes:0,complete:0,unconfirmed:0,retrying:0,dead:0,review:0,missing:0},unresolved_identity_items:0,canonical_exceptions:[]}] }),
): T & { transaction: (...args: any[]) => any } {
  function scoped(tx: any) {
    return {
      ...tx,
      execute: async (query: any) => {
        const { sql: text, params } = dialect.sqlToQuery(query);
        if (text.includes("jsonb_agg(summary ORDER BY provider)")) return observe(text, params);
        if (text.includes("FROM canonical_summary")) return observeCanonical(text, params);
        if (text.startsWith("SET TRANSACTION READ ONLY") || text.startsWith("SET LOCAL statement_timeout")) return { rows: [] };
        return tx.execute(query);
      },
    };
  }
  return {
    ...db,
    transaction: async (fn: (tx: any) => any) => db.transaction
      ? db.transaction((tx: any) => fn(scoped(tx)))
      : fn(scoped(db)),
  };
}
