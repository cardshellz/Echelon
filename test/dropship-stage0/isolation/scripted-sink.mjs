import { expect } from "vitest";

// This replaces only the adapter's injected fetch. No global override, network
// fallback, redirect, proxy or forwarding of request data to another process.
export function trackedSink(route, ...steps) {
  if (!globalThis.stage0Guard || process.env.DISABLE_SCHEDULERS !== "true") {
    throw new Error("STAGE0_GUARD_REQUIRED");
  }
  const decisions = [];
  return {
    async fetch(input, init) {
      const index = decisions.push("unexpected") - 1;
      const request = new Request(input, init);
      const step = steps[index];
      function record(outcome) {
        decisions[index] = outcome;
        globalThis.stage0Guard.receipt(route, request.method, outcome);
      }
      if (!step) {
        record("unexpected");
        throw new Error("STAGE0_EXTRA_REQUEST");
      }
      if (request.url !== step.url || request.method !== step.method) {
        record("wrong_target");
        throw new Error("STAGE0_WRONG_TARGET");
      }
      if (Object.entries(step.headers).some(([key, value]) => request.headers.get(key) !== value)) {
        record("wrong_identity");
        throw new Error("STAGE0_WRONG_IDENTITY");
      }
      if (step.accept && (await step.accept(request.clone())) !== true) {
        record("wrong_target");
        throw new Error("STAGE0_WRONG_TARGET");
      }
      // A timeout can follow receipt. Count the request independently of the response.
      record("captured");
      return step.reply(request);
    },
    verify(...expected) {
      expect(expected).toHaveLength(steps.length);
      expect(decisions).toEqual(expected);
      if (steps.length === 0) globalThis.stage0Guard.noDispatch(route);
    },
  };
}
