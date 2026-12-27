import { is } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import { expect, it } from "vitest";
import * as schema from "../db/schema.js";
import { JOINS, WORK } from "./board-exposure.js";

/** Ids of people, workspaces, configuration and machinery: they carry no agent's words. */
const NOT_WORK = new Set(
  `id workspace_id user_id owner_user_id created_by updated_by confirmed_by auto_merge_confirmed_by
   started_by disabled_by default_workspace_id login_session_id request_id trigger_id repo_id
   pod_id last_pod_id sticky_pod_id repo_pod_id host_id local_host_id container_id credential_id
   connection_id provider_id webhook_id skill_id share_id owner_team_id pairing_token_id
   remote_workspace_connection_id source_id`.split(/\s+/),
);

/** Columns of work tables that look like links and aren't. */
const NOT_LINKS = new Set([
  // The agent CLI's own session id.
  "tasks.session_id",
  "persistent_agents.session_id",
  "interactive_sessions.agent_session_id",
  "local_terminals.agent_session_id",
  "persistent_agent_turns.session_id",
  "pr_review_runs.session_id",
  "pr_review_runs.resume_session_id",
  // Another service's id.
  "tasks.ticket_external_id",
  "local_terminals.ticket_external_id",
  "tasks.pr_review_seen_id",
]);

/** Tables that name work twice, both times the same piece: a row about it, not a step to another. */
const SAME_WORK: Record<string, string> = {
  board_lost_links: "to_id from_id",
  agent_team_reports: "team_id member_id batch_id",
  optio_board_deliveries: "session_id batch_id",
  optio_board_posts: "session_id turn_id",
  persistent_agent_messages: "agent_id turn_id",
  pr_review_chat_messages: "pr_review_id run_id",
  pr_review_events: "pr_review_id run_id",
  session_tool_approvals: "session_id turn_id",
  task_logs: "task_id workflow_run_id pr_review_run_id persistent_agent_turn_id",
  workflow_triggers: "workflow_id target_id",
};

const configs = (Object.values(schema) as unknown[])
  .filter((t): t is PgTable => is(t, PgTable))
  .map(getTableConfig);

it("follows every link between pieces of work, or says why it isn't one", () => {
  const followed = new Set(
    WORK()
      .flatMap((w) => w.links)
      .map((c) => `${getTableConfig(c.table).name}.${c.name}`),
  );
  const work = new Set(WORK().map((w) => getTableConfig(w.table).name));
  const joins = new Set(JOINS().map((j) => getTableConfig(j.to.table).name));
  // Views over `tasks`.
  const views = new Set(["repo_tasks", "workflow_runs"]);
  const lost: string[] = [];
  for (const { name, columns } of configs) {
    if (views.has(name)) continue;
    const ids = columns
      .filter((c) => (c.getSQLType() === "uuid" || c.name.endsWith("_id")) && !NOT_WORK.has(c.name))
      .map((c) => c.name);
    if (work.has(name)) {
      for (const id of ids)
        if (!followed.has(`${name}.${id}`) && !NOT_LINKS.has(`${name}.${id}`))
          lost.push(`${name}.${id}: add it to WORK in board-exposure.ts`);
      continue;
    }
    const uuids = ids.filter((id) => columns.find((c) => c.name === id)!.getSQLType() === "uuid");
    // Naming two pieces of work can be a step from one to the other.
    if (uuids.length > 1 && !joins.has(name) && SAME_WORK[name] !== uuids.join(" "))
      lost.push(`${name} (${uuids.join(" ")}): add it to JOINS in board-exposure.ts`);
  }
  expect(lost).toEqual([]);
});

it("knows every table that takes its ids from newWorkId", async () => {
  const { newWorkId } = await import("../db/work-id.js");
  const views = ["repo_tasks", "workflow_runs"];
  const reserved = configs
    .filter((t) => t.columns.some((c) => c.name === "id" && c.defaultFn === newWorkId))
    .map((t) => t.name)
    .filter((name) => !views.includes(name));
  expect(reserved.sort()).toEqual(
    WORK()
      .map((w) => getTableConfig(w.table).name)
      .sort(),
  );
});
