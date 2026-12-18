// Both contracts contain ASCII keys, booleans and integers only. k6 buffers
// the response, so this limits accepted data, not bytes downloaded by the probe.
const MAX_JSON_BYTES = 1024;

export function verifyResponse(response, validBody) {
  if (response?.status !== 200 || response.headers?.["Cache-Control"] !== "no-store" ||
      !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(response.headers["Content-Type"]) ||
      typeof response.body !== "string" || response.body.length > MAX_JSON_BYTES ||
      /[^\x09\x0a\x0d\x20-\x7e]/.test(response.body)) return false;
  let body;
  try {
    body = JSON.parse(response.body);
  } catch {
    return false;
  }
  return validBody(body) === true;
}
