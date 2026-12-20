import { describe, expect, it } from "vitest";
import type postgres from "postgres";
import { stageDatabase } from "../test-utils/integration/staged-migration.js";

const BEFORE = "1797219300_provisioning_retry";

function pgErrorCode(err: unknown): string | undefined {
  for (let e = err as { code?: string; cause?: unknown } | undefined; e;) {
    if (typeof e.code === "string") return e.code;
    e = e.cause as { code?: string; cause?: unknown } | undefined;
  }
  return undefined;
}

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
  it("adds workload_ensured default false and backfills existing StatefulSet rows", async () => {
    const db = await stageDatabase(BEFORE);
    try {
      const { sql } = db;
      const [pod] = await sql`
        INSERT INTO agent_pods (pool, pool_key, state, managed_by)
        VALUES ('repo', 'key', 'error', 'statefulset')
        RETURNING id`;
      const [legacy] = await sql`
        INSERT INTO agent_pods (pool, pool_key, state, managed_by, pod_name)
        VALUES ('repo', 'legacy-key', 'error', 'statefulset', NULL)
        RETURNING id`;
      const [bare] = await sql`
        INSERT INTO agent_pods (pool, pool_key, state, managed_by)
        VALUES ('repo', 'bare-key', 'error', 'bare-pod')
        RETURNING id`;

      expect(await column(sql)).toBeUndefined();
      await db.migrateRest();

      expect(await column(sql)).toMatchObject({
        column_name: "workload_ensured",
        is_nullable: "NO",
        data_type: "boolean",
      });
      expect((await column(sql))?.column_default).toBe("false");

      const rows = await sql`
        SELECT id, workload_ensured FROM agent_pods
        WHERE id IN (${pod.id}, ${legacy.id}, ${bare.id})`;
      const byId = new Map(rows.map((r) => [r.id, r.workload_ensured]));
      expect(byId.get(pod.id)).toBe(true);
      expect(byId.get(legacy.id)).toBe(true);
      expect(byId.get(bare.id)).toBe(false);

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

  it("migrateSafe fails with lock_not_available on a held lock instead of hanging", async () => {
    const db = await stageDatabase(BEFORE);
    try {
      const { sql } = db;
      const holder = sql.begin(async (tx) => {
        await tx`LOCK TABLE agent_pods IN ACCESS EXCLUSIVE MODE`;
        await tx`SELECT pg_sleep(3)`;
      });
      const started = Date.now();
      const err = await db.migrateRest(undefined, { lockTimeoutMs: 1_000 }).catch((e) => e);
      expect(Date.now() - started).toBeLessThan(3_000);
      expect(pgErrorCode(err)).toBe("55P03");
      await holder;

      expect(await column(sql)).toBeUndefined();
      await db.migrateRest();
      expect(await column(sql)).toMatchObject({ column_name: "workload_ensured" });
    } finally {
      await db.drop();
    }
  });
});
