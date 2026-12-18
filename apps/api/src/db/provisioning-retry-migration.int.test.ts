import { describe, expect, it } from "vitest";
import postgres from "postgres";
import { stageDatabase } from "../test-utils/integration/staged-migration.js";

const BEFORE = "1797219217_repo_pod_scope";

async function retryColumns(sql: postgres.Sql) {
  const rows = await sql`
    SELECT column_name, column_default, is_nullable
    FROM information_schema.columns
    WHERE table_name = 'tasks'
      AND column_name IN ('provisioning_retry_count', 'provisioning_retry_after')
    ORDER BY column_name`;
  return rows as unknown as Array<{
    column_name: string;
    column_default: string | null;
    is_nullable: string;
  }>;
}

describe("1797219300_provisioning_retry", () => {
  it("adds provisioning retry columns with count default 0, leaving existing rows untouched", async () => {
    const db = await stageDatabase(BEFORE);
    try {
      const { sql } = db;
      const [task] = await sql`
        INSERT INTO tasks (title, prompt, repo_url, agent_type, state)
        VALUES ('t', 'p', 'https://github.com/o/r', 'claude-code', 'provisioning')
        RETURNING id`;

      expect(await retryColumns(sql)).toEqual([]);
      await db.migrateRest();

      const cols = await retryColumns(sql);
      const byName = new Map(cols.map((c) => [c.column_name, c]));
      expect([...byName.keys()].sort()).toEqual([
        "provisioning_retry_after",
        "provisioning_retry_count",
      ]);
      expect(byName.get("provisioning_retry_count")?.column_default).toContain("0");
      expect(byName.get("provisioning_retry_count")?.is_nullable).toBe("NO");
      expect(byName.get("provisioning_retry_after")?.is_nullable).toBe("YES");

      const [after] = await sql`
        SELECT provisioning_retry_count, provisioning_retry_after
        FROM tasks WHERE id = ${task.id}`;
      expect([after.provisioning_retry_count, after.provisioning_retry_after]).toEqual([0, null]);
    } finally {
      await db.drop();
    }
  });

  it("waits out a competing lock holder on tasks and lands complete", async () => {
    const db = await stageDatabase(BEFORE);
    try {
      const { sql } = db;
      const locker = sql.begin(async (tx) => {
        await tx`LOCK TABLE tasks IN ACCESS EXCLUSIVE MODE`;
        await tx`SELECT pg_sleep(2)`;
      });
      const started = Date.now();
      await Promise.all([locker, db.migrateRest()]);
      expect(Date.now() - started).toBeLessThan(20_000);
      const cols = await retryColumns(sql);
      expect(cols.map((c) => c.column_name).sort()).toEqual([
        "provisioning_retry_after",
        "provisioning_retry_count",
      ]);
    } finally {
      await db.drop();
    }
  });

  it("fails fast on a held lock with lock_timeout instead of hanging", async () => {
    const db = await stageDatabase(BEFORE);
    try {
      const { sql } = db;
      const holder = sql.begin(async (tx) => {
        await tx`LOCK TABLE tasks IN ACCESS EXCLUSIVE MODE`;
        await tx`SELECT pg_sleep(3)`;
      });
      const contender = postgres(
        process.env.OPTIO_TEST_PG_URL ??
          "postgres://optio_test:optio_test@127.0.0.1:54329/postgres",
        { max: 1, onnotice: () => {} },
      );
      const started = Date.now();
      let timedOut = false;
      try {
        await contender.unsafe(
          `SET lock_timeout = '1s'; ALTER TABLE tasks ADD COLUMN IF NOT EXISTS provisioning_retry_count integer NOT NULL DEFAULT 0`,
        );
      } catch {
        timedOut = true;
      }
      expect(timedOut).toBe(true);
      expect(Date.now() - started).toBeLessThan(3_000);
      await contender.end({ timeout: 5 });
      await holder;

      expect(await retryColumns(sql)).toEqual([]);
      await db.migrateRest();
      const cols = await retryColumns(sql);
      expect(cols.map((c) => c.column_name).sort()).toEqual([
        "provisioning_retry_after",
        "provisioning_retry_count",
      ]);
    } finally {
      await db.drop();
    }
  });
});
