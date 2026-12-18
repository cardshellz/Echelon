import { expect } from "vitest";

// This replaces only the adapter's injected fetch. No global override, network
// fallback, redirect, proxy or forwarding of request data to another process.
export function scriptedSink(...steps) {
  if (!globalThis.stage0Guard || process.env.DISABLE_SCHEDULERS !== "true") {
    throw new Error("STAGE0_GUARD_REQUIRED");
  }
  const decisions = [];
  return {
    async fetch(input, init) {
      const index = decisions.push("unexpected") - 1;
      const request = new Request(input, init);
      const step = steps[index];
      if (!step) throw new Error("STAGE0_EXTRA_REQUEST");
      if (request.url !== step.url || request.method !== step.method) {
        decisions[index] = "wrong_target";
        throw new Error("STAGE0_WRONG_TARGET");
      }
      if (Object.entries(step.headers).some(([key, value]) => request.headers.get(key) !== value)) {
        decisions[index] = "wrong_identity";
        throw new Error("STAGE0_WRONG_IDENTITY");
      }
      const response = await step.reply(request);
      decisions[index] = "captured";
      return response;
    },
    verify(...expected) {
      expect(expected).toHaveLength(steps.length);
      expect(decisions).toEqual(expected);
    },
  };
}
