import { bigint, check, integer, jsonb, pgSchema, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import type { PutawayResult } from "../procurement/putaway-command";
import { auditEvents } from "./audit.schema";
import { inventoryTransactions } from "./inventory.schema";
import { receivingLines } from "./procurement.schema";

// Separate module to avoid the existing inventory -> procurement import cycle.
export const putawayMovementAllocations = pgSchema("procurement").table("putaway_movement_allocations", {
  transferId: integer("transfer_id").primaryKey().references(() => inventoryTransactions.id),
  auditId: bigint("audit_id", { mode: "bigint" }).notNull().unique().references(() => auditEvents.id),
  receivingLineId: integer("receiving_line_id").notNull().references(() => receivingLines.id),
  commandKey: text("command_key").notNull().unique(),
  taskVersion: text("task_version").notNull(),
  requestHash: text("request_hash").notNull(),
  variantQuantity: integer("variant_quantity").notNull(),
  actor: text("actor").notNull(),
  occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
  result: jsonb("result").$type<PutawayResult>().notNull(),
}, table => [
  uniqueIndex("putaway_movement_line_version").on(table.receivingLineId, table.taskVersion),
  check("putaway_positive_quantity", sql`${table.variantQuantity} > 0`),
  check("putaway_valid_actor", sql`btrim(${table.actor}) <> ''`),
  check("putaway_valid_command_key", sql`${table.commandKey} ~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{7,199}$'`),
  check("putaway_valid_versions", sql`${table.taskVersion} ~ '^[a-f0-9]{64}$' AND ${table.requestHash} ~ '^[a-f0-9]{64}$'`),
]);
