import { canReconcile, incidentState, pendingPage, transition } from "../policy.mjs";

export const MODES = ["portal", "archon"];

// Only generations opened together can share an owner notification. An ACK
// covers one ID only. A recovered lead cannot cover a still-failing peer.
// Compute from durable receipts, never mark a suppressed route as received.
function sharedDelivery(portal, archon) {
  const first = portal.incident;
  const second = archon.incident;
  if (!first || !second || first.opened !== second.opened ||
      first.acknowledged !== null || second.acknowledged !== null) return null;

  const impaired = sample => sample.health_streak === 0 && sample.incident.rearmed === 0;
  const portalDown = impaired(portal);
  const archonDown = impaired(archon);
  const lead = archonDown && !portalDown ? "archon" : "portal";
  const covering = route => {
    const field = route + "_received";
    if (first[field] !== null && second[field] !== null) return null;
    if (first[field] !== null && (portalDown || !archonDown)) return first.id;
    if (second[field] !== null && (archonDown || !portalDown)) return second.id;
    return null;
  };
  return { lead, primary: covering("primary"), backup: covering("backup") };
}

function duePages(pair, now) {
  const jobs = [];
  const shared = pair.sharedDelivery;
  for (const route of ["backup", "primary"]) {
    if (shared?.[route]) continue;
    const portal = pendingPage(pair.portal.incident, route, now, "portal");
    const archon = pendingPage(pair.archon.incident, route, now, "archon");
    if (shared && portal && archon) {
      const lead = shared.lead;
      const alternate = lead === "portal" ? "archon" : "portal";
      const pages = { portal, archon };
      jobs.push({ mode: lead, page: pages[lead], fallback: { mode: alternate, page: pages[alternate] } });
    } else {
      if (portal) jobs.push({ mode: "portal", page: portal });
      if (archon) jobs.push({ mode: "archon", page: archon });
    }
  }
  return jobs;
}

// All methods are synchronous. The caller owns the transaction and serializes
// callbacks on a single object. There is no SQL transaction open during HTTP.
export class Store {
  constructor(sql) {
    this.sql = sql;
  }

  initialize(config, now) {
    const sql = this.sql;
    if (sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='monitor'").toArray().length) {
      return { code: "ALREADY_INITIALIZED" };
    }
    sql.exec(`
      CREATE TABLE monitor (
        mode TEXT PRIMARY KEY CHECK(mode IN ('portal','archon')), binding TEXT NOT NULL,
        slot INTEGER, sampled INTEGER, health_streak INTEGER NOT NULL DEFAULT 0 CHECK(health_streak BETWEEN 0 AND 2),
        action TEXT, sequence INTEGER, completed INTEGER,
        CHECK((sequence IS NULL) = (completed IS NULL) AND sequence > 0 AND completed > 0),
        CHECK((sampled IS NULL) = (slot IS NULL) AND sampled >= slot AND slot > 0)
      ) STRICT;
      CREATE TABLE incidents (
        id TEXT PRIMARY KEY, mode TEXT NOT NULL REFERENCES monitor(mode), opened INTEGER NOT NULL,
        rearmed INTEGER NOT NULL DEFAULT 0 CHECK(rearmed IN (0,1)),
        acknowledged INTEGER, resolved INTEGER, superseded_by TEXT REFERENCES incidents(id) DEFERRABLE INITIALLY DEFERRED,
        CHECK(acknowledged >= opened), CHECK(resolved IS NULL OR (acknowledged IS NOT NULL AND resolved >= acknowledged))
      ) STRICT;
      CREATE UNIQUE INDEX active ON incidents(mode) WHERE resolved IS NULL AND superseded_by IS NULL;
      CREATE TABLE outbox (
        incident TEXT NOT NULL REFERENCES incidents(id), route TEXT NOT NULL CHECK(route IN ('primary','backup')),
        attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0), received INTEGER,
        PRIMARY KEY (incident,route), CHECK(received IS NULL OR attempts > 0)
      ) STRICT;
      CREATE TABLE events (
        at INTEGER NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL,
        incident TEXT REFERENCES incidents(id), detail TEXT NOT NULL
      ) STRICT;
    `);
    for (const mode of MODES) sql.exec("INSERT INTO monitor(mode,binding) VALUES (?,?)", mode, config.binding);
    this.audit(now, "INIT", null, { binding: config.binding }, config.actor);
    return { ok: true };
  }

  audit(at, action, id, detail, actor = "monitor") {
    this.sql.exec("INSERT INTO events VALUES (?,?,?,?,?)", at, actor, action, id, JSON.stringify(detail));
  }

  read(mode, binding) {
    const current = this.sql.exec("SELECT * FROM monitor WHERE mode=?", mode).one();
    if (current.binding !== binding) throw new Error("BINDING_MISMATCH");
    const { sampled, slot, health_streak, sequence, completed, action } = current;
    const row = this.sql.exec(`
      SELECT * FROM incidents WHERE mode=? AND resolved IS NULL AND superseded_by IS NULL
    `, mode).toArray()[0];
    let incident = null;
    if (row) {
      // Missing outbox rows are a storage failure, never a successful delivery.
      const pages = this.sql.exec("SELECT * FROM outbox WHERE incident=?", row.id).toArray();
      if (pages.length !== 2) throw new Error("INCOMPLETE_OUTBOX");
      const primary = pages.find(page => page.route === "primary");
      const backup = pages.find(page => page.route === "backup");
      incident = { ...row, primary_received: primary.received, backup_received: backup.received,
        primary_attempts: primary.attempts, backup_attempts: backup.attempts };
    }
    const heartbeat = sequence === null ? null : { sequence, completedAtMs: completed };
    const state = incidentState(sampled, health_streak, incident);
    return { mode, slot, sampled, state, action, health_streak, heartbeat, incident };
  }

  status(binding) {
    const portal = this.read("portal", binding);
    const archon = this.read("archon", binding);
    if (portal.slot !== archon.slot || portal.sampled !== archon.sampled) throw new Error("INCONSISTENT_PAIR");
    return { portal, archon, sharedDelivery: sharedDelivery(portal, archon) };
  }

  observe(before, config, result, slot, now) {
    const { mode, incident } = before;
    const { action, heartbeat = before.heartbeat } = result;
    const { event, id, streak } = transition(before, action, config.health.host, now, slot);
    this.sql.exec(`UPDATE monitor SET sampled=?, slot=?, health_streak=?, action=?, sequence=?, completed=?
      WHERE mode=?`, now, slot, streak, action, heartbeat?.sequence ?? null, heartbeat?.completedAtMs ?? null, mode);
    if (event === "RELAPSE") {
      this.sql.exec("UPDATE incidents SET superseded_by=? WHERE id=?", id, incident.id);
    }
    if (event === "RELAPSE" || event === "OPEN") {
      this.sql.exec("INSERT INTO incidents(id,mode,opened) VALUES (?,?,?)", id, mode, now);
      this.sql.exec("INSERT INTO outbox(incident,route) VALUES (?,'primary'),(?,'backup')", id, id);
    }
    if (event === "REARMED") this.sql.exec("UPDATE incidents SET rearmed=1 WHERE id=?", id);
    if (event) this.audit(now, event, id, { mode, prior: incident?.id ?? null, action, streak });
    this.audit(now, action, id, { mode, slot, priorStreak: before.health_streak, streak });
  }

  claim(pair, now) {
    return duePages(pair, now).map(job => this.claimPage(job, now));
  }

  claimPage(job, now) {
    const { page } = job;
    const { attempts } = this.sql.exec(`UPDATE outbox SET attempts=attempts+1
      WHERE incident=? AND route=? AND received IS NULL RETURNING attempts`, page.incidentId, page.route).one();
    this.audit(now, "CLAIM", page.incidentId, { route: page.route, attempts });
    return { ...job, attempts };
  }

  finish({ page, attempts }, action, now) {
    if (action === "RECEIVED") {
      const update = this.sql.exec(`UPDATE outbox SET received=?
        WHERE incident=? AND route=? AND attempts=? AND received IS NULL`, now, page.incidentId, page.route, attempts);
      if (update.rowsWritten !== 1) throw new Error("STALE_RECEIPT");
    }
    this.audit(now, action, page.incidentId, { route: page.route, attempts });
    return { id: page.id, action, attempts };
  }

  respond(config, input, now) {
    const { mode, command, id, evidence } = input;
    const before = this.status(config.binding)[mode];
    if (before.incident?.id !== id) return { code: "INCIDENT_NOT_ACTIVE" };
    if (now < before.sampled) throw new Error("INVALID_CLOCK");
    if (command === "ack") {
      if (before.incident.acknowledged !== null) return before;
      this.sql.exec("UPDATE incidents SET acknowledged=? WHERE id=?", now, id);
    } else if (command === "reconcile") {
      if (!canReconcile(before, now)) return { code: "RECONCILIATION_BLOCKED" };
      this.sql.exec("UPDATE incidents SET resolved=? WHERE id=?", now, id);
    } else {
      throw new Error("INVALID_COMMAND");
    }
    const after = this.read(mode, config.binding);
    this.audit(now, command === "ack" ? "ACK" : "RECONCILED", id, { evidence, before, after }, config.actor);
    return after;
  }
}
