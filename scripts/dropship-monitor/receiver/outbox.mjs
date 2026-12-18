import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

const LEASE_MS = 30_000;
const RETRY_MS = 60_000;
// Leave an hour of margin inside Resend's documented 24-hour key retention.
const MAX_QUEUE_AGE_MS = 23 * 60 * 60_000;
const MAX_PENDING = 500;

function transaction(db, work) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

export function openQueue(path, { source, host, from, owner }, initialize = false) {
  const binding = createHash("sha256").update(JSON.stringify([source, host, from, owner])).digest("hex");
  const db = new DatabaseSync(path, { timeout: 1_000 });
  try {
    db.exec("PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON");
    if (initialize) transaction(db, () => {
      db.exec(`
        CREATE TABLE receiver (singleton INTEGER PRIMARY KEY CHECK(singleton=1), binding TEXT NOT NULL) STRICT;
        CREATE TABLE pages (
          id TEXT PRIMARY KEY, queued INTEGER NOT NULL, due INTEGER NOT NULL,
          state TEXT NOT NULL CHECK(state IN ('pending','sending','accepted','review')),
          attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts>=0), provider_id TEXT,
          CHECK((state='accepted') = (provider_id IS NOT NULL))
        ) STRICT;
        CREATE INDEX pending ON pages(due,id) WHERE state IN ('pending','sending');
        CREATE TABLE history (
          id TEXT NOT NULL REFERENCES pages(id), at INTEGER NOT NULL, action TEXT NOT NULL,
          attempt INTEGER NOT NULL
        ) STRICT;
      `);
      db.prepare("INSERT INTO receiver VALUES (1,?)").run(binding);
    });
    if (db.prepare("SELECT binding FROM receiver WHERE singleton=1").get()?.binding !== binding) {
      throw new Error("RECEIVER_MISMATCH");
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function audit(db, id, at, action, attempt) {
  if (!Number.isSafeInteger(at) || at < 0 || at > Number.MAX_SAFE_INTEGER - RETRY_MS) {
    throw new Error("INVALID_CLOCK");
  }
  db.prepare("INSERT INTO history VALUES (?,?,?,?)").run(id, at, action, attempt);
  return { id, at, action, attempt };
}

// Each accepted ID uniquely encodes the validated payload within this receiver's binding.
export function enqueue(db, id, now) {
  return transaction(db, () => {
    if (db.prepare("SELECT 1 FROM pages WHERE id=?").get(id)) return "DUPLICATE";
    const { count } = db.prepare("SELECT count(*) AS count FROM pages WHERE state IN ('pending','sending')").get();
    if (count >= MAX_PENDING) throw new Error("QUEUE_FULL");
    db.prepare("INSERT INTO pages(id,queued,due,state) VALUES (?,?,?,'pending')").run(id, now, now);
    return audit(db, id, now, "QUEUED", 0).action;
  });
}

function claim(db, now) {
  return transaction(db, () => {
    const page = db.prepare(`SELECT * FROM pages WHERE state IN ('pending','sending') AND due<=?
      ORDER BY due,id LIMIT 1`).get(now);
    if (!page) return null;
    if (now - page.queued >= MAX_QUEUE_AGE_MS) {
      db.prepare("UPDATE pages SET state='review' WHERE id=?").run(page.id);
      return audit(db, page.id, now, "REVIEW_REQUIRED", page.attempts);
    }
    db.prepare("UPDATE pages SET state='sending', attempts=attempts+1, due=? WHERE id=?")
      .run(now + LEASE_MS, page.id);
    return audit(db, page.id, now, "CLAIM", page.attempts + 1);
  });
}

export async function deliverOne(db, send, clock) {
  const job = claim(db, clock());
  if (!job || job.action !== "CLAIM") return job;
  let receipt = null;
  let failure = "DELIVERY_UNCONFIRMED";
  try {
    receipt = await send(job.id);
  } catch (error) {
    // A failed request may have reached the provider. Reuse the same key.
    if (["PROVIDER_AUTH_FAILED", "PROVIDER_THROTTLED", "PROVIDER_REJECTED"].includes(error?.message)) {
      failure = error.message;
    }
  }
  return transaction(db, () => {
    const now = clock();
    if (now < job.at) throw new Error("INVALID_CLOCK");
    const state = receipt ? "accepted" : "pending";
    const update = db.prepare(`UPDATE pages SET state=?, provider_id=?, due=?
      WHERE id=? AND attempts=? AND state='sending' AND due>?`)
      .run(state, receipt, now + RETRY_MS, job.id, job.attempt, now);
    let result = receipt ? "PROVIDER_ACCEPTED" : failure;
    if (!update.changes) result = "LEASE_LOST";
    return audit(db, job.id, now, result, job.attempt);
  });
}

export function summary(db) {
  return db.prepare(`SELECT state, count(*) AS count, min(queued) AS oldestMs
    FROM pages GROUP BY state ORDER BY state`).all();
}

export function readSummary(path) {
  const db = new DatabaseSync(path, { readOnly: true, timeout: 1_000 });
  try {
    return summary(db);
  } finally {
    db.close();
  }
}
