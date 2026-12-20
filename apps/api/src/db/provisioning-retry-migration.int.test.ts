import { describe, expect, it } from "vitest";
import postgres from "postgres";
import { stageDatabase } from "../test-utils/integration/staged-migration.js";

const BEFORE = "1797219217_repo_pod_scope";

function pgErrorCode(err: unknown): string | undefined {
  for (let e = err as { code?: string; cause?: unknown } | undefined; e;) {
    if (typeof e.code === "string") return e.code;
    e = e.cause as { code?: string; cause?: unknown } | undefined;
  }
  return undefined;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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

  it("migrateSafe fails with lock_not_available on a held table lock instead of hanging", async () => {
    const db = await stageDatabase(BEFORE);
    try {
      const { sql } = db;
      const holder = sql.begin(async (tx) => {
        await tx`LOCK TABLE tasks IN ACCESS EXCLUSIVE MODE`;
        await tx`SELECT pg_sleep(3)`;
      });
      const started = Date.now();
      const err = await db.migrateRest(undefined, { lockTimeoutMs: 1_000 }).catch((e) => e);
      const elapsed = Date.now() - started;
      expect(elapsed).toBeLessThan(3_000);
      expect(pgErrorCode(err)).toBe("55P03");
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

  it("migrateSafe enforces statement_timeout and rolls the migration back", async () => {
    const db = await stageDatabase(BEFORE);
    try {
      const { sql } = db;
      const extra = [
        {
          tag: "9999999999001_statement_timeout_probe",
          sql: "ALTER TABLE tasks ADD COLUMN statement_probe integer; --> statement-breakpoint SELECT pg_sleep(3);",
        },
      ];
      const started = Date.now();
      const err = await db
        .migrateWith(extra, { lockTimeoutMs: 1_000, statementTimeoutMs: 500 })
        .catch((e) => e);
      expect(Date.now() - started).toBeLessThan(3_000);
      expect(pgErrorCode(err)).toBe("57014");
      const cols = await sql`
        SELECT column_name FROM information_schema.columns
        WHERE table_name = 'tasks' AND column_name = 'statement_probe'`;
      expect(cols).toHaveLength(0);
    } finally {
      await db.drop();
    }
  });

  it("migrateSafe bounds the wait for another migrator's advisory lock", async () => {
    const db = await stageDatabase(BEFORE);
    const holder = postgres(db.url, { max: 1, onnotice: () => {} });
    try {
      const { sql } = db;
      const holding = (async () => {
        await holder`SELECT pg_advisory_lock(8675309)`;
        await sleep(3_000);
        await holder`SELECT pg_advisory_unlock(8675309)`;
      })();
      await sleep(200);
      const started = Date.now();
      const err = await db.migrateRest(undefined, { lockTimeoutMs: 500 }).catch((e) => e);
      expect(Date.now() - started).toBeLessThan(2_500);
      expect(pgErrorCode(err)).toBe("55P03");
      await holding;
      expect(await retryColumns(sql)).toEqual([]);
      await db.migrateRest();
      const cols = await retryColumns(sql);
      expect(cols.map((c) => c.column_name).sort()).toEqual([
        "provisioning_retry_after",
        "provisioning_retry_count",
      ]);
    } finally {
      await holder.end({ timeout: 5 });
      await db.drop();
    }
  });
});
