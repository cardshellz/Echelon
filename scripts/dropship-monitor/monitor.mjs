import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { CHECK_INTERVAL_MS } from "./rehearsal.mjs";
import { HEARTBEAT_PATH, evaluateHeartbeat } from "./heartbeat.mjs";

const ESCALATION_MS = 10 * CHECK_INTERVAL_MS;
const MAX_CLOCK = 8_640_000_000_000_000 - ESCALATION_MS;
const isTime = at => Number.isSafeInteger(at) && at >= 0 && at <= MAX_CLOCK;

// Run once under the same lock as initialization. Existing installations can
// already be between recovery and relapse, so retain evidence of two good checks.
function upgradeStore(db) {
  const { user_version: version } = db.prepare("PRAGMA user_version").get();
  if (version === 1) return;
  if (version !== 0) throw new Error("UNSUPPORTED_SCHEMA");
  db.exec(`
    ALTER TABLE monitor ADD COLUMN heartbeat_sequence INTEGER CHECK (heartbeat_sequence > 0);
    ALTER TABLE monitor ADD COLUMN heartbeat_completed INTEGER CHECK (
      (heartbeat_completed IS NULL) = (heartbeat_sequence IS NULL) AND heartbeat_completed > 0
    );
    ALTER TABLE incidents ADD COLUMN rearmed INTEGER NOT NULL DEFAULT 0 CHECK (rearmed IN (0,1));
    ALTER TABLE incidents ADD COLUMN superseded_by TEXT REFERENCES incidents(id) DEFERRABLE INITIALLY DEFERRED;
    DROP INDEX one_active;
    CREATE UNIQUE INDEX one_active ON incidents ((1)) WHERE resolved IS NULL AND superseded_by IS NULL;
    UPDATE incidents SET rearmed=1 WHERE resolved IS NULL AND EXISTS (
      SELECT 1 FROM (
        SELECT action, lag(action) OVER (ORDER BY rowid) AS prior
        FROM events WHERE incident=incidents.id AND action IN ('HEALTHY','MISS','PROBE_ERROR')
      ) WHERE action='HEALTHY' AND prior='HEALTHY'
    );
    PRAGMA user_version=1;
  `);
}

export function openStore(path, target, { initialize = false, routes = null } = {}) {
  if (initialize && !routes) throw new Error("STAFF_ROUTES_REQUIRED");
  if (routes && routes.health.href !== target) throw new Error("TARGET_MISMATCH");
  // The ordered pair binds each receiver to its role. Token rotation leaves it unchanged.
  const fingerprint = routes && createHash("sha256")
    .update(JSON.stringify([routes.primary.url.href, routes.backup.url.href]))
    .digest("hex");
  const db = new DatabaseSync(path, { timeout: 12_000 });
  try {
    db.exec("PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; BEGIN IMMEDIATE");
    if (initialize) {
      db.exec(`
        CREATE TABLE monitor (
          target TEXT PRIMARY KEY, receiver_digest TEXT NOT NULL,
          sampled INTEGER, health_streak INTEGER NOT NULL DEFAULT 0 CHECK (health_streak BETWEEN 0 AND 2)
        ) STRICT;
        CREATE TABLE incidents (
          id TEXT PRIMARY KEY, opened INTEGER NOT NULL UNIQUE,
          primary_received INTEGER, backup_received INTEGER,
          acknowledged INTEGER, resolved INTEGER
        ) STRICT;
        CREATE UNIQUE INDEX one_active ON incidents ((1)) WHERE resolved IS NULL;
        CREATE TABLE events (
          at INTEGER NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL,
          incident TEXT REFERENCES incidents(id), evidence TEXT
        ) STRICT;
      `);
      db.prepare("INSERT INTO monitor(target,receiver_digest) VALUES (?,?)").run(target, fingerprint);
    }
    const rows = db.prepare("SELECT * FROM monitor").all();
    if (rows.length !== 1 || rows[0].target !== target) throw new Error("TARGET_MISMATCH");
    if (routes && rows[0].receiver_digest !== fingerprint) throw new Error("STAFF_ROUTES_MISMATCH");
    upgradeStore(db);
    db.exec("COMMIT");
    return db;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    db.close();
    throw error;
  }
}

// A single local SQLite file arbitrates overlapping service restarts. Hold the
// write lock for at most one bounded HTTP call. Persist opening BEFORE any POST.
async function exclusive(db, work) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = await work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function record(db, at, action, id, actor = "monitor", evidence = null) {
  db.prepare("INSERT INTO events VALUES (?,?,?,?,?)").run(at, actor, action, id, evidence);
}

export function status(db) {
  // Keep the operator's view consistent if another process updates between samples.
  const { target, sampled, health_streak, heartbeat_sequence, heartbeat_completed, ...row } = db.prepare(`
    SELECT target, sampled, health_streak, heartbeat_sequence, heartbeat_completed, incidents.*
    FROM monitor LEFT JOIN incidents ON resolved IS NULL AND superseded_by IS NULL
  `).get();
  const incident = row.id === null ? null : row;
  let state = sampled === null ? "unknown" : health_streak ? "healthy" : "suspect";
  if (incident) state = health_streak === 2 ? "awaiting_reconciliation" : "open";
  const mode = new URL(target).pathname === HEARTBEAT_PATH ? "archon" : "portal";
  const result = { mode, sampled, state, incident, health_streak };
  if (mode === "portal") return result;
  const heartbeat = heartbeat_sequence === null ? null : {
    sequence: heartbeat_sequence, completedAtMs: heartbeat_completed,
  };
  return { ...result, heartbeat };
}

function checkClock(now, sampled) {
  if (!isTime(now) || (sampled !== null && now < sampled)) throw new Error("INVALID_CLOCK");
}

async function sampleProbe(db, previous, now, probe, clock) {
  let body;
  try {
    body = await probe();
  } catch {
    return "PROBE_ERROR";
  }
  if (previous.mode === "portal") return body === true ? "HEALTHY" : "MISS";
  // The remote cycle can finish while the GET is in flight.
  const receivedAt = clock();
  checkClock(receivedAt, now);
  const action = evaluateHeartbeat(body, receivedAt, previous.heartbeat);
  if (action === "HEALTHY") {
    db.prepare("UPDATE monitor SET heartbeat_sequence=?, heartbeat_completed=?")
      .run(body.sequence, body.completedAtMs);
  }
  return action;
}

async function observe(db, now, probe, clock) {
  const previous = status(db);
  checkClock(now, previous.sampled);
  if (previous.sampled !== null && now < previous.sampled + CHECK_INTERVAL_MS) return null;

  const action = await sampleProbe(db, previous, now, probe, clock);
  const healthy = action === "HEALTHY";
  const streak = healthy ? Math.min(previous.health_streak + 1, 2) : 0;
  db.prepare("UPDATE monitor SET sampled=?, health_streak=?").run(now, streak);
  let id = previous.incident?.id ?? null;
  const relapse = previous.incident?.rearmed === 1 && previous.health_streak === 0;
  if (!healthy && (previous.state === "suspect" || relapse)) {
    const { target } = db.prepare("SELECT target FROM monitor").get();
    const prefix = previous.mode === "archon" ? "g06w-" : "g06-";
    id = prefix + new URL(target).host + "-" + now;
    if (relapse) {
      // Link the previous generation without fabricating human reconciliation.
      db.prepare("UPDATE incidents SET superseded_by=? WHERE id=?").run(id, previous.incident.id);
    }
    db.prepare("INSERT INTO incidents(id,opened) VALUES (?,?)").run(id, now);
    if (relapse) record(db, now, "RELAPSE", id, "monitor", previous.incident.id);
    else record(db, now, "OPEN", id);
  } else if (streak === 2 && previous.incident?.rearmed === 0) {
    db.prepare("UPDATE incidents SET rearmed=1 WHERE id=?").run(id);
    record(db, now, "REARMED", id);
  }
  record(db, now, action, id);
  return action;
}

function pendingPage(incident, route, now, cause) {
  if (!incident || incident.acknowledged !== null || incident.resolved !== null) return null;
  if (route === "primary" && incident.primary_received !== null) return null;
  if (route === "backup" && (incident.backup_received !== null || now < incident.opened + ESCALATION_MS)) return null;
  return Object.freeze({
    id: incident.id + "-" + route, incidentId: incident.id, route,
    severity: "P1", cause, openedAtMs: incident.opened,
  });
}

async function dispatch(db, now, route, deliver) {
  const { incident, sampled, mode } = status(db);
  if (sampled !== now) return null;
  const cause = mode === "archon" ? "ARCHON_HEARTBEAT_FAILED" : "PROCESS_LIVENESS_FAILED";
  const page = pendingPage(incident, route, now, cause);
  if (!page) return null;
  let action;
  try {
    action = await deliver(page) === true ? "RECEIVED" : "UNCONFIRMED";
  } catch {
    action = "DELIVERY_ERROR";
  }
  if (action === "RECEIVED") {
    const update = route === "primary"
      ? "UPDATE incidents SET primary_received=? WHERE id=?"
      : "UPDATE incidents SET backup_received=? WHERE id=?";
    db.prepare(update).run(now, page.incidentId);
  }
  record(db, now, route + "_" + action, page.incidentId);
  return { route, action };
}

export async function tick(db, { probe, deliver }, now, clock = () => now) {
  const action = await exclusive(db, () => observe(db, now, probe, clock));
  const deliveries = [];
  if (action) {
    // A failed primary must never block a due escalation.
    for (const route of ["backup", "primary"]) {
      const delivery = await exclusive(db, () => dispatch(db, now, route, deliver));
      if (delivery) deliveries.push(delivery);
    }
  }
  return { ...status(db), action, deliveries };
}

export function respond(db, command, id, actor, evidence, now) {
  if (!["ack", "reconcile"].includes(command) || typeof id !== "string" ||
      typeof actor !== "string" || !/^[\w.@-]{1,100}$/.test(actor) ||
      typeof evidence !== "string" || !/^[\w.-]{1,100}$/.test(evidence)) throw new Error("INVALID_RESPONSE_COMMAND");
  return exclusive(db, () => {
    const before = status(db);
    checkClock(now, before.sampled);
    const incident = before.incident;
    if (incident?.id !== id) throw new Error("INCIDENT_NOT_ACTIVE");
    if (command === "ack") {
      if (incident.acknowledged === null) {
        db.prepare("UPDATE incidents SET acknowledged=? WHERE id=?").run(now, id);
        record(db, now, "ACK", id, actor, evidence);
      }
    } else {
      if (incident.acknowledged === null || now < incident.acknowledged ||
          before.state !== "awaiting_reconciliation" || now >= before.sampled + CHECK_INTERVAL_MS) {
        throw new Error("RECONCILIATION_BLOCKED");
      }
      db.prepare("UPDATE incidents SET resolved=? WHERE id=?").run(now, id);
      record(db, now, "RECONCILED", id, actor, evidence);
    }
    return { before, after: status(db), command, actor, evidence, now };
  });
}
