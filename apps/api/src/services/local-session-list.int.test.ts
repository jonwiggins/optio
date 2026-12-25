/**
 * Integration tests for "On this machine" (local-session-list-service.ts)
 * against real Postgres: what the daemon answers is checked, and sessions
 * Optio already has are matched to their terminals.
 */
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import type { LocalMachineSession, LocalMachineSessionPage } from "@optio/shared";
import { localRoutes } from "../routes/local.js";
import { db } from "../db/client.js";
import { localTerminals, users, workspaceMembers } from "../db/schema.js";
import { buildRouteTestApp } from "../test-utils/build-route-test-app.js";
import { insertWorkspace } from "../test-utils/integration/fixtures.js";
import * as relay from "./local-relay.js";
import { registerHost } from "./local-host-service.js";
import {
  SessionListError,
  deliverSessionListResult,
  listMachineSessions,
} from "./local-session-list-service.js";

const DIR = "/home/dev/app";
const id = (n: number) => `c1545b8e-d116-4761-8921-${String(n).padStart(12, "0")}`;

const session = (n: number, over: Partial<LocalMachineSession> = {}): LocalMachineSession => ({
  agent: "claude-code",
  sessionId: id(n),
  dir: DIR,
  title: `Session ${n}`,
  lastActivityAt: "2026-12-01T00:00:00.000Z",
  open: false,
  ...over,
});

async function makeHost(
  answer: { page?: Partial<LocalMachineSessionPage>; error?: string },
  capabilities = { listSessions: true },
  owner: { userId: string | null; workspaceId: string | null } = {
    userId: null,
    workspaceId: null,
  },
) {
  const host = await registerHost({
    ...owner,
    hostname: `it-list-${Math.random().toString(36).slice(2, 8)}`,
    platform: "darwin",
    dirs: [{ path: DIR }],
  });
  const sent: Array<Record<string, any>> = [];
  relay.registerDaemon(
    host.id,
    owner.userId,
    {
      readyState: 1,
      close() {},
      send(data) {
        const msg = JSON.parse(String(data));
        sent.push(msg);
        if (msg.type !== "session-list") return;
        queueMicrotask(() =>
          deliverSessionListResult(host.id, {
            type: "session-list-result",
            requestId: msg.requestId,
            error: answer.error,
            page: answer.page && {
              sessions: [],
              nextCursor: null,
              hiddenCount: 0,
              missingCount: 0,
              unverifiedCount: 0,
              titlesHidden: false,
              ...answer.page,
            },
          }),
        );
      },
    },
    capabilities,
  );
  return Object.assign(host, { sent });
}

async function terminal(hostId: string, over: Partial<typeof localTerminals.$inferInsert>) {
  const [row] = await db
    .insert(localTerminals)
    .values({
      hostId,
      userId: null,
      title: "In Optio",
      dir: DIR,
      spec: { kind: "agent", agent: "claude-code" },
      state: "exited",
      spawnedBy: "manual",
      ...over,
    })
    .returning();
  return row;
}

beforeEach(() => relay.resetRelayForTests());
afterEach(() => relay.resetRelayForTests());

describe("listMachineSessions", () => {
  it("passes on that a session couldn't be checked", async () => {
    const host = await makeHost({
      page: { sessions: [{ ...session(1), openUnknown: true }, session(2)] },
    });
    const { sessions } = await listMachineSessions(host, null, {});
    expect(sessions.map((s) => s.openUnknown)).toEqual([true, undefined]);
  });

  it("asks the daemon with the query and passes its page on", async () => {
    const host = await makeHost({
      page: {
        sessions: [session(1)],
        nextCursor: `5:${id(2)}`,
        hiddenCount: 7,
        missingCount: 2,
        unverifiedCount: 1,
      },
    });
    const page = await listMachineSessions(host, null, { search: "login", limit: 10 });
    expect(host.sent[0]).toMatchObject({
      type: "session-list",
      query: { search: "login", limit: 10 },
    });
    expect(page).toEqual({
      sessions: [{ ...session(1), branch: undefined, live: undefined, work: null }],
      nextCursor: `5:${id(2)}`,
      hiddenCount: 7,
      missingCount: 2,
      unverifiedCount: 1,
      titlesHidden: false,
    });
  });

  it("passes on that the counts were kept, and how to turn titles on", async () => {
    const titlesCommand = "optio local grants work --execute --session-titles";
    const kept = { hiddenCount: null, missingCount: null, unverifiedCount: null };
    const host = await makeHost({ page: { ...kept, titlesHidden: true, titlesCommand } });
    expect(await listMachineSessions(host, null, {})).toMatchObject({
      ...kept,
      titlesHidden: true,
      titlesCommand,
    });
  });

  it("drops a row outside the shared folders or malformed, and a title that should be hidden", async () => {
    const host = await makeHost({
      page: {
        titlesHidden: true,
        hiddenCount: -3,
        sessions: [
          session(1),
          session(2, { dir: "/home/dev/other" }),
          session(3, { sessionId: "x; rm" }),
          null as never,
        ],
      },
    });
    const page = await listMachineSessions(host, null, {});
    expect(page.sessions.map((s) => s.sessionId)).toEqual([id(1)]);
    expect(page.sessions[0].title).toBeUndefined();
    expect(page.hiddenCount).toBe(0);
  });

  it("links a session Optio has to its terminal: the open one, else the latest that ran it", async () => {
    const host = await makeHost({
      page: { sessions: [1, 2, 3, 4, 5].map((n) => session(n)) },
    });
    const at = (day: number) => new Date(Date.UTC(2026, 11, day));
    const ran = await terminal(host.id, { agentSessionId: id(1).toUpperCase(), createdAt: at(2) });
    await terminal(host.id, { agentSessionId: id(1), createdAt: at(1) });
    // Open wins over a newer finished one, also before its agent reported the id.
    const open = await terminal(host.id, {
      state: "pending",
      spec: { kind: "agent", agent: "claude-code", resumeSessionId: id(2) },
      createdAt: at(1),
    });
    await terminal(host.id, { agentSessionId: id(2), createdAt: at(3) });
    // A resume that was refused never ran it: it can be tried again.
    await terminal(host.id, {
      state: "error",
      spec: { kind: "agent", agent: "claude-code", resumeSessionId: id(3) },
    });
    const elsewhere = await makeHost({ page: {} });
    await terminal(elsewhere.id, { agentSessionId: id(4) });
    const { sessions } = await listMachineSessions(host, null, {});
    expect(sessions.map((s) => s.work)).toEqual([
      { id: ran.id, title: "In Optio", state: "exited" },
      { id: open.id, title: "In Optio", state: "pending" },
      null,
      null,
      null,
    ]);
    await db.delete(localTerminals).where(eq(localTerminals.hostId, host.id));
  });

  it("says why a machine can't be asked, as the claim does", async () => {
    const refusal = async (p: Promise<unknown>) => {
      const err = await p.then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(SessionListError);
      return err as SessionListError;
    };
    const old = await makeHost({ page: {} }, { listSessions: false });
    expect(await refusal(listMachineSessions(old, null, {}))).toMatchObject({
      status: 409,
      details: "unsupported",
    });
    expect(old.sent).toHaveLength(0);
    const failing = await makeHost({ error: "Try again." });
    expect(await refusal(listMachineSessions(failing, null, {}))).toMatchObject({
      status: 502,
      message: "Try again.",
    });
    relay.resetRelayForTests();
    expect(await refusal(listMachineSessions(old, null, {}))).toMatchObject({
      status: 409,
      details: "offline",
    });
  });
});

describe("GET /api/local/hosts/:id/sessions", () => {
  afterEach(() => void vi.unstubAllEnvs());

  it("answers the machine's owner alone; nobody else reaches the daemon", async () => {
    vi.stubEnv("OPTIO_AUTH_DISABLED", "false");
    const workspaceId = (await insertWorkspace()).id;
    const person = async (role: "admin" | "member" | "viewer") => {
      const [row] = await db
        .insert(users)
        .values({
          provider: "github",
          externalId: randomUUID(),
          email: `${randomUUID()}@list.example.test`,
          displayName: "List test",
        })
        .returning();
      await db.insert(workspaceMembers).values({ workspaceId, userId: row.id, role });
      return { id: row.id, role };
    };
    const owner = await person("member");
    const host = await makeHost({ page: { sessions: [session(1)] } }, undefined, {
      userId: owner.id,
      workspaceId,
    });
    const status = async (who: { id: string; role: "admin" | "member" | "viewer" }) => {
      const app = await buildRouteTestApp(localRoutes, {
        user: { id: who.id, workspaceId, workspaceRole: who.role },
      });
      const res = await app.inject({ url: `/api/local/hosts/${host.id}/sessions` });
      await app.close();
      return res.statusCode;
    };
    expect(await status(await person("admin"))).toBe(404);
    expect(await status(await person("member"))).toBe(404);
    expect(await status(await person("viewer"))).toBe(403);
    expect(await status({ ...owner, role: "viewer" })).toBe(403);
    expect(host.sent).toEqual([]);
    expect(await status(owner)).toBe(200);
    expect(host.sent).toHaveLength(1);
  });
});
