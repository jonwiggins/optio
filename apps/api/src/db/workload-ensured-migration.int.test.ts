import { describe, expect, it } from "vitest";
import postgres from "postgres";
import { stageDatabase } from "../test-utils/integration/staged-migration.js";

const BEFORE = "1797219300_provisioning_retry";

async function column(sql: postgres.Sql) {
  const rows = await sql`
    SELECT column_name, column_default, is_nullable, data_type
    FROM information_schema.columns
    WHERE table_name = 'agent_pods'
      AND column_name = 'workload_ensured'`;
  return rows[0] as
    | {
        column_name: string;
        column_default: string | null;
        is_nullable: string;
        data_type: string;
      }
    | undefined;
}

describe("1797260000_agent_pods_workload_ensured", () => {
  it("adds workload_ensured boolean not null default false, leaving existing rows false", async () => {
    const db = await stageDatabase(BEFORE);
    try {
      const { sql } = db;
      const [pod] = await sql`
        INSERT INTO agent_pods (pool, pool_key, state, managed_by)
        VALUES ('repo', 'key', 'error', 'statefulset')
        RETURNING id`;

      expect(await column(sql)).toBeUndefined();
      await db.migrateRest();

      expect(await column(sql)).toMatchObject({
        column_name: "workload_ensured",
        is_nullable: "NO",
        data_type: "boolean",
      });
      expect((await column(sql))?.column_default).toBe("false");

      const [existing] = await sql`
        SELECT workload_ensured FROM agent_pods WHERE id = ${pod.id}`;
      expect(existing.workload_ensured).toBe(false);

      const [fresh] = await sql`
        INSERT INTO agent_pods (pool, pool_key, state, managed_by)
        VALUES ('repo', 'key-2', 'provisioning', 'statefulset')
        RETURNING workload_ensured`;
      expect(fresh.workload_ensured).toBe(false);
    } finally {
      await db.drop();
    }
  });

  it("waits out a competing lock holder on agent_pods and lands complete", async () => {
    const db = await stageDatabase(BEFORE);
    try {
      const { sql } = db;
      const locker = sql.begin(async (tx) => {
        await tx`LOCK TABLE agent_pods IN ACCESS EXCLUSIVE MODE`;
        await tx`SELECT pg_sleep(2)`;
      });
      const started = Date.now();
      await Promise.all([locker, db.migrateRest()]);
      expect(Date.now() - started).toBeLessThan(20_000);
      expect(await column(sql)).toMatchObject({ column_name: "workload_ensured" });
    } finally {
      await db.drop();
    }
  });

  it("fails fast on a held lock with lock_timeout instead of hanging", async () => {
    const db = await stageDatabase(BEFORE);
    try {
      const { sql } = db;
      const holder = sql.begin(async (tx) => {
        await tx`LOCK TABLE agent_pods IN ACCESS EXCLUSIVE MODE`;
        await tx`SELECT pg_sleep(3)`;
      });
      const contender = postgres(
        process.env.OPTIO_TEST_PG_URL ??
          "postgres://optio_test:optio_test@127.0.0.1:55432/postgres",
        { max: 1, onnotice: () => {} },
      );
      const started = Date.now();
      let timedOut = false;
      try {
        await contender.unsafe(
          `SET lock_timeout = '1s'; ALTER TABLE agent_pods ADD COLUMN IF NOT EXISTS workload_ensured boolean NOT NULL DEFAULT false`,
        );
      } catch {
        timedOut = true;
      }
      expect(timedOut).toBe(true);
      expect(Date.now() - started).toBeLessThan(3_000);
      await contender.end({ timeout: 5 });
      await holder;

      expect(await column(sql)).toBeUndefined();
      await db.migrateRest();
      expect(await column(sql)).toMatchObject({ column_name: "workload_ensured" });
    } finally {
      await db.drop();
    }
  });
});
