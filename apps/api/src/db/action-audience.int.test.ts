import { expect, it } from "vitest";
import { stageDatabase } from "../test-utils/integration/staged-migration.js";

it("recovers historical action owners without exposing malformed, missing or foreign resources", async () => {
  const db = await stageDatabase("1797036139_activity_workspace_scope");
  try {
    const { sql } = db;
    const [owner] = await sql`INSERT INTO users (provider, external_id, email, display_name)
      VALUES ('github', 'owner', 'o@example.test', 'Owner') RETURNING id`;
    const [ws] =
      await sql`INSERT INTO workspaces (name, slug) VALUES ('Team', 'team') RETURNING id`;
    const [job] =
      await sql`INSERT INTO work_definitions (kind, name, workspace_id, owner_user_id, prompt)
      VALUES ('standalone', 'Private', ${ws.id}, ${owner.id}, 'hi') RETURNING id`;
    await sql`INSERT INTO optio_actions (action, workspace_id, params, success) VALUES
      ('workflow_trigger.create', null, jsonb_build_object('workflowId', ${job.id}::text), true),
      ('workflow.delete', ${ws.id}, jsonb_build_object('workflowId', gen_random_uuid()), true),
      ('workflow.update', gen_random_uuid(), jsonb_build_object('workflowId', ${job.id}::text), true),
      ('connection.test', ${ws.id}, '{"id":"malformed"}', true),
      ('mcp.create_work', ${ws.id}, '{}', true),
      ('usage.export', null, '{}', true)`;
    await db.migrateRest();
    const rows =
      await sql`SELECT action, workspace_id, audience FROM optio_actions ORDER BY action`;
    expect(rows).toMatchObject([
      { action: "connection.test", audience: null },
      { action: "mcp.create_work", audience: null },
      { action: "usage.export", audience: "shared" },
      { action: "workflow.delete", audience: null },
      { action: "workflow.update", audience: null },
      { action: "workflow_trigger.create", workspace_id: ws.id, audience: owner.id },
    ]);
  } finally {
    await db.drop();
  }
}, 180_000);
