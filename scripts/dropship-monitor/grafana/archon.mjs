import secrets from "k6/secrets";
import { fail } from "k6";
import { evaluateHeartbeat } from "../heartbeat.mjs";
import { probe } from "./probe.mjs";

export default async function watchArchon() {
  let token;
  try {
    token = await secrets.get("g06-heartbeat");
  } catch {
    fail("G06_SECRET_UNAVAILABLE");
  }
  if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token) || /^(.{1,32})\1+$/.test(token)) {
    fail("G06_SECRET_INVALID");
  }
  // A hosted execution has no previous sample. Enforce age at receipt. The
  // stateful Node/Worker alarm also compares sequence numbers across runs.
  probe({ Authorization: "Bearer " + token },
    body => evaluateHeartbeat(body, Date.now(), null) === "HEALTHY");
}
