import { withWritebackObserver } from "../fixtures/writeback-observer-db";
import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import {
  dropshipTrackingNotSentCountSql,
  dropshipTrackingNotSentSampleSql,
} from "../../application/channel-writeback.service";
import { FLOW_ISSUES, getFlowBucketSamples, getFlowWaterfall } from "../../application/flow-waterfall.service";

const FLOW_WATERFALL_SRC = readFileSync(
  resolve(__dirname, "../../application/flow-waterfall.service.ts"),
  "utf-8",
);

// Pure unit test: a fake db whose .transaction runs the callback with a fake tx
// whose every query returns count 0 — so no database is required (mirrors
// ops-health.service.test.ts). getFlowWaterfall runs entirely inside ONE
// read-only db.transaction, so the fake must provide .transaction, not .execute.
function fakeDb() {
  const execute = async () => ({ rows: [{ count: 0 }] });
  return { transaction: async (fn: (tx: any) => any) => fn(withWritebackObserver({ execute })) };
}

describe("getFlowWaterfall", () => {
  it("composes a read-only funnel view and tags each issue with a funnel stage", async () => {
    const result = await getFlowWaterfall(fakeDb(), { windowDays: 14 });

    expect(result.windowDays).toBe(14);
    expect(typeof result.funnel.sourceObserved).toBe("number");
    expect(typeof result.funnel.entered).toBe("number");
    expect(typeof result.funnel.shipped).toBe("number");
    expect(typeof result.funnel.trackingConfirmed).toBe("number");
    expect(result.channelWriteback).toBeDefined();
    expect(typeof result.channelWriteback?.missing).toBe("number");
    expect(Array.isArray(result.issues)).toBe(true);
    expect(result.health).toBeDefined();
    expect(typeof result.health.status).toBe("string");

    // Intake model documents the asymmetry: eBay poll-primary, Shopify webhook-primary.
    const byProvider = Object.fromEntries(result.intakeModel.map((m) => [m.provider, m]));
    expect(byProvider.ebay?.model).toBe("poll-primary");
    expect(byProvider.shopify?.model).toBe("webhook-primary");

    // Every surfaced exception is tagged with the funnel stage it drops out of.
    for (const issue of result.issues) {
      expect(typeof issue.stage).toBe("string");
    }
  });

  it("uses exactly one missed-pick count statement and refuses missing partition evidence", async () => {
    const execute = vi.fn(async (_query: unknown) => ({ rows: [{ count: 0 }] }));
    const observePickCorrections = vi.fn(() => ({ rows: [{ picker: 2, inventory: 3, cancelled: 1 }] }));
    const db = { transaction: async (fn: (tx: any) => any) => fn(withWritebackObserver({ execute }, undefined, undefined, observePickCorrections)) };
    const result = await getFlowWaterfall(db);
    expect(observePickCorrections).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls.map(([query]) => JSON.stringify(query)).filter(text => text.includes("FROM wms.pick_corrections c"))).toHaveLength(0);
    expect(result.issues.filter(issue => issue.code.startsWith("PICK_CORRECTION_")).map(issue => [issue.code, issue.count])).toEqual([
      ["PICK_CORRECTION_PICKER_ACTION_REQUIRED", 2],
      ["PICK_CORRECTION_CANCELLED_ORDER_REVIEW", 1],
      ["PICK_CORRECTION_INVENTORY_BLOCKED", 3],
    ]);
    const missing = { transaction: async (fn: (tx: any) => any) => fn(withWritebackObserver({ execute }, undefined, undefined, () => ({ rows: [] }))) };
    await expect(getFlowWaterfall(missing)).rejects.toThrow("Missed-pick bucket counts are unavailable");
  });

  it("defaults to a 30-day window when none is provided", async () => {
    const result = await getFlowWaterfall(fakeDb());
    expect(result.windowDays).toBe(30);
  });

  it("keeps ship-by performance outside the technical exception registry", () => {
    expect(FLOW_WATERFALL_SRC).not.toContain('code: "SLA_BREACHED"');
    expect(FLOW_WATERFALL_SRC).toContain("const slaBreached = num");
    expect(FLOW_WATERFALL_SRC).toContain("sla: { breached: slaBreached, sample: [] }");
  });
  it('surfaces failed per-order label recovery without treating a healthy discovery cursor as completion', () => {
    const issue = FLOW_WATERFALL_SRC.slice(FLOW_WATERFALL_SRC.indexOf('code: "SHIPSTATION_LABEL_RECOVERY_BLOCKED"'), FLOW_WATERFALL_SRC.indexOf('code: "SHOPIFY_RECOVERY_UNHEALTHY"'));
    expect(issue).toContain('oms.shipstation_label_recovery_work');
    expect(issue).toContain("state = 'review'");
    expect(issue).toContain('shipstation_order_id');
    expect(issue).toContain('tracking_number');
    expect(issue).toContain('LIMIT 50');
  });

  it("keeps the OMS primary key indexable when correlating WMS orders", () => {
    expect(FLOW_WATERFALL_SRC).toContain("wmsOmsOrderLinkSql");
    expect(FLOW_WATERFALL_SRC).not.toContain("oo.id::text");
    expect(FLOW_WATERFALL_SRC).not.toContain("wo.source_table_id = oo.id::text");
  });

  it("retains the other funnel results and labels timed-out writeback evidence unknown", async () => {
    const execute = vi.fn(async () => ({ rows: [{ count: 0 }] }));
    const db = { transaction: async (fn: (tx: any) => any) => fn(withWritebackObserver({ execute }, () => {
      throw Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" });
    })) };
    const result = await getFlowWaterfall(db);
    expect(result.channelWriteback).toBeNull();
    expect(result.health.status).toBe("critical");
    expect(result.issues).toContainEqual(expect.objectContaining({ code: "CHANNEL_WRITEBACK_HEALTH_UNAVAILABLE", count: 1 }));
    expect(result.funnel.entered).toBe(0);
  });

  it("identifies the monitor query when a snapshot statement times out", async () => {
    const execute = vi.fn(async (query: any) => {
      const text = JSON.stringify(query);
      if (
        text.includes("warehouse_status IN ('ready','in_progress','ready_to_ship')")
        && text.includes("NOT EXISTS")
      ) {
        throw Object.assign(new Error("canceling statement due to statement timeout"), {
          code: "57014",
        });
      }
      return { rows: [{ count: 0 }] };
    });
    const db = { transaction: async (fn: (tx: any) => any) => fn(withWritebackObserver({ execute })) };

    await expect(getFlowWaterfall(db)).rejects.toMatchObject({
      code: "57014",
      message: expect.stringContaining(
        'Control Tower flow query "issue:WMS_READY_WITHOUT_SHIPMENT" failed',
      ),
    });
  });

  it("surfaces physical orders from any channel that did not reach OMS", () => {
    const start = FLOW_WATERFALL_SRC.indexOf('code: "CHANNEL_ORDER_MISSING_OMS"');
    const end = FLOW_WATERFALL_SRC.indexOf("\n  },", start);
    const issueBlock = FLOW_WATERFALL_SRC.slice(start, end);

    expect(issueBlock).toContain("oms.channel_order_intakes");
    expect(issueBlock).toContain("intake.source_observed_at < NOW() - INTERVAL '10 minutes'");
    expect(issueBlock).toContain("intake.is_shippable IS TRUE");
    expect(issueBlock).toContain("NOT ${CHANNEL_INTAKE_HAS_OMS_ORDER}");
    expect(issueBlock).not.toContain("provider = 'shopify'");
  });

  it("derives intake funnel state from canonical OMS identity, not only the cached FK", () => {
    const authorityBlock = FLOW_WATERFALL_SRC.slice(
      FLOW_WATERFALL_SRC.indexOf("const CHANNEL_INTAKE_HAS_OMS_ORDER"),
      FLOW_WATERFALL_SRC.indexOf("const DEAD_LETTER_REASON_CODE"),
    );
    const intakeSummaryBlock = FLOW_WATERFALL_SRC.slice(
      FLOW_WATERFALL_SRC.indexOf("const channelIntake"),
      FLOW_WATERFALL_SRC.indexOf("const sourceObserved"),
    );

    expect(authorityBlock).toContain("matched_order.external_order_id = intake.external_order_id");
    expect(authorityBlock).toContain("matched_order.channel_id = intake.channel_id");
    expect(authorityBlock).toContain("LOWER(matched_channel.provider) = LOWER(intake.provider)");
    expect(authorityBlock).toContain("intake.channel_id IS NULL");
    expect(authorityBlock).toContain("AND 1 = (");
    expect(intakeSummaryBlock).toContain("${CHANNEL_INTAKE_HAS_OMS_ORDER}");
    expect(intakeSummaryBlock).not.toContain("intake.oms_order_id IS NULL");
  });

  it("reports a stale or failed Shopify recovery sweep independently of order gaps", () => {
    const start = FLOW_WATERFALL_SRC.indexOf('code: "SHOPIFY_RECOVERY_UNHEALTHY"');
    const end = FLOW_WATERFALL_SRC.indexOf("\n  },", start);
    const issueBlock = FLOW_WATERFALL_SRC.slice(start, end);

    expect(issueBlock).toContain("last_run_at < NOW() - INTERVAL '30 minutes'");
    expect(issueBlock).toContain("checkpoint.last_error IS NOT NULL");
    expect(issueBlock).toContain("checkpoint.consecutive_failures > 0");
  });

  it("surfaces failed or stalled void discovery in the existing Operations Tower", () => {
    const start = FLOW_WATERFALL_SRC.indexOf('code: "SHIPSTATION_VOID_RECONCILIATION_UNHEALTHY"');
    const issueBlock = FLOW_WATERFALL_SRC.slice(start, FLOW_WATERFALL_SRC.indexOf("\n  },", start));
    expect(issueBlock).toContain("oms.shipstation_label_reconciliation_checkpoint");
    expect(issueBlock).toContain("consecutive_failures > 0");
    expect(issueBlock).toContain("completed_through < NOW() - INTERVAL '30 minutes'");
    expect(issueBlock).toContain("last_error_code");
  });

  it("alerts when the Shopify source-to-raw reconciliation checkpoint is stale", () => {
    const start = FLOW_WATERFALL_SRC.indexOf('code: "SHOPIFY_SOURCE_RECONCILIATION_UNHEALTHY"');
    const end = FLOW_WATERFALL_SRC.indexOf("\n  },", start);
    const issueBlock = FLOW_WATERFALL_SRC.slice(start, end);

    expect(issueBlock).toContain("warehouse.echelon_settings");
    expect(issueBlock).toContain("shopify_reconciliation_last_check");
    expect(issueBlock).toContain("MAX(updated_at) < NOW() - INTERVAL '30 minutes'");
  });

  it("alerts when the poll-primary eBay intake safety net is unhealthy", () => {
    const start = FLOW_WATERFALL_SRC.indexOf('code: "EBAY_ORDER_POLL_UNHEALTHY"');
    const end = FLOW_WATERFALL_SRC.indexOf("\n  },", start);
    const issueBlock = FLOW_WATERFALL_SRC.slice(start, end);

    expect(issueBlock).toContain("oms.ebay_order_poll_checkpoints");
    expect(issueBlock).toContain('message: "eBay order intake poll is unhealthy"');
    expect(issueBlock).toContain("last_success_at < NOW() - INTERVAL '15 minutes'");
    expect(issueBlock).toContain("checkpoint.last_error IS NOT NULL");
    expect(issueBlock).toContain("checkpoint.consecutive_failures > 0");
  });

  it("does not claim the Shopify recovery sweep is active when disabled", async () => {
    const previous = process.env.SYNC_RECOVERY_SCHEDULER_DISABLED;
    process.env.SYNC_RECOVERY_SCHEDULER_DISABLED = "true";
    try {
      const result = await getFlowWaterfall(fakeDb());
      const shopify = result.intakeModel.find((entry) => entry.provider === "shopify");
      expect(shopify?.note).toContain("recovery sweep is disabled");
    } finally {
      if (previous === undefined) delete process.env.SYNC_RECOVERY_SCHEDULER_DISABLED;
      else process.env.SYNC_RECOVERY_SCHEDULER_DISABLED = previous;
    }
  });

  it("exposes a canonical paid replay source for paid orders missing WMS", () => {
    const start = FLOW_WATERFALL_SRC.indexOf('code: "OMS_PAID_WITHOUT_WMS"');
    const end = FLOW_WATERFALL_SRC.indexOf('\n  },', start);
    const issueBlock = FLOW_WATERFALL_SRC.slice(start, end);

    expect(issueBlock).toContain("oo.id AS oms_order_id");
    expect(issueBlock).toContain("paid_inbox.id AS _replay_source_inbox_id");
    expect(issueBlock).toContain("wi.topic = 'orders/paid'");
    expect(issueBlock).toContain("wi.status = 'succeeded'");
  });

  it("detects paid line authority and materialization gaps after the intake window", () => {
    const start = FLOW_WATERFALL_SRC.indexOf(
      'code: "OMS_LINE_AUTHORITY_MATERIALIZATION_GAP"',
    );
    const end = FLOW_WATERFALL_SRC.indexOf("\n  },", start);
    const issueBlock = FLOW_WATERFALL_SRC.slice(start, end);

    expect(issueBlock).toContain("oo.created_at < NOW() - INTERVAL '15 minutes'");
    expect(issueBlock).toContain(
      "COALESCE(ol.authorization_status, 'seen') <> 'authorized'",
    );
    expect(issueBlock).toContain("ol.authority_fulfillable_quantity");
    expect(issueBlock).toContain("ol.wms_materialized_quantity");
    expect(issueBlock).toContain('remediation: "MANUAL_REVIEW"');
    expect(issueBlock).toContain("replaySafe: false");
  });

  it("only counts non-terminal WMS jobs as duplicate picking", () => {
    const start = FLOW_WATERFALL_SRC.indexOf('code: "OMS_DOUBLE_PICKING"');
    const end = FLOW_WATERFALL_SRC.indexOf("\n  },", start);
    const issueBlock = FLOW_WATERFALL_SRC.slice(start, end);

    expect(issueBlock).toContain(
      "wo.warehouse_status NOT IN ('shipped', 'cancelled', 'completed')",
    );
    expect(issueBlock).toContain("wo.completed_at IS NULL");
  });

  it("returns durable paid replay activity with the current exception rows", async () => {
    const replay = {
      oms_order_id: "255347",
      order_number: "#60237",
      retry_id: 116708,
      queue_status: "success",
      outcome: "succeeded",
      attempts: 0,
      wms_order_id: 205426,
      warehouse_status: "ready",
    };
    const execute = vi.fn()
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ oms_order_id: "255999" }] })
      .mockResolvedValueOnce({ rows: [replay] });
    const db = { transaction: async (fn: (tx: any) => any) => fn(withWritebackObserver({ execute })) };

    const result = await getFlowBucketSamples(db, "OMS_PAID_WITHOUT_WMS");

    expect(result.rows).toEqual([{ oms_order_id: "255999" }]);
    expect(result.replayActivity).toEqual([replay]);
    expect(execute).toHaveBeenCalledTimes(4);
  });

  it("derives paid replay outcomes from the audit, queue, and WMS records", () => {
    const activityBlock = FLOW_WATERFALL_SRC.slice(
      FLOW_WATERFALL_SRC.indexOf("async function getPaidReplayActivity"),
      FLOW_WATERFALL_SRC.indexOf("export async function getFlowWaterfall"),
    );

    expect(activityBlock).toContain("flow_reconciliation_remediated");
    expect(activityBlock).toContain("e.details->>'retryQueueId'");
    expect(activityBlock).toContain("q.status = 'pending' AND q.attempts = 0 THEN 'queued'");
    expect(activityBlock).toContain("q.status = 'success' AND wo.id IS NOT NULL THEN 'succeeded'");
    expect(activityBlock).toContain("q.status = 'success' THEN 'unresolved'");
  });

  it("keeps stale tracking detection shipment-scoped", () => {
    const staleBlock = FLOW_WATERFALL_SRC.slice(
      FLOW_WATERFALL_SRC.indexOf('code: "CHANNEL_TRACKING_STALE"'),
      FLOW_WATERFALL_SRC.indexOf("\n  },", FLOW_WATERFALL_SRC.indexOf('code: "CHANNEL_TRACKING_STALE"')),
    );

    expect(staleBlock).toContain("wmsShipmentId");
    expect(staleBlock).toContain("latest_push");
    expect(staleBlock).not.toContain("DISTINCT ON (e.order_id)");
  });

  it("counts only unresolved unmapped physical shipments and deduplicates legacy flags", () => {
    const start = FLOW_WATERFALL_SRC.indexOf('code: "UNMAPPED_ENGINE_SPLIT"');
    const end = FLOW_WATERFALL_SRC.indexOf("\n  },", start);
    const issueBlock = FLOW_WATERFALL_SRC.slice(start, end);

    expect(issueBlock).toContain("COALESCE(os.requires_review, false) = true");
    expect(issueBlock).toContain("SHIPSTATION_LEGACY_UNMAPPED_SPLIT_REASON");
    expect(issueBlock).toContain("SHIPSTATION_UNMAPPED_PHYSICAL_RULE");
    expect(issueBlock).toContain("exception.status IN ('open', 'acknowledged')");
    expect(issueBlock).toContain("exception.classification <> 'historical_ignore'");
    expect(issueBlock).toContain("UNION");
    expect(issueBlock).toContain("PARTITION BY unresolved.entity_key");
    expect(issueBlock).not.toContain("review_reason LIKE '%split_items_unmapped%'");
  });

  it("hides a pending reship shell when its unmapped provider exception owns the work", () => {
    const start = FLOW_WATERFALL_SRC.indexOf('code: "SHIPMENT_REQUIRES_REVIEW"');
    const end = FLOW_WATERFALL_SRC.indexOf("\n  },", start);
    const issueBlock = FLOW_WATERFALL_SRC.slice(start, end);

    expect(issueBlock).toContain("PAIRED_UNMAPPED_RESHIP_SHELL_EXCLUSION");
    expect(FLOW_WATERFALL_SRC).toContain("shipstation_reship_adoption_pending");
    expect(FLOW_WATERFALL_SRC).toContain("SHIPSTATION_UNMAPPED_PHYSICAL_RULE");
    expect(FLOW_WATERFALL_SRC).toContain("os.external_fulfillment_id =");
  });

  it("classifies known production dead-letter signatures without depending on legacy topic names", () => {
    const taxonomyBlock = FLOW_WATERFALL_SRC.slice(
      FLOW_WATERFALL_SRC.indexOf("const DEAD_LETTER_REASON_CODE"),
      FLOW_WATERFALL_SRC.indexOf("const DEAD_LETTER_LABELS"),
    );

    expect(taxonomyBlock).toContain("rq.last_error LIKE '%no items with positive quantity%' THEN 'SHOPIFY_PUSH_NO_POSITIVE_QTY'");
    expect(taxonomyBlock).toContain("rq.last_error LIKE '%no fulfillment-order line item%' THEN 'SHOPIFY_PUSH_SKU_NOT_ON_FO'");
    expect(taxonomyBlock).toContain("rq.last_error LIKE '%fulfillment push returned false%' THEN 'CHANNEL_PUSH_RETURNED_FALSE'");
    expect(taxonomyBlock).toContain("THEN 'EBAY_FULFILLMENT_VERIFY_CONFLICT'");
    expect(taxonomyBlock).toContain("returned success but fulfillment was not readable after verification");
    expect(taxonomyBlock).toContain("rq.last_error LIKE '%status ''cancelled'' is not pushable%' THEN 'SHIPMENT_NOT_PUSHABLE_CANCELLED'");
    expect(taxonomyBlock).not.toContain("rq.topic = 'shopify_fulfillment_push' AND rq.last_error LIKE '%no items with positive quantity%'");
    expect(taxonomyBlock).not.toContain("rq.topic = 'shopify_fulfillment_push' AND rq.last_error LIKE '%no fulfillment-order line item%'");
  });

  it("counts dead-letter monitor matches as scoped work items inside the selected window", () => {
    const deadLetterBlock = FLOW_WATERFALL_SRC.slice(
      FLOW_WATERFALL_SRC.indexOf("const deadLetterCount"),
      FLOW_WATERFALL_SRC.indexOf("export const FLOW_ISSUES"),
    );
    const groupedPassBlock = FLOW_WATERFALL_SRC.slice(
      FLOW_WATERFALL_SRC.indexOf("const dlRows"),
      FLOW_WATERFALL_SRC.indexOf("const dlMap"),
    );

    expect(deadLetterBlock).toContain("DEAD_LETTER_SCOPE_KEY");
    expect(deadLetterBlock).toContain("DEAD_LETTER_OBSERVED_AT");
    expect(deadLetterBlock).toContain("AND ${DEAD_LETTER_OBSERVED_AT} > ${win}");
    expect(deadLetterBlock).toContain("COUNT(*)::int AS retry_row_count");
    expect(deadLetterBlock).toContain("retry_ids");
    expect(groupedPassBlock).toContain("dead_retry_scopes");
    expect(groupedPassBlock).toContain("GROUP BY 1, 2");
    expect(groupedPassBlock).toContain("FROM dead_retry_scopes");
  });
});

describe("dropship tracking on the Flow Monitor", () => {
  const dialect = new PgDialect();
  const render = (query: any) => {
    const { sql: text, params } = dialect.sqlToQuery(query);
    return JSON.stringify({ text, params });
  };
  // The same window expression getFlowWaterfall and getFlowBucketSamples build.
  const windowOf = (days: number) => sql`NOW() - make_interval(days => ${days})`;
  const notSentIssue = () => {
    const issue = FLOW_ISSUES.find((entry) => entry.code === "DROPSHIP_TRACKING_NOT_SENT");
    if (!issue) throw new Error("DROPSHIP_TRACKING_NOT_SENT is not registered");
    return issue;
  };

  it("lists shipped dropship packages without vendor-store tracking under Channel updated, with no replay", () => {
    const issue = notSentIssue();

    expect(issue).toMatchObject({
      kind: "stuck",
      stage: "writeback",
      severity: "critical",
      remediation: "MANUAL_REVIEW",
      replaySafe: false,
    });
    // One query shape for the Flow Monitor and ops health: the registry entry
    // runs the shared builders, the sample capped at 50 like its neighbours.
    expect(render(issue.count(windowOf(30)))).toBe(render(dropshipTrackingNotSentCountSql(windowOf(30))));
    expect(render(issue.sample(windowOf(30)))).toBe(render(dropshipTrackingNotSentSampleSql(windowOf(30), 50)));
  });

  it("surfaces the issue count and adds written-back dropship orders to tracking confirmed", async () => {
    const notSentCount = render(dropshipTrackingNotSentCountSql(windowOf(14)));
    const execute = vi.fn(async (query: any) => {
      const rendered = render(query);
      if (rendered === notSentCount) return { rows: [{ count: 4 }] };
      if (rendered.includes("shipped_dropship_orders")) return { rows: [{ count: 2 }] };
      if (rendered.includes("WITH shipped_orders AS") && rendered.includes("all_shipments_written")) {
        return { rows: [{ count: 3 }] };
      }
      return { rows: [{ count: 0 }] };
    });
    const db = { transaction: async (fn: (tx: any) => any) => fn(withWritebackObserver({ execute })) };

    const result = await getFlowWaterfall(db, { windowDays: 14 });

    // 3 Shopify/eBay orders + 2 dropship orders; neither query counts the other's channel.
    expect(result.funnel.trackingConfirmed).toBe(5);
    expect(result.issues).toContainEqual(expect.objectContaining({
      code: "DROPSHIP_TRACKING_NOT_SENT",
      stage: "writeback",
      severity: "critical",
      count: 4,
      replaySafe: false,
    }));
  });

  it("counts a dropship order as confirmed only once every shipped dropship package is written back", () => {
    const start = FLOW_WATERFALL_SRC.indexOf("const dropshipTrackingConfirmed");
    const block = FLOW_WATERFALL_SRC.slice(start, FLOW_WATERFALL_SRC.indexOf("`));", start));

    expect(block).toContain("BOOL_AND(${DROPSHIP_PACKAGE_WRITTEN_BACK}) AS all_packages_written");
    expect(block).toContain("AND ${SHIPPED_DROPSHIP_PACKAGE}");
    expect(block).toContain("oo.ordered_at > ${win}");
    expect(block).toContain("${PHYSICAL_OMS_ORDER}");
    expect(block).toContain("WHERE all_packages_written");
  });

  it("returns the evidence rows from the shared sample query", async () => {
    const sampleQuery = render(dropshipTrackingNotSentSampleSql(windowOf(30), 50));
    const row = {
      shipment_id: 18582,
      oms_order_id: 1013417,
      order_number: "11-11111-11111",
      wms_order_number: "22039",
      command_status: "none",
    };
    const execute = vi.fn(async (query: any) => (
      render(query) === sampleQuery ? { rows: [row] } : { rows: [] }
    ));
    const db = { transaction: async (fn: (tx: any) => any) => fn(withWritebackObserver({ execute })) };

    const result = await getFlowBucketSamples(db, "DROPSHIP_TRACKING_NOT_SENT");

    expect(result.rows).toEqual([row]);
    expect(result.replayActivity).toEqual([]);
  });
});
