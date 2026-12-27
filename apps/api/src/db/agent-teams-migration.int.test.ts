import { sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { stageDatabase } from "../test-utils/integration/staged-migration.js";
import { db as fresh } from "./client.js";

const TEAMS = "1798200000_agent_teams";

/** Every column, constraint and index, whatever order the migrations ran in. */
const SCHEMA = `
  SELECT table_name || '.' || column_name || ' ' || data_type || ' ' || is_nullable || ' ' ||
    coalesce(column_default, '') AS item
  FROM information_schema.columns WHERE table_schema = 'public'
  UNION ALL SELECT conrelid::regclass || ' ' || conname || ' ' || pg_get_constraintdef(oid)
  FROM pg_constraint WHERE connamespace = 'public'::regnamespace AND contype <> 'n'
  UNION ALL SELECT indexdef FROM pg_indexes WHERE schemaname = 'public'
  ORDER BY 1`;

it("upgrades a database that already has a later migration, and leaves it as a new install", async () => {
  // The team migration is older than the last one a deployment already ran.
  const staged = await stageDatabase("1798240000_provisioning_retries", { without: [TEAMS] });
  try {
    const { sql: old } = staged;
    const [{ teams }] = await old`SELECT to_regclass('agent_teams') AS teams`;
    expect(teams).toBeNull();
    const [session] = await old`INSERT INTO interactive_sessions (repo_url, branch, moved_from)
      VALUES ('', '', '{"state":"ready"}') RETURNING id`;
    await old`INSERT INTO session_chat_turns (session_id, request_id, prompt_hash, state)
      VALUES (${session.id}, gen_random_uuid(), 'x', 'queued')`;
    await old`INSERT INTO optio_settings DEFAULT VALUES`;
    const [task] = await old`INSERT INTO tasks
      (title, prompt, repo_url, agent_type, state, provisioning_retries, provisioning_retry_at, provisioning_error)
      VALUES ('T', 'P', 'https://github.com/example/r', 'claude-code', 'queued', 2, now() + interval '1 hour', 'no room')
      RETURNING id`;

    await staged.migrateRest();
    // A person had typed what was queued before; what doesn't say is not a person's.
    const [turn] = await old`SELECT origin, sent_at IS NOT NULL AS sent FROM session_chat_turns`;
    expect(turn).toEqual({ origin: "person", sent: true });
    const [moved] = await old`SELECT moved_from FROM interactive_sessions`;
    expect(moved.moved_from).toEqual({ state: "ready" });
    const [settings] = await old`SELECT team_max_members, team_max_depth FROM optio_settings`;
    expect(settings).toEqual({ team_max_members: 10, team_max_depth: 2 });
    const [waiting] = await old`SELECT state, provisioning_retries, provisioning_error
      FROM repo_tasks WHERE id = ${task.id}`;
    expect(waiting).toEqual({
      state: "queued",
      provisioning_retries: 2,
      provisioning_error: "no room",
    });
    const items = (rows: Iterable<Record<string, unknown>>) => [...rows].map((r) => r.item);
    expect(items(await old.unsafe(SCHEMA))).toEqual(items(await fresh.execute(sql.raw(SCHEMA))));

    const ran = async () =>
      (await old`SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations`)[0].n;
    const before = await ran();
    await staged.migrateRest();
    expect(await ran()).toBe(before);
  } finally {
    await staged.drop();
  }
}, 180_000);
