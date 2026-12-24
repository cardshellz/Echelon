import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";

import { canonicalJson } from "@shared/utils/canonical-json";

import { pool } from "../../../db";
import { logger } from "../../../platform/observability/logger";
import { acquireInventoryCutoverFenceInsideTransaction } from "./inventory-cutover-admission-fence.repository";
import { releaseQuantityPublicationSuppressionInsideTransaction } from "./quantity-publication-admission.repository";
import { readPublicationStockSelection } from "./inventory-publication-selection.reader";

export type ClaimedInventoryPublication = {
  outboxId: string;
  activationRunId: string;
  publicationPhase: "conservative" | "full";
  publicationTargetId: number;
  publicationTargetRevision: string;
  productVariantId: number;
  desiredRevision: string;
  desiredQuantity: string;
  channelId: number;
  destinationKind: "channel_connection" | "dropship_store_connection";
  channelConnectionId: number | null;
  dropshipStoreConnectionId: number | null;
  providerKey: string;
  providerScopeType: "account" | "location";
  externalScopeId: string;
  externalInventoryItemId: string;
  externalSku: string | null;
  leaseToken: string;
  attemptNumber: number;
  attemptStartedAt: Date;
};

export type PublicationAttemptFailure = {
  errorClass: string;
  errorMessage: string;
  retryable: boolean;
};

type ClientPool = Pick<Pool, "connect"> & {
  readonly options?: { readonly max?: number };
};

export class InventoryPublicationOutboxRepositoryError extends Error {
  constructor(readonly code: string, message: string, readonly context: Record<string, unknown> = {}) {
    super(message);
    this.name = "InventoryPublicationOutboxRepositoryError";
  }
}

/** ERROR for a dead letter (needs a human); DEBUG for an expected identity supersede (N5). `debug` is optional so a
 * caller that only watches dead letters can pass `{ error }`. */
type DeadLetterLogger = Pick<typeof logger, "error"> & Partial<Pick<typeof logger, "debug">>;

/** The outbox error class of a row whose store item is no longer the size's sealed link (channels PR2, PLAN-CH2
 * v4.1 §4.8 N5, §10): the stock-link retire step supersedes the rows it can see with it, and the worker supersedes
 * any later one before its provider call. */
export const PUBLICATION_IDENTITY_RETIRED = "PUBLICATION_IDENTITY_RETIRED";
const NEWER_REVISION_SUPERSEDE = Object.freeze({ errorClass: "SUPERSEDED_BEFORE_PROVIDER_WRITE",
  errorMessage: "A newer desired revision exists; no provider request was made." });
const IDENTITY_RETIRED_SUPERSEDE = Object.freeze({ errorClass: PUBLICATION_IDENTITY_RETIRED,
  errorMessage: "This store item is no longer the size's linked item; no provider request was made." });
const MAX_PUBLICATION_ATTEMPTS = 10;

export class PostgresInventoryPublicationOutboxRepository {
  constructor(
    private readonly connectionPool: ClientPool = pool,
    private readonly log: DeadLetterLogger = logger,
  ) {
    const maximumConnections = connectionPool.options?.max;
    if (maximumConnections !== undefined && maximumConnections < 2) {
      throw new InventoryPublicationOutboxRepositoryError(
        "PUBLICATION_POOL_CAPACITY_INVALID",
        "Inventory publication requires at least two database connections so the provider lock and durable result can coexist.",
        { maximumConnections },
      );
    }
  }

  async claimDue(input: {
    batchSize: number;
    leaseSeconds: number;
    leaseToken: string;
    now: Date;
  }): Promise<ClaimedInventoryPublication[]> {
    return inTransaction(this.connectionPool, async (client) => {
      await lockPublicationRuns(client, input.now);
      await recoverExpiredInventoryPublicationLeases(client, input.now);
      const rows = (await client.query<Record<string, unknown>>(
        `WITH candidates AS (
           SELECT outbox.id
           FROM inventory.inventory_publication_outbox AS outbox
           JOIN inventory.availability_activation_runs AS run
             ON run.id = outbox.activation_run_id
           JOIN inventory.inventory_publication_targets AS target
             ON target.id = outbox.publication_target_id
            AND target.publication_authority = 'echelon'
            AND target.revision = outbox.publication_target_revision_snapshot
            AND target.destination_kind = outbox.destination_kind_snapshot
            AND target.channel_id = outbox.channel_id_snapshot
            AND target.channel_connection_id IS NOT DISTINCT FROM outbox.channel_connection_id_snapshot
            AND target.dropship_store_connection_id IS NOT DISTINCT FROM outbox.dropship_store_connection_id_snapshot
            AND target.provider_scope_type = outbox.provider_scope_type_snapshot
            AND target.external_scope_id = outbox.external_scope_id_snapshot
           JOIN channels.sync_settings AS global_control
             ON global_control.singleton_key = TRUE
            AND global_control.global_enabled = TRUE
           WHERE outbox.state = 'queued' AND outbox.available_at <= $1
             AND (
               (outbox.publication_phase = 'conservative' AND run.state = 'publishing' AND target.state = 'preview'
                AND NOT EXISTS (SELECT 1 FROM inventory.inventory_publication_outbox failed
                  WHERE failed.activation_run_id = run.id AND failed.state = 'dead_letter'))
               OR
               (outbox.publication_phase = 'full' AND run.state = 'active' AND target.state = 'live')
             )
           ORDER BY outbox.available_at, outbox.id
           FOR UPDATE SKIP LOCKED
           LIMIT $2
         )
         UPDATE inventory.inventory_publication_outbox outbox
         SET state = 'leased', lease_token = $3,
             lease_expires_at = $1::timestamptz + make_interval(secs => $4),
             attempt_count = outbox.attempt_count + 1
         FROM candidates
         WHERE outbox.id = candidates.id
         RETURNING outbox.*`,
        [input.now.toISOString(), input.batchSize, input.leaseToken, input.leaseSeconds],
      )).rows;
      return rows.map((row) => parseClaim(row, input.now));
    });
  }

  /**
   * Separate from result persistence: never take the global cutover fence while
   * holding a provider target lock. A cleanup failure must not roll back an
   * acknowledged result or resurrect its lease. Also runs on empty worker polls
   * so a process crash between result commit and cleanup is recoverable.
   */
  async finalizeFailedRuns(now: Date): Promise<void> {
    const reader = await this.connectionPool.connect();
    let candidates: { id: string }[];
    try {
      candidates = (await reader.query<{ id: string }>(
        `SELECT run.id::text FROM inventory.availability_activation_runs run
         JOIN inventory.availability_activation_freezes configured_freeze ON configured_freeze.activation_run_id = run.id
         WHERE run.state = 'publishing' AND configured_freeze.released_at IS NULL
           AND EXISTS (SELECT 1 FROM inventory.inventory_publication_outbox failed
             WHERE failed.activation_run_id = run.id AND failed.state = 'dead_letter')
           AND NOT EXISTS (SELECT 1 FROM inventory.inventory_publication_outbox owned
             WHERE owned.activation_run_id = run.id AND owned.state = 'leased' AND owned.lease_expires_at > $1)
         ORDER BY run.id`,
        [now.toISOString()],
      )).rows;
    } finally {
      reader.release();
    }
    for (const candidate of candidates) {
      try {
        await inTransaction(this.connectionPool, async client => {
          await acquireInventoryCutoverFenceInsideTransaction(client, {
            expectedAuthority: "legacy", expectedConfigurationRunId: candidate.id,
          });
          await lockActivationRun(client, candidate.id);
          await recoverExpiredInventoryPublicationLeases(client, now, candidate.id);
          await finalizeDeadLetteredRunIfQuiescent(client, candidate.id, now);
        });
      } catch (error) {
        // A concurrent finalizer can release the freeze after discovery. Only
        // accept a proven completed cleanup, not an arbitrary fence failure.
        if (!(error instanceof Error) || error.message !== "CUTOVER_CONFIGURATION_FREEZE_CHANGED"
          || !await this.failedRunCleanupComplete(candidate.id)) throw error;
      }
    }
  }

  private async failedRunCleanupComplete(activationRunId: string): Promise<boolean> {
    const client = await this.connectionPool.connect();
    try {
      return (await client.query<{ complete: boolean }>(
        `SELECT run.state = 'failed' AND configured_freeze.released_at IS NOT NULL
          AND gate.activation_run_id IS DISTINCT FROM run.id AS complete
         FROM inventory.availability_activation_runs run
         JOIN inventory.availability_activation_freezes configured_freeze ON configured_freeze.activation_run_id = run.id
         CROSS JOIN inventory.quantity_publication_gate gate
         WHERE run.id = $1 AND gate.singleton`, [activationRunId],
      )).rows[0]?.complete === true;
    } finally { client.release(); }
  }

  async runIfCurrent<T>(
    claim: ClaimedInventoryPublication,
    work: () => Promise<T>,
  ): Promise<{ status: "current"; value: T } | { status: "superseded" }> {
    const client = await this.connectionPool.connect();
    let locked = false;
    let workError: unknown;
    try {
      await client.query(
        "SELECT pg_advisory_lock($1, $2)",
        [claim.publicationTargetId, claim.productVariantId],
      );
      locked = true;
      const claimState = (await client.query<{
        state: string;
        lease_token: string | null;
        newer_exists: boolean;
      }>(
        `SELECT claimed.state, claimed.lease_token,
                EXISTS (
                  SELECT 1
                  FROM inventory.inventory_publication_outbox AS newer
                  WHERE newer.publication_target_id = claimed.publication_target_id
                    AND newer.product_variant_id = claimed.product_variant_id
                    AND newer.desired_revision > claimed.desired_revision
                ) AS newer_exists
         FROM inventory.inventory_publication_outbox AS claimed
         WHERE claimed.id = $1`,
        [claim.outboxId],
      )).rows[0];
      const ownsLease = claimState?.state === "leased"
        && claimState.lease_token === claim.leaseToken;
      if (!ownsLease && claimState?.newer_exists !== true) {
        throw new InventoryPublicationOutboxRepositoryError(
          "PUBLICATION_LEASE_LOST",
          "The inventory publication lease was no longer owned by this worker.",
          { outboxId: claim.outboxId },
        );
      }
      if (claimState?.newer_exists === true) {
        await supersedeStaleClaim(client, claim, ownsLease);
        return { status: "superseded" };
      }
      // N5 (PLAN-CH2 v4.1 §4.8): the last barrier before the provider call, under the pair lock. A row whose item is
      // no longer the pair's sealed link (retired or relinked since it was planned, e.g. by a stale SERIALIZABLE
      // publisher, P-21) is superseded and nothing is sent. Full claims only: a conservative claim belongs to an
      // activation whose heads may hold only a draft (BUILD-NOTES P0 N5 list item 2).
      if (claim.publicationPhase === "full") {
        const identity = await readClaimIdentity(client, claim);
        if (identity.status === "retired") {
          await supersedeStaleClaim(client, claim, true, false, IDENTITY_RETIRED_SUPERSEDE);
          this.log.debug?.("inventory_publication.outbox.identity_retired", {
            outcome: "superseded", error_code: PUBLICATION_IDENTITY_RETIRED,
            before: { state: "leased", external_inventory_item_id: claim.externalInventoryItemId },
            after: { state: "superseded", active_mapping_id: identity.activeMappingId,
              active_external_inventory_item_id: identity.activeItemId },
            outbox_id: claim.outboxId, publication_target_id: claim.publicationTargetId,
            product_variant_id: claim.productVariantId, desired_revision: claim.desiredRevision,
            destination_kind: claim.destinationKind, channel_connection_id: claim.channelConnectionId,
            dropship_store_connection_id: claim.dropshipStoreConnectionId, provider_key: claim.providerKey,
          });
          return { status: "superseded" };
        }
      }
      if (claim.publicationPhase === "full"
        && await supersedeStaleClaim(client, claim, true, true)) return { status: "superseded" };
      return { status: "current", value: await work() };
    } catch (error) {
      workError = error;
      throw error;
    } finally {
      let unlockError: unknown;
      if (locked) {
        try {
          const unlocked = (await client.query<{ unlocked: boolean }>(
            "SELECT pg_advisory_unlock($1, $2) AS unlocked",
            [claim.publicationTargetId, claim.productVariantId],
          )).rows[0]?.unlocked;
          if (unlocked !== true) {
            unlockError = new InventoryPublicationOutboxRepositoryError(
              "PUBLICATION_ADVISORY_UNLOCK_FAILED",
              "The publication target lock was not owned when release was attempted.",
              { outboxId: claim.outboxId },
            );
          }
        } catch (error) {
          unlockError = error;
        }
      }
      client.release(unlockError ? unlockError instanceof Error ? unlockError : new Error(String(unlockError)) : undefined);
      if (unlockError) {
        if (workError) {
          throw new AggregateError(
            [workError, unlockError],
            "Inventory publication and advisory-lock release both failed.",
          );
        }
        throw unlockError;
      }
    }
  }

  async recordVerified(
    claim: ClaimedInventoryPublication,
    input: { observedQuantity: number; quantityConsistent?: boolean; providerResponse: unknown; completedAt: Date },
  ): Promise<"verified" | "drifted" | null> {
    const result = await inTransaction(this.connectionPool, async (client) => {
      await lockActivationRun(client, claim.activationRunId);
      const current = await lockClaim(client, claim);
      if (!current) return null;
      const requestHash = publicationRequestHash(claim);
      const responseHash = hash(input.providerResponse);
      await client.query(
        `INSERT INTO inventory.inventory_publication_attempts (
           outbox_id, attempt_number, outcome, provider_request_key,
           request_hash, response_hash, started_at, completed_at
         ) VALUES ($1, $2, 'acknowledged', $3, $4, $5, $6, $7)`,
        [claim.outboxId, claim.attemptNumber, providerRequestKey(claim), requestHash,
          responseHash, claim.attemptStartedAt.toISOString(), input.completedAt.toISOString()],
      );
      await client.query(
        `UPDATE inventory.inventory_publication_outbox
         SET state = 'acknowledged', lease_token = NULL, lease_expires_at = NULL,
             acknowledged_at = $3, last_error_class = NULL, last_error_message = NULL
         WHERE id = $1 AND lease_token = $2 AND state = 'leased'`,
        [claim.outboxId, claim.leaseToken, input.completedAt.toISOString()],
      );
      const matches = input.quantityConsistent !== false
        && BigInt(input.observedQuantity) === BigInt(claim.desiredQuantity);
      const readbackEvidence = {
        publicationTargetId: claim.publicationTargetId,
        publicationTargetRevision: claim.publicationTargetRevision,
        productVariantId: claim.productVariantId,
        destinationKind: claim.destinationKind,
        channelConnectionId: claim.channelConnectionId,
        dropshipStoreConnectionId: claim.dropshipStoreConnectionId,
        providerScopeType: claim.providerScopeType,
        externalScopeId: claim.externalScopeId,
        externalInventoryItemId: claim.externalInventoryItemId,
        desiredQuantity: claim.desiredQuantity,
        observedQuantity: input.observedQuantity,
        quantityConsistent: input.quantityConsistent ?? null,
        observedAt: input.completedAt.toISOString(),
      };
      await client.query(
        `INSERT INTO inventory.inventory_publication_readbacks (
           publication_target_id, product_variant_id, outbox_id, observed_quantity,
           matches_desired, evidence_hash, external_inventory_item_id_snapshot,
           destination_kind_snapshot, channel_connection_id_snapshot,
           dropship_store_connection_id_snapshot, provider_scope_type_snapshot,
           external_scope_id_snapshot, publication_target_revision_snapshot,
           observed_at, quantity_consistent
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9,
           $10, $11, $12, $13, $14, $15)`,
        [claim.publicationTargetId, claim.productVariantId, claim.outboxId,
          input.observedQuantity, matches, hash(readbackEvidence), claim.externalInventoryItemId,
          claim.destinationKind, claim.channelConnectionId, claim.dropshipStoreConnectionId,
          claim.providerScopeType, claim.externalScopeId, claim.publicationTargetRevision,
          input.completedAt.toISOString(), input.quantityConsistent ?? null],
      );
      await client.query(
        `UPDATE inventory.inventory_publication_outbox
         SET state = $2::varchar, verified_at = CASE WHEN $2::varchar = 'verified' THEN $3::timestamptz ELSE NULL END
         WHERE id = $1 AND state = 'acknowledged'`,
        [claim.outboxId, matches ? "verified" : "drifted", input.completedAt.toISOString()],
      );
      await client.query(
        `UPDATE inventory.availability_activation_runs
         SET provider_write_attempted = true
         WHERE id = $1 AND provider_write_attempted = false`,
        [claim.activationRunId],
      );
      const stopRequested = !await publicationCanProceed(client, claim);
      if (!matches) {
        if (stopRequested) {
          await client.query(
            `UPDATE inventory.inventory_publication_outbox
             SET state = 'cancelled',
                 last_error_class = 'ACTIVATION_ABORTED_DURING_PROVIDER_WRITE',
                 last_error_message = $2
             WHERE id = $1 AND state = 'drifted'`,
            [claim.outboxId,
              `Observed ${input.observedQuantity}; desired ${claim.desiredQuantity} after activation stopped.`],
          );
          return { outcome: "drifted" as const, deadLetter: null };
        }
        // An accepted absolute write with a mismatched readback is NOT
        // verified, but is also not a transport failure. Keep the immutable
        // acknowledgement and failed readback above, while sharing the same
        // bounded retry budget/backoff as other provider failures.
        const failure: PublicationAttemptFailure = {
          errorClass: "PROVIDER_READBACK_MISMATCH",
          errorMessage: input.quantityConsistent === false
            ? "The provider inventory surfaces disagree; a canonical correction must be read back consistently."
            : `Observed ${input.observedQuantity}; desired ${claim.desiredQuantity}`,
          retryable: true,
        };
        if (claim.attemptNumber >= MAX_PUBLICATION_ATTEMPTS) {
          await client.query(
            `UPDATE inventory.inventory_publication_outbox
             SET state = 'dead_letter', last_error_class = 'PROVIDER_READBACK_MISMATCH',
                 last_error_message = $2
             WHERE id = $1 AND state = 'drifted'`,
            [claim.outboxId, failure.errorMessage],
          );
          return { outcome: "drifted" as const, deadLetter: failure };
        }
        await client.query(
          `UPDATE inventory.inventory_publication_outbox
           SET state = 'queued', available_at = $2,
               last_error_class = 'PROVIDER_READBACK_MISMATCH',
               last_error_message = $3
           WHERE id = $1 AND state = 'drifted'`,
          [claim.outboxId, retryAt(input.completedAt, claim.attemptNumber).toISOString(), failure.errorMessage],
        );
        return { outcome: "drifted" as const, deadLetter: null };
      }
      if (claim.publicationPhase === "conservative") {
        await advancePublicationVerified(client, claim.activationRunId, input.completedAt);
      }
      return { outcome: "verified" as const, deadLetter: null };
    });
    if (result?.deadLetter) this.log.error("inventory_publication.outbox.dead_lettered", deadLetterLogFields(claim,result.deadLetter));
    return result?.outcome ?? null;
  }

  async recordFailure(
    claim: ClaimedInventoryPublication,
    input: PublicationAttemptFailure & { completedAt: Date },
  ): Promise<boolean> {
    const recorded = await inTransaction(this.connectionPool, async (client) => {
      await lockActivationRun(client, claim.activationRunId);
      const current = await lockClaim(client, claim);
      if (!current) return null;
      if (["PUBLICATION_GLOBAL_STOP_ACTIVE", "PUBLICATION_GLOBAL_CONTROL_INVALID"].includes(input.errorClass)) {
        await client.query(
          `UPDATE inventory.inventory_publication_outbox
           SET state = 'queued', lease_token = NULL, lease_expires_at = NULL,
               attempt_count = GREATEST(attempt_count - 1, 0),
               last_error_class = $3, last_error_message = $4,
               available_at = $5
           WHERE id = $1 AND lease_token = $2 AND state = 'leased'`,
          [claim.outboxId, claim.leaseToken, input.errorClass.slice(0, 60),
            input.errorMessage.slice(0, 2000), input.completedAt.toISOString()],
        );
        return "requeued" as const;
      }
      const cancelled = !await publicationCanProceed(client, claim);
      const retryable = !cancelled && input.retryable && claim.attemptNumber < MAX_PUBLICATION_ATTEMPTS;
      const outcome = cancelled ? "cancelled" : retryable ? "retryable" : "dead_letter";
      await client.query(
        `INSERT INTO inventory.inventory_publication_attempts (
           outbox_id, attempt_number, outcome, provider_request_key,
           request_hash, response_hash, error_class, error_message,
           started_at, completed_at
         ) VALUES ($1, $2, $3, $4, $5, NULL, $6, $7, $8, $9)`,
        [claim.outboxId, claim.attemptNumber, outcome, providerRequestKey(claim),
          publicationRequestHash(claim), input.errorClass.slice(0, 60),
          input.errorMessage.slice(0, 2000), claim.attemptStartedAt.toISOString(),
          input.completedAt.toISOString()],
      );
      await client.query(
        `UPDATE inventory.inventory_publication_outbox
         SET state = $3, lease_token = NULL, lease_expires_at = NULL,
             last_error_class = $4, last_error_message = $5,
             available_at = $6
         WHERE id = $1 AND lease_token = $2 AND state = 'leased'`,
        [claim.outboxId, claim.leaseToken, outcome, input.errorClass.slice(0, 60),
          input.errorMessage.slice(0, 2000), retryAt(input.completedAt, claim.attemptNumber).toISOString()],
      );
      if (retryable) {
        await client.query(
          `UPDATE inventory.inventory_publication_outbox SET state = 'queued'
           WHERE id = $1 AND state = 'retryable'`,
          [claim.outboxId],
        );
      }
      return outcome;
    });
    // Logged only after the dead letter committed. A dead letter needs a person:
    // that store item keeps its last quantity until the store accepts a newer
    // stock update (Ops Health CHANNEL_STOCK_UPDATE_DEAD_LETTER for channel stores).
    if (recorded === "dead_letter") this.log.error("inventory_publication.outbox.dead_lettered", deadLetterLogFields(claim, input));
    return recorded !== null;
  }
}

/** Correlation ids for one dead-lettered stock update, so a search on any id
 * (outbox, destination, size, connection, item) finds this line. */
function deadLetterLogFields(claim: ClaimedInventoryPublication, input: PublicationAttemptFailure) {
  return {
    outcome: "dead_letter",
    error_code: input.errorClass.slice(0, 60),
    // A dead letter is never retried, so it is always "permanent" (the platform's closed
    // vocabulary, server/platform/observability/errors.ts). The reason says how it got there:
    // refused as non-retryable, or a retryable failure that reached the attempt cap.
    error_class: "permanent",
    dead_letter_reason: input.retryable ? "attempts_exhausted" : "non_retryable",
    error_message: input.errorMessage.slice(0, 500),
    before: { state: "leased", attempt_number: claim.attemptNumber },
    after: { state: "dead_letter" },
    outbox_id: claim.outboxId,
    activation_run_id: claim.activationRunId,
    publication_phase: claim.publicationPhase,
    publication_target_id: claim.publicationTargetId,
    product_variant_id: claim.productVariantId,
    desired_revision: claim.desiredRevision,
    desired_quantity: claim.desiredQuantity,
    channel_id: claim.channelId,
    destination_kind: claim.destinationKind,
    channel_connection_id: claim.channelConnectionId,
    dropship_store_connection_id: claim.dropshipStoreConnectionId,
    provider_key: claim.providerKey,
    provider_scope_type: claim.providerScopeType,
    external_scope_id: claim.externalScopeId,
    external_inventory_item_id: claim.externalInventoryItemId,
    external_sku: claim.externalSku,
  };
}

/**
 * The pair's current sealed link as N5 compares it. No head → "current" (today's behaviour: a destination whose
 * mappings live elsewhere, or a reduced fixture). A head without a sealed active version, or whose active item is
 * not the claim's item, → "retired". Items are compared trimmed: the planner trims the mapping's item before it
 * becomes the outbox snapshot (inventory-channel-exposure-runtime.repository.ts nonblank), while the database only
 * bounds the trimmed length (migrations/0633_inventory_publication_readiness.sql identity_chk), so an untrimmed
 * sealed item must not stop its own pair's stock (BUILD-NOTES P0 N5 list item 5).
 */
async function readClaimIdentity(client: PoolClient, claim: ClaimedInventoryPublication): Promise<
  { status: "current" } | { status: "retired"; activeMappingId: number | null; activeItemId: string | null }> {
  const head = (await client.query<{ active_mapping_id: number | null; external_inventory_item_id: string | null }>(
    `SELECT mapping.id AS active_mapping_id, mapping.external_inventory_item_id
     FROM inventory.publication_variant_mapping_heads AS head
     LEFT JOIN inventory.publication_variant_mapping_versions AS mapping
       ON mapping.id = head.active_mapping_id AND mapping.lifecycle_status = 'sealed'
     WHERE head.publication_target_id = $1 AND head.product_variant_id = $2`,
    [claim.publicationTargetId, claim.productVariantId],
  )).rows[0];
  if (!head) return { status: "current" };
  const activeItemId = head.external_inventory_item_id;
  if (activeItemId !== null && activeItemId.trim() === claim.externalInventoryItemId.trim()) return { status: "current" };
  return { status: "retired", activeMappingId: head.active_mapping_id, activeItemId };
}

async function supersedeStaleClaim(
  client: PoolClient,
  claim: ClaimedInventoryPublication,
  ownsLease: boolean,
  requireVerifiedWithdrawal = false,
  reason: { errorClass: string; errorMessage: string } = NEWER_REVISION_SUPERSEDE,
): Promise<boolean> {
  await client.query(requireVerifiedWithdrawal ? "BEGIN ISOLATION LEVEL SERIALIZABLE" : "BEGIN");
  try {
    let errorClass = reason.errorClass;
    let errorMessage = reason.errorMessage;
    if (requireVerifiedWithdrawal) {
      // The pair's session lock is already held by runIfCurrent. TRY the shared
      // selection gate so this path cannot reverse a selection/configuration lock.
      const gate = (await client.query<{ acquired: boolean }>(
        "SELECT pg_try_advisory_xact_lock_shared(918419,0) AS acquired")).rows[0]?.acquired;
      if (!gate) { await client.query("ROLLBACK"); return false; }
      const product = (await client.query<{ product_id: number }>(
        "SELECT product_id FROM catalog.product_variants WHERE id=$1", [claim.productVariantId])).rows[0];
      if (!product) { await client.query("ROLLBACK"); return false; }
      const selection = await readPublicationStockSelection(client, {
        destinationKind: claim.destinationKind, channelId: claim.channelId,
        channelConnectionId: claim.channelConnectionId, dropshipStoreConnectionId: claim.dropshipStoreConnectionId,
      }, { productId: product.product_id, productVariantIds: [claim.productVariantId] });
      const selected = selection.variants[0];
      const evidence = selected?.retirementEvidence;
      if (selected?.action === "none" && selected.catalogArchived && selected.blockers.length === 0) {
        // Supersede the old quantity intent, never ACK a provider write. The
        // listing lifecycle independently owns removal and its durable proof.
        errorClass = "SUPERSEDED_BY_CATALOG_ARCHIVE";
        errorMessage = "Catalog archived this variant. Its obsolete stock request was cancelled; listing removal is tracked separately.";
      } else {
        if (selected?.action !== "none" || selected.blockers.length || !evidence
        || (claim.providerScopeType === "account" && evidence.externalAccountId !== claim.externalScopeId)
        || (evidence.externalInventoryItemId ?? evidence.externalSku) !== claim.externalInventoryItemId
        || (claim.externalSku !== null && evidence.externalSku !== claim.externalSku)) {
        await client.query("ROLLBACK"); return false;
      }
        errorClass = "SUPERSEDED_BY_VERIFIED_WITHDRAWAL";
        errorMessage = `Listing lifecycle ${evidence.operationId} verified retirement of SKU ${evidence.externalSku}; no provider request was made for this attempt.`;
      }
    }
    await client.query(
      `INSERT INTO inventory.inventory_publication_attempts (
         outbox_id, attempt_number, outcome, provider_request_key,
         request_hash, response_hash, error_class, error_message,
         started_at, completed_at
       ) VALUES ($1, $2, 'superseded', $3, $4, NULL, $6, $7, $5, transaction_timestamp())`,
      [claim.outboxId, claim.attemptNumber, providerRequestKey(claim),
        publicationRequestHash(claim), claim.attemptStartedAt.toISOString(), errorClass, errorMessage],
    );
    if (ownsLease) {
      const updated = await client.query(
        `UPDATE inventory.inventory_publication_outbox
         SET state = 'superseded', lease_token = NULL, lease_expires_at = NULL,
             last_error_class = $3, last_error_message = $4
         WHERE id = $1 AND state = 'leased' AND lease_token = $2`,
        [claim.outboxId, claim.leaseToken, errorClass, errorMessage],
      );
      if (updated.rowCount !== 1) {
        throw new InventoryPublicationOutboxRepositoryError(
          "PUBLICATION_LEASE_LOST",
          "The inventory publication lease changed while superseding a stale claim.",
          { outboxId: claim.outboxId },
        );
      }
    }
    await client.query("COMMIT");
    return true;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch (rollbackError) {
      throw new AggregateError(
        [error, rollbackError],
        "Superseding the stale publication and rolling back both failed.",
      );
    }
    throw error;
  }
}

async function lockPublicationRuns(client: PoolClient, now: Date): Promise<void> {
  await client.query(
    `SELECT run.id
     FROM inventory.availability_activation_runs AS run
     WHERE EXISTS (
       SELECT 1 FROM inventory.inventory_publication_outbox AS outbox
       WHERE outbox.activation_run_id = run.id
         AND (
           (outbox.state = 'queued' AND outbox.available_at <= $1 AND (
             (outbox.publication_phase = 'conservative' AND run.state = 'publishing')
             OR
             (outbox.publication_phase = 'full' AND run.state = 'active')
           ))
           OR (outbox.state = 'leased' AND outbox.lease_expires_at <= $1
             AND outbox.publication_phase IN ('conservative', 'full'))
         )
     )
     ORDER BY run.id
     FOR UPDATE OF run`,
    [now.toISOString()],
  );
}

export async function recoverExpiredInventoryPublicationLeases(
  client: PoolClient, now: Date, activationRunId: string | null = null,
): Promise<void> {
  const expired = (await client.query<Record<string, unknown>>(
    `SELECT outbox.*, run.state AS activation_state
     FROM inventory.inventory_publication_outbox AS outbox
     JOIN inventory.availability_activation_runs AS run ON run.id = outbox.activation_run_id
     WHERE outbox.state = 'leased' AND outbox.lease_expires_at <= $1
       AND ($2::bigint IS NULL OR outbox.activation_run_id = $2)
       AND outbox.publication_phase IN ('conservative', 'full')
       AND pg_try_advisory_xact_lock(outbox.publication_target_id, outbox.product_variant_id)
     ORDER BY outbox.id FOR UPDATE OF outbox SKIP LOCKED`,
    [now.toISOString(), activationRunId],
  )).rows;
  for (const row of expired) {
    const claim = parseClaim(row, validDate(row.updated_at, "attemptStartedAt"));
    const cancelled = !await publicationCanProceed(
      client,
      claim,
      String(row.activation_state),
    );
    await client.query(
      `INSERT INTO inventory.inventory_publication_attempts (
         outbox_id, attempt_number, outcome, provider_request_key, request_hash,
         error_class, error_message, started_at, completed_at
       ) VALUES ($1, $2, $3, $4, $5,
                 'LEASE_EXPIRED', 'Worker lease expired before durable completion.', $6, $6)`,
      [claim.outboxId, claim.attemptNumber, cancelled ? "cancelled" : "retryable",
        providerRequestKey(claim), publicationRequestHash(claim), now.toISOString()],
    );
    await client.query(
      `UPDATE inventory.inventory_publication_outbox
       SET state = $2, lease_token = NULL, lease_expires_at = NULL,
           last_error_class = 'LEASE_EXPIRED',
           last_error_message = 'Worker lease expired before durable completion.',
           available_at = $3
       WHERE id = $1 AND state = 'leased'`,
      [claim.outboxId, cancelled ? "cancelled" : "retryable", now.toISOString()],
    );
    if (!cancelled) {
      await client.query(
        `UPDATE inventory.inventory_publication_outbox SET state = 'queued'
         WHERE id = $1 AND state = 'retryable'`,
        [claim.outboxId],
      );
    }
  }
}

async function advancePublicationVerified(client: PoolClient, activationRunId: string, now: Date): Promise<void> {
  const remaining = Number((await client.query<{ count: string }>(
    `SELECT count(*)::text AS count
     FROM inventory.inventory_publication_outbox
     WHERE activation_run_id = $1 AND publication_phase = 'conservative'
       AND state <> 'verified'`,
    [activationRunId],
  )).rows[0]?.count ?? "0");
  if (remaining > 0) return;
  const updated = (await client.query<{ result_hash: string; reason: string }>(
    `UPDATE inventory.availability_activation_runs
     SET state = 'publication_verified', publication_verified_at = $2
     WHERE id = $1 AND state = 'publishing'
     RETURNING result_hash, reason`,
    [activationRunId, now.toISOString()],
  )).rows[0];
  if (!updated) return;
  const evidence = { activationRunId, state: "publication_verified", verifiedAt: now.toISOString() };
  await client.query(
    `INSERT INTO inventory.availability_activation_events (
       activation_run_id, from_state, to_state, actor, reason,
       evidence_hash, evidence_payload, occurred_at
     ) VALUES ($1, 'publishing', 'publication_verified',
               'inventory-publication-worker', $2, $3, $4::jsonb, $5)`,
    [activationRunId, updated.reason, hash(evidence), JSON.stringify(evidence), now.toISOString()],
  );
}

async function lockClaim(client: PoolClient, claim: ClaimedInventoryPublication): Promise<Record<string, unknown> | null> {
  const row = (await client.query<Record<string, unknown>>(
    `SELECT * FROM inventory.inventory_publication_outbox
     WHERE id = $1 AND state = 'leased' AND lease_token = $2 FOR UPDATE`,
    [claim.outboxId, claim.leaseToken],
  )).rows[0];
  return row ?? null;
}

async function lockActivationRun(client: PoolClient, activationRunId: string): Promise<void> {
  await client.query(
    `SELECT id FROM inventory.availability_activation_runs WHERE id = $1 FOR UPDATE`,
    [activationRunId],
  );
}

async function activationRunState(client: PoolClient, activationRunId: string): Promise<string | null> {
  const row = (await client.query<{ state: string }>(
    `SELECT state FROM inventory.availability_activation_runs WHERE id = $1 FOR SHARE`,
    [activationRunId],
  )).rows[0];
  return row?.state ?? null;
}

async function activationHasDeadLetter(client: PoolClient, activationRunId: string): Promise<boolean> {
  const row = (await client.query<{ exists: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM inventory.inventory_publication_outbox
       WHERE activation_run_id = $1 AND state = 'dead_letter'
     ) AS exists`,
    [activationRunId],
  )).rows[0];
  return row?.exists === true;
}

async function publicationCanProceed(
  client: PoolClient,
  claim: ClaimedInventoryPublication,
  knownRunState?: string,
): Promise<boolean> {
  const runState = knownRunState ?? await activationRunState(client, claim.activationRunId);
  const target = (await client.query<{ valid: boolean }>(
    `SELECT TRUE AS valid
     FROM inventory.inventory_publication_targets
     WHERE id=$1 AND publication_authority='echelon' AND revision=$2
       AND destination_kind=$3 AND channel_id=$4
       AND channel_connection_id IS NOT DISTINCT FROM $5::integer
       AND dropship_store_connection_id IS NOT DISTINCT FROM $6::integer
       AND provider_scope_type=$7 AND external_scope_id=$8
       AND (($9='conservative' AND state='preview') OR ($9='full' AND state='live'))
     FOR SHARE`,
    [claim.publicationTargetId, claim.publicationTargetRevision, claim.destinationKind,
      claim.channelId, claim.channelConnectionId, claim.dropshipStoreConnectionId,
      claim.providerScopeType, claim.externalScopeId, claim.publicationPhase],
  )).rows[0];
  if (target?.valid !== true) return false;
  // Conservative rows are one coordinated pre-cutover batch: any permanent
  // failure stops that activation. Full rows are independent desired-state
  // updates after irreversible cutover, so an older dead letter must not block
  // a newer runtime publication for a different target or revision.
  if (claim.publicationPhase === "full") return runState === "active";
  return runState === "publishing"
    && !await activationHasDeadLetter(client, claim.activationRunId);
}

async function finalizeDeadLetteredRunIfQuiescent(
  client: PoolClient,
  activationRunId: string,
  occurredAt: Date,
): Promise<boolean> {
  const run = (await client.query<{ state: string; reason: string }>(
    `SELECT state, reason FROM inventory.availability_activation_runs WHERE id = $1 FOR UPDATE`,
    [activationRunId],
  )).rows[0];
  if (!run || run.state !== "publishing") return false;
  const counts = (await client.query<{ leased: string; dead_letter: string }>(
    `SELECT count(*) FILTER (WHERE state = 'leased')::text AS leased,
            count(*) FILTER (WHERE state = 'dead_letter')::text AS dead_letter
     FROM inventory.inventory_publication_outbox WHERE activation_run_id = $1`,
    [activationRunId],
  )).rows[0];
  if (Number(counts?.dead_letter ?? "0") === 0 || Number(counts?.leased ?? "0") > 0) return false;
  const failure = (await client.query<{ id: string; last_error_class: string | null }>(
    `SELECT id, last_error_class FROM inventory.inventory_publication_outbox
     WHERE activation_run_id = $1 AND state = 'dead_letter' ORDER BY id LIMIT 1`,
    [activationRunId],
  )).rows[0];
  if (!failure) return false;
  await client.query(
    `UPDATE inventory.inventory_publication_outbox
     SET state = 'cancelled', last_error_class = 'ACTIVATION_FAILED',
         last_error_message = 'A publication in the activation run reached dead letter.'
     WHERE activation_run_id = $1
       AND state IN ('desired', 'queued', 'retryable', 'drifted')`,
    [activationRunId],
  );
  await client.query(
    `UPDATE inventory.availability_activation_runs
     SET state = 'failed', failed_at = $2, completed_at = $2
     WHERE id = $1 AND state = 'publishing'`,
    [activationRunId, occurredAt.toISOString()],
  );
  await releaseQuantityPublicationSuppressionInsideTransaction(client, {
    activationRunId, outcome: "aborted", actor: "inventory-publication-worker", now: occurredAt,
  });
  const freezeReleased = await client.query(
    `UPDATE inventory.availability_activation_freezes
     SET released_by = 'inventory-publication-worker', released_at = $2,
         release_reason = 'Provider publication reached dead letter before authority cutover.'
     WHERE activation_run_id = $1 AND released_at IS NULL`,
    [activationRunId, occurredAt.toISOString()],
  );
  if (freezeReleased.rowCount !== 1) {
    throw new InventoryPublicationOutboxRepositoryError(
      "ACTIVATION_FREEZE_MISSING", "Failed publication cleanup did not release exactly one configuration freeze.",
      { activationRunId },
    );
  }
  const evidence = {
    activationRunId,
    failedOutboxId: failure.id,
    errorClass: failure.last_error_class ?? "PROVIDER_PUBLICATION_FAILED",
    failedAt: occurredAt.toISOString(),
  };
  await client.query(
    `INSERT INTO inventory.availability_activation_events (
       activation_run_id, from_state, to_state, actor, reason,
       evidence_hash, evidence_payload, occurred_at
     ) VALUES ($1, 'publishing', 'failed', 'inventory-publication-worker', $2, $3, $4::jsonb, $5)`,
    [activationRunId, run.reason, hash(evidence), JSON.stringify(evidence), occurredAt.toISOString()],
  );
  return true;
}

function parseClaim(row: Record<string, unknown>, attemptStartedAt: Date): ClaimedInventoryPublication {
  const phase = String(row.publication_phase);
  const scope = String(row.provider_scope_type_snapshot);
  const destinationKind = String(row.destination_kind_snapshot);
  if (!row.activation_run_id || !["conservative", "full"].includes(phase)
    || !["account", "location"].includes(scope)
    || !["channel_connection", "dropship_store_connection"].includes(destinationKind)) {
    throw new InventoryPublicationOutboxRepositoryError(
      "INVALID_PUBLICATION_CLAIM",
      "A cutover outbox row is missing its immutable activation identity.",
      { outboxId: row.id },
    );
  }
  const channelConnectionId = nullablePositiveInteger(
    row.channel_connection_id_snapshot,
    "channelConnectionId",
  );
  const dropshipStoreConnectionId = nullablePositiveInteger(
    row.dropship_store_connection_id_snapshot,
    "dropshipStoreConnectionId",
  );
  if ((destinationKind === "channel_connection"
    && (channelConnectionId === null || dropshipStoreConnectionId !== null))
    || (destinationKind === "dropship_store_connection"
      && (channelConnectionId !== null || dropshipStoreConnectionId === null))) {
    throw new InventoryPublicationOutboxRepositoryError(
      "INVALID_PUBLICATION_CLAIM",
      "A cutover outbox row has inconsistent destination ownership.",
      { outboxId: row.id, destinationKind },
    );
  }
  return {
    outboxId: String(row.id),
    activationRunId: String(row.activation_run_id),
    publicationPhase: phase as "conservative" | "full",
    publicationTargetId: positiveInteger(row.publication_target_id, "publicationTargetId"),
    publicationTargetRevision: positiveBigint(
      row.publication_target_revision_snapshot,
      "publicationTargetRevision",
    ),
    productVariantId: positiveInteger(row.product_variant_id, "productVariantId"),
    desiredRevision: String(row.desired_revision),
    desiredQuantity: String(row.desired_quantity),
    channelId: positiveInteger(row.channel_id_snapshot, "channelId"),
    destinationKind: destinationKind as "channel_connection" | "dropship_store_connection",
    channelConnectionId,
    dropshipStoreConnectionId,
    providerKey: nonblank(row.provider_key_snapshot, "providerKey"),
    providerScopeType: scope as "account" | "location",
    externalScopeId: String(row.external_scope_id_snapshot),
    externalInventoryItemId: String(row.external_inventory_item_id_snapshot),
    externalSku: row.external_sku_snapshot == null ? null : String(row.external_sku_snapshot),
    leaseToken: String(row.lease_token),
    attemptNumber: positiveInteger(row.attempt_count, "attemptNumber"),
    attemptStartedAt,
  } satisfies ClaimedInventoryPublication;
}

async function inTransaction<T>(poolValue: ClientPool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await poolValue.connect();
  let began = false;
  try {
    await client.query("BEGIN TRANSACTION ISOLATION LEVEL READ COMMITTED");
    began = true;
    const result = await work(client);
    await client.query("COMMIT");
    began = false;
    return result;
  } catch (error) {
    if (began) await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

function positiveInteger(value: unknown, field: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new InventoryPublicationOutboxRepositoryError("INVALID_PUBLICATION_CLAIM", `${field} must be positive.`);
  }
  return parsed;
}

function nullablePositiveInteger(value: unknown, field: string): number | null {
  return value == null ? null : positiveInteger(value, field);
}

function nonblank(value: unknown, field: string): string {
  const parsed = String(value ?? "").trim().toLowerCase();
  if (!parsed) {
    throw new InventoryPublicationOutboxRepositoryError(
      "INVALID_PUBLICATION_CLAIM",
      `${field} is required.`,
    );
  }
  return parsed;
}

function positiveBigint(value: unknown, field: string): string {
  const parsed = String(value ?? "");
  if (!/^[1-9]\d*$/.test(parsed)) {
    throw new InventoryPublicationOutboxRepositoryError("INVALID_PUBLICATION_CLAIM", `${field} must be positive.`);
  }
  return parsed;
}

function validDate(value: unknown, field: string): Date {
  const parsed = value instanceof Date ? value : new Date(String(value ?? ""));
  if (Number.isNaN(parsed.getTime())) {
    throw new InventoryPublicationOutboxRepositoryError("INVALID_PUBLICATION_CLAIM", `${field} is invalid.`);
  }
  return parsed;
}

function providerRequestKey(claim: ClaimedInventoryPublication): string {
  const destinationId = claim.destinationKind === "channel_connection"
    ? claim.channelConnectionId
    : claim.dropshipStoreConnectionId;
  return `inventory:${claim.destinationKind}:${destinationId}:${claim.activationRunId}`
    + `:${claim.publicationPhase}:${claim.publicationTargetId}`
    + `:${claim.productVariantId}:${claim.desiredRevision}:${claim.attemptNumber}`;
}

function publicationRequestHash(claim: ClaimedInventoryPublication): string {
  return hash({
    publicationTargetId: claim.publicationTargetId,
    publicationTargetRevision: claim.publicationTargetRevision,
    productVariantId: claim.productVariantId,
    desiredRevision: claim.desiredRevision,
    desiredQuantity: claim.desiredQuantity,
    channelId: claim.channelId,
    destinationKind: claim.destinationKind,
    channelConnectionId: claim.channelConnectionId,
    dropshipStoreConnectionId: claim.dropshipStoreConnectionId,
    providerKey: claim.providerKey,
    providerScopeType: claim.providerScopeType,
    externalScopeId: claim.externalScopeId,
    externalInventoryItemId: claim.externalInventoryItemId,
    externalSku: claim.externalSku,
  });
}

function retryAt(now: Date, attemptNumber: number): Date {
  const delaySeconds = Math.min(3600, 15 * (2 ** Math.min(attemptNumber - 1, 8)));
  return new Date(now.getTime() + delaySeconds * 1000);
}

function hash(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value), "utf8").digest("hex");
}
