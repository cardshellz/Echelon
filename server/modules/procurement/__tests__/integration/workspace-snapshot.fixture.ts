import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type pg from "pg";
import * as schema from "@shared/schema";
import { fixtureTable } from "./shipment-line-fixture";

const tables = [
  schema.purchasingRecommendationPoHandoffs,
  schema.vendors, schema.purchaseOrders, schema.purchaseOrderLines, schema.poExceptions, schema.inboundShipments,
  schema.inboundShipmentLines, schema.receivingOrders, schema.receivingLines, schema.poReceipts, schema.receiptReversals,
  schema.auditEvents, schema.putawayMovementAllocations, schema.vendorInvoices, schema.vendorInvoicePoLinks,
  schema.vendorInvoiceLines, schema.apPayments, schema.apPaymentAllocations, schema.poDeposits,
  schema.supplierCredits, schema.supplierCreditLines, schema.supplierCreditApplications, schema.supplierCreditApplicationReversals,
  schema.poLandedCosts, schema.inboundFreightCosts, schema.supplierReturnLines, schema.supplierHeaderCostReviews,
  schema.vendorInvoiceLineTaxes, schema.purchaseTaxTypes,
] as const;

/** Reuse an existing HTTP fixture or an empty disposable DB. Keep constraints
 * on the order of reads realistic without installing production writers. */
export async function installWorkspaceTables(pool: Pick<pg.Pool, "query">): Promise<void> {
  await pool.query("CREATE SCHEMA IF NOT EXISTS procurement; CREATE SCHEMA IF NOT EXISTS inventory");
  for (const table of tables) {
    await pool.query(fixtureTable(table).replace("CREATE TABLE ", "CREATE TABLE IF NOT EXISTS "));
  }
  const costMigration = readFileSync(resolve(process.cwd(), "migrations/222_procurement_cost_evidence.sql"), "utf8");
  const start = costMigration.indexOf("CREATE TABLE IF NOT EXISTS procurement.receipt_cost_requests (");
  const end = costMigration.indexOf("CREATE OR REPLACE FUNCTION inventory.reject_cost_evidence_mutation", start);
  if (start < 0 || end < start) throw new Error("Receipt cost migration boundaries changed");
  await pool.query(costMigration.slice(start, end));
  // Only the fields consumed by the custody, lot and movement read APIs.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS procurement.receiving_quarantine_dispositions (
      id integer, observation_id integer, kind text, observation_qty integer, evidence_reference text, acceptance_id integer);
    CREATE TABLE IF NOT EXISTS procurement.receiving_quarantine_observations (
      id int PRIMARY KEY, receiving_order_id int, purchase_order_line_id int, inbound_shipment_line_id int,
      receiving_line_id int, product_id int, product_variant_id int,
      observed_qty int, received_qty int, returned_qty int, awaiting_receipt_qty int, version int, units_per_variant_snapshot int
    );
    CREATE TABLE IF NOT EXISTS procurement.receiving_quarantine_acceptances (
      receiving_line_id int PRIMARY KEY, observation_id int, observation_qty int, receiving_order_id int, status text,
      product_id int, product_variant_id int, accepted_variant_qty int, units_per_variant_snapshot int
    );
    CREATE TABLE IF NOT EXISTS inventory.inventory_transactions (
      id int PRIMARY KEY, receiving_line_id int, receiving_order_id int, transaction_type text,
      voided_at timestamp, inventory_lot_id int, product_variant_id int, to_location_id int, variant_qty_delta int
    );
    CREATE TABLE IF NOT EXISTS inventory.inventory_lots (
      id int PRIMARY KEY, qty_on_hand int, qty_reserved int, product_variant_id int, warehouse_location_id int
    );
    CREATE TABLE IF NOT EXISTS inventory.inventory_levels (
      product_variant_id int, warehouse_location_id int, variant_qty int, reserved_qty int,
      PRIMARY KEY (product_variant_id, warehouse_location_id)
    )`);
}
