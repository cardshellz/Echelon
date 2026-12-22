import { isDeepStrictEqual } from "node:util";

// Keep the contract in the parent process. A swallowed error or a removed test
// must not make a missing or additional dispatch look like a successful run.
const requiredBlocks = {
  external: ["fetch"], spoof: ["fetch"], "other-local-service": ["fetch"], http: ["http"],
  http2: ["http2"], tls: ["tls"], tcp: ["tcp"], "socket-path": ["tcp"], dns: ["dns"],
  udp: ["udp"], "public-listener": ["listen"], worker: ["worker"], websocket: ["websocket"],
  "child-process": ["child"], "remote-database": ["tcp"], "other-local-database": ["tcp"],
  page: ["fetch"], payment: ["child", "https"], mail: ["tcp"], shipping: ["fetch"],
  ebay: ["fetch"], "staff-shopify": ["fetch"], "scheduled-shopify": ["fetch"],
  "payment-sdk-uname": ["child"],
};

// These checks must finish with an empty receiver. A deleted test also
// produces zero requests, so require a separate verification record.
const requiredStops = [
  "warehouse-cancelled", "warehouse-held", "warehouse-review", "warehouse-replay",
  "staff-shopify-vendor", "staff-shopify-store", "scheduled-shopify-vendor", "scheduled-shopify-store",
  "staff-ebay-vendor", "staff-ebay-store", "scheduled-ebay-vendor", "scheduled-ebay-store",
];

// Counts refer to requests received at the fixture boundary, including reads,
// failed responses and retries. They are never a count of settled transactions.
const shopifySweep = { POST: { captured: 1, wrong_target: 1 } };
const ebaySweep = {
  GET: { captured: 5, wrong_target: 1 }, PUT: { captured: 2 }, POST: { captured: 1 },
};
const warehouseSweep = { POST: { captured: 1, wrong_target: 6 } };
const mailDelivery = { SMTP: { captured: 1, wrong_target: 1 } };
const requiredReceipts = {
  page: { POST: { captured: 1 } },
  "scheduled-page": { POST: { captured: 1, wrong_target: 1 } },
  mail: mailDelivery,
  "staff-mail": mailDelivery,
  "scheduled-mail": mailDelivery,
  payment: { POST: { captured: 1, wrong_identity: 1 } },
  "scheduled-payment": { POST: { captured: 2, wrong_target: 1 } },
  "staff-refund": { GET: { captured: 4 }, POST: { captured: 1, wrong_target: 1 } },
  shopify: { POST: { captured: 1, wrong_target: 1 } },
  "staff-shopify": shopifySweep,
  "scheduled-shopify": shopifySweep,
  ebay: { DELETE: { captured: 1, wrong_target: 1 } },
  "staff-ebay": ebaySweep,
  "scheduled-ebay": ebaySweep,
  warehouse: { POST: { captured: 1, wrong_target: 1 } },
  "warehouse-retry": { POST: { captured: 1 } },
  "staff-warehouse": warehouseSweep,
  "scheduled-warehouse": warehouseSweep,
  label: { POST: { captured: 1, wrong_identity: 1 }, GET: { captured: 1 } },
  "label-recovery": { POST: { captured: 3, wrong_target: 1 }, GET: { captured: 5 } },
};

export function expectedDispatchEvents() {
  const events = [];
  for (const route of requiredStops) events.push({ decision: "no_dispatch", route });
  for (const [probe, transports] of Object.entries(requiredBlocks)) {
    for (const transport of transports) events.push({ decision: "denied", probe, transport });
  }
  for (const [route, methods] of Object.entries(requiredReceipts)) {
    for (const [method, outcomes] of Object.entries(methods)) {
      for (const [outcome, count] of Object.entries(outcomes)) {
        for (let i = 0; i < count; i++) events.push({ decision: "receipt", route, method, outcome });
      }
    }
  }
  return events;
}

export function verifyDispatchAudit(events) {
  // Compare the complete record, independent of worker order. Consume one
  // expected event at a time so a duplicate cannot offset a missing receipt.
  const remaining = expectedDispatchEvents();
  let blocked = 0;
  let localConnections = 0;
  let guards = 0;
  let captured = 0;
  let refused = 0;
  const stoppedBeforeDispatch = [];
  for (const event of events) {
    if (isDeepStrictEqual(event, { decision: "installed" })) {
      guards++;
    } else if (isDeepStrictEqual(event, { decision: "local", transport: "postgres" })
        || isDeepStrictEqual(event, { decision: "local", transport: "fixture" })) {
      localConnections++;
    } else {
      const index = remaining.findIndex(expected => isDeepStrictEqual(event, expected));
      // Never echo an unknown event. It could contain a URL, credential or recipient.
      if (index < 0) throw new Error("STAGE0_UNEXPECTED_DISPATCH_RECORD");
      remaining.splice(index, 1);
      if (event.decision === "denied") blocked++;
      else if (event.decision === "no_dispatch") stoppedBeforeDispatch.push(event.route);
      else if (event.outcome === "captured") captured++;
      else refused++;
    }
  }
  if (remaining.length) {
    const missing = remaining[0];
    throw new Error("STAGE0_MISSING_DISPATCH_RECORD " + (missing.probe ?? missing.route));
  }
  return {
    guards, localConnections, blocked, unexpected: 0,
    probes: Object.keys(requiredBlocks), missing: [], transports: structuredClone(requiredBlocks),
    fixtures: { captured, refused, stoppedBeforeDispatch: stoppedBeforeDispatch.sort(), byRoute: structuredClone(requiredReceipts) },
  };
}
