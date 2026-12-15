import { sql } from "drizzle-orm";
import { z } from "zod";
import { inventoryTransferRequestSchema, inventoryTransferRejectionReceiptSchema } from "@shared/types/inventory-transfer";
import { AppError, IntegrityError } from "@shared/errors";
import { InventoryQuantityError } from "../domain/quantity-ledger";
import { inventoryQuantityErrorStatus } from "./inventory-quantity-error-status";
import { createDrizzleFinancialCommandRepository } from "../../../platform/commands/command-results.repository";
import { hashHttpFinancialCommand } from "../../../platform/commands/http-command";
import { runTransactionalFinancialCommand } from "../../../platform/commands/transactional-command.service";
import type { db } from "../../../db";
import type { InventoryUseCases } from "./inventory.use-cases";
import { logger } from "../../../platform/observability/logger";
import {
  formatFollowupRetryError,
  isFollowupReadyForRetry,
} from "../domain/followup-retry-metadata";

// Match the interwarehouse worker's five-minute recovery window. Never
// hold a SQL transaction while the publication callback uses the same pool.
const PUTAWAY_PUBLICATION_LEASE_MS = 5 * 60_000;

type Database = Pick<typeof db, "transaction" | "execute">;
type TransferFollowup = {
  transferId: number;
  productVariantId: number;
  fromLocationId: number;
  actor: string;
};
const transferResultSchema = z.object({
  reservedMoved: z.number().int().nonnegative(),
  orderItemsRepointed: z.number().int().nonnegative(),
  transferReceiptId: z.number().int().positive(),
});

/** The quantity owner commits the move; this application owner records and resumes the required follow-up. */
export class ManualInventoryTransferService {
  constructor(
    private readonly database: Database,
    private readonly inventory: InventoryUseCases,
    private readonly effects: {
      deliver(transfer: TransferFollowup): Promise<void>;
    },
    private readonly clock: () => Date,
  ) {}

  async transfer(rawInput: unknown, actor: string) {
    const input = inventoryTransferRequestSchema.parse(rawInput);
    z.string().trim().min(1).max(100).parse(actor);
    const commandKey = z
      .string()
      .trim()
      .min(1)
      .max(120)
      .parse(input.commandKey);
    const occurredAt = z.date().parse(this.clock());
    const routeTemplate = "/api/inventory/transfer";
    const resourceKey = `inventory.variant:${input.variantId}`;
    const command = await runTransactionalFinancialCommand({
      repository: createDrizzleFinancialCommandRepository(this.database),
      descriptor: {
        actorType: "user",
        actorId: actor,
        method: "POST",
        routeTemplate,
        resourceKey,
        idempotencyKey: commandKey,
        commandName: "inventory.transfer",
        contractVersion: 1,
        requestHash: hashHttpFinancialCommand({
          method: "POST",
          routeTemplate,
          resourceKey,
          body: input,
        }),
      },
      work: async (tx) => {
        const result = await this.inventory.withTx(tx).transfer({
          productVariantId: input.variantId,
          fromLocationId: input.fromLocationId,
          toLocationId: input.toLocationId,
          qty: input.quantity,
          commandKey: input.commandKey,
          userId: actor,
          notes: input.notes,
          moveReserved: input.moveReserved,
          deferUntilCommit: () => {
            /* The receipt outbox below owns publication and task credit. */
          },
        });
        if (!result.transferReceiptId)
          throw new IntegrityError(
            "The transfer command has no replayable physical receipt",
            { commandKey: input.commandKey },
          );
        await tx.execute(sql`INSERT INTO inventory.transfer_followups(transfer_id,actor,created_at)
        VALUES (${result.transferReceiptId},${actor},${occurredAt}) ON CONFLICT(transfer_id) DO NOTHING`);
        return {
          httpStatus: 200,
          body: transferResultSchema.parse(result),
          resultType: "inventory_transfer",
          resultId: result.transferReceiptId,
        };
      },
      classifyFailure: (error) =>
        error instanceof InventoryQuantityError ||
        (error instanceof AppError &&
          error.statusCode >= 400 &&
          error.statusCode < 500)
          ? {
              kind: "rejected",
              httpStatus:
                error instanceof InventoryQuantityError
                  ? inventoryQuantityErrorStatus(error)
                  : error.statusCode,
              errorCode: error.code,
              errorMessage: error.message,
              body: {
                error: error.message,
                code: error.code,
                context: error.context,
              },
            }
          : {
              kind: "retryable",
              errorCode:
                error instanceof AppError
                  ? error.code
                  : "INVENTORY_TRANSFER_FAILED",
              errorMessage:
                error instanceof Error ? error.message : String(error),
            },
    });
    if (command.terminalState === "rejected") {
      const rejection = z
        .object({
          error: z.string(),
          code: z.string(),
          context: z.record(z.unknown()).optional(),
        })
        .parse(command.body);
      throw new AppError(
        rejection.error,
        rejection.code,
        command.httpStatus,
        { ...rejection.context, transferCommandReceipt: inventoryTransferRejectionReceiptSchema.parse({
          contractVersion: "inventory_transfer_v1", commandKey, outcome: "rejected",
        }) },
      );
    }
    const result = transferResultSchema.parse(command.body);
    const delivered = await this.recover(result.transferReceiptId);
    return { success: true as const, ...result, followupPending: !delivered };
  }

  /** The caller owns the same transaction as the directed movement. Do not
   * enqueue a manual transfer or use this as evidence for replenishment. */
  async enqueuePutaway(tx: Pick<Database, "execute">, transferId: number, occurredAt: Date): Promise<void> {
    const inserted = await tx.execute(sql`
      INSERT INTO inventory.transfer_followups(transfer_id, actor, created_at)
      SELECT id, user_id, ${occurredAt} FROM inventory.inventory_transactions
      WHERE id = ${transferId} AND transaction_type = 'transfer'
        AND reference_type = 'receiving_putaway' AND voided_at IS NULL
      RETURNING transfer_id
    `);
    if (inserted.rows[0]?.transfer_id !== transferId) {
      throw new IntegrityError("The putaway transfer has no durable notification", { transferId });
    }
  }

  async recoverPending(): Promise<void> {
    const now = z.date().parse(this.clock());
    const result = await this.database
      .execute(sql`SELECT transfer_id, last_error FROM inventory.transfer_followups
      WHERE completed_at IS NULL
        AND (last_error IS NULL OR last_error NOT LIKE '[DEAD_LETTER%')
      ORDER BY created_at,transfer_id LIMIT 50`);
    let processed = 0;
    for (const row of result.rows) {
      if (processed >= 20) break;
      const prevError = typeof (row as any).last_error === "string" ? (row as any).last_error : null;
      if (!isFollowupReadyForRetry(prevError, now)) continue;
      processed++;
      await this.recover(z.number().int().positive().parse(row.transfer_id));
    }
  }

  async recover(transferId: number): Promise<boolean> {
    let previousLastError: string | null = null;
    let putawayLease: Date | null = null;
    try {
      const result = await this.database
        .execute(sql`SELECT f.actor,f.completed_at,f.last_error,t.product_variant_id,t.from_location_id,t.voided_at,t.reference_type,
        EXISTS (SELECT 1 FROM inventory.inventory_transactions u WHERE u.transaction_type='transfer' AND u.notes=('Undo of transfer ' || t.id::text) AND u.voided_at IS NULL) AS undone
        FROM inventory.transfer_followups f JOIN inventory.inventory_transactions t ON t.id=f.transfer_id WHERE f.transfer_id=${transferId}`);
      if (!result.rows[0])
        throw new IntegrityError("Transfer follow-up intent is missing", {
          transferId,
        });
      const row = result.rows[0];
      previousLastError = typeof (row as any).last_error === "string" ? (row as any).last_error : null;
      if (row.completed_at) return true;
      if (row.voided_at || row.undone)
        throw new IntegrityError(
          "A voided transfer requires review before follow-up",
          { transferId },
        );
      if (row.reference_type === "receiving_putaway") {
        const now = z.date().parse(this.clock());
        putawayLease = new Date(now.getTime() + PUTAWAY_PUBLICATION_LEASE_MS);
        return await this.publishPutaway(transferId, now, putawayLease);
      }
      await this.effects.deliver({
        transferId,
        productVariantId: z
          .number()
          .int()
          .positive()
          .parse(row.product_variant_id),
        fromLocationId: z.number().int().positive().parse(row.from_location_id),
        actor: z.string().min(1).parse(row.actor),
      });
      return await this.database.transaction(async (tx) => {
        const current =
          await tx.execute(sql`SELECT f.completed_at,t.voided_at,
          EXISTS (SELECT 1 FROM inventory.inventory_transactions u WHERE u.transaction_type='transfer' AND u.notes=('Undo of transfer ' || t.id::text) AND u.voided_at IS NULL) AS undone
          FROM inventory.transfer_followups f
          JOIN inventory.inventory_transactions t ON t.id=f.transfer_id WHERE f.transfer_id=${transferId} FOR UPDATE OF f, t`);
        if (!current.rows[0] || current.rows[0].voided_at || current.rows[0].undone)
          throw new IntegrityError(
            "Transfer evidence changed before follow-up completed",
            { transferId },
          );
        if (!current.rows[0].completed_at)
          await tx.execute(
            sql`UPDATE inventory.transfer_followups SET completed_at=${z.date().parse(this.clock())},last_error=NULL WHERE transfer_id=${transferId}`,
          );
        return true;
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const retryInfo = formatFollowupRetryError(
        previousLastError,
        message,
        z.date().parse(this.clock()),
      );
      await this.database.execute(
        sql`UPDATE inventory.transfer_followups SET last_error=${retryInfo.formattedError}
          ${putawayLease ? sql`, putaway_claimed_until = NULL` : sql``}
          WHERE transfer_id=${transferId} AND completed_at IS NULL
          ${putawayLease ? sql`AND putaway_claimed_until = ${putawayLease}` : sql``}`,
      );
      if (retryInfo.deadLettered) {
        logger.error("inventory_transfer_followup_dead_letter", {
          event: "inventory_transfer_followup_dead_letter",
          transferId,
          attempts: retryInfo.attempts,
          message,
        });
      } else {
        logger.error("inventory_transfer_followup_pending", {
          event: "inventory_transfer_followup_pending",
          transferId,
          attempts: retryInfo.attempts,
          nextRetryAt: retryInfo.nextRetryAt?.toISOString() ?? null,
          message,
        });
      }
      return false;
    }
  }

  /** The foreground request and the recovery worker may meet here. Only
   * one claims this row. Publishing marks inventory dirty and wakes dependent
   * workers. It must never call the manual replenishment-credit callback. */
  private async publishPutaway(transferId: number, now: Date, lease: Date): Promise<boolean> {
    const claimed = await this.database.execute(sql`
      UPDATE inventory.transfer_followups f SET putaway_claimed_until = ${lease}
      FROM inventory.inventory_transactions t
      WHERE f.transfer_id = ${transferId} AND t.id = f.transfer_id
        AND t.reference_type = 'receiving_putaway' AND t.voided_at IS NULL AND f.completed_at IS NULL
        AND (f.putaway_claimed_until IS NULL OR f.putaway_claimed_until <= ${now})
      RETURNING t.product_variant_id
    `);
    const row = claimed.rows[0];
    if (!row) return false;
    await this.inventory.publishInventoryChange(z.number().int().positive().parse(row.product_variant_id), "putaway");
    const completed = await this.database.execute(sql`
      UPDATE inventory.transfer_followups
      SET completed_at = ${z.date().parse(this.clock())}, last_error = NULL, putaway_claimed_until = NULL
      WHERE transfer_id = ${transferId} AND putaway_claimed_until = ${lease}
      RETURNING transfer_id
    `);
    return completed.rows[0]?.transfer_id === transferId;
  }
}
