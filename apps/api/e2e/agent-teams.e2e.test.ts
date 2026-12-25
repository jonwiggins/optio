import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { and, eq } from "drizzle-orm";
import type { AgentTeam } from "@optio/shared";
import { startApiServer, waitFor, type ApiServerHandle } from "../src/test-utils/e2e/api-server.js";
import { controllerGrantKey, issueControllerToken } from "../src/services/controller-auth.js";
import { getRedisClient } from "../src/services/event-bus.js";
import { db } from "../src/db/client.js";
import { persistentAgentTurns, sessionChatTurns } from "../src/db/schema.js";

let api: ApiServerHandle;
const clients: Client[] = [];
let ws: WebSocket;
beforeAll(async () => {
  api = await startApiServer({
    env: {
      OPTIO_TEAM_SWEEP_INTERVAL: "1000",
      OPTIO_TEAM_REPORT_GATHER_MS: "3000",
      OPTIO_TEAM_REPORT_INTERVAL_MS: "1000",
    },
  });
  await json("/api/secrets", { name: "ANTHROPIC_API_KEY", value: "dummy-test-key" });
}, 150_000);
afterAll(async () => {
  ws?.close();
  await Promise.all(clients.map((c) => c.close().catch(() => {})));
  await api?.stop();
});

async function json(path: string, body?: unknown) {
  const res = await fetch(api.baseUrl + path, {
    method: body ? "POST" : "GET",
    headers: body ? { "content-type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  expect(res.ok, `${path}: ${res.status}`).toBe(true);
  return res.json();
}

/** The fake agent can't call MCP, so the test does, with a credential for the same live run. */
async function as(grant: {
  kind: "session-turn" | "turn";
  id: string;
  access: "manage" | "team";
}): Promise<Client> {
  await waitFor(() => getRedisClient().get(controllerGrantKey(grant)), {
    timeoutMs: 90_000,
    label: "the worker issued the run's credential",
  });
  const token = await issueControllerToken({ ...grant, workspaceId: null, ownerUserId: null });
  const client = new Client({ name: "team-e2e", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${api.baseUrl}/api/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }),
  );
  clients.push(client);
  return client;
}
async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name: `optio_${name}`, arguments: args });
  expect(result.isError, JSON.stringify(result)).not.toBe(true);
  return JSON.parse((result.content as Array<{ text: string }>)[0].text);
}

it("starts a team from one approved plan, hears its reports and ends it", async () => {
  const frames: any[] = [];
  ws = new WebSocket(`${api.baseUrl.replace("http", "ws")}/ws/optio/chat`);
  ws.addEventListener("message", (event) => frames.push(JSON.parse(String(event.data))));
  await waitFor(async () => frames.find((f) => f.type === "status"), { label: "chat ready" });
  const { sessionId } = frames.find((f) => f.type === "history");
  ws.send(
    JSON.stringify({
      type: "message",
      content: "Compare both parsers and tell me which is faster [[mock:sleep:15000]]",
      requestId: randomUUID(),
    }),
  );
  const turn = await waitFor(
    async () =>
      (
        await db
          .select()
          .from(sessionChatTurns)
          .where(
            and(eq(sessionChatTurns.sessionId, sessionId), eq(sessionChatTurns.state, "running")),
          )
      )[0],
    { label: "coordinator turn" },
  );
  const coordinator = await as({ kind: "session-turn", id: turn.id, access: "manage" });
  const starting = call(coordinator, "start_team", {
    summary: "Time both parsers and check the numbers",
    members: [
      {
        name: "Timer",
        role: "researcher",
        goal: "Time parser A and parser B",
        acceptance: "Two numbers and the command that gave them",
      },
      {
        name: "Checker",
        role: "verifier",
        goal: "Repeat the measurement",
        acceptance: "Says whether the numbers hold",
        lifetime: "persistent",
        expiresInHours: 2,
      },
    ],
  });
  const card = await waitFor(async () => frames.find((f) => f.type === "action_proposal"), {
    label: "plan card",
  });
  // One card with the whole plan and its limits, and nothing started before it is approved.
  expect(card.description).toBe("Start 2 agents: Time both parsers and check the numbers");
  expect(card.plan.members.map((m: any) => [m.name, m.lifetime, m.expiresInHours])).toEqual([
    ["Timer", "finite", 24],
    ["Checker", "persistent", 2],
  ]);
  expect(card.plan.limits).toMatchObject({ members: 10, active: 0, depth: 2, spendUsd: 25 });
  expect(card.items.join("\n")).toContain("Finished when: Says whether the numbers hold");
  const about = async (id: string): Promise<AgentTeam[]> =>
    (await json(`/api/teams/about/${id}`)).teams;
  expect(await about(sessionId)).toEqual([]);
  ws.send(JSON.stringify({ type: "approve", actionId: card.actionId }));
  const started = await starting;
  expect(started.members.map((m: any) => m.started)).toEqual([true, true]);
  expect(frames.filter((f) => f.type === "action_proposal")).toHaveLength(1);

  const [team] = await about(sessionId);
  const agent = team.members.find((m) => m.name === "Checker")!;
  // The same team from a member's own page, and its parent in the Work list.
  expect((await about(agent.workId))[0].id).toBe(team.id);
  const { rows } = await json("/api/work");
  expect(rows.find((r: any) => r.id === agent.workId).startedBy).toMatchObject({
    href: `/work/${sessionId}`,
    role: "verifier",
  });

  // The worker gave the persistent member a credential that reports and nothing more.
  const memberTurn = await waitFor(
    async () =>
      (
        await db
          .select()
          .from(persistentAgentTurns)
          .where(eq(persistentAgentTurns.agentId, agent.workId))
      )[0],
    { timeoutMs: 90_000, label: "member turn" },
  );
  const member = await as({ kind: "turn", id: memberTurn.id, access: "team" });
  expect((await member.listTools()).tools.map((t) => t.name).sort()).toEqual([
    "optio_read_inbox",
    "optio_report",
  ]);
  await call(member, "report", { kind: "done", report: "The numbers hold: B is faster" });

  const heard = await waitFor(
    async () => {
      const said = frames.filter((f) => f.type === "action_result" && f.origin === "team");
      const text = said.map((f) => f.content).join("\n");
      return text.includes("The numbers hold: B is faster") && text.includes("Timer") ? said : null;
    },
    { timeoutMs: 120_000, label: "team reports reach the coordinator" },
  );
  expect(heard.length).toBeLessThanOrEqual(2);
  const ended = await waitFor(
    async () => {
      const [t] = await about(sessionId);
      return t.activeMembers === 0 ? t : null;
    },
    { timeoutMs: 90_000, label: "every member ended" },
  );
  expect(ended.members.map((m) => [m.name, m.status])).toEqual([
    ["Timer", "done"],
    ["Checker", "done"],
  ]);
  expect((await json(`/api/persistent-agents/${agent.workId}`)).agent.state).toBe("archived");
  expect(Number(ended.spendUsd)).toBeGreaterThan(0);
}, 300_000);
