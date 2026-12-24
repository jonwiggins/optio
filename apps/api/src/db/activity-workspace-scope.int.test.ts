/**
 * The upgrade that scoped the activity feed to the caller's workspace
 * (`1797036139_activity_workspace_scope`), on a deployment that already has
 * history: pod health events take their pod's workspace, and Job and
 * connection actions logged without one take their target's. What can't be
 * attributed keeps no workspace, which the feed shows to deployment admins
 * only; nothing already filed under a workspace is moved.
 */
import { expect, it } from "vitest";
import { stageDatabase } from "../test-utils/integration/staged-migration.js";

it("files older pod events and Job and connection actions under their workspace, and only those", async () => {
  const db = await stageDatabase("1797010000_local_subagents");
  try {
    const { sql } = db;
    const [ws] =
      await sql`INSERT INTO workspaces (name, slug) VALUES ('Team A', 'team-a') RETURNING id`;
    const [other] =
      await sql`INSERT INTO workspaces (name, slug) VALUES ('Team B', 'team-b') RETURNING id`;
    const [job] = await sql`INSERT INTO work_definitions (kind, name, workspace_id, prompt)
      VALUES ('standalone', 'Nightly', ${ws.id}, 'hi') RETURNING id`;
    const [run] = await sql`INSERT INTO tasks (kind, work_id, workspace_id)
      VALUES ('standalone', ${job.id}, ${ws.id}) RETURNING id`;
    const [provider] =
      await sql`INSERT INTO connection_providers (slug, name) VALUES ('mock', 'Mock') RETURNING id`;
    const [conn] = await sql`INSERT INTO connections (name, provider_id, workspace_id)
      VALUES ('Shared', ${provider.id}, ${ws.id}) RETURNING id`;
    const [assignment] =
      await sql`INSERT INTO connection_assignments (connection_id) VALUES (${conn.id}) RETURNING id`;
    const [pod] = await sql`INSERT INTO agent_pods (pool, pool_key, workspace_id)
      VALUES ('repo', 'https://g.test/a', ${ws.id}) RETURNING id`;

    await sql`INSERT INTO pod_health_events (repo_pod_id, repo_url, event_type, message) VALUES
      (${pod.id}, 'https://g.test/a', 'crashed', 'live pod'),
      (gen_random_uuid(), 'https://g.test/gone', 'oom_killed', 'reaped pod')`;
    // `conversation_snippet` labels each row for the assertions below.
    await sql`INSERT INTO optio_actions (action, workspace_id, params, result, success, conversation_snippet) VALUES
      ('workflow.create', null, '{}', jsonb_build_object('id', ${job.id}::text), true, 'job by result'),
      ('workflow.update', null, jsonb_build_object('workflowId', ${job.id}::text), null, true, 'job by param'),
      ('workflow_run.create', null, '{}', jsonb_build_object('id', ${run.id}::text), true, 'run'),
      ('connection.create', null, '{}', jsonb_build_object('id', ${conn.id}::text), true, 'connection by result'),
      ('connection.assign', null, jsonb_build_object('connectionId', ${conn.id}::text), null, true, 'connection by param'),
      ('connection_assignment.update', null, jsonb_build_object('assignmentId', ${assignment.id}::text), null, true, 'assignment'),
      ('workflow.delete', null, jsonb_build_object('workflowId', gen_random_uuid()::text), null, true, 'deleted job'),
      ('connection.delete', null, '{"connectionId":"not-a-uuid"}', null, true, 'malformed target'),
      ('usage.export', null, '{}', null, true, 'the deployment''s own'),
      ('repo.update', null, jsonb_build_object('id', ${job.id}::text), null, true, 'another kind of action'),
      ('workflow.update', ${other.id}, jsonb_build_object('workflowId', ${job.id}::text), null, true, 'already filed elsewhere')`;

    await db.migrateRest("1797036139_activity_workspace_scope");

    const events = await sql`SELECT message, workspace_id FROM pod_health_events ORDER BY message`;
    expect(events).toMatchObject([
      { message: "live pod", workspace_id: ws.id },
      { message: "reaped pod", workspace_id: null },
    ]);
    const filed = Object.fromEntries(
      (await sql`SELECT conversation_snippet AS label, workspace_id FROM optio_actions`).map(
        (r) => [r.label, r.workspace_id],
      ),
    );
    expect(filed).toEqual({
      "job by result": ws.id,
      "job by param": ws.id,
      run: ws.id,
      "connection by result": ws.id,
      "connection by param": ws.id,
      assignment: ws.id,
      "deleted job": null,
      "malformed target": null,
      "the deployment's own": null,
      "another kind of action": null,
      "already filed elsewhere": other.id,
    });
  } finally {
    await db.drop();
  }
}, 180_000);
