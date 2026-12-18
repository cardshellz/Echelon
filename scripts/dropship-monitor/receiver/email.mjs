import { createHash } from "node:crypto";

const BODY_LIMIT = 1024;
const providerId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export function emailSender(config, request) {
  const [source, route] = config.source.split("-");
  const subject = {
    portal: "Dropship portal liveness check failed",
    watchdog: "Archon monitor heartbeat check failed",
    archon: "Archon Dropship incident requires review",
  }[source];
  return async id => {
    // Hash to bound key length even when the monitored hostname is long.
    const key = "dropship/" + createHash("sha256").update(id).digest("hex");
    const response = await request("https://api.resend.com/emails", {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(5_000),
      headers: {
        Authorization: "Bearer " + config.apiKey, "Content-Type": "application/json", "Idempotency-Key": key,
      },
      body: JSON.stringify({
        from: config.from, to: [config.owner], subject: "[P1] " + subject,
        text: [subject, "Page " + id, "Route " + route, "Check the current status. This message may be delayed.",
          source === "archon" ? "Review and acknowledge in Archon." :
            "Use the independent monitor's status command and acknowledge the active incident."].join("\n"),
      }),
    });
    if (response.status !== 200 || !/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type"))) {
      await response.body?.cancel();
      if ([401, 403].includes(response.status)) throw new Error("PROVIDER_AUTH_FAILED");
      if (response.status === 429) throw new Error("PROVIDER_THROTTLED");
      if (response.status >= 400 && response.status < 500) throw new Error("PROVIDER_REJECTED");
      return null;
    }
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response.body) {
      bytes += chunk.byteLength;
      if (bytes > BODY_LIMIT) return null;
      chunks.push(chunk);
    }
    const value = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(Buffer.concat(chunks)));
    return typeof value?.id === "string" && providerId.test(value.id) && Object.keys(value).length === 1
      ? value.id : null;
  };
}
