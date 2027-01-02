import { describe, expect, it, vi } from "vitest";

import {
  controlTowerFingerprint,
  type ControlTowerSourceAdapter,
  type ProjectedControlTowerWorkItem,
  type QueryClient,
} from "../../domain/control-tower-v2.domain";
import { runControlTowerSourceProjection } from "../../infrastructure/control-tower-v2.repository";

function item(sourceKey: string): ProjectedControlTowerWorkItem {
  const base = {
    sourceNamespace: "test.source",
    sourceType: "test_finding",
    sourceKey,
    projectionVersion: 1,
    domain: "wms" as const,
    code: "test_finding",
    entityType: "wms_order",
    entityId: sourceKey,
    entityRef: `Order ${sourceKey}`,
    correlationId: null,
    rootCauseGroupKey: "test:test_finding",
    title: "Test finding",
    summary: "Test finding summary",
    expectedState: "Expected state",
    actualState: "Actual state",
    severity: "high" as const,
    urgency: "normal" as const,
    impactTags: ["order_flow"],
    actionability: "investigate" as const,
    sourceStatus: "open" as const,
    ownerTeam: "Warehouse",
    recommendedAction: "Investigate",
    responseDueAt: null,
    firstSeenAt: "2026-07-10T12:00:00.000Z",
    lastSeenAt: "2026-07-10T12:00:00.000Z",
    lastChangedAt: "2026-07-10T12:00:00.000Z",
    occurrenceCount: 1,
    recurrenceCount: 0,
    worsenedCount: 0,
    evidenceSummary: { id: sourceKey },
    detailLocator: {},
    availableActions: [],
    sourceUpdatedAt: "2026-07-10T12:00:00.000Z",
    observedMetric: "1",
  };
  return { ...base, sourceFingerprint: controlTowerFingerprint(base) };
}

function fakeClient(resolvedCount = 0) {
  const stagedKeys: string[] = [];
  const statements: Array<{ sql: string; values: unknown[] }> = [];
  const query = vi.fn(async (sql: string, values: unknown[] = []) => {
    statements.push({ sql: sql.replace(/\s+/g, " ").trim(), values });
    if (sql.includes("pg_try_advisory_xact_lock")) return { rows: [{ acquired: true }] };
    if (sql.includes("INSERT INTO control_tower_projection_stage")) {
      stagedKeys.push(...JSON.parse(String(values[0])).map((row: ProjectedControlTowerWorkItem) => row.sourceKey));
      return {rows:[]};
    }
    if (sql.includes("MAX(source_key) AS last_key")) {
      const keys = sql.includes("FROM control_tower_projection_resolved")
        ? Array.from({length:resolvedCount}, (_,i)=>String(i+1))
        : stagedKeys;
      const page = keys.slice().sort().filter(key=>values[0]==null || key>String(values[0])).slice(0,Number(values[1]));
      return {rows:[{last_key:page.at(-1)??null,row_count:String(page.length)}]};
    }
    if (sql.includes("FILTER (WHERE existing.id IS NULL)")) {
      return { rows: [{ created: "1", updated: "0", staged: String(stagedKeys.length) }] };
    }
    if (sql.includes("FROM control_tower_projection_resolved") && sql.includes("COUNT(*)")) {
      return { rows: [{ count: String(resolvedCount) }] };
    }
    return { rows: [] };
  });
  return { client: { query } as unknown as QueryClient, query, statements };
}

function clock(...values: string[]) {
  let index = 0;
  return () => new Date(values[Math.min(index++, values.length - 1)]);
}

describe("Control Tower V2 projection persistence", () => {
  it("does not resolve absent work when any source row is invalid", async () => {
    const db = fakeClient();
    const adapter: ControlTowerSourceAdapter<{ id: string; valid: boolean }> = {
      name: "test_source",
      sourceNamespace: "test.source",
      sourceType: "test_finding",
      projectionVersion: 1,
      loadPage: async () => ({
        rows: [{ id: "1", valid: true }, { id: "2", valid: false }],
        nextCursor: null,
      }),
      projectRow: (row) => {
        if (!row.valid) throw new Error("invalid row");
        return item(row.id);
      },
    };

    const result = await runControlTowerSourceProjection({
      client: db.client,
      adapter,
      idGenerator: () => "00000000-0000-0000-0000-000000000001",
      clock: clock(
        "2026-07-10T12:00:00.000Z",
        "2026-07-10T12:00:01.000Z",
        "2026-07-10T12:00:02.000Z",
      ),
    });

    expect(result.status).toBe("partial");
    expect(result.completeScan).toBe(false);
    expect(result.rowsFailed).toBe(1);
    expect(db.statements.some(({ sql }) => sql.includes("control_tower_projection_resolved"))).toBe(false);
    expect(db.statements.some(({ sql, values }) => sql.startsWith("UPDATE operations.control_tower_source_runs") && values[1] === "partial")).toBe(true);
  });

  it("resolves absent items only after a complete source scan", async () => {
    const db = fakeClient(3);
    const adapter: ControlTowerSourceAdapter<Record<string, never>> = {
      name: "test_source",
      sourceNamespace: "test.source",
      sourceType: "test_finding",
      projectionVersion: 1,
      loadPage: async () => ({ rows: [], nextCursor: null }),
      projectRow: () => {
        throw new Error("no rows expected");
      },
    };

    const result = await runControlTowerSourceProjection({
      client: db.client,
      adapter,
      idGenerator: () => "00000000-0000-0000-0000-000000000002",
      clock: clock(
        "2026-07-10T12:00:00.000Z",
        "2026-07-10T12:00:01.000Z",
        "2026-07-10T12:00:02.000Z",
      ),
    });

    expect(result.status).toBe("succeeded");
    expect(result.completeScan).toBe(true);
    expect(result.rowsResolved).toBe(3);
    expect(db.statements.some(({ sql }) => sql.startsWith("CREATE TEMP TABLE control_tower_projection_resolved"))).toBe(true);
  });

  it("loads and stages a source in bounded cursor pages", async () => {
    const db = fakeClient();
    const loadPage = vi.fn(async (_client, _now, page: { cursor: string | null; limit: number }) => {
      if (page.cursor === null) {
        return { rows: [{ id: "1" }, { id: "2" }], nextCursor: "2" };
      }
      if (page.cursor === "2") {
        return { rows: [{ id: "3" }], nextCursor: null };
      }
      throw new Error(`unexpected cursor ${page.cursor}`);
    });
    const adapter: ControlTowerSourceAdapter<{ id: string }> = {
      name: "test_source",
      sourceNamespace: "test.source",
      sourceType: "test_finding",
      projectionVersion: 1,
      loadPage,
      projectRow: (row) => item(row.id),
    };

    const result = await runControlTowerSourceProjection({
      client: db.client,
      adapter,
      idGenerator: () => "00000000-0000-0000-0000-000000000004",
      pageSize: 2,
      clock: clock(
        "2026-07-10T12:00:00.000Z",
        "2026-07-10T12:00:01.000Z",
        "2026-07-10T12:00:02.000Z",
      ),
    });

    expect(result).toMatchObject({ status: "succeeded", completeScan: true, rowsScanned: 3 });
    expect(loadPage.mock.calls.map((call) => call[2])).toEqual([
      { cursor: null, limit: 2 },
      { cursor: "2", limit: 2 },
    ]);
    const stageInserts = db.statements.filter(({ sql }) => (
      sql.startsWith("INSERT INTO control_tower_projection_stage")
    ));
    expect(stageInserts).toHaveLength(2);
    expect(stageInserts.map(({ values }) => JSON.parse(String(values[0])).length)).toEqual([2, 1]);
  });
  it("rejects a non-advancing source cursor and rolls back", async () => {
    const db = fakeClient();
    const adapter: ControlTowerSourceAdapter<{ id: string }> = {
      name: "test_source",
      sourceNamespace: "test.source",
      sourceType: "test_finding",
      projectionVersion: 1,
      loadPage: async (_client, _now, page) => (
        page.cursor === null
          ? { rows: [{ id: "1" }], nextCursor: "1" }
          : { rows: [{ id: "2" }], nextCursor: "1" }
      ),
      projectRow: (row) => item(row.id),
    };

    await expect(runControlTowerSourceProjection({
      client: db.client,
      adapter,
      idGenerator: () => "00000000-0000-0000-0000-000000000005",
      pageSize: 1,
      clock: clock("2026-07-10T12:00:00.000Z", "2026-07-10T12:00:01.000Z"),
    })).rejects.toThrow("non-advancing source cursor");

    expect(db.statements.some(({ sql }) => sql === "ROLLBACK")).toBe(true);
  });
  it("rolls back projection writes and marks the durable run failed", async () => {
    const db = fakeClient();
    const adapter: ControlTowerSourceAdapter<Record<string, never>> = {
      name: "test_source",
      sourceNamespace: "test.source",
      sourceType: "test_finding",
      projectionVersion: 1,
      loadPage: async () => {
        throw new Error("source unavailable");
      },
      projectRow: () => {
        throw new Error("not reached");
      },
    };

    await expect(runControlTowerSourceProjection({
      client: db.client,
      adapter,
      idGenerator: () => "00000000-0000-0000-0000-000000000003",
      clock: clock("2026-07-10T12:00:00.000Z", "2026-07-10T12:00:01.000Z"),
    })).rejects.toThrow("source unavailable");

    expect(db.statements.some(({ sql }) => sql === "ROLLBACK")).toBe(true);
    expect(db.statements.some(({ sql, values }) => sql.startsWith("UPDATE operations.control_tower_source_runs") && values[1] === "failed")).toBe(true);
  });
});
