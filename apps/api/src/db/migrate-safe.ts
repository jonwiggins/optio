/**
 * Safe migration runner that replaces Drizzle's built-in `migrate()`.
 *
 * Drizzle uses a watermark approach: it only applies migrations with a
 * `folderMillis` (from the journal `when` field) greater than the highest
 * `created_at` in `__drizzle_migrations`. This silently skips migrations
 * whose timestamps are lower than an already-applied migration — which
 * happens when switching from sequential prefixes (0001_, 0002_) to
 * unix-timestamp prefixes, because Drizzle assigned artificially high
 * `when` values to the old sequential entries.
 *
 * This module fixes two problems:
 *  1. **Out-of-order timestamps**: checks by hash, not watermark.
 *  2. **Multi-replica races**: uses a PostgreSQL advisory lock so only
 *     one pod runs migrations at a time.
 *
 * It also keeps the views over the runs table (`run-views.ts`) in step with
 * it: they are dropped before each migration and made again after, inside
 * the migration's transaction, so a migration can alter `tasks` freely and
 * the views always carry its columns.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import { sql } from "drizzle-orm";
import type { Database } from "./client.js";
import { HAS_RUN_KINDS, RUN_VIEWS_CURRENT, RUN_VIEWS_SQL } from "./run-views.js";

interface MigrationEntry {
  sql: string[];
  folderMillis: number;
  hash: string;
}

export interface MigrateTiming {
  lockTimeoutMs?: number;
  statementTimeoutMs?: number;
}

const ADVISORY_LOCK_ID = 8_675_309; // arbitrary, unique to optio migrations
const DEFAULT_LOCK_TIMEOUT_MS = 5_000;
const DEFAULT_STATEMENT_TIMEOUT_MS = 300_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function positiveMs(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.floor(value));
}

async function setLocalTimeouts(
  tx: { execute: Database["execute"] },
  timing: { lockTimeoutMs: number; statementTimeoutMs: number },
): Promise<void> {
  await tx.execute(sql.raw(`SET LOCAL lock_timeout = '${timing.lockTimeoutMs}ms'`));
  await tx.execute(sql.raw(`SET LOCAL statement_timeout = '${timing.statementTimeoutMs}ms'`));
}

/** The items of a view statement's select list, trimmed. */
function selectList(stmt: string): { list: string[]; from: string } | null {
  const m = stmt.match(/SELECT([\s\S]*?)(\sFROM\s)/i);
  if (!m) return null;
  return {
    list: m[1]
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    from: m[2],
  };
}

/** The source column of a select item (`"col"` or `"col" AS "alias"`), or null (`*`, expressions). */
function sourceColumn(item: string): string | null {
  const m = item.match(/^"([^"]+)"(?:\s+AS\s+"[^"]+")?$/i);
  return m ? m[1] : null;
}

/** The `tasks` columns a view statement selects (aliases are not columns). */
export function viewSourceColumns(stmt: string): string[] {
  const parsed = selectList(stmt);
  if (!parsed) return [];
  const names = new Set<string>();
  for (const item of parsed.list) {
    const col = sourceColumn(item);
    if (col) names.add(col);
  }
  return [...names];
}

/**
 * The view statement without the given source columns. A fresh install
 * remakes the views between every historical migration, before a later
 * migration has added a column the views select: the column is left out
 * until it exists, and nothing has to list which columns those are.
 */
export function withoutColumns(stmt: string, missing: string[]): string {
  if (missing.length === 0) return stmt;
  const parsed = selectList(stmt);
  if (!parsed) return stmt;
  const kept = parsed.list.filter((item) => {
    const col = sourceColumn(item);
    return !col || !missing.includes(col);
  });
  return stmt.replace(
    /SELECT([\s\S]*?)(\sFROM\s)/i,
    () => `SELECT ${kept.join(", ")}${parsed.from}`,
  );
}

/** The view columns the `tasks` table does not have yet. */
async function missingRunViewColumns(tx: { execute: Database["execute"] }): Promise<string[]> {
  const rows = await tx.execute<{ column_name: string }>(sql`
    SELECT column_name FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'tasks'`);
  const present = new Set(rows.map((r) => r.column_name));
  const wanted = new Set(RUN_VIEWS_SQL.flatMap(viewSourceColumns));
  return [...wanted].filter((c) => !present.has(c));
}

/** Drop the run views if they are views (before the runs table, `workflow_runs` was a table). */
const DROP_RUN_VIEWS = sql.raw(`DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_views WHERE schemaname = current_schema() AND viewname = 'workflow_runs') THEN
    DROP VIEW "workflow_runs";
  END IF;
  IF EXISTS (SELECT 1 FROM pg_views WHERE schemaname = current_schema() AND viewname = 'repo_tasks') THEN
    DROP VIEW "repo_tasks";
  END IF;
END $$`);

function readMigrations(migrationsFolder: string): MigrationEntry[] {
  const journalPath = `${migrationsFolder}/meta/_journal.json`;
  const journal = JSON.parse(fs.readFileSync(journalPath, "utf-8"));
  const migrations: MigrationEntry[] = [];

  for (const entry of journal.entries) {
    const filePath = `${migrationsFolder}/${entry.tag}.sql`;
    const query = fs.readFileSync(filePath, "utf-8");
    migrations.push({
      sql: query.split("--> statement-breakpoint"),
      folderMillis: entry.when,
      hash: crypto.createHash("sha256").update(query).digest("hex"),
    });
  }

  return migrations;
}

export async function migrateSafe(
  db: Database,
  migrationsFolder: string,
  timingOptions: MigrateTiming = {},
): Promise<number> {
  const migrations = readMigrations(migrationsFolder);
  const timing = {
    lockTimeoutMs: positiveMs(timingOptions.lockTimeoutMs, DEFAULT_LOCK_TIMEOUT_MS),
    statementTimeoutMs: positiveMs(timingOptions.statementTimeoutMs, DEFAULT_STATEMENT_TIMEOUT_MS),
  };

  // Ensure schema and table exist (same DDL as Drizzle)
  await db.transaction(async (tx) => {
    await setLocalTimeouts(tx, timing);
    await tx.execute(sql`CREATE SCHEMA IF NOT EXISTS "drizzle"`);
    await tx.execute(sql`
      CREATE TABLE IF NOT EXISTS "drizzle"."__drizzle_migrations" (
        id SERIAL PRIMARY KEY,
        hash text NOT NULL,
        created_at bigint
      )
    `);
  });

  // Advisory lock: blocks other pods until we release (session-level, auto-released on disconnect)
  const lockDeadline = Date.now() + timing.lockTimeoutMs;
  let locked = false;
  while (!locked) {
    const rows = await db.execute<{ locked: boolean }>(
      sql`SELECT pg_try_advisory_lock(${sql.raw(String(ADVISORY_LOCK_ID))}) AS locked`,
    );
    locked = Boolean(rows[0]?.locked);
    if (!locked) {
      if (Date.now() >= lockDeadline) {
        const err = new Error(
          `Timed out waiting for migration advisory lock after ${timing.lockTimeoutMs}ms`,
        );
        (err as { code?: string }).code = "55P03";
        throw err;
      }
      await sleep(Math.min(100, Math.max(1, lockDeadline - Date.now())));
    }
  }

  let applied = 0;
  try {
    // Get ALL applied hashes — not just the last one
    const rows = await db.execute<{ hash: string }>(
      sql`SELECT hash FROM "drizzle"."__drizzle_migrations"`,
    );
    const appliedHashes = new Set(rows.map((r) => r.hash));

    for (const migration of migrations) {
      if (appliedHashes.has(migration.hash)) continue;

      // Apply each missing migration in its own transaction
      await db.transaction(async (tx) => {
        await setLocalTimeouts(tx, timing);
        await tx.execute(DROP_RUN_VIEWS);
        for (const stmt of migration.sql) {
          const trimmed = stmt.trim();
          if (trimmed) await tx.execute(sql.raw(trimmed));
        }
        const [{ has }] = await tx.execute<{ has: boolean }>(HAS_RUN_KINDS);
        if (has) {
          await tx.execute(DROP_RUN_VIEWS);
          // A fresh install passes through historical migrations before new
          // run columns exist. Keep the intermediate views compatible until
          // the migration adding each column has run.
          const missing = await missingRunViewColumns(tx);
          for (const stmt of RUN_VIEWS_SQL) {
            await tx.execute(sql.raw(withoutColumns(stmt, missing)));
          }
        }
        await tx.execute(
          sql`INSERT INTO "drizzle"."__drizzle_migrations" ("hash", "created_at") VALUES (${migration.hash}, ${migration.folderMillis})`,
        );
      });

      applied++;
    }

    // The views' definition can change without a migration (run-views.ts).
    const [{ has }] = await db.execute<{ has: boolean }>(HAS_RUN_KINDS);
    const [{ current }] = has
      ? await db.execute<{ current: boolean }>(RUN_VIEWS_CURRENT)
      : [{ current: true }];
    if (!current) {
      await db.transaction(async (tx) => {
        await setLocalTimeouts(tx, timing);
        await tx.execute(DROP_RUN_VIEWS);
        for (const stmt of RUN_VIEWS_SQL) await tx.execute(sql.raw(stmt));
      });
    }
  } finally {
    await db.execute(sql`SELECT pg_advisory_unlock(${sql.raw(String(ADVISORY_LOCK_ID))})`);
  }

  return applied;
}
