/**
 * Moving a machine's session to a pod (session-move-service.ts) against real
 * Postgres and Redis, with the fake container runtime: its home directories
 * are real, so what the pod would hold can be read.
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const platform = vi.hoisted(() => ({ hasBranch: vi.fn() }));
vi.mock("./git-token-service.js", async (original) => ({
  ...(await original<typeof import("./git-token-service.js")>()),
  getGitPlatformForRepo: async () => ({ platform, ri: {} }),
}));

import { localRoutes } from "../routes/local.js";
import { db } from "../db/client.js";
import {
  interactiveSessions,
  localHosts,
  repos,
  sessionChatEvents,
  sessionChatTurns,
  users,
  workspaceMembers,
} from "../db/schema.js";
import { buildRouteTestApp } from "../test-utils/build-route-test-app.js";
import { insertWorkspace } from "../test-utils/integration/fixtures.js";
import { exportingMachine } from "../test-utils/session-export.js";
import { registerHost } from "./local-host-service.js";
import { storeSecret } from "./secret-service.js";
import * as relay from "./local-relay.js";
import {
  deliverSessionExportResult,
  moveSession,
  previewMove,
  markMoveLost,
  recoverSessionMoves,
} from "./session-move-service.js";
import { logger } from "../logger.js";
import { serializeError } from "../utils/log-errors.js";
import { getRuntime } from "./container-service.js";
import { pooledAgentEnv } from "./pooled-agent-env.js";
import { acquireLease, releaseLease, seizeLease } from "./lease-service.js";
import { listSessionChatEvents } from "./interactive-session-service.js";

const DIR = "/home/dev/app";
const REPO = "https://github.com/acme/app";
const COMMIT = "a".repeat(40);
const TOKEN = "ghp_" + "Ab1".repeat(12);

const runtimeDir = mkdtempSync(join(tmpdir(), "optio-move-"));

async function setup(
  over: Partial<Parameters<typeof exportingMachine>[0]> = {},
  capabilities: Record<string, boolean> = { exportSessions: true },
) {
  const workspace = await insertWorkspace();
  const [user] = await db
    .insert(users)
    .values({
      provider: "github",
      externalId: randomUUID(),
      username: "dev",
      email: `${randomUUID()}@example.com`,
      displayName: "Dev",
    })
    .returning();
  await db
    .insert(workspaceMembers)
    .values({ workspaceId: workspace.id, userId: user.id, role: "member" });
  await db.insert(repos).values({
    repoUrl: REPO,
    fullName: "acme/app",
    defaultBranch: "main",
    workspaceId: workspace.id,
  });
  const sessionId = randomUUID();
  const machine = exportingMachine({
    sessionId,
    dir: DIR,
    ...over,
    info: {
      repoUrl: REPO,
      branch: "feat/x",
      branchPushed: true,
      commit: COMMIT,
      dirty: true,
      unpushedCommits: 2,
      ...over.info,
    },
  });
  const host = await registerHost({
    userId: user.id,
    workspaceId: workspace.id,
    name: "laptop",
    hostname: `it-move-${randomUUID().slice(0, 8)}`,
    platform: "darwin",
    dirs: [{ path: DIR }],
  });
  const gate: { before?: (op: string) => Promise<unknown> } = {};
  relay.registerDaemon(
    host.id,
    user.id,
    {
      readyState: 1,
      close() {},
      send(data) {
        const msg = JSON.parse(String(data));
        if (msg.type !== "session-export") return;
        void (async () => {
          await gate.before?.(msg.op);
          deliverSessionExportResult(host.id, machine.answer(msg));
        })();
      },
    },
    capabilities,
  );
  const input = { host, userId: user.id, workspaceId: workspace.id, sessionId };
  return { input, machine, gate, host, user, workspace, sessionId };
}

const row = async (id: string) =>
  (await db.select().from(interactiveSessions).where(eq(interactiveSessions.id, id)))[0];

const settled = (id: string) =>
  vi.waitFor(
    async () => {
      const session = await row(id);
      expect(session.movedFrom!.state).not.toBe("copying");
      return session;
    },
    { timeout: 20_000, interval: 50 },
  );

/** What these rows take: the text, and its frame as JSON. */
const stored = (events: Array<{ content: string; metadata: unknown }>) =>
  events.reduce(
    (n, e) => n + Buffer.byteLength(e.content) + Buffer.byteLength(JSON.stringify(e.metadata)),
    0,
  );

/** Every file the pods' homes hold, by path. */
const podFiles = () =>
  existsSync(join(runtimeDir, "homes"))
    ? (readdirSync(join(runtimeDir, "homes"), { recursive: true }) as string[]).filter((f) =>
        statSync(join(runtimeDir, "homes", f)).isFile(),
      )
    : [];

beforeEach(() => {
  process.env.OPTIO_RUNTIME = "fake";
  process.env.OPTIO_ALLOW_FAKE_RUNTIME = "1";
  process.env.OPTIO_STATEFULSET_ENABLED = "false";
  process.env.OPTIO_FAKE_RUNTIME_DIR = runtimeDir;
  platform.hasBranch.mockReset().mockResolvedValue(true);
});
afterEach(async () => {
  await db.delete(repos);
});

describe("moving a session to a pod", () => {
  it("copies the conversation into a private pod session and leaves the machine alone", async () => {
    const { input, machine, host, user, sessionId } = await setup({
      entries: [
        { role: "user", text: `deploy with ${TOKEN}`, at: "2026-12-01T00:00:00.000Z" },
        { role: "assistant", text: "Deployed.", at: "2026-12-01T00:01:00.000Z" },
        { role: "assistant", kind: "tool_use", text: "cat .env" },
        { role: "user", text: "Now the docs\0", at: "2030-01-01T00:00:00.000Z" },
      ],
    });
    const preview = await previewMove(input);
    expect(preview).toMatchObject({
      hostName: "laptop",
      repoUrl: REPO,
      branch: "feat/x",
      dirty: true,
      unpushedCommits: 2,
      existing: null,
    });
    // Looking takes nothing of the conversation.
    expect(machine.asked.map((m) => m.op)).toEqual(["inspect"]);

    const { session, reused } = await moveSession(input);
    expect(reused).toBe(false);
    expect(session).toMatchObject({
      userId: user.id,
      agentRuntime: "claude-code",
      repoUrl: REPO,
      branch: "feat/x",
      title: "app from laptop",
      initialPrompt: "",
    });
    const done = await settled(session.id);
    expect(done.movedFrom).toMatchObject({
      hostId: host.id,
      hostName: "laptop",
      sessionId,
      state: "ready",
      machineCommit: COMMIT,
      commit: expect.stringMatching(/^c0ffee0/),
      dirty: true,
      unpushedCommits: 2,
    });
    const file = podFiles().find((f) => f.endsWith(`-workspace-repo/${sessionId}.jsonl`))!;
    expect(JSON.parse(readFileSync(join(runtimeDir, "homes", file), "utf8")).sessionId).toBe(
      sessionId,
    );
    // What was said is there to read, without the token, in order, and not as a turn to run.
    const events = await listSessionChatEvents(session.id);
    expect(events.map((e) => [e.logType, e.content.trim()])).toEqual([
      ["user_message", expect.stringMatching(/^deploy with \[redacted:/)],
      ["text", "Deployed."],
      ["user_message", "Now the docs\uFFFD"],
    ]);
    expect(JSON.stringify(events)).not.toContain(TOKEN);
    expect(events.at(-1)!.timestamp.getTime()).toBeLessThanOrEqual(session.createdAt.getTime());
    await vi.waitFor(() => expect(machine.asked.at(-1)!.op).toBe("close"));

    // Asking again opens the same one, from here on without the machine.
    const asked = machine.asked.length;
    expect(await moveSession(input)).toMatchObject({ reused: true, session: { id: session.id } });
    expect(machine.asked).toHaveLength(asked);
    expect((await previewMove(input)).existing).toEqual({
      sessionId: session.id,
      lost: false,
      turns: 0,
      machineChanged: false,
    });
  });

  it("makes one session of two clicks", async () => {
    const { input } = await setup();
    const both = await Promise.all([moveSession(input), moveSession(input)]);
    expect(new Set(both.map((m) => m.session.id)).size).toBe(1);
    expect(both.filter((m) => m.reused)).toHaveLength(1);
    await settled(both[0].session.id);
  });

  it("checks out the default branch when the remote doesn't have the machine's", async () => {
    const { input } = await setup();
    platform.hasBranch.mockResolvedValue(false);
    expect((await previewMove(input)).branch).toBe("main");
    // The platform can't say: go by what the machine last saw.
    platform.hasBranch.mockRejectedValue(new Error("no credentials"));
    expect((await previewMove(input)).branch).toBe("feat/x");
    // A branch that would read as an option is no branch.
    const { input: hostile } = await setup({ info: { branch: "--upload-pack=x" } });
    expect(await previewMove(hostile)).toMatchObject({ branch: "main", machineBranch: null });
  });

  it("asks which repo when the workspace doesn't have the folder's", async () => {
    const { input } = await setup({ info: { repoUrl: "https://github.com/other/thing" } });
    expect(await previewMove(input)).toMatchObject({ repoUrl: null, branch: null, repos: [REPO] });
    await expect(moveSession(input)).rejects.toMatchObject({
      status: 409,
      details: "no_repo",
      repos: [REPO],
    });
    await expect(
      moveSession({ ...input, repoUrl: "https://github.com/not/ours" }),
    ).rejects.toMatchObject({ details: "no_repo" });
    const without = await moveSession({ ...input, repoUrl: null });
    expect(without.session.repoUrl).toBe("");
    const done = await settled(without.session.id);
    expect(done.movedFrom).toMatchObject({ state: "ready", commit: null });
    expect(podFiles().some((f) => f.includes(`-workspace-sessions-${done.id}/`))).toBe(true);
  });

  it("doesn't offer a repo whose policy a pod session can't keep", async () => {
    const { input } = await setup();
    await db.update(repos).set({ secretProxy: true });
    expect(await previewMove(input)).toMatchObject({ repoUrl: null, repos: [] });
  });

  it("refuses before anything exists when the session can't be moved", async () => {
    const live = await setup({ info: { live: "Codex is running" } });
    await expect(moveSession(live.input)).rejects.toMatchObject({ details: "session_live" });
    const old = await setup({}, { claimSessions: true });
    await expect(moveSession(old.input)).rejects.toMatchObject({ details: "unsupported" });
    expect(old.machine.asked).toEqual([]);
    const elsewhere = await setup({ dir: "/home/dev/private" });
    const refused = await moveSession(elsewhere.input).catch((e) => e);
    expect(refused).toMatchObject({ status: 404, details: "not_found" });
    // The same words whether it is missing, damaged or somewhere unshared.
    const missing = await setup();
    missing.machine.override = () => ({ error: "Damaged at /home/dev/private", code: "not_found" });
    const absent = await moveSession(missing.input).catch((e) => e);
    expect(absent.message).toBe(refused.message);
    expect(refused.message).toMatch(/damaged.*forked.*doesn't share/);
    expect(refused.message).not.toContain("private");
    const other = await setup();
    await expect(
      moveSession({ ...other.input, workspaceId: live.workspace.id }),
    ).rejects.toMatchObject({ details: "other_workspace" });
  });

  it.each([
    ["isn't what was announced", { sha256: "0".repeat(64) }, /changed/],
    [
      "stops at the machine",
      { error: "It was withdrawn", code: "not_found" as const },
      /no session it can hand over/,
    ],
  ])("ends the session and leaves nothing in the pod when the copy %s", async (_n, answer, why) => {
    const { input, machine, sessionId } = await setup();
    let reads = 0;
    machine.override = (msg) => {
      if (msg.op !== "read" || ++reads < 3) return undefined;
      return "error" in answer
        ? answer
        : { dataB64: Buffer.alloc(1e6).toString("base64"), done: true, ...answer };
    };
    const { session } = await moveSession(input);
    const failed = await settled(session.id);
    expect(failed.movedFrom!.state).toBe("failed");
    expect(failed.movedFrom!.error).toMatch(why);
    await vi.waitFor(async () => expect((await row(session.id)).state).toBe("ended"));
    expect(podFiles().filter((f) => f.includes(sessionId))).toEqual([]);
    expect(
      await db.select().from(sessionChatEvents).where(eq(sessionChatEvents.sessionId, session.id)),
    ).toEqual([]);
    // Nothing stands in the way of another try.
    machine.override = undefined;
    const retry = await moveSession(input);
    expect(retry.reused).toBe(false);
    expect((await settled(retry.session.id)).movedFrom!.state).toBe("ready");
  });

  it("stops when the machine withdraws the folder midway", async () => {
    const { input, machine, gate, host, sessionId } = await setup();
    let reads = 0;
    machine.override = (msg) => {
      if (msg.op === "read") reads++;
      return undefined;
    };
    // Withdrawn by the time the machine has answered.
    gate.before = async (op) => {
      if (op === "open")
        await db.update(localHosts).set({ dirs: [] }).where(eq(localHosts.id, host.id));
    };
    const { session } = await moveSession(input);
    const failed = await settled(session.id);
    expect(failed.movedFrom).toMatchObject({
      state: "failed",
      error: "The machine no longer shares this session",
    });
    expect(reads).toBe(0);
    expect(podFiles().filter((f) => f.includes(sessionId))).toEqual([]);
  });

  it("fails a copy whose server went away, once nothing holds it", async () => {
    const { input } = await setup();
    const { session } = await moveSession(input);
    await settled(session.id);
    const copying = { ...(await row(session.id)).movedFrom!, state: "copying" as const };
    expect(podFiles().some((f) => f.includes(input.sessionId))).toBe(true);
    await db
      .update(interactiveSessions)
      .set({ movedFrom: copying })
      .where(eq(interactiveSessions.id, session.id));
    const key = `session-move:${copying.copyId}`;
    // Free once the copy has let go of it; then another live server's.
    await vi.waitFor(async () =>
      expect(await acquireLease(key, 60_000, "other-server")).toBe(true),
    );
    expect(await recoverSessionMoves()).toBe(0);
    await releaseLease(key, "other-server");
    expect(await recoverSessionMoves()).toBe(1);
    expect(await row(session.id)).toMatchObject({
      state: "ended",
      movedFrom: { state: "failed", error: expect.stringContaining("Move it again") },
    });
    // What the dead server had already written to the pod is gone with it.
    expect(podFiles().filter((f) => f.includes(input.sessionId))).toEqual([]);
  });

  it("deletes a transcript already in the pod when a later step fails", async () => {
    const { input, machine, sessionId } = await setup();
    let there = false;
    machine.override = (msg) => {
      if (msg.op !== "history") return undefined;
      there = podFiles().some((f) => f.includes(sessionId));
      return { error: "Gone", code: "changed" };
    };
    const { session } = await moveSession(input);
    expect((await settled(session.id)).movedFrom!.state).toBe("failed");
    expect(there).toBe(true);
    await vi.waitFor(() => expect(podFiles().filter((f) => f.includes(sessionId))).toEqual([]));
  });

  it("copies a lost conversation into the same session again", async () => {
    const entries = [{ role: "user" as const, text: "Before the move" }];
    const { input, machine, sessionId } = await setup({ entries });
    const { session } = await moveSession(input);
    const first = (await settled(session.id)).movedFrom!;
    await db.insert(sessionChatTurns).values({
      sessionId: session.id,
      requestId: randomUUID(),
      promptHash: "x",
      state: "completed",
    });
    await db.insert(sessionChatEvents).values({
      sessionId: session.id,
      logType: "text",
      content: "Said in the pod",
      stream: "stdout",
    });
    await markMoveLost(session.id, randomUUID(), "Another copy's problem");
    expect((await row(session.id)).movedFrom!.state).toBe("ready");
    await markMoveLost(session.id, first.copyId, "Gone from the pod");
    entries.push({ role: "user", text: "Since then" });
    expect((await previewMove(input)).existing).toMatchObject({ lost: true, turns: 1 });

    // Two clicks, one copy.
    const both = await Promise.all([moveSession(input), moveSession(input)]);
    expect(both.map((m) => m.session.id)).toEqual([session.id, session.id]);
    expect(both.filter((m) => m.reused)).toHaveLength(1);
    const again = await settled(session.id);
    expect(again).toMatchObject({ state: "active", movedFrom: { state: "ready", again: true } });
    expect(again.movedFrom!.continued).toBeUndefined();
    expect(again.movedFrom!.error).toBeUndefined();
    expect(podFiles().filter((f) => f.includes(sessionId))).toHaveLength(1);
    expect((await listSessionChatEvents(session.id)).map((e) => e.content.trim())).toEqual([
      "Before the move",
      "Since then",
      "Said in the pod",
    ]);

    // A second copy that fails leaves the session, still lost, to try once more.
    await markMoveLost(session.id, again.movedFrom!.copyId, "Gone again");
    machine.override = (msg) =>
      msg.op === "open" ? { error: "Changed", code: "changed" } : undefined;
    await moveSession(input);
    const failed = await settled(session.id);
    expect(failed).toMatchObject({
      state: "active",
      movedFrom: { state: "lost", error: "Changed" },
    });
  });

  it("leaves the newer copy alone when an older one gives up late", async () => {
    const { input, machine, sessionId } = await setup();
    let release!: () => void;
    const original = machine.answer;
    let reads = 0;
    machine.answer = (msg) => {
      // The first copy hangs on its history, with its transcript in the pod.
      if (msg.op !== "history" || ++reads > 1) return original(msg);
      release = () => deliverSessionExportResult(input.host.id, original(msg));
      return { type: "session-export-result", requestId: "none" };
    };
    const { session } = await moveSession(input);
    await vi.waitFor(() => expect(release).toBeDefined());
    const first = (await row(session.id)).movedFrom!;
    // Another server took it for dead and the person has copied it since.
    const second = { ...first, copyId: randomUUID() };
    await seizeLease(`session-move:${second.copyId}`, 60_000, "other-server");
    await db
      .update(interactiveSessions)
      .set({ movedFrom: second })
      .where(eq(interactiveSessions.id, session.id));
    release();
    await vi.waitFor(() => expect(machine.asked.at(-1)!.op).toBe("close"));
    expect((await row(session.id)).movedFrom).toEqual(second);
    expect(podFiles().some((f) => f.includes(sessionId))).toBe(true);
  });

  it("answers 409 for one moved through a pairing the caller can't see, and names nothing", async () => {
    const { input, user, host } = await setup();
    const { session } = await moveSession(input);
    await settled(session.id);
    const elsewhere = await insertWorkspace();
    await db
      .insert(workspaceMembers)
      .values({ workspaceId: elsewhere.id, userId: user.id, role: "member" });
    await db
      .update(localHosts)
      .set({ workspaceId: elsewhere.id })
      .where(eq(localHosts.id, host.id));
    const app = await buildRouteTestApp(localRoutes, {
      user: { id: user.id, workspaceId: elsewhere.id, workspaceRole: "member" },
    });
    const url = `/api/local/hosts/${host.id}/sessions/${input.sessionId}/move`;
    for (const res of [
      await app.inject({ method: "GET", url }),
      await app.inject({ method: "POST", url, payload: { repoUrl: null } }),
    ]) {
      expect(res.statusCode).toBe(409);
      expect(res.body).not.toMatch(new RegExp(`${session.id}|${input.workspaceId}|workspace|acme`));
      expect(res.json().error).toMatch(/End the pod session .* or pair the machine that way again/);
    }
  });

  it("bounds what it stores of the history, whatever the machine sends", async () => {
    const { input } = await setup({
      entries: Array.from({ length: 400 }, (_, i) => ({
        role: "user" as const,
        text: `${i} ` + "\u6f22".repeat(10_000),
      })).concat({ role: "user", text: "last " + "x".repeat(900_000) }),
    });
    const { session } = await moveSession(input);
    expect((await settled(session.id)).movedFrom!.state).toBe("ready");
    const events = await db
      .select()
      .from(sessionChatEvents)
      .where(eq(sessionChatEvents.sessionId, session.id));
    expect(stored(events)).toBeLessThanOrEqual(4 * 1024 * 1024);
    expect(events.length).toBeGreaterThan(20);
    // The newest are the ones kept.
    const last = events.find((e) => e.content.startsWith("last "))!;
    expect(last.content.length).toBe(16 * 1024);
  });

  it("counts what escaping adds to the stored history", async () => {
    // In JSON each of these is six bytes.
    const { input } = await setup({
      entries: Array.from({ length: 400 }, () => ({
        role: "user" as const,
        text: "x" + "\u0001".repeat(16_000),
      })),
    });
    const { session } = await moveSession(input);
    expect((await settled(session.id)).movedFrom!.state).toBe("ready");
    const events = await db
      .select()
      .from(sessionChatEvents)
      .where(eq(sessionChatEvents.sessionId, session.id));
    expect(events.length).toBeGreaterThan(10);
    expect(stored(events)).toBeLessThanOrEqual(4 * 1024 * 1024);
  });

  it("copies a conversation whose text is cut in the middle of an emoji", async () => {
    const { input } = await setup({
      entries: [
        { role: "user", text: "x".repeat(16 * 1024 - 1) + "\u{1F600} tail" },
        { role: "assistant", text: "half \ud83d and nul \0" },
      ],
    });
    const { session } = await moveSession(input);
    expect((await settled(session.id)).movedFrom).toMatchObject({ state: "ready" });
    const events = await listSessionChatEvents(session.id);
    expect(events.map((e) => e.content.trim())).toEqual([
      "x".repeat(16 * 1024 - 1),
      "half \uFFFD and nul \uFFFD",
    ]);
  });

  it("never logs, keeps or returns the conversation when saving it fails", async () => {
    const said = `between us ${randomUUID()}`;
    const { input, user, workspace, sessionId } = await setup({
      entries: [{ role: "user", text: said }],
    });
    const logs: unknown[] = [];
    for (const level of ["debug", "info", "warn", "error"] as const)
      vi.spyOn(logger, level).mockImplementation(((o: Record<string, unknown>) => {
        // As the logger writes it (log-errors.test.ts).
        logs.push(o?.err instanceof Error ? { ...o, err: serializeError(o.err) } : o);
      }) as never);
    await db.execute(
      sql`ALTER TABLE session_chat_events ADD CONSTRAINT refuse_all CHECK (false) NOT VALID`,
    );
    try {
      const { session } = await moveSession(input);
      const failed = await settled(session.id);
      expect(failed.movedFrom).toMatchObject({
        state: "failed",
        error: "Could not copy the conversation to the pod.",
      });
      const written = JSON.stringify(logs);
      expect(written).toContain("Database query failed (23514)");
      expect(written).not.toContain("between us");
      expect(written).not.toContain("insert into");
      expect(podFiles().filter((f) => f.includes(sessionId))).toEqual([]);
      const app = await buildRouteTestApp(localRoutes, {
        user: { id: user.id, workspaceId: workspace.id, workspaceRole: "member" },
      });
      const res = await app.inject({
        method: "GET",
        url: `/api/local/hosts/${input.host.id}/sessions/${sessionId}/move`,
      });
      expect(res.body).not.toContain("between us");
    } finally {
      await db.execute(sql`ALTER TABLE session_chat_events DROP CONSTRAINT refuse_all`);
      vi.restoreAllMocks();
    }
  });

  it("deletes a failed copy before anyone can start another, however slow the pod", async () => {
    const { input, machine } = await setup();
    machine.override = (msg) => (msg.op === "history" ? { error: "Gone" } : undefined);
    const runtime = getRuntime();
    const exec = runtime.exec.bind(runtime);
    let asked = 0;
    // A pod that is gone: the exec never opens.
    vi.spyOn(runtime, "exec").mockImplementation((handle, command, opts) => {
      if (!String(command[2]).includes("-ef")) return exec(handle, command, opts);
      asked++;
      return new Promise(() => {});
    });
    try {
      const { session } = await moveSession(input);
      await vi.waitFor(() => expect(asked).toBe(1), { timeout: 10_000 });
      expect((await row(session.id)).movedFrom!.state).toBe("copying");
      expect(await moveSession(input)).toMatchObject({ reused: true, session: { id: session.id } });
      const started = Date.now();
      await settled(session.id);
      expect(Date.now() - started).toBeLessThan(20_000);
      await vi.waitFor(async () => expect((await row(session.id)).state).toBe("ended"));
    } finally {
      vi.restoreAllMocks();
    }
  }, 45_000);

  it("ends a session whose copy failed just before its server went", async () => {
    const { input } = await setup();
    const { session } = await moveSession(input);
    const from = (await settled(session.id)).movedFrom!;
    await db
      .update(interactiveSessions)
      .set({ movedFrom: { ...from, state: "failed", error: "Changed" } })
      .where(eq(interactiveSessions.id, session.id));
    await vi.waitFor(async () => {
      await recoverSessionMoves();
      expect(await row(session.id)).toMatchObject({
        state: "ended",
        movedFrom: { state: "failed", error: "Changed" },
      });
    });
  });

  it("names the machine whose Codex sign-in the pod would borrow, as the run does", async () => {
    const { input, user, workspace, host } = await setup(
      { info: { agent: "codex" } },
      { exportSessions: true, codexCredentials: true },
    );
    const run = (owner: string | null) =>
      pooledAgentEnv(
        { agentRuntime: "codex", agentOptions: null },
        "x",
        workspace.id,
        owner,
        "job",
      );
    expect(await previewMove(input)).toMatchObject({ signIn: "machine", signInMachine: "laptop" });
    // Two machines: the run refuses to choose, so neither is named.
    const second = await registerHost({
      userId: user.id,
      workspaceId: workspace.id,
      name: "desk",
      hostname: `it-move-${randomUUID().slice(0, 8)}`,
      platform: "darwin",
      dirs: [],
    });
    relay.registerDaemon(
      second.id,
      user.id,
      { readyState: 1, close() {}, send() {} },
      { codexCredentials: true },
    );
    await expect(run(user.id)).rejects.toThrow(/Multiple machines/);
    const unsure = await previewMove(input);
    expect(unsure.signIn).toBeNull();
    expect(unsure.signInMachine).toBeUndefined();
    // A key goes before any machine.
    await storeSecret("OPENAI_API_KEY", "org-key", "global");
    expect((await run(user.id)).OPENAI_API_KEY).toBe("org-key");
    expect((await previewMove(input)).signIn).toBe("organization");
    expect(host.id).not.toBe(second.id);
  });

  it("says whose sign-in the pod would use", async () => {
    const { input, user } = await setup();
    expect((await previewMove(input)).signIn).toBeNull();
    await storeSecret("ANTHROPIC_API_KEY", "org", "global");
    expect((await previewMove(input)).signIn).toBe("organization");
    await storeSecret("ANTHROPIC_API_KEY", "mine", "user", undefined, user.id);
    expect((await previewMove(input)).signIn).toBe("own");
  });

  it("is the machine owner's alone, and needs a member", async () => {
    const { host, user, workspace, sessionId, machine } = await setup();
    const as = (id: string, workspaceRole: "member" | "viewer") =>
      buildRouteTestApp(localRoutes, {
        user: { id, workspaceId: workspace.id, workspaceRole },
      });
    const url = `/api/local/hosts/${host.id}/sessions/${sessionId}/move`;
    const stranger = await as(randomUUID(), "member");
    for (const method of ["GET", "POST"] as const) {
      const res = await stranger.inject({
        method,
        url,
        ...(method === "POST" ? { payload: {} } : {}),
      });
      expect(res.statusCode).toBe(404);
    }
    const viewer = await as(user.id, "viewer");
    expect((await viewer.inject({ method: "POST", url, payload: {} })).statusCode).toBe(403);
    expect(machine.asked).toEqual([]);
    const owner = await as(user.id, "member");
    const made = await owner.inject({ method: "POST", url, payload: {} });
    expect(made.statusCode).toBe(201);
    expect(made.json()).toMatchObject({
      reused: false,
      session: { movedFrom: { state: "copying", hostName: "laptop" } },
    });
    await settled(made.json().session.id);
    expect((await owner.inject({ method: "POST", url, payload: {} })).statusCode).toBe(200);
  });
});
