/**
 * Every controller tool, and whether it can cause work to run. A new tool
 * fails here until somebody decides (ToolEffect in controller-mcp.ts).
 */
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { db } from "../db/client.js";
import { persistentAgents, workRuns } from "../db/schema.js";
import { insertTask, insertWorkflow } from "../test-utils/integration/fixtures.js";
import {
  job,
  member,
  membersOf,
  newTurn,
  plan,
  runPrincipal,
  sessionPrincipal,
  world,
} from "../test-utils/integration/agent-teams.js";
import { createControllerMcp, toolEffects, type ToolEffect } from "./controller-mcp.js";
import type { ControllerPrincipal } from "./controller-auth.js";
import * as controller from "./controller-service.js";
import * as teams from "./agent-teams.js";
import { upsertSettings } from "./optio-settings-service.js";

vi.mock("./reconcile-queue.js", () => ({ enqueueReconcile: vi.fn() }));

const READ = false;
/** Changes something, and starts nothing. */
const WRITE = true;
const EFFECTS: Record<string, ToolEffect> = {
  // New work: joins the caller's team, refused before asking when it has no room.
  start_team: "starts",
  create_work: "starts",
  run_work: "starts",
  create_review: "starts",
  send_review_message: "starts",
  // What saved work does by itself later: taken on by the team, or the person's own act.
  update_work: "changes",
  set_work_enabled: "changes",
  set_schedule: "changes",
  create_trigger: "changes",
  update_trigger: "changes",
  update_prompt: "changes",
  // A run that exists: whoever repeats it answers for it.
  control_run: "again",
  control_review: "again",
  control_session: "again",
  // Agents that have their place already.
  send_message: "wakes",
  send_session_message: "wakes",
  message_team: "wakes",
  control_agent: "wakes",
  stop_team: WRITE,
  delete_work: WRITE,
  delete_schedule: WRITE,
  delete_trigger: WRITE,
  create_prompt: WRITE,
  delete_prompt: WRITE,
  update_review: WRITE,
  write_task_comment: WRITE,
  merge_pr: WRITE,
  // These two have approval rules of their own.
  motepost_post: WRITE,
  motepost_mute_thread: WRITE,
  report: READ,
  team_status: READ,
  wait_for_team: READ,
  context: READ,
  list_work: READ,
  list_repos: READ,
  list_machines: READ,
  get_work: READ,
  list_triggers: READ,
  list_runs: READ,
  get_run_logs: READ,
  list_agents: READ,
  read_inbox: READ,
  list_subagents: READ,
  get_subagent_history: READ,
  get_session_history: READ,
  list_prompts: READ,
  get_prompt: READ,
  preview_prompt: READ,
  get_environment: READ,
  get_review_chat: READ,
  get_pr_status: READ,
  get_models: READ,
  get_task_activity: READ,
  plan_instance_update: READ,
  get_instance_update: READ,
  motepost_channels: READ,
  motepost_feed: READ,
  motepost_members: READ,
  motepost_search: READ,
  motepost_mentions: READ,
  motepost_subscribe: READ,
  motepost_context: READ,
  motepost_catchup: READ,
  slack_sources: READ,
  slack_read: READ,
};

async function connect(p: ControllerPrincipal) {
  const server = createControllerMcp(p);
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return async (name: string, args: Record<string, unknown>) => {
    const r = await client.callTool({ name: `optio_${name}`, arguments: args });
    const text = (r.content as { text: string }[])[0].text;
    return r.isError ? text : null;
  };
}

it("has decided for every tool whether it can cause work to run", () => {
  const actor = { userId: randomUUID(), workspaceId: randomUUID(), isAdmin: false };
  const channel = {
    id: "a".repeat(64),
    canPost: true,
    enrolled: true,
    canSubscribe: true,
    indexed: true,
  };
  const base = { actor, access: "manage" as const, name: "x" };
  const session = { kind: "session-turn" as const, id: randomUUID(), sessionId: randomUUID() };
  const agent = { kind: "turn" as const, id: randomUUID(), agentId: randomUUID() };
  const motePost = { address: "a", channels: [channel] };
  const principals = [
    {
      ...base,
      run: session,
      teamMemberId: randomUUID(),
      sessionPolicy: {
        confirmWrites: true,
        enabledTools: [],
        origin: "person",
        instancePreview: true,
      },
    },
    { ...base, run: agent },
    { ...base, access: "read", run: session, motePost },
    { ...base, access: "read", run: agent, motePost },
  ] as unknown as ControllerPrincipal[];
  const found = Object.fromEntries(
    principals.flatMap((p) => [...toolEffects.get(createControllerMcp(p))!]),
  );
  expect(found).toEqual(EFFECTS);
});

/** One call of each tool that can cause a run, on somebody else's work. */
const CALLS: Record<string, (ids: Record<string, string>) => Record<string, unknown>> = {
  start_team: () => ({ ...plan(member("Extra")) }),
  create_work: () => ({ spec: job() }),
  run_work: ({ definition }) => ({ id: definition }),
  create_review: () => ({ prUrl: "https://example.test/o/r/pull/1" }),
  send_review_message: ({ definition }) => ({ id: definition, message: "Go" }),
  update_work: ({ definition }) => ({ id: definition, spec: job() }),
  set_work_enabled: ({ definition }) => ({ id: definition, enabled: true }),
  set_schedule: ({ definition }) => ({ id: definition, cron: "* * * * *" }),
  create_trigger: ({ definition }) => ({
    id: definition,
    trigger: { type: "schedule", config: { cronExpression: "* * * * *", timezone: "UTC" } },
  }),
  update_trigger: ({ definition }) => ({
    id: definition,
    triggerId: randomUUID(),
    changes: { enabled: true },
  }),
  update_prompt: ({ prompt }) => ({ id: prompt, changes: { template: "Changed" } }),
  control_run: ({ run }) => ({ id: run, action: "retry" }),
  control_review: ({ definition }) => ({ id: definition, action: "rereview" }),
  control_session: ({ session }) => ({ id: session, action: "end" }),
  send_message: ({ agent }) => ({ to: agent, body: "Hi" }),
  send_session_message: ({ session }) => ({ id: session, body: "Hi" }),
  message_team: ({ agent }) => ({ body: "Hi", memberId: agent }),
  control_agent: ({ agent }) => ({ id: agent, action: "resume" }),
};
const SESSION_ONLY = ["control_session", "send_session_message"];
const causing = Object.keys(EFFECTS).filter((name) => typeof EFFECTS[name] === "string");

it("keeps every tool that can cause a run off work outside a member's team", async () => {
  expect(Object.keys(CALLS).sort()).toEqual([...causing].sort());
  vi.stubEnv("OPTIO_AUTH_DISABLED", "false");
  const { p, ws, user, session } = await world();
  await upsertSettings({ confirmWrites: false, teamMaxMembers: 1 }, ws.id);
  await controller.createControllerWork(p, {
    ...job(),
    settings: { controllerAccess: "manage" },
  });
  const [lead] = await membersOf(session.id);
  const { createNamedTemplate } = await import("./prompt-template-service.js");
  const prompt = await createNamedTemplate({
    name: `P ${randomUUID()}`,
    template: "Original",
    kind: "prompt",
    workspaceId: ws.id,
    ownerUserId: user.id,
  });
  const [agent] = await db
    .insert(persistentAgents)
    .values({
      workspaceId: ws.id,
      ownerUserId: user.id,
      slug: randomUUID(),
      name: "Stranger",
      initialPrompt: "x",
    })
    .returning();
  const ids = {
    definition: (await insertWorkflow({ workspaceId: ws.id, ownerUserId: user.id })).id,
    run: (await insertTask({ workspaceId: ws.id, ownerUserId: user.id, state: "failed" })).id,
    prompt: prompt.id,
    agent: agent.id,
    session: randomUUID(),
  };
  const call = await connect(runPrincipal(lead, p));
  for (const name of causing.filter((n) => !SESSION_ONLY.includes(n)))
    expect(await call(name, CALLS[name](ids)), name).toMatch(
      /only act on work you started|only message its members|1 of 1 members|not found|haven't started any|No working member|review/i,
    );
  const [run] = await db.select().from(workRuns).where(eq(workRuns.id, ids.run));
  expect(run.state).toBe("failed");
  vi.unstubAllEnvs();
});

it("asks for each of them when the conversation confirms changes or its turn wasn't the person's", async () => {
  vi.stubEnv("OPTIO_AUTH_DISABLED", "false");
  const { p, session } = await world();
  // A turn that has ended can't be answered, so a tool that asks is refused right there.
  const turn = await newTurn(session.id, "team");
  const { sessionChatTurns, sessionToolApprovals } = await import("../db/schema.js");
  await db
    .update(sessionChatTurns)
    .set({ state: "completed", finishedAt: new Date() })
    .where(eq(sessionChatTurns.id, turn.id));
  const asking = sessionPrincipal(session, turn.id, "team");
  asking.sessionPolicy!.confirmWrites = true;
  const call = await connect(asking);
  const ids = Object.fromEntries(
    ["definition", "run", "prompt", "agent", "session"].map((k) => [k, randomUUID()]),
  );
  for (const name of causing)
    expect(await call(name, CALLS[name](ids)), name).toContain("Approval expired");
  const rows = await db
    .select()
    .from(sessionToolApprovals)
    .where(eq(sessionToolApprovals.sessionId, session.id));
  expect(rows.map((r) => r.tool).sort()).toEqual([...causing].sort());
  expect(await teams.memberFor([p.run!.sessionId!])).toBeNull();
  expect(await membersOf(session.id)).toEqual([]);
});
