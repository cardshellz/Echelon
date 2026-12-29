import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildOmsOpsAlertPayload,
  buildOmsOpsAlertSignature,
  evaluateOmsOpsAlert,
  resetOmsOpsAlertStateForTests,
  sendOmsOpsAlert,
} from "../../application/oms-ops-alert.service";
import { getEbayOrderPollHeartbeat } from "../../application/ebay-order-poll-heartbeat";
import { getOmsFlowReconciliationSchedulerHeartbeat } from "../../application/oms-flow-reconciliation.service";
import { getOmsOpsAlertSchedulerHeartbeat } from "../../application/oms-ops-alert-heartbeat";
import type { OmsOpsHealthSummary } from "../../application/ops-health.service";
import { getWebhookRetryWorkerHeartbeat } from "../../application/webhook-retry.worker";
import { spyLoggerJson } from "../../../../__tests__/helpers/logger-spy";

function health(overrides: Partial<OmsOpsHealthSummary> = {}): OmsOpsHealthSummary {
  return {
    generatedAt: "2026-05-06T00:00:00.000Z",
    status: "critical",
    workers: {
      webhookRetry: getWebhookRetryWorkerHeartbeat(),
      omsFlowReconciliation: getOmsFlowReconciliationSchedulerHeartbeat(),
      omsOpsAlert: getOmsOpsAlertSchedulerHeartbeat(),
      ebayOrderPoll: getEbayOrderPollHeartbeat(),
    },
    counts: { critical: 2, warning: 1, info: 0 },
    issues: [
      {
        code: "WEBHOOK_RETRY_DEAD",
        severity: "critical",
        count: 1,
        message: "Dead retry rows need action.",
        sample: [{ id: 10 }],
      },
      {
        code: "OMS_FINAL_WMS_ACTIVE",
        severity: "critical",
        count: 1,
        message: "OMS and WMS are divergent.",
        sample: [{ oms_order_id: 20 }],
      },
      {
        code: "WEBHOOK_RETRY_DUE",
        severity: "warning",
        count: 1,
        message: "Retry row is due.",
        sample: [],
      },
    ],
    channelWriteback: {
      generatedAt: "2026-05-06T00:00:00.000Z",
      windowDays: 30,
      shipped: 0,
      complete: 0,
      missing: 0,
      masked: 0,
      partialOrders: 0,
      retrying: 0,
      dead: 0,
      byProvider: [],
      exceptions: [],
    },
    ...overrides,
  };
}

describe("oms-ops-alert.service", () => {
  beforeEach(() => {
    resetOmsOpsAlertStateForTests();
  });

  it("builds a stable signature from critical issue codes and counts", () => {
    expect(buildOmsOpsAlertSignature(health())).toBe("OMS_FINAL_WMS_ACTIVE:1|WEBHOOK_RETRY_DEAD:1");
  });

  it("does not alert when there are no critical issues", () => {
    const decision = evaluateOmsOpsAlert(health({
      status: "degraded",
      counts: { critical: 0, warning: 1, info: 0 },
      issues: [{
        code: "WEBHOOK_RETRY_DUE",
        severity: "warning",
        count: 1,
        message: "Retry row is due.",
        sample: [],
      }],
    }));

    expect(decision).toMatchObject({ shouldAlert: false, reason: "not_critical" });
  });

  it("throttles the same critical signature inside the cooldown window", async () => {
    const fetchImpl = vi.fn(async () => ({ ok: true, status: 204 })) as unknown as typeof fetch;

    const first = await sendOmsOpsAlert(health(), {
      webhookUrl: "https://example.test/webhook",
      fetchImpl,
      nowMs: 1000,
      cooldownMs: 60_000,
    });
    const second = await sendOmsOpsAlert(health(), {
      webhookUrl: "https://example.test/webhook",
      fetchImpl,
      nowMs: 2000,
      cooldownMs: 60_000,
    });

    expect(first.sent).toBe(true);
    expect(second).toMatchObject({ sent: false, reason: "cooldown" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("does not clear a prior masked shipment alert during an unavailable observation", async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 204 }));
    const masked = { code: "CHANNEL_WRITEBACK_MASKED_SPLIT", severity: "critical" as const, count: 1, message: "masked", sample: [] };
    const unavailable = { code: "CHANNEL_WRITEBACK_HEALTH_UNAVAILABLE", severity: "critical" as const, count: 1, message: "unknown", sample: [] };
    const send = (time: number, issues: OmsOpsHealthSummary["issues"], missing = false) =>
      sendOmsOpsAlert(health({ generatedAt: new Date(time).toISOString(), issues,
        ...(missing ? { channelWriteback: null } : {}) }), {
        webhookUrl: "https://example.test/webhook", fetchImpl, nowMs: time, cooldownMs: 60_000,
      });
    expect((await send(1000, [masked])).sent).toBe(true);
    expect((await send(2000, [unavailable], true)).sent).toBe(true);
    await send(3000, [unavailable], true);
    expect((await send(4000, [masked])).sent).toBe(false);
    await send(5000, []);
    await send(6000, []);
    expect((await send(7000, [masked])).sent).toBe(true);
  });

  it("does not clear a prior canonical package alert during an unavailable observation", async () => {
    const fetchImpl = vi.fn(async () => new Response(null, {status:204}));
    const debt = {code:"CANONICAL_WRITEBACK_NEEDS_REVIEW",severity:"critical" as const,count:1,message:"unconfirmed",sample:[]};
    const unavailable = {code:"CANONICAL_WRITEBACK_HEALTH_UNAVAILABLE",severity:"critical" as const,count:1,message:"unknown",sample:[]};
    const complete: NonNullable<OmsOpsHealthSummary["canonicalWriteback"]> = {windowDays:14,scope:"directly_identified_canonical_only",unresolvedIdentityItems:0,scopes:0,complete:0,unconfirmed:0,retrying:0,dead:0,review:0,missing:0,exceptions:[]};
    const send = (time:number, issues:OmsOpsHealthSummary["issues"], missing=false) => sendOmsOpsAlert(health({
      generatedAt:new Date(time).toISOString(),issues,canonicalWriteback:missing?null:complete,
    }), {webhookUrl:"https://example.test/webhook",fetchImpl,nowMs:time,cooldownMs:60_000});
    expect((await send(1000,[debt])).sent).toBe(true);
    expect((await send(2000,[unavailable],true)).sent).toBe(true);
    await send(3000,[unavailable],true);
    expect((await send(4000,[debt])).sent).toBe(false);
    await send(5000,[]);
    await send(6000,[]);
    expect((await send(7000,[debt])).sent).toBe(true);
  });

  it("sends a Discord-compatible payload for critical health", async () => {
    const fetchImpl = vi.fn(async () => ({ ok: true, status: 204 })) as unknown as typeof fetch;

    const result = await sendOmsOpsAlert(health(), {
      webhookUrl: "https://example.test/webhook",
      fetchImpl,
      nowMs: 1000,
    });

    expect(result.sent).toBe(true);
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://example.test/webhook",
      expect.objectContaining({
        method: "POST",
        headers: { "Content-Type": "application/json" },
      }),
    );
    const body = JSON.parse(String((fetchImpl as any).mock.calls[0][1].body));
    expect(body.content).toContain("CRITICAL: OMS/WMS flow health is critical");
    expect(body.content).toContain("WEBHOOK_RETRY_DEAD");
  });

  it("keeps changing counts together and rearms a cause only on distinct clear observations", async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 204 }));
    const send = (time: number, count: number) => {
      const [first, other] = health().issues;
      return sendOmsOpsAlert(health({
        generatedAt: new Date(time).toISOString(),
        issues: count ? [{ ...first, count }, other] : [other],
      }), { nowMs: time, webhookUrl: "https://fixture.invalid", fetchImpl });
    };
    expect((await send(1000, 1)).sent).toBe(true);
    expect((await send(2000, 2)).sent).toBe(false);
    await send(3000, 0);
    await send(3000, 0);
    expect((await send(4000, 1)).sent).toBe(false);
    await send(5000, 0);
    await send(6000, 0);
    expect((await send(7000, 1)).sent).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("coalesces concurrent identical sends and does not mark failed delivery as accepted", async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    const send = () => sendOmsOpsAlert(health(), {
      nowMs: 1_000, webhookUrl: "https://fixture.invalid", fetchImpl,
    });
    await expect(send()).rejects.toThrow("503");
    const pair = await Promise.all([send(), send()]);
    expect(pair.filter(result => result.sent)).toHaveLength(1);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("does not consume cooldown when webhook configuration is missing", async () => {
    const warn = spyLoggerJson("warn");
    const missing = await sendOmsOpsAlert(health(), {
      webhookUrl: null,
      nowMs: 1000,
      cooldownMs: 60_000,
    });
    const fetchImpl = vi.fn(async () => ({ ok: true, status: 204 })) as unknown as typeof fetch;
    const configured = await sendOmsOpsAlert(health(), {
      webhookUrl: "https://example.test/webhook",
      fetchImpl,
      nowMs: 2000,
      cooldownMs: 60_000,
    });

    expect(missing).toMatchObject({ sent: false, reason: "webhook_not_configured" });
    expect(configured.sent).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("WEBHOOK_RETRY_DEAD"));
    warn.mockRestore();
  });

  it("includes a compact critical issue summary in the payload", () => {
    const payload = buildOmsOpsAlertPayload(health(), health().issues.filter((issue) => issue.severity === "critical"));

    expect(payload.content).toContain("Critical count: 2");
    expect(payload.content).toContain("Sample:");
  });
});
