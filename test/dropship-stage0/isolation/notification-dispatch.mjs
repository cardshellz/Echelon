import { once } from "node:events";
import { createServer } from "node:http";
import { expect, it, vi } from "vitest";
import { DropshipMarketplaceSyncService } from "../../../server/modules/dropship/application/dropship-marketplace-sync-service";
import { DROPSHIP_NOTIFICATION_EVENTS } from "../../../server/modules/dropship/application/dropship-notification-events";
import { DropshipNotificationOpsService } from "../../../server/modules/dropship/application/dropship-notification-ops-service";
import { DropshipNotificationService } from "../../../server/modules/dropship/application/dropship-notification-service";
import { runLockedDropshipMarketplaceSyncBackTick } from "../../../server/modules/dropship/infrastructure/dropship-marketplace-sync-runner";
import { SmtpDropshipNotificationEmailSender } from "../../../server/modules/dropship/infrastructure/dropship-notification-email.sender";
import { registerDropshipAdminNotificationOpsRoutes } from "../../../server/modules/dropship/interfaces/http/dropship-admin-notification-ops.routes";
import { resetOmsOpsAlertStateForTests, runOmsOpsAlertCheck } from "../../../server/modules/oms/application/oms-ops-alert.service";
import { withMailSink } from "./smtp-sink.mjs";

// Keep the scheduled check and delivery code. Supply a deterministic health snapshot.
vi.mock("../../../server/modules/oms/application/ops-health.service", () => ({
  getOmsOpsHealth: async () => ({
    status: "critical", generatedAt: "2026-10-01T00:00:00Z", counts: { critical: 1, warning: 0 },
    issues: [{ severity: "critical", code: "STAGE0", count: 1, message: "Synthetic delay" }],
  }),
}));

const now = new Date("2026-10-01T00:00:00Z");
const clock = { now: () => now };
const logger = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() });

async function staffRetry(email, delivery) {
  const event = {
    notificationEventId: 88, vendor: { vendorId: 10, email }, channel: "email", status: "pending",
    title: "Stage zero retry", message: "Synthetic delay", eventType: DROPSHIP_NOTIFICATION_EVENTS.ORDER_INTAKE_STOPPED, payload: {},
  };
  const repository = {
    prepareEmailRetry: vi.fn(async () => ({ event, previousStatus: "failed" })),
    updateEmailRetryDelivery: vi.fn(async update => ({ ...event, ...update })),
  };
  const service = new DropshipNotificationOpsService({
    repository, emailSender: new SmtpDropshipNotificationEmailSender(), logger: logger(), clock,
  });
  // Invoke the registered handler after permission checks, as in the warehouse fixture.
  const app = { get: vi.fn(), post: vi.fn() };
  registerDropshipAdminNotificationOpsRoutes(app, service);
  const routes = app.post.mock.calls.filter(([path]) => path === "/api/dropship/admin/notifications/:notificationEventId/retry");
  expect(routes).toHaveLength(1);
  const response = { status: vi.fn().mockReturnThis(), json: vi.fn() };
  const idempotencyKey = "stage0:retry:88";
  await routes[0].at(-1)({
    params: { notificationEventId: "88" }, session: { user: { id: "staff-1" } },
    header: name => name === "Idempotency-Key" ? idempotencyKey : undefined,
  }, response);
  const audit = { actor: { actorType: "admin", actorId: "staff-1" }, idempotencyKey, now };
  const failureCode = delivery.status === "failed" ? "DROPSHIP_NOTIFICATION_EMAIL_SEND_FAILED" : null;
  expect(repository.prepareEmailRetry).toHaveBeenCalledExactlyOnceWith({ ...audit, notificationEventId: 88 });
  expect(repository.updateEmailRetryDelivery).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    ...audit, ...delivery, failureCode,
  }));
  expect(response.status).not.toHaveBeenCalled();
  expect(response.json).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    status: delivery.status, deliveredAt: delivery.deliveredAt, failureCode, previousStatus: "failed",
  }));
  return event.title;
}

async function scheduledNotice(email, delivery) {
  const batchKey = "ebay-sync:offer_missing:22:1-1";
  const repository = {
    listSweepStores: async () => [],
    claimNoticeBatches: async () => 1,
    listUnsentNoticeBatches: async () => [{
      batchKey, vendorId: 10, storeConnectionId: 22, kind: "offer_missing", critical: true,
      payloads: [{ listingId: 77, itemLabel: "Stage zero listing" }],
    }],
    markNoticeBatchSent: vi.fn(async () => 1),
  };
  const events = {
    send: vi.fn(async input => ({
      idempotentReplay: false,
      events: input.channels.map((channel, index) => ({
        ...input, channel, status: channel === "email" ? "pending" : "delivered", notificationEventId: 88 + index,
      })),
    })),
    getVendorContact: vi.fn(async () => ({ vendorId: 10, email })),
    updateEmailDelivery: vi.fn(async update => update),
  };
  const notifications = new DropshipNotificationService({
    repository: events, emailSender: new SmtpDropshipNotificationEmailSender(), logger: logger(), clock,
  });
  const service = new DropshipMarketplaceSyncService({ repository, notifications, clock, logger: logger() });
  const run = vi.fn(() => service.runSweepTick());
  await runLockedDropshipMarketplaceSyncBackTick({ lock: async (_id, work) => work(), run });
  expect(run).toHaveBeenCalledTimes(1);
  // "Sent" counts the notification batch, even when the email channel records a refusal.
  await expect(run.mock.results[0].value).resolves.toMatchObject({ noticesSent: 1 });
  expect(repository.markNoticeBatchSent).toHaveBeenCalledExactlyOnceWith({ batchKey, sentAt: now });
  expect(events.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    vendorId: 10, idempotencyKey: batchKey, channels: ["email", "in_app"], critical: true,
  }));
  expect(events.getVendorContact).toHaveBeenCalledExactlyOnceWith(10);
  expect(events.updateEmailDelivery).toHaveBeenCalledExactlyOnceWith(delivery);
  return "We can't find an eBay listing";
}

for (const [route, dispatch] of [["staff-mail", staffRetry], ["scheduled-mail", scheduledNotice]]) {
  it.each(["accepted", "recipient_refused"])(route + " records the local SMTP outcome (%s)", async status => {
    await withMailSink(async ({ env, recipient, receipts }) => {
      for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
      try {
        const accepted = status === "accepted";
        const title = await dispatch(accepted ? recipient : "other@stage0.invalid", {
          vendorId: 10, notificationEventId: 88, status: accepted ? "delivered" : "failed",
          deliveredAt: accepted ? now : null,
        });
        expect(receipts).toHaveLength(1);
        expect(receipts[0].status).toBe(status);
        if (accepted) {
          expect(receipts[0].data).toContain("To: " + recipient);
          expect(receipts[0].data).toContain("Subject: " + title);
        } else {
          expect(receipts[0]).not.toHaveProperty("data");
        }
      } finally {
        vi.unstubAllEnvs();
      }
    }, route);
  });
}

it("retries the scheduled OMS check after a refused page and suppresses repeats after acceptance", async () => {
  const received = [];
  const server = createServer((request, response) => {
    const accepted = request.url === "/stage0";
    globalThis.stage0Guard.receipt("scheduled-page", request.method, accepted ? "captured" : "wrong_target");
    let body = "";
    request.setEncoding("utf8");
    request.on("data", chunk => { body += chunk; });
    request.on("end", () => {
      received.push({ path: request.url, type: request.headers["content-type"], body });
      response.writeHead(accepted ? 204 : 403).end();
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  resetOmsOpsAlertStateForTests();
  vi.useFakeTimers({ now, toFake: ["Date"] });
  try {
    vi.stubEnv("DISCORD_WEBHOOK_URL", origin + "/wrong");
    vi.stubEnv("OMS_OPS_ALERT_WEBHOOK_URL", "");
    await expect(runOmsOpsAlertCheck({})).rejects.toThrow("OMS ops alert webhook returned 403");
    vi.stubEnv("OMS_OPS_ALERT_WEBHOOK_URL", origin + "/stage0");
    await expect(runOmsOpsAlertCheck({})).resolves.toMatchObject({ sent: true, signature: "STAGE0:1" });
    await expect(runOmsOpsAlertCheck({})).resolves.toMatchObject({ sent: false, reason: "cooldown" });
    expect(received.map(item => item.path)).toEqual(["/wrong", "/stage0"]);
    for (const item of received) {
      expect(item.type).toBe("application/json");
      expect(JSON.parse(item.body)).toEqual({
        content: "CRITICAL: OMS/WMS flow health is critical\nCritical count: 1; warning count: 0\n- STAGE0: 1 - Synthetic delay",
      });
    }
  } finally {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    resetOmsOpsAlertStateForTests();
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});
