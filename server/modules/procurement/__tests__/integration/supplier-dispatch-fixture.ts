import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Pool } from "pg";

export async function installSupplierDispatchFixture(pool: Pool): Promise<void> {
  for (const name of ["138_po_email_outbox.sql", "261_po_email_document_gate.sql"]) {
    await pool.query(readFileSync(resolve(process.cwd(), "migrations", name), "utf8"));
  }
  await pool.query(readFileSync(resolve(process.cwd(), "migrations", "900000083000022200001_supplier_dispatch_evidence.sql"), "utf8"));
}

/** Tear down only the caller's isolated synthetic tables, never a live schema.
 * Reinstall the complete production trigger set after fixtures truncate POs. */
export async function dropSupplierDispatchFixture(pool: Pool): Promise<void> {
  await pool.query("DROP TABLE IF EXISTS procurement.po_dispatch_actions, procurement.po_dispatch_documents, procurement.po_email_outbox");
}
