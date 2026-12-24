/**
 * Integration tests for "On this machine" (local-session-list-service.ts)
 * against real Postgres: what the daemon answers is checked, and sessions
 * Optio already has are matched to their terminals.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { LocalMachineSession, LocalMachineSessionPage } from "@optio/shared";
import { db } from "../db/client.js";
import { localTerminals } from "../db/schema.js";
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
) {
  const host = await registerHost({
    userId: null,
    workspaceId: null,
    hostname: `it-list-${Math.random().toString(36).slice(2, 8)}`,
    platform: "darwin",
    dirs: [{ path: DIR }],
  });
  const sent: Array<Record<string, any>> = [];
  relay.registerDaemon(
    host.id,
    null,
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
  it("asks the daemon with the query and passes its page on", async () => {
    const host = await makeHost({
      page: { sessions: [session(1)], nextCursor: `5:${id(2)}`, hiddenCount: 7, missingCount: 2 },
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
      titlesHidden: false,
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
