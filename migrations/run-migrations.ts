#!/usr/bin/env node
/**
 * Auto-run SQL migrations in order during Heroku release phase
 */
import '../server/modules/dropship/sandbox-host.api';
import { Pool } from 'pg';
import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import * as crypto from 'crypto';
import { activeMigrationFiles, assertKnownRetiredPickerAssignmentHash, RETIRED_PICKER_ASSIGNMENT } from '../scripts/migrations/active-migrations.mjs';
import { createDatabasePoolConfig } from '../server/database-pool-config';
import { applyBaselineToEmptyDatabase } from './baseline-bootstrap';
import {
  acquireMigrationAdvisoryLock,
  executeMigrationWithRetry,
  migrationErrorMessage,
  migrationRetryOptionsFromEnv,
  migrationSqlState,
  migrationSslFromEnv,
  releaseMigrationAdvisoryLock,
} from './migration-executor';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

function summarizeDatabaseTargetIdentity(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    const port = parsed.port || '5432';
    const database = parsed.pathname.replace(/^\/+/, '');
    return `${host}:${port}/${database}`;
  } catch {
    return '<unparseable-database-url>';
  }
}

function resolveMigrationConnectionString(env: NodeJS.ProcessEnv): string | null {
  const externalUrl = env.EXTERNAL_DATABASE_URL?.trim() || '';
  const databaseUrl = env.DATABASE_URL?.trim() || '';

  if (!externalUrl && !databaseUrl) {
    console.error('DATABASE_URL not set');
    process.exit(1);
    return null;
  }

  if (externalUrl && databaseUrl) {
    const externalTarget = summarizeDatabaseTargetIdentity(externalUrl);
    const databaseTarget = summarizeDatabaseTargetIdentity(databaseUrl);
    if (externalTarget !== databaseTarget) {
      console.error(
        `Refusing to run release migrations: EXTERNAL_DATABASE_URL (${externalTarget}) and DATABASE_URL (${databaseTarget}) target different databases.`,
      );
      process.exit(1);
      return null;
    }
  }

  return externalUrl || databaseUrl;
}

const connectionString = resolveMigrationConnectionString(process.env);

const pool = new Pool(createDatabasePoolConfig({
  connectionString: connectionString || 'postgresql://stub:stub@localhost:5432/stub',
  ssl: migrationSslFromEnv(process.env),
}));
const retryOptions = migrationRetryOptionsFromEnv(process.env);

const RENAMED_FILES: Record<string, string> = {
  "0121_replen_task_method_and_autoreplen.sql": "012_replen_task_method_and_autoreplen.sql",
  "0251_unique_variant_sku.sql": "025_unique_variant_sku.sql",
  "0501_subscription_engine.sql": "050_subscription_engine.sql",
  "0551_hub_and_spoke_warehouse.sql": "055_hub_and_spoke_warehouse.sql"
};

function hashSQL(sql: string) {
  return crypto.createHash('sha256').update(sql).digest('hex');
}

function normalizeRecordedHash(rawHash: unknown): string | null {
  if (typeof rawHash !== 'string') return null;
  const trimmed = rawHash.trim();
  return trimmed.length > 0 ? trimmed : null;
}

async function runMigrations() {
  if (!connectionString) {
    return;
  }

  const client = await pool.connect();
  let advisoryLockHeld = false;
  let releaseClientError: Error | undefined;
  
  try {
    try {
      await acquireMigrationAdvisoryLock(client);
      advisoryLockHeld = true;
    } catch (lockError) {
      releaseClientError = lockError instanceof Error ? lockError : new Error(String(lockError));
      throw lockError;
    }

    // Use the same dependency-free validation as CI. It preserves legacy names
    // and lexical order while checking ownership and declared dependency order
    // for the collision-resistant namespace before any migration is executed.
    const migrationsDir = join(__dirname);
    const files = activeMigrationFiles(migrationsDir);

    // An empty database is built from the schema baseline first; the loop below
    // then applies only what the baseline does not cover. A database that
    // already has migration records (production) is left exactly as it is.
    const baseline = await applyBaselineToEmptyDatabase({ client, migrationsDir, files });
    if (baseline.applied) {
      console.log(JSON.stringify({
        level: 'info',
        action: 'migration_baseline',
        outcome: 'applied',
        recorded: baseline.recorded,
        capturedAt: baseline.capturedAt,
        error_code: null,
      }));
    }

    // Create migrations tracking table
    await client.query(`
      CREATE TABLE IF NOT EXISTS _migrations (
        id SERIAL PRIMARY KEY,
        filename VARCHAR(255) UNIQUE NOT NULL,
        applied_at TIMESTAMP NOT NULL DEFAULT NOW()
      )
    `);

    // Add content_hash for idempotent safety
    await client.query(`ALTER TABLE _migrations ADD COLUMN IF NOT EXISTS content_hash VARCHAR(255)`);
    
    // Get already-applied migrations
    const { rows: applied } = await client.query('SELECT filename, content_hash FROM _migrations');
    const appliedSet = new Set(applied.map(r => r.filename));
    const appliedByFilename = new Map<string, string | null>(
      applied.map(r => [r.filename, normalizeRecordedHash(r.content_hash)]),
    );
    assertKnownRetiredPickerAssignmentHash(appliedByFilename.get(RETIRED_PICKER_ASSIGNMENT));
    const appliedHashes = new Set(
      applied.map(r => normalizeRecordedHash(r.content_hash)).filter((hash): hash is string => hash !== null),
    );
    
    let count = 0;
    for (const file of files) {
      const sql = readFileSync(join(migrationsDir, file), 'utf8');
      const fileHash = hashSQL(sql);

      // Handle renames safely
      if (RENAMED_FILES[file] && appliedSet.has(RENAMED_FILES[file]) && !appliedSet.has(file)) {
        const legacyName = RENAMED_FILES[file];
        const recordedLegacyHash = appliedByFilename.get(legacyName) ?? null;
        if (recordedLegacyHash !== null && recordedLegacyHash !== fileHash) {
          throw new Error(
            `Refusing to overwrite conflicting migration hash for renamed migration ${legacyName} -> ${file}: recorded ${recordedLegacyHash}, current file hashes to ${fileHash}`,
          );
        }
        console.log(`📝 Updating renamed migration tracking: ${legacyName} -> ${file}`);
        await client.query(
          "UPDATE _migrations SET filename = $1, content_hash = $2 WHERE filename = $3",
          [file, fileHash, legacyName],
        );
        appliedSet.delete(legacyName);
        appliedByFilename.delete(legacyName);
        appliedSet.add(file);
        appliedByFilename.set(file, fileHash);
        appliedHashes.add(fileHash);
      }

      // Skip already-applied migrations by filename, backfilling only missing historical hashes
      if (appliedSet.has(file)) {
        const recordedHash = appliedByFilename.get(file) ?? null;
        if (recordedHash !== null && recordedHash !== fileHash) {
          throw new Error(
            `Refusing to overwrite conflicting migration hash for already-applied migration ${file}: recorded ${recordedHash}, current file hashes to ${fileHash}`,
          );
        }
        if (recordedHash === null) {
          // Backfill missing historical hash without overwriting any non-null hash
          await client.query(
            "UPDATE _migrations SET content_hash = $1 WHERE filename = $2 AND (content_hash IS NULL OR content_hash = '')",
            [fileHash, file],
          );
          appliedByFilename.set(file, fileHash);
          appliedHashes.add(fileHash);
        }
        console.log(`⏭️  ${file} (already applied)`);
        continue;
      }

      // Skip unchanged SQL adopted under a new filename when its historical hash is recorded
      if (appliedHashes.has(fileHash)) {
        console.log(`⏭️  ${file} (already applied)`);
        continue;
      }
      
      console.log(`🔄 Applying ${file}...`);
      
      try {
        const result = await executeMigrationWithRetry({
          client,
          file,
          sql,
          contentHash: fileHash,
          options: retryOptions,
          onRetry: (notice) => {
            console.warn(
              `⚠️  ${notice.file} attempt ${notice.attempt}/${notice.maxAttempts} `
              + `failed with PostgreSQL ${notice.sqlState}: ${notice.message}. `
              + `Retrying in ${notice.delayMs}ms...`,
            );
          },
        });
        console.log(`✅ ${file}`);
        if (result.attempts > 1) {
          console.log(`   Applied after ${result.attempts} attempts.`);
        }
        appliedSet.add(file);
        appliedByFilename.set(file, fileHash);
        appliedHashes.add(fileHash);
        count++;
      } catch (error: unknown) {
        const sqlState = migrationSqlState(error);
        const sqlStateContext = sqlState ? ` (PostgreSQL ${sqlState})` : "";
        console.error(
          `❌ ${file} failed${sqlStateContext}: ${migrationErrorMessage(error)}`,
        );
        throw error; // Fail the Heroku release after bounded retries are exhausted.
      }
    }
    
    console.log(`\n✅ Applied ${count} new migration(s)`);
  } finally {
    if (advisoryLockHeld) {
      await releaseMigrationAdvisoryLock(client).catch((error) => {
        releaseClientError = error instanceof Error ? error : new Error(String(error));
        console.error('Failed to release migration advisory lock:', error);
      });
    }
    client.release(releaseClientError);
    await pool.end();
  }
}

runMigrations().catch(err => {
  console.error('Migration error:', err);
  process.exit(1);
});
