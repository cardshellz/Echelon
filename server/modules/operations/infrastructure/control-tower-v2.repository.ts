import { randomUUID } from "node:crypto";

import {
  projectSourceRows,
  type ControlTowerSourceAdapter,
  type ControlTowerSourcePageRequest,
  type ProjectedControlTowerWorkItem,
  type ProjectionPreview,
  type QueryClient,
} from "../domain/control-tower-v2.domain";
import { logger } from "../../../platform/observability/logger";

const PROJECTOR_LOCK_PREFIX = "operations_control_tower_projector:";
const DEFAULT_SOURCE_PAGE_SIZE = 250;
const MIN_SOURCE_PAGE_SIZE = 25;
const MAX_SOURCE_PAGE_SIZE = 1_000;
const DEFAULT_MAX_SOURCE_PAGES = 200;
const MIN_MAX_SOURCE_PAGES = 1;
const MAX_MAX_SOURCE_PAGES = 2_000;
const DEFAULT_SOURCE_STATEMENT_TIMEOUT_MS = 30_000;
const MIN_SOURCE_STATEMENT_TIMEOUT_MS = 5_000;
const MAX_SOURCE_STATEMENT_TIMEOUT_MS = 120_000;
const MAX_ERROR_SAMPLES = 10;
// Keep each persistence statement bounded without increasing the source scan budget.
const PERSISTENCE_BATCH_SIZE = 1000;

type ProjectionScanSummary = Omit<ProjectionPreview, "items"> & {
  scanTruncated?: boolean;
  resumedSegment?: boolean;
  continuationCursor?: string | null;
};

export function resolveControlTowerSourcePageSize(
  rawValue: string | undefined = process.env.CONTROL_TOWER_PROJECTOR_BATCH_SIZE,
): number {
  if (rawValue === undefined || rawValue.trim() === "") return DEFAULT_SOURCE_PAGE_SIZE;
  const parsed = Number(rawValue);
  if (!Number.isSafeInteger(parsed) || parsed < MIN_SOURCE_PAGE_SIZE || parsed > MAX_SOURCE_PAGE_SIZE) {
    throw new Error(
      `CONTROL_TOWER_PROJECTOR_BATCH_SIZE must be an integer from ${MIN_SOURCE_PAGE_SIZE} through ${MAX_SOURCE_PAGE_SIZE}`,
    );
  }
  return parsed;
}

export function resolveControlTowerMaxSourcePages(
  rawValue: string | undefined = process.env.CONTROL_TOWER_MAX_PAGES_PER_SOURCE,
): number {
  if (rawValue === undefined || rawValue.trim() === "") return DEFAULT_MAX_SOURCE_PAGES;
  const parsed = Number(rawValue);
  if (!Number.isSafeInteger(parsed) || parsed < MIN_MAX_SOURCE_PAGES || parsed > MAX_MAX_SOURCE_PAGES) {
    throw new Error(
      `CONTROL_TOWER_MAX_PAGES_PER_SOURCE must be an integer from ${MIN_MAX_SOURCE_PAGES} through ${MAX_MAX_SOURCE_PAGES}`,
    );
  }
  return parsed;
}

export function resolveControlTowerSourceStatementTimeoutMs(
  rawValue: string | undefined = process.env.CONTROL_TOWER_SOURCE_STATEMENT_TIMEOUT_MS,
): number {
  if (rawValue === undefined || rawValue.trim() === "") return DEFAULT_SOURCE_STATEMENT_TIMEOUT_MS;
  const parsed = Number(rawValue);
  if (
    !Number.isSafeInteger(parsed)
    || parsed < MIN_SOURCE_STATEMENT_TIMEOUT_MS
    || parsed > MAX_SOURCE_STATEMENT_TIMEOUT_MS
  ) {
    throw new Error(
      `CONTROL_TOWER_SOURCE_STATEMENT_TIMEOUT_MS must be an integer from ${MIN_SOURCE_STATEMENT_TIMEOUT_MS} through ${MAX_SOURCE_STATEMENT_TIMEOUT_MS}`,
    );
  }
  return parsed;
}

export interface ProjectionPersistenceSummary {
  runId: string;
  sourceName: string;
  status: "succeeded" | "partial" | "failed" | "skipped";
  completeScan: boolean;
  rowsScanned: number;
  rowsCreated: number;
  rowsUpdated: number;
  rowsResolved: number;
  rowsFailed: number;
  sourceWatermark: string | null;
  durationMs: number;
  errors: ProjectionPreview["errors"];
}

function elapsedMilliseconds(startedAt: Date, completedAt: Date): number {
  return Math.max(0, completedAt.getTime() - startedAt.getTime());
}

function sanitizedError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/\s+/g, " ").trim().slice(0, 2_000) || "Unknown projection failure";
}

async function createSourceRun(params: {
  client: QueryClient;
  runId: string;
  sourceName: string;
  projectionVersion: number;
  startedAt: Date;
}): Promise<void> {
  await params.client.query(`
    INSERT INTO operations.control_tower_source_runs (
      id,
      source_name,
      projector_version,
      status,
      complete_scan,
      started_at
    )
    VALUES ($1, $2, $3, 'running', FALSE, $4)
  `, [params.runId, params.sourceName, params.projectionVersion, params.startedAt.toISOString()]);
}

async function finishSourceRun(params: {
  client: QueryClient;
  runId: string;
  status: ProjectionPersistenceSummary["status"];
  completeScan: boolean;
  completedAt: Date;
  durationMs: number;
  rowsScanned: number;
  rowsCreated: number;
  rowsUpdated: number;
  rowsResolved: number;
  rowsFailed: number;
  sourceWatermark: string | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  cursor?: { kind: "numeric_source_sweep_v1" | "ascii_source_sweep_v1"; nextCursor: string | null; generation: number } | null;
}): Promise<void> {
  await params.client.query(`
    UPDATE operations.control_tower_source_runs
    SET status = $2,
        complete_scan = $3,
        completed_at = $4,
        duration_ms = $5,
        rows_scanned = $6,
        rows_created = $7,
        rows_updated = $8,
        rows_resolved = $9,
        rows_failed = $10,
        source_watermark = $11,
        error_code = $12,
        error_message = $13,
        cursor = $14::JSONB
    WHERE id = $1
  `, [
    params.runId,
    params.status,
    params.completeScan,
    params.completedAt.toISOString(),
    params.durationMs,
    params.rowsScanned,
    params.rowsCreated,
    params.rowsUpdated,
    params.rowsResolved,
    params.rowsFailed,
    params.sourceWatermark,
    params.errorCode ?? null,
    params.errorMessage ?? null,
    params.cursor == null ? null : JSON.stringify(params.cursor),
  ]);
}

async function createProjectionStage(client: QueryClient): Promise<void> {
  await client.query(`
    CREATE TEMP TABLE control_tower_projection_stage (
      source_key VARCHAR(200) PRIMARY KEY,
      data JSONB NOT NULL
    ) ON COMMIT DROP
  `);
}

async function appendProjectionStage(
  client: QueryClient,
  items: ProjectedControlTowerWorkItem[],
): Promise<void> {
  if (items.length === 0) return;
  await client.query(`
    INSERT INTO control_tower_projection_stage (source_key, data)
    SELECT item->>'sourceKey', item
    FROM jsonb_array_elements($1::JSONB) AS staged(item)
  `, [JSON.stringify(items)]);
}

/** Stable, bounded windows over immutable transaction-local stage keys.
 * Each write remains in the original single atomic source transaction.
 * The row-count fence makes a broken cursor or missing page fail closed. */
async function forEachPersistenceWindow(
  client: QueryClient,
  table: "control_tower_projection_stage" | "control_tower_projection_resolved",
  expectedRows: number,
  handle: (after: string | null, through: string) => Promise<void>,
): Promise<void> {
  let after: string | null = null;
  let persisted = 0;
  while (persisted < expectedRows) {
    const page: { rows: { last_key: string | null; row_count: string }[] } = await client.query<{ last_key: string | null; row_count: string }>(`
      SELECT MAX(source_key) AS last_key, COUNT(*)::TEXT AS row_count
      FROM (
        SELECT source_key FROM ${table}
        WHERE ($1::VARCHAR IS NULL OR source_key > $1)
        ORDER BY source_key LIMIT $2
      ) AS page
    `, [after, PERSISTENCE_BATCH_SIZE]);
    const count = Number(page.rows[0]?.row_count ?? 0);
    const through: string | null | undefined = page.rows[0]?.last_key;
    if (!Number.isSafeInteger(count) || count <= 0 || count > PERSISTENCE_BATCH_SIZE
      || !through || through === after || persisted + count > expectedRows) {
      throw new Error("Control Tower persistence window did not match immutable stage coverage");
    }
    await handle(after, through);
    persisted += count;
    after = through;
  }
}

async function persistProjectionStage(params: {
  client: QueryClient;
  preview: ProjectionScanSummary;
  runId: string;
  now: Date;
}): Promise<{ created: number; updated: number; resolved: number }> {
  const { client, preview, runId, now } = params;
  await client.query("ANALYZE control_tower_projection_stage");
  await client.query(`
    CREATE TEMP TABLE control_tower_projection_existing ON COMMIT DROP AS
    SELECT work_item.*
    FROM operations.control_tower_work_items AS work_item
    JOIN control_tower_projection_stage AS stage
      ON stage.source_key = work_item.source_key
    WHERE work_item.source_namespace = $1
      AND work_item.source_type = $2
  `, [preview.sourceNamespace, preview.sourceType]);

  await client.query("CREATE UNIQUE INDEX ON control_tower_projection_existing (source_key)");
  await client.query("ANALYZE control_tower_projection_existing");

  const countsResult = await client.query<{
    created: string;
    updated: string;
    staged: string;
  }>(`
    SELECT
      COUNT(*)::TEXT AS staged,
      COUNT(*) FILTER (WHERE existing.id IS NULL)::TEXT AS created,
      COUNT(*) FILTER (
        WHERE existing.id IS NOT NULL
          AND (
            existing.source_fingerprint <> stage.data->>'sourceFingerprint'
            OR existing.source_status IN ('resolved', 'ignored')
            OR existing.projection_version <> (stage.data->>'projectionVersion')::INTEGER
          )
          AND (
            (stage.data->>'sourceUpdatedAt')::TIMESTAMPTZ >= existing.source_updated_at
            OR existing.source_status IN ('resolved', 'ignored')
            OR existing.projection_version <> (stage.data->>'projectionVersion')::INTEGER
          )
      )::TEXT AS updated
    FROM control_tower_projection_stage AS stage
    LEFT JOIN control_tower_projection_existing AS existing
      ON existing.source_key = stage.source_key
  `);
  const created = Number(countsResult.rows[0]?.created ?? 0);
  const updated = Number(countsResult.rows[0]?.updated ?? 0);
  if (Number(countsResult.rows[0]?.staged) !== preview.rowsValid) {
    throw new Error("Control Tower persistence stage count does not match valid source rows");
  }

  await forEachPersistenceWindow(client, "control_tower_projection_stage", preview.rowsValid, async (after, through) => {
    await client.query(`
    INSERT INTO operations.control_tower_observations (
      work_item_id,
      source_run_id,
      observation_kind,
      prior_source_status,
      current_source_status,
      prior_triage_status,
      current_triage_status,
      changed_fields,
      evidence_summary,
      observed_metric,
      source_observed_at,
      created_at
    )
    SELECT
      existing.id,
      $1,
      CASE
        WHEN existing.source_status IN ('resolved', 'ignored') THEN 'reopened'
        ELSE 'changed'
      END,
      existing.source_status,
      stage.data->>'sourceStatus',
      existing.triage_status,
      CASE
        WHEN existing.source_status IN ('resolved', 'ignored') THEN 'needs_attention'
        ELSE existing.triage_status
      END,
      jsonb_build_object(
        'priorFingerprint', existing.source_fingerprint,
        'currentFingerprint', stage.data->>'sourceFingerprint',
        'priorSeverity', existing.severity,
        'currentSeverity', stage.data->>'severity',
        'priorProjectionVersion', existing.projection_version,
        'currentProjectionVersion', (stage.data->>'projectionVersion')::INTEGER
      ),
      stage.data->'evidenceSummary',
      NULLIF(stage.data->>'observedMetric', '')::NUMERIC,
      (stage.data->>'sourceUpdatedAt')::TIMESTAMPTZ,
      $2
    FROM control_tower_projection_existing AS existing
    JOIN control_tower_projection_stage AS stage
      ON stage.source_key = existing.source_key
    WHERE ($3::VARCHAR IS NULL OR stage.source_key > $3)
      AND stage.source_key <= $4
      AND (
      existing.source_fingerprint <> stage.data->>'sourceFingerprint'
      OR existing.source_status IN ('resolved', 'ignored')
      OR existing.projection_version <> (stage.data->>'projectionVersion')::INTEGER
    )
      AND (
        (stage.data->>'sourceUpdatedAt')::TIMESTAMPTZ >= existing.source_updated_at
        OR existing.source_status IN ('resolved', 'ignored')
        OR existing.projection_version <> (stage.data->>'projectionVersion')::INTEGER
      )
    `, [runId, now.toISOString(), after, through]);

    await client.query(`
    INSERT INTO operations.control_tower_work_items (
      source_namespace,
      source_type,
      source_key,
      source_fingerprint,
      projection_version,
      domain,
      code,
      entity_type,
      entity_id,
      entity_ref,
      correlation_id,
      root_cause_group_key,
      title,
      summary,
      expected_state,
      actual_state,
      severity,
      urgency,
      impact_tags,
      actionability,
      source_status,
      triage_status,
      owner_team,
      recommended_action,
      response_due_at,
      first_seen_at,
      last_seen_at,
      last_changed_at,
      occurrence_count,
      recurrence_count,
      worsened_count,
      evidence_summary,
      detail_locator,
      available_actions,
      source_updated_at,
      last_source_run_id,
      created_at,
      updated_at
    )
    SELECT
      stage.data->>'sourceNamespace',
      stage.data->>'sourceType',
      stage.data->>'sourceKey',
      stage.data->>'sourceFingerprint',
      (stage.data->>'projectionVersion')::INTEGER,
      stage.data->>'domain',
      stage.data->>'code',
      stage.data->>'entityType',
      stage.data->>'entityId',
      NULLIF(stage.data->>'entityRef', ''),
      NULLIF(stage.data->>'correlationId', ''),
      NULLIF(stage.data->>'rootCauseGroupKey', ''),
      stage.data->>'title',
      stage.data->>'summary',
      stage.data->>'expectedState',
      stage.data->>'actualState',
      stage.data->>'severity',
      stage.data->>'urgency',
      ARRAY(
        SELECT jsonb_array_elements_text(stage.data->'impactTags')
      )::VARCHAR(30)[],
      stage.data->>'actionability',
      stage.data->>'sourceStatus',
      'needs_attention',
      NULLIF(stage.data->>'ownerTeam', ''),
      stage.data->>'recommendedAction',
      NULLIF(stage.data->>'responseDueAt', '')::TIMESTAMPTZ,
      (stage.data->>'firstSeenAt')::TIMESTAMPTZ,
      (stage.data->>'lastSeenAt')::TIMESTAMPTZ,
      (stage.data->>'lastChangedAt')::TIMESTAMPTZ,
      (stage.data->>'occurrenceCount')::BIGINT,
      (stage.data->>'recurrenceCount')::INTEGER,
      (stage.data->>'worsenedCount')::INTEGER,
      stage.data->'evidenceSummary',
      stage.data->'detailLocator',
      stage.data->'availableActions',
      (stage.data->>'sourceUpdatedAt')::TIMESTAMPTZ,
      $1,
      $2,
      $2
    FROM control_tower_projection_stage AS stage
    WHERE ($3::VARCHAR IS NULL OR stage.source_key > $3) AND stage.source_key <= $4
    ON CONFLICT (source_namespace, source_type, source_key) DO UPDATE
    SET source_fingerprint = EXCLUDED.source_fingerprint,
        projection_version = EXCLUDED.projection_version,
        domain = EXCLUDED.domain,
        code = EXCLUDED.code,
        entity_type = EXCLUDED.entity_type,
        entity_id = EXCLUDED.entity_id,
        entity_ref = EXCLUDED.entity_ref,
        correlation_id = EXCLUDED.correlation_id,
        root_cause_group_key = EXCLUDED.root_cause_group_key,
        title = EXCLUDED.title,
        summary = EXCLUDED.summary,
        expected_state = EXCLUDED.expected_state,
        actual_state = EXCLUDED.actual_state,
        severity = EXCLUDED.severity,
        urgency = EXCLUDED.urgency,
        impact_tags = EXCLUDED.impact_tags,
        actionability = EXCLUDED.actionability,
        source_status = EXCLUDED.source_status,
        triage_status = CASE
          WHEN control_tower_work_items.source_status IN ('resolved', 'ignored') THEN 'needs_attention'
          ELSE control_tower_work_items.triage_status
        END,
        owner_team = COALESCE(control_tower_work_items.owner_team, EXCLUDED.owner_team),
        recommended_action = EXCLUDED.recommended_action,
        response_due_at = EXCLUDED.response_due_at,
        next_review_at = CASE
          WHEN control_tower_work_items.source_status IN ('resolved', 'ignored') THEN NULL
          ELSE control_tower_work_items.next_review_at
        END,
        first_seen_at = LEAST(control_tower_work_items.first_seen_at, EXCLUDED.first_seen_at),
        last_seen_at = GREATEST(control_tower_work_items.last_seen_at, EXCLUDED.last_seen_at),
        last_changed_at = CASE
          WHEN control_tower_work_items.source_fingerprint <> EXCLUDED.source_fingerprint
            OR control_tower_work_items.source_status IN ('resolved', 'ignored')
            OR control_tower_work_items.projection_version <> EXCLUDED.projection_version
          THEN EXCLUDED.last_changed_at
          ELSE control_tower_work_items.last_changed_at
        END,
        resolved_at = NULL,
        occurrence_count = GREATEST(control_tower_work_items.occurrence_count, EXCLUDED.occurrence_count),
        recurrence_count = GREATEST(control_tower_work_items.recurrence_count, EXCLUDED.recurrence_count)
          + CASE WHEN control_tower_work_items.source_status IN ('resolved', 'ignored') THEN 1 ELSE 0 END,
        worsened_count = GREATEST(control_tower_work_items.worsened_count, EXCLUDED.worsened_count),
        evidence_summary = EXCLUDED.evidence_summary,
        detail_locator = EXCLUDED.detail_locator,
        available_actions = EXCLUDED.available_actions,
        source_updated_at = EXCLUDED.source_updated_at,
        last_source_run_id = EXCLUDED.last_source_run_id,
        row_version = control_tower_work_items.row_version + CASE
          WHEN control_tower_work_items.source_fingerprint <> EXCLUDED.source_fingerprint
            OR control_tower_work_items.source_status IN ('resolved', 'ignored')
            OR control_tower_work_items.projection_version <> EXCLUDED.projection_version
          THEN 1
          ELSE 0
        END,
        updated_at = EXCLUDED.updated_at
    WHERE EXCLUDED.source_updated_at >= control_tower_work_items.source_updated_at
       OR control_tower_work_items.source_status IN ('resolved', 'ignored')
       OR EXCLUDED.projection_version <> control_tower_work_items.projection_version
    `, [runId, now.toISOString(), after, through]);

    await client.query(`
    INSERT INTO operations.control_tower_observations (
      work_item_id,
      source_run_id,
      observation_kind,
      current_source_status,
      current_triage_status,
      changed_fields,
      evidence_summary,
      observed_metric,
      source_observed_at,
      created_at
    )
    SELECT
      work_item.id,
      $1,
      'new',
      work_item.source_status,
      work_item.triage_status,
      jsonb_build_object('projectionVersion', work_item.projection_version),
      stage.data->'evidenceSummary',
      NULLIF(stage.data->>'observedMetric', '')::NUMERIC,
      (stage.data->>'sourceUpdatedAt')::TIMESTAMPTZ,
      $2
    FROM control_tower_projection_stage AS stage
    JOIN operations.control_tower_work_items AS work_item
      ON work_item.source_namespace = $3
     AND work_item.source_type = $4
     AND work_item.source_key = stage.source_key
    LEFT JOIN control_tower_projection_existing AS existing
      ON existing.source_key = stage.source_key
    WHERE existing.id IS NULL
      AND ($5::VARCHAR IS NULL OR stage.source_key > $5) AND stage.source_key <= $6
    `, [runId, now.toISOString(), preview.sourceNamespace, preview.sourceType, after, through]);

  });

  let resolved = 0;
  if (preview.completeScan) {
    await client.query(`
      CREATE TEMP TABLE control_tower_projection_resolved ON COMMIT DROP AS
      SELECT work_item.*
      FROM operations.control_tower_work_items AS work_item
      WHERE work_item.source_namespace = $1
        AND work_item.source_type = $2
        AND work_item.source_status IN ('open', 'acknowledged')
        AND NOT EXISTS (
          SELECT 1
          FROM control_tower_projection_stage AS stage
          WHERE stage.source_key = work_item.source_key
        )
    `, [preview.sourceNamespace, preview.sourceType]);
    const resolvedResult = await client.query<{ count: string }>(`
      SELECT COUNT(*)::TEXT AS count
      FROM control_tower_projection_resolved
    `);
    resolved = Number(resolvedResult.rows[0]?.count ?? 0);
    await client.query("CREATE UNIQUE INDEX ON control_tower_projection_resolved (source_key)");
    await client.query("ANALYZE control_tower_projection_resolved");

    await forEachPersistenceWindow(client, "control_tower_projection_resolved", resolved, async (after, through) => {
      await client.query(`
      INSERT INTO operations.control_tower_observations (
        work_item_id,
        source_run_id,
        observation_kind,
        prior_source_status,
        current_source_status,
        prior_triage_status,
        current_triage_status,
        changed_fields,
        evidence_summary,
        source_observed_at,
        created_at
      )
      SELECT
        resolved_item.id,
        $1,
        'resolved',
        resolved_item.source_status,
        'resolved',
        resolved_item.triage_status,
        'resolved',
        jsonb_build_object('reason', 'absent_from_complete_source_scan'),
        resolved_item.evidence_summary,
        $2,
        $2
      FROM control_tower_projection_resolved AS resolved_item
      WHERE ($3::VARCHAR IS NULL OR resolved_item.source_key > $3) AND resolved_item.source_key <= $4
      `, [runId, now.toISOString(), after, through]);

      await client.query(`
      UPDATE operations.control_tower_work_items AS work_item
      SET source_status = 'resolved',
          triage_status = 'resolved',
          next_review_at = NULL,
          resolved_at = $2,
          last_changed_at = $2,
          last_source_run_id = $1,
          row_version = work_item.row_version + 1,
          updated_at = $2
      FROM control_tower_projection_resolved AS resolved_item
      WHERE resolved_item.id = work_item.id
        AND ($3::VARCHAR IS NULL OR resolved_item.source_key > $3) AND resolved_item.source_key <= $4
      `, [runId, now.toISOString(), after, through]);
    });
  }

  return { created, updated, resolved };
}

function isNumericSourceCursor(value: unknown): value is string {
  return typeof value === "string" && /^[1-9][0-9]{0,18}$/.test(value)
    && BigInt(value) <= BigInt("9223372036854775807");
}

function continuationKind<Row>(adapter: ControlTowerSourceAdapter<Row>) {
  return adapter.resumeTruncatedScan === "ascii" ? "ascii_source_sweep_v1" as const : "numeric_source_sweep_v1" as const;
}
function isSourceCursor<Row>(adapter: ControlTowerSourceAdapter<Row>, value: unknown): value is string {
  return adapter.resumeTruncatedScan === "ascii"
    ? typeof value === "string" && /^[a-z][a-z0-9_:-]{1,199}$/.test(value)
    : isNumericSourceCursor(value);
}
function advancesSourceCursor<Row>(adapter: ControlTowerSourceAdapter<Row>, previous: string, next: string): boolean {
  return adapter.resumeTruncatedScan === "ascii" ? next > previous : BigInt(next) > BigInt(previous);
}

// The source advisory lock serializes the generation. DB/app wall clock ordering
// is not authority for cursor progression; a failed transaction publishes none.
async function readSourceContinuation<Row>(client: QueryClient, adapter: ControlTowerSourceAdapter<Row>): Promise<{ nextCursor: string | null; generation: number }> {
  if (!adapter.resumeTruncatedScan) return {nextCursor:null,generation:0};
  const result = await client.query<{ cursor: unknown }>(`
    SELECT cursor FROM operations.control_tower_source_runs
    WHERE source_name = $1 AND projector_version = $2 AND status IN ('succeeded','partial')
    ORDER BY CASE WHEN cursor->>'generation' ~ '^[1-9][0-9]{0,15}$' THEN (cursor->>'generation')::BIGINT ELSE 0 END DESC,
      completed_at DESC, started_at DESC, id DESC LIMIT 1
  `, [adapter.name, adapter.projectionVersion]);
  const value = result.rows[0]?.cursor;
  if (value == null) return {nextCursor:null,generation:0};
  if (typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid Control Tower source continuation");
  const saved = value as { kind?: string; nextCursor?: unknown; generation?: unknown };
  if (saved.kind !== continuationKind(adapter) || !Number.isSafeInteger(saved.generation)
    || Number(saved.generation) < 1 || Number(saved.generation) >= Number.MAX_SAFE_INTEGER || (saved.nextCursor !== null &&
    !isSourceCursor(adapter, saved.nextCursor))) {
    throw new Error("Invalid Control Tower source continuation");
  }
  return {nextCursor:saved.nextCursor as string|null,generation:Number(saved.generation)};
}

async function scanControlTowerSource<Row>(params: {
  client: QueryClient;
  adapter: ControlTowerSourceAdapter<Row>;
  now: Date;
  pageSize: number;
  maxPages?: number;
  initialCursor?: string | null;
  onItems?: (items: ProjectedControlTowerWorkItem[]) => Promise<void>;
}): Promise<ProjectionScanSummary> {
  if (!Number.isSafeInteger(params.pageSize) || params.pageSize <= 0 || params.pageSize > MAX_SOURCE_PAGE_SIZE) {
    throw new Error(`Control Tower source page size must be an integer from 1 through ${MAX_SOURCE_PAGE_SIZE}`);
  }
  const maxPages = params.maxPages ?? resolveControlTowerMaxSourcePages();
  if (!Number.isSafeInteger(maxPages) || maxPages < MIN_MAX_SOURCE_PAGES || maxPages > MAX_MAX_SOURCE_PAGES) {
    throw new Error(
      `Control Tower max source pages must be an integer from ${MIN_MAX_SOURCE_PAGES} through ${MAX_MAX_SOURCE_PAGES}`,
    );
  }

  let cursor: string | null = params.initialCursor ?? null;
  const resumedSegment = cursor !== null;
  let continuationCursor: string | null = null;
  let pagesScanned = 0;
  let scanTruncated = false;
  let rowsScanned = 0;
  let rowsValid = 0;
  let rowsFailed = 0;
  let sourceWatermark: string | null = null;
  const errors: ProjectionPreview["errors"] = [];
  const seenCursors = new Set<string>();
  const loadPage = params.adapter.openPagedScan
    ? await params.adapter.openPagedScan(params.client, params.now, cursor, params.pageSize * maxPages)
    : (page: ControlTowerSourcePageRequest) => params.adapter.loadPage(params.client, params.now, page);

  while (true) {
    const page = await loadPage({
      cursor,
      limit: params.pageSize,
    });
    pagesScanned += 1;
    if (!Array.isArray(page.rows)) throw new Error(`${params.adapter.name} returned an invalid source page`);
    if (page.rows.length > params.pageSize) {
      throw new Error(`${params.adapter.name} returned ${page.rows.length} rows for a ${params.pageSize}-row page`);
    }

    const projection = projectSourceRows({
      adapter: params.adapter,
      rows: page.rows,
      now: params.now,
    });
    await params.onItems?.(projection.items);
    rowsScanned += projection.rowsScanned;
    rowsValid += projection.rowsValid;
    rowsFailed += projection.rowsFailed;
    if (projection.sourceWatermark !== null
      && (sourceWatermark === null || projection.sourceWatermark > sourceWatermark)) {
      sourceWatermark = projection.sourceWatermark;
    }
    for (const error of projection.errors) {
      if (errors.length >= MAX_ERROR_SAMPLES) break;
      errors.push(error);
    }

    if (page.nextCursor === null) break;
    const nextCursor = String(page.nextCursor).trim();
    if (!nextCursor) throw new Error(`${params.adapter.name} returned an empty next cursor`);
    if (page.rows.length === 0) throw new Error(`${params.adapter.name} returned a cursor for an empty page`);
    if (nextCursor === cursor || seenCursors.has(nextCursor) || (params.adapter.resumeTruncatedScan &&
      (!isSourceCursor(params.adapter, nextCursor) || (cursor !== null && !advancesSourceCursor(params.adapter, cursor, nextCursor))))) {
      throw new Error(`${params.adapter.name} returned a non-advancing source cursor`);
    }
    if (pagesScanned >= maxPages) {
      scanTruncated = true;
      continuationCursor = nextCursor;
      if (errors.length < MAX_ERROR_SAMPLES) {
        errors.push({
          sourceKey: null,
          message: `Source scan budget of ${maxPages} page(s) reached; unseen items preserved`,
        });
      }
      break;
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  if (resumedSegment && !scanTruncated && errors.length < MAX_ERROR_SAMPLES) {
    errors.push({sourceKey:null,message:"Reached end of resumed source segment; next run wraps to start. Unseen items preserved"});
  }
  return {
    sourceName: params.adapter.name,
    sourceNamespace: params.adapter.sourceNamespace,
    sourceType: params.adapter.sourceType,
    projectionVersion: params.adapter.projectionVersion,
    rowsScanned,
    rowsValid,
    rowsFailed,
    completeScan: rowsFailed === 0 && !scanTruncated && !resumedSegment,
    scanTruncated,
    resumedSegment,
    continuationCursor,
    sourceWatermark,
    errors,
  };
}

export async function previewControlTowerSource<Row>(params: {
  client: QueryClient;
  adapter: ControlTowerSourceAdapter<Row>;
  now?: Date;
  pageSize?: number;
  maxPages?: number;
  statementTimeoutMs?: number;
}): Promise<ProjectionScanSummary> {
  const now = params.now ?? new Date();
  const statementTimeoutMs = params.statementTimeoutMs ?? resolveControlTowerSourceStatementTimeoutMs();
  if (
    !Number.isSafeInteger(statementTimeoutMs)
    || statementTimeoutMs < MIN_SOURCE_STATEMENT_TIMEOUT_MS
    || statementTimeoutMs > MAX_SOURCE_STATEMENT_TIMEOUT_MS
  ) {
    throw new Error(
      `Control Tower statement timeout must be an integer from ${MIN_SOURCE_STATEMENT_TIMEOUT_MS} through ${MAX_SOURCE_STATEMENT_TIMEOUT_MS}`,
    );
  }
  await params.client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    await params.client.query(`SET LOCAL statement_timeout = '${statementTimeoutMs}ms'`);
    const summary = await scanControlTowerSource({
      client: params.client,
      adapter: params.adapter,
      now,
      pageSize: params.pageSize ?? resolveControlTowerSourcePageSize(),
      maxPages: params.maxPages,
    });
    await params.client.query("COMMIT");
    return summary;
  } catch (error) {
    await params.client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

export async function runControlTowerSourceProjection<Row>(params: {
  client: QueryClient;
  adapter: ControlTowerSourceAdapter<Row>;
  clock?: () => Date;
  idGenerator?: () => string;
  pageSize?: number;
  maxPages?: number;
  statementTimeoutMs?: number;
}): Promise<ProjectionPersistenceSummary> {
  const clock = params.clock ?? (() => new Date());
  const runId = (params.idGenerator ?? randomUUID)();
  const statementTimeoutMs = params.statementTimeoutMs ?? resolveControlTowerSourceStatementTimeoutMs();
  if (
    !Number.isSafeInteger(statementTimeoutMs)
    || statementTimeoutMs < MIN_SOURCE_STATEMENT_TIMEOUT_MS
    || statementTimeoutMs > MAX_SOURCE_STATEMENT_TIMEOUT_MS
  ) {
    throw new Error(
      `Control Tower statement timeout must be an integer from ${MIN_SOURCE_STATEMENT_TIMEOUT_MS} through ${MAX_SOURCE_STATEMENT_TIMEOUT_MS}`,
    );
  }
  const startedAt = clock();
  await createSourceRun({
    client: params.client,
    runId,
    sourceName: params.adapter.name,
    projectionVersion: params.adapter.projectionVersion,
    startedAt,
  });

  let transactionOpen = false;
  try {
    await params.client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
    transactionOpen = true;
    await params.client.query(`SET LOCAL statement_timeout = '${statementTimeoutMs}ms'`);
    const lockResult = await params.client.query<{ acquired: boolean }>(
      "SELECT pg_try_advisory_xact_lock(hashtext($1)) AS acquired",
      [`${PROJECTOR_LOCK_PREFIX}${params.adapter.name}`],
    );
    if (lockResult.rows[0]?.acquired !== true) {
      await params.client.query("ROLLBACK");
      transactionOpen = false;
      const completedAt = clock();
      const durationMs = elapsedMilliseconds(startedAt, completedAt);
      await finishSourceRun({
        client: params.client,
        runId,
        status: "skipped",
        completeScan: false,
        completedAt,
        durationMs,
        rowsScanned: 0,
        rowsCreated: 0,
        rowsUpdated: 0,
        rowsResolved: 0,
        rowsFailed: 0,
        sourceWatermark: null,
        errorCode: "SOURCE_LOCK_HELD",
        errorMessage: "Another projector run owns the source advisory lock",
      });
      return {
        runId,
        sourceName: params.adapter.name,
        status: "skipped",
        completeScan: false,
        rowsScanned: 0,
        rowsCreated: 0,
        rowsUpdated: 0,
        rowsResolved: 0,
        rowsFailed: 0,
        sourceWatermark: null,
        durationMs,
        errors: [],
      };
    }

    const now = clock();
    const continuation = await readSourceContinuation(params.client, params.adapter);
    await createProjectionStage(params.client);
    const preview = await scanControlTowerSource({
      client: params.client,
      adapter: params.adapter,
      now,
      pageSize: params.pageSize ?? resolveControlTowerSourcePageSize(),
      maxPages: params.maxPages,
      initialCursor: continuation.nextCursor,
      onItems: (items) => appendProjectionStage(params.client, items),
    });
    const persisted = await persistProjectionStage({
      client: params.client,
      preview,
      runId,
      now,
    });
    const completedAt = clock();
    const durationMs = elapsedMilliseconds(startedAt, completedAt);
    const status = preview.completeScan ? "succeeded" : "partial";
    const partialErrorCode = preview.completeScan
      ? null
      : (preview.scanTruncated || preview.resumedSegment) && preview.rowsFailed === 0
        ? "SOURCE_SCAN_BUDGET_EXCEEDED"
        : "INVALID_SOURCE_ROWS";
    await finishSourceRun({
      client: params.client,
      runId,
      status,
      completeScan: preview.completeScan,
      completedAt,
      durationMs,
      rowsScanned: preview.rowsScanned,
      rowsCreated: persisted.created,
      rowsUpdated: persisted.updated,
      rowsResolved: persisted.resolved,
      rowsFailed: preview.rowsFailed,
      sourceWatermark: preview.sourceWatermark,
      errorCode: partialErrorCode,
      errorMessage: preview.completeScan ? null : JSON.stringify(preview.errors.slice(0, 10)),
      cursor: params.adapter.resumeTruncatedScan ? { kind: continuationKind(params.adapter), nextCursor: preview.continuationCursor ?? null, generation: continuation.generation+1 } : null,
    });
    await params.client.query("COMMIT");
    transactionOpen = false;
    return {
      runId,
      sourceName: params.adapter.name,
      status,
      completeScan: preview.completeScan,
      rowsScanned: preview.rowsScanned,
      rowsCreated: persisted.created,
      rowsUpdated: persisted.updated,
      rowsResolved: persisted.resolved,
      rowsFailed: preview.rowsFailed,
      sourceWatermark: preview.sourceWatermark,
      durationMs,
      errors: preview.errors,
    };
  } catch (error) {
    if (transactionOpen) {
      await params.client.query("ROLLBACK").catch(() => undefined);
    }
    const completedAt = clock();
    const durationMs = elapsedMilliseconds(startedAt, completedAt);
    await finishSourceRun({
      client: params.client,
      runId,
      status: "failed",
      completeScan: false,
      completedAt,
      durationMs,
      rowsScanned: 0,
      rowsCreated: 0,
      rowsUpdated: 0,
      rowsResolved: 0,
      rowsFailed: 1,
      sourceWatermark: null,
      errorCode: "PROJECTION_FAILED",
      errorMessage: sanitizedError(error),
    }).catch((runError) => {
      logger.error("operations.control_tower_v2_repository", { message: "[Operations Control Tower] failed to persist source-run failure", runId, sourceName: params.adapter.name, error: sanitizedError(runError) });
    });
    throw error;
  }
}
