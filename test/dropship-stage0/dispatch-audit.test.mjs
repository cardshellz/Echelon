import { strict as assert } from "node:assert";
import test from "node:test";
import { expectedDispatchEvents, verifyDispatchAudit } from "../../scripts/dropship-stage0/dispatch-audit.mjs";

test("reconciles staff, scheduled and direct receipts independently of execution order", () => {
  const input = [
    { decision: "installed" }, { decision: "local", transport: "fixture" },
    ...expectedDispatchEvents().reverse(), { decision: "local", transport: "postgres" },
  ];
  const result = verifyDispatchAudit(input);
  assert.equal(result.guards, 1);
  assert.equal(result.localConnections, 2);
  assert.equal(result.blocked, 25);
  assert.equal(result.unexpected, 0);
  const { byRoute } = result.fixtures;
  assert.deepEqual(byRoute["scheduled-page"].POST, { captured: 1, wrong_target: 1 });
  assert.deepEqual(byRoute["staff-refund"].POST, { captured: 1, wrong_target: 1 });
  assert.deepEqual(byRoute["scheduled-payment"].POST, { captured: 2, wrong_target: 1 });
  for (const source of ["staff", "scheduled"]) {
    assert.deepEqual(byRoute[source + "-warehouse"].POST, { captured: 1, wrong_target: 6 });
    assert.deepEqual(byRoute[source + "-mail"].SMTP, { captured: 1, wrong_target: 1 });
    assert.deepEqual(byRoute[source + "-shopify"].POST, { captured: 1, wrong_target: 1 });
    assert.deepEqual(byRoute[source + "-ebay"].GET, { captured: 5, wrong_target: 1 });
  }
  assert.equal(result.fixtures.refused, 28);
  assert.equal(result.fixtures.captured, 47);
  assert.equal(result.fixtures.stoppedBeforeDispatch.length, 12);
  assert.ok(result.fixtures.stoppedBeforeDispatch.includes("scheduled-ebay-vendor"));
});

test("a deleted probe or a duplicate request cannot pass even if the caller handled the error", () => {
  const events = expectedDispatchEvents();
  for (const [index, event] of events.entries()) {
    assert.throws(() => verifyDispatchAudit(events.toSpliced(index, 1)), /STAGE0_MISSING_DISPATCH_RECORD/);
    assert.throws(() => verifyDispatchAudit([...events, event]), /STAGE0_UNEXPECTED_DISPATCH_RECORD/);
  }
});

test("equal totals cannot hide the wrong worker, method, transport or delivery outcome", () => {
  const events = expectedDispatchEvents();
  const changes = [
    [event => event.route === "staff-ebay-store", { route: "staff-ebay-vendor" }],
    [event => event.route === "staff-warehouse", { route: "scheduled-warehouse" }],
    [event => event.route === "scheduled-mail", { route: "staff-mail" }],
    [event => event.route === "scheduled-page", { route: "page" }],
    [event => event.route === "staff-refund" && event.method === "GET", { method: "POST" }],
    [event => event.probe === "payment" && event.transport === "https", { transport: "child" }],
    [event => event.probe === "scheduled-shopify", { probe: "staff-shopify" }],
    [event => event.route === "payment" && event.outcome === "wrong_identity", { outcome: "captured" }],
  ];
  for (const [find, patch] of changes) {
    const index = events.findIndex(find);
    assert.ok(index >= 0);
    const changed = events.toSpliced(index, 1, { ...events[index], ...patch });
    assert.throws(() => verifyDispatchAudit(changed), /STAGE0_UNEXPECTED_DISPATCH_RECORD/);
  }
});

test("rejects unrecognized events without disclosing an input value", () => {
  for (const event of [
    null, { decision: "denied", probe: null, transport: "fetch" },
    { decision: "local", transport: "smtp" }, { decision: "installed", token: "private-test-value" },
    { decision: "receipt", route: "private-test-value", method: "POST", outcome: "captured" },
  ]) {
    assert.throws(() => verifyDispatchAudit([event]), { message: "STAGE0_UNEXPECTED_DISPATCH_RECORD" });
  }
});
