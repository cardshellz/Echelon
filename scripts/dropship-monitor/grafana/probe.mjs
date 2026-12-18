import http from "k6/http";
import { check, fail } from "k6";
import { verifyResponse } from "./response.mjs";

export function probe(headers, validBody) {
  let passed = false;
  try {
    const response = http.get(__G06_TARGET__, {
      redirects: 0, timeout: "5s", responseType: "text", headers,
    });
    passed = verifyResponse(response, validBody);
  } catch {
    fail("G06_TRANSPORT_FAILURE");
  }
  if (!check(passed, { "g06-valid-response": value => value === true })) {
    fail("G06_PROBE_FAILED");
  }
}
