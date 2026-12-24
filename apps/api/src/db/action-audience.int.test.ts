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

it("gives older entries about a private Job or connection to the owner it still has, whoever acted", async () => {
  const db = await stageDatabase("1797036139_activity_workspace_scope");
  try {
    const { sql } = db;
    const person = async (name: string) => {
      const [row] = await sql`INSERT INTO users (provider, external_id, email, display_name)
        VALUES ('github', ${name}, ${name + "@example.test"}, ${name}) RETURNING id`;
      return row.id as string;
    };
    const owner = await person("owner");
    const admin = await person("admin");
    const [ws] =
      await sql`INSERT INTO workspaces (name, slug) VALUES ('Team', 'team') RETURNING id`;
    const job = async (name: string, ownerId: string | null) => {
      const [row] =
        await sql`INSERT INTO work_definitions (kind, name, workspace_id, owner_user_id, prompt)
        VALUES ('standalone', ${name}, ${ws.id}, ${ownerId}, 'hi') RETURNING id`;
      return row.id as string;
    };
    const privateJob = await job("Private", owner);
    const sharedJob = await job("Shared", null);
    const [run] = await sql`INSERT INTO tasks (kind, work_id, workspace_id, owner_user_id)
      VALUES ('standalone', ${privateJob}, ${ws.id}, ${owner}) RETURNING id`;
    const [provider] =
      await sql`INSERT INTO connection_providers (slug, name) VALUES ('mock', 'Mock') RETURNING id`;
    const connection = async (name: string, ownerId: string | null) => {
      const [row] =
        await sql`INSERT INTO connections (name, provider_id, workspace_id, owner_user_id)
        VALUES (${name}, ${provider.id}, ${ws.id}, ${ownerId}) RETURNING id`;
      return row.id as string;
    };
    const privateConn = await connection("Private", owner);
    const sharedConn = await connection("Shared", null);
    const [assignment] =
      await sql`INSERT INTO connection_assignments (connection_id) VALUES (${privateConn}) RETURNING id`;

    // `conversation_snippet` labels each row; the actor is the owner or an admin.
    await sql`INSERT INTO optio_actions (action, workspace_id, user_id, params, result, success, conversation_snippet) VALUES
      ('workflow.create', ${ws.id}, ${owner}, '{}', jsonb_build_object('id', ${privateJob}::text), true, 'private job'),
      ('workflow.disable', ${ws.id}, ${admin}, jsonb_build_object('workflowId', ${privateJob}::text), null, true, 'private job, admin acted'),
      ('workflow_run.create', ${ws.id}, ${owner}, '{}', jsonb_build_object('id', ${run.id}::text), true, 'private run'),
      ('workflow_run.cancel', ${ws.id}, ${admin}, jsonb_build_object('workflowRunId', ${run.id}::text), null, true, 'private run, admin acted'),
      ('connection.create', ${ws.id}, ${owner}, '{}', jsonb_build_object('id', ${privateConn}::text), true, 'private connection'),
      ('connection.test', ${ws.id}, ${admin}, jsonb_build_object('id', ${privateConn}::text), null, true, 'private connection, admin acted'),
      ('connection_assignment.update', ${ws.id}, ${owner}, jsonb_build_object('assignmentId', ${assignment.id}::text), null, true, 'private assignment'),
      ('workflow.update', ${ws.id}, ${owner}, jsonb_build_object('workflowId', ${sharedJob}::text), null, true, 'shared job'),
      ('connection.update', ${ws.id}, ${admin}, jsonb_build_object('connectionId', ${sharedConn}::text), null, true, 'shared connection')`;
    await db.migrateRest();

    const rows =
      await sql`SELECT conversation_snippet AS label, audience, subject_id FROM optio_actions`;
    const recorded = Object.fromEntries(rows.map((r) => [r.label, [r.audience, r.subject_id]]));
    expect(recorded).toEqual({
      "private job": [owner, privateJob],
      "private job, admin acted": [owner, privateJob],
      "private run": [owner, privateJob],
      "private run, admin acted": [owner, privateJob],
      "private connection": [owner, privateConn],
      "private connection, admin acted": [owner, privateConn],
      "private assignment": [owner, privateConn],
      "shared job": ["shared", sharedJob],
      "shared connection": ["shared", sharedConn],
    });
  } finally {
    await db.drop();
  }
}, 180_000);
