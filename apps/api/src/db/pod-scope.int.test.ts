import { expect, it } from "vitest";
import { stageDatabase } from "../test-utils/integration/staged-migration.js";

it("upgrades existing repos without changing worktree setup or opting them into isolation", async () => {
  const db = await stageDatabase("1797215954_repo_worktree_setup");
  try {
    const { sql } = db;
    const [repo] = await sql`INSERT INTO repos (repo_url, full_name, worktree_setup)
      VALUES ('https://github.com/example/upgrade', 'example/upgrade', '{"commands":"npm ci","reviews":true}')
      RETURNING id`;
    await db.migrateRest();
    const [after] = await sql`SELECT worktree_setup, pod_scope FROM repos WHERE id = ${repo.id}`;
    expect(after).toEqual({
      worktree_setup: { commands: "npm ci", reviews: true },
      pod_scope: null,
    });
    await sql`UPDATE repos SET pod_scope = 'run' WHERE id = ${repo.id}`;
    await db.migrateRest();
    const [again] = await sql`SELECT pod_scope FROM repos WHERE id = ${repo.id}`;
    expect(again.pod_scope).toBe("run");
  } finally {
    await db.drop();
  }
}, 180_000);
