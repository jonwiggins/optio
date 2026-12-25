/**
 * Moving a machine's session to a pod (session-move-service.ts) against real
 * Postgres and Redis, with the fake container runtime: its home directories
 * are real, so what the pod would hold can be read.
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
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
  users,
  workspaceMembers,
} from "../db/schema.js";
import { buildRouteTestApp } from "../test-utils/build-route-test-app.js";
import { insertWorkspace } from "../test-utils/integration/fixtures.js";
import { exportingMachine } from "../test-utils/session-export.js";
import { registerHost } from "./local-host-service.js";
import * as relay from "./local-relay.js";
import {
  deliverSessionExportResult,
  moveSession,
  previewMove,
  recoverSessionMoves,
} from "./session-move-service.js";
import { acquireLease, releaseLease } from "./lease-service.js";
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
  relay.registerDaemon(
    host.id,
    user.id,
    {
      readyState: 1,
      close() {},
      send(data) {
        const msg = JSON.parse(String(data));
        if (msg.type !== "session-export") return;
        queueMicrotask(() => deliverSessionExportResult(host.id, machine.answer(msg)));
      },
    },
    capabilities,
  );
  const input = { host, userId: user.id, workspaceId: workspace.id, sessionId };
  return { input, machine, host, user, workspace, sessionId };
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
      existingSessionId: null,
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
    expect(JSON.parse(readFileSync(join(runtimeDir, "homes", file), "utf8")).cwd).toBe(
      "/workspace/repo",
    );
    // What was said is there to read, without the token, in order, and not as a turn to run.
    const events = await listSessionChatEvents(session.id);
    expect(events.map((e) => [e.logType, e.content.trim()])).toEqual([
      ["user_message", expect.stringMatching(/^deploy with \[redacted:/)],
      ["text", "Deployed."],
      ["user_message", "Now the docs"],
    ]);
    expect(JSON.stringify(events)).not.toContain(TOKEN);
    expect(events.at(-1)!.timestamp.getTime()).toBeLessThanOrEqual(session.createdAt.getTime());
    await vi.waitFor(() => expect(machine.asked.at(-1)!.op).toBe("close"));

    // Asking again opens the same one, from here on without the machine.
    const asked = machine.asked.length;
    expect(await moveSession(input)).toMatchObject({ reused: true, session: { id: session.id } });
    expect(machine.asked).toHaveLength(asked);
    expect((await previewMove(input)).existingSessionId).toBe(session.id);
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
      /withdrawn/,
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
    const { input, machine, host, sessionId } = await setup();
    let reads = 0;
    machine.override = (msg) => {
      if (msg.op === "read") reads++;
      return undefined;
    };
    const original = machine.answer;
    machine.answer = (msg) => {
      if (msg.op === "open")
        void db.update(localHosts).set({ dirs: [] }).where(eq(localHosts.id, host.id)).execute();
      return original(msg);
    };
    const { session } = await moveSession(input);
    const failed = await settled(session.id);
    expect(failed.movedFrom).toMatchObject({
      state: "failed",
      error: "The machine no longer shares this session",
    });
    expect(reads).toBeLessThan(3);
    expect(podFiles().filter((f) => f.includes(sessionId))).toEqual([]);
  });

  it("fails a copy whose server went away, once nothing holds it", async () => {
    const { input } = await setup();
    const { session } = await moveSession(input);
    await settled(session.id);
    const copying = { ...(await row(session.id)).movedFrom!, state: "copying" as const };
    await db
      .update(interactiveSessions)
      .set({ movedFrom: copying })
      .where(eq(interactiveSessions.id, session.id));
    const key = `session-move:${session.id}`;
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
