import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import {
  savedLabelStatusSourceSchema,
  type SavedLabelStatusSource,
} from "../domain/saved-label-status.domain";

// A batch can include ten fully paginated historical channel reads. Keep the
// lease above their bounded provider deadlines; stale workers remain fenced.
export const SAVED_LABEL_STATUS_LEASE_MS = 30 * 60_000;
export interface SavedLabelStatusClaim extends SavedLabelStatusSource {
  id: number;
  attempt: number;
  failures: number;
  token: string;
  startedAt: Date;
}
export interface SavedLabelStatusOutcome {
  state: "active" | "complete" | "retry" | "review";
  code: string | null;
  status: string | null;
  nextAttemptAt: Date | null;
}
export interface SavedLabelHistoryReviewWaits { waiting: number; due: number; }
/** Status capture depends on an exact current package-history document. A
 * previously settled retry cannot find one while that same order is under
 * stale-generation human review with no new invalidation. This is only a
 * scheduling observation; neither owner state nor attempt history is changed. */
const historicalReviewWait = `(j.source_kind='history' AND j.state='active'
  AND j.last_error_code='SAVED_LABEL_STATUS_SOURCE_REFRESHING'
  AND j.lease_token IS NULL AND j.lease_until IS NULL
  AND EXISTS(SELECT 1 FROM wms.shipping_package_history_jobs history
    WHERE history.oms_order_id=j.source_id AND history.state='review'
      AND history.computed_generation IS DISTINCT FROM history.generation
      AND NOT EXISTS(SELECT 1 FROM wms.shipping_package_history_invalidations dirty
        WHERE dirty.oms_order_id=history.oms_order_id)))`;
export interface SavedLabelStatusStore {
  countHistoryReviewWaits?(now: Date): Promise<SavedLabelHistoryReviewWaits>;
  claim(
    limit: number,
    now: Date,
    token: string,
  ): Promise<SavedLabelStatusClaim[]>;
  settle(
    claim: SavedLabelStatusClaim,
    outcome: SavedLabelStatusOutcome,
    now: Date,
  ): Promise<boolean>;
}

/** Called inside the source owner's existing transaction: saving a successful
 * label/package and scheduling tracking cannot be split by a process crash. */
export async function enqueueSavedLabelStatus(
  client: Pick<PoolClient, "query">,
  raw: SavedLabelStatusSource,
  instant: Date,
): Promise<void> {
  const source = savedLabelStatusSourceSchema.parse(raw),
    now = z.date().parse(instant);
  const result = await client.query(
    `INSERT INTO wms.saved_label_status_jobs
    (source_kind,source_id,provider_reference,tracking_number,priority,next_attempt_at,created_at,updated_at)
    VALUES($1,$2,$3,$4,CASE WHEN $1='return' THEN 0 ELSE 1 END,$5,$5,$5) ON CONFLICT(source_kind,source_id,provider_reference)
    DO UPDATE SET priority=LEAST(wms.saved_label_status_jobs.priority,EXCLUDED.priority)
    WHERE wms.saved_label_status_jobs.tracking_number=EXCLUDED.tracking_number RETURNING id`,
    [
      source.kind,
      source.sourceId,
      source.providerReference,
      source.trackingNumber,
      now,
    ],
  );
  if (result.rowCount !== 1)
    throw new Error("SAVED_LABEL_STATUS_IDENTITY_CHANGED");
}

export class PostgresSavedLabelStatusStore implements SavedLabelStatusStore {
  constructor(private readonly pool: Pick<Pool, "query" | "connect">) {}
  async claim(
    limit: number,
    instant: Date,
    token: string,
  ): Promise<SavedLabelStatusClaim[]> {
    z.number().int().min(1).max(10).parse(limit);
    z.string().uuid().parse(token);
    const now = z.date().parse(instant);
    const rows = (
      await this.pool.query(
        `WITH due AS (SELECT j.id FROM wms.saved_label_status_jobs j
      WHERE j.state IN ('pending','active') AND j.next_attempt_at<=$1 AND (j.lease_until IS NULL OR j.lease_until<=$1)
      AND NOT ${historicalReviewWait}
      ORDER BY j.priority,j.next_attempt_at,j.id LIMIT $2 FOR UPDATE OF j SKIP LOCKED)
      UPDATE wms.saved_label_status_jobs j SET lease_token=$3,lease_until=$4,attempt_count=attempt_count+1,updated_at=$1
      FROM due WHERE j.id=due.id RETURNING j.id,j.source_kind,j.source_id,j.provider_reference,j.tracking_number,j.attempt_count,j.failure_count`,
        [
          now,
          limit,
          token,
          new Date(now.getTime() + SAVED_LABEL_STATUS_LEASE_MS),
        ],
      )
    ).rows;
    return rows.map((row) => ({
      ...savedLabelStatusSourceSchema.parse({
        kind: row.source_kind,
        sourceId: Number(row.source_id),
        providerReference: row.provider_reference,
        trackingNumber: row.tracking_number,
      }),
      id: z.coerce.number().int().positive().safe().parse(row.id),
      attempt: z.number().int().positive().parse(row.attempt_count),
      failures: z.number().int().nonnegative().parse(row.failure_count),
      token,
      startedAt: now,
    }));
  }
  async countHistoryReviewWaits(instant: Date): Promise<SavedLabelHistoryReviewWaits> {
    const now=z.date().parse(instant);
    const result=await this.pool.query(`SELECT count(*)::int AS waiting,count(*) FILTER(WHERE j.next_attempt_at<=$1)::int AS due
      FROM wms.saved_label_status_jobs j WHERE ${historicalReviewWait}`,[now]);
    return z.object({waiting:z.number().int().nonnegative(),due:z.number().int().nonnegative()}).parse(result.rows[0]);
  }
  async settle(
    claim: SavedLabelStatusClaim,
    outcome: SavedLabelStatusOutcome,
    instant: Date,
  ): Promise<boolean> {
    const now = z.date().parse(instant);
    if (now < claim.startedAt)
      throw new Error("Capture clock precedes lease start");
    z.object({
      state: z.enum(["active", "complete", "retry", "review"]),
      code: z
        .string()
        .regex(/^[A-Z0-9_]+$/)
        .max(100)
        .nullable(),
      status: z
        .string()
        .regex(/^[a-z_]+$/)
        .max(50)
        .nullable(),
      nextAttemptAt: z.date().nullable(),
    })
      .strict()
      .parse(outcome);
    if (
      (outcome.state === "active" || outcome.state === "retry") !==
      (outcome.nextAttemptAt !== null)
    )
      throw new Error("Invalid capture schedule");
    if (outcome.nextAttemptAt !== null && outcome.nextAttemptAt <= now)
      throw new Error("Capture retry must be in the future");
    const result = await this.pool.query(
      `WITH updated AS (
      UPDATE wms.saved_label_status_jobs SET state=CASE WHEN $4='retry' THEN 'active' ELSE $4 END,
        failure_count=CASE WHEN $4='retry' THEN failure_count+1 ELSE 0 END,next_attempt_at=COALESCE($7,'infinity'::timestamptz),
        last_error_code=$5,last_status=$6,lease_token=NULL,lease_until=NULL,updated_at=$8
      WHERE id=$1 AND attempt_count=$2 AND lease_token=$3 AND lease_until>$8 RETURNING id
    ) INSERT INTO wms.saved_label_status_attempts(job_id,attempt_number,lease_token,outcome,error_code,canonical_status,actor,started_at,completed_at)
      SELECT id,$2,$3,$4,$5,$6,'system:shipping-status-capture',$9,$8 FROM updated RETURNING id`,
      [
        claim.id,
        claim.attempt,
        claim.token,
        outcome.state,
        outcome.code,
        outcome.status,
        outcome.nextAttemptAt,
        now,
        claim.startedAt,
      ],
    );
    return result.rowCount === 1;
  }
}
