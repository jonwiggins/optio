/**
 * A machine's session moved to a pod, through the real server: the daemon
 * hands it over, the pod session resumes that conversation by its id, and
 * nothing runs until the person writes.
 */
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync, rmSync, mkdtempSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startApiServer, waitFor, type ApiServerHandle } from "../src/test-utils/e2e/api-server.js";
import { FakeDaemon, type Json } from "../src/test-utils/e2e/local-fakes.js";
import { exportingMachine } from "../src/test-utils/session-export.js";

const REPO = "https://github.com/acme/moved";
const DIR = "/tmp/e2e-moved";
const DIRS = [{ path: DIR }];
const COMMIT = "b".repeat(40);
const runtimeDir = mkdtempSync(join(tmpdir(), "optio-move-e2e-"));

let server: ApiServerHandle;
const cleanups: Array<() => void> = [];

async function api<T = any>(path: string, body?: unknown): Promise<{ status: number; body: T }> {
  const res = await fetch(`${server.baseUrl}${path}`, {
    ...(body === undefined
      ? {}
      : {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
  });
  return { status: res.status, body: (await res.json()) as T };
}

beforeAll(async () => {
  server = await startApiServer({ env: { OPTIO_FAKE_RUNTIME_DIR: runtimeDir } });
  for (const name of ["GITHUB_TOKEN", "ANTHROPIC_API_KEY"])
    await api("/api/secrets", { name, value: "dummy-test-key" });
  const repo = await api("/api/repos", { repoUrl: REPO, fullName: "acme/moved" });
  expect(repo.status, JSON.stringify(repo.body)).toBe(201);
}, 150_000);
afterAll(async () => {
  for (const f of cleanups) f();
  await server?.stop();
  rmSync(runtimeDir, { recursive: true, force: true });
});

async function machine(sessionId: string, agent: "claude-code" | "codex" = "claude-code") {
  const registered = await api("/api/local/hosts/register", {
    name: "e2e-mover",
    hostname: `e2e-mover-${sessionId.slice(0, 8)}`,
    platform: "darwin",
    dirs: DIRS,
  });
  const hostId = registered.body.host.id as string;
  const daemon = new FakeDaemon(server.baseUrl.replace("http", "ws"));
  cleanups.push(() => daemon.close());
  const exporting = exportingMachine({
    sessionId,
    dir: DIR,
    info: { agent, repoUrl: REPO, branch: "main", commit: COMMIT, dirty: true, unpushedCommits: 1 },
    entries: [
      { role: "user", text: "Remember the number 41" },
      { role: "assistant", text: "Noted: 41." },
    ],
  });
  await daemon.connect(hostId, DIRS, [], { exportSessions: true });
  daemon.ws.addEventListener("message", (ev) => {
    const msg = JSON.parse(String(ev.data)) as Json;
    if (msg.type === "session-export")
      daemon.send(exporting.answer(msg as never) as unknown as Json);
  });
  await waitFor(
    async () =>
      (await api("/api/local/hosts")).body.hosts.find((h: Json) => h.id === hostId)
        ?.exportSessions === true,
    { label: "machine online" },
  );
  return { hostId, exporting, daemon };
}

async function chat(id: string) {
  const frames: any[] = [];
  const ws = new WebSocket(`${server.baseUrl.replace("http", "ws")}/ws/sessions/${id}/chat`);
  cleanups.push(() => ws.close());
  ws.addEventListener("message", (ev) => frames.push(JSON.parse(String(ev.data))));
  await waitFor(async () => frames.find((f) => f.type === "status"), { label: "chat ready" });
  const say = (content: string) =>
    ws.send(JSON.stringify({ type: "message", content, requestId: randomUUID() }));
  const said = (text: string) =>
    waitFor(
      async () => frames.find((f) => f.type === "chat_event" && f.event.content?.includes(text)),
      { label: text },
    );
  const saidError = (text: string) =>
    waitFor(
      async () =>
        frames.find((f) =>
          (f.message ?? (f.event?.type === "error" && f.event.content))?.includes?.(text),
        ),
      { label: text },
    ).catch((err) => {
      throw new Error(`${err}\n${JSON.stringify(frames.slice(-8))}`);
    });
  return { frames, say, said, saidError };
}

const session = async (id: string) => (await api(`/api/sessions/${id}`)).body.session;

it("resumes the machine's conversation in the pod, on the first message", async () => {
  const sessionId = randomUUID();
  const { hostId } = await machine(sessionId);
  const path = `/api/local/hosts/${hostId}/sessions/${sessionId}/move`;
  const preview = await api(path);
  expect(preview.status, JSON.stringify(preview.body)).toBe(200);
  // Every field survives the response schema.
  expect(preview.body.move).toEqual({
    agent: "claude-code",
    sessionId,
    hostName: "e2e-mover",
    dir: DIR,
    size: expect.any(Number),
    live: null,
    remoteUrl: REPO,
    repoUrl: REPO,
    branch: "main",
    machineBranch: "main",
    commit: COMMIT,
    dirty: true,
    unpushedCommits: 1,
    repos: [REPO],
    signIn: "organization",
    existing: null,
  });

  const moved = await api(path, {});
  expect(moved.status, JSON.stringify(moved.body)).toBe(201);
  const id = moved.body.session.id as string;
  await waitFor(async () => (await session(id)).movedFrom.state === "ready", {
    label: "copied",
  });
  const file = (readdirSync(runtimeDir, { recursive: true }) as string[]).find((f) =>
    f.endsWith(`${sessionId}.jsonl`),
  )!;
  expect(file).toContain("/.claude/projects/-workspace-repo/");
  expect(readFileSync(join(runtimeDir, file), "utf8")).toContain(sessionId);

  // The earlier conversation is there, and nothing has been asked of the agent.
  const first = await chat(id);
  expect(
    first.frames.filter((f) => f.type === "chat_event").map((f) => f.event.content.trim()),
  ).toEqual(["Remember the number 41", "Noted: 41."]);
  expect(first.frames.find((f) => f.type === "status")).toMatchObject({ status: "ready" });

  first.say(`Go on [[mock:script:--resume]]`);
  await first.said("script --resume=present");
  await waitFor(async () => (await session(id)).movedFrom.continued === true, {
    label: "the agent knows where it is",
  });
  expect(first.frames.filter((f) => f.event?.type === "error")).toEqual([]);
  first.say("And again [[mock:script:claude --print]]");
  await first.said("script claude --print=present");

  // A second click opens the same session.
  const again = await api(path, {});
  expect(again.status).toBe(200);
  expect(again.body).toMatchObject({ reused: true, session: { id } });
  expect((await api(path)).body.move.existing).toEqual({
    sessionId: id,
    lost: false,
    turns: 2,
    machineChanged: false,
  });

  // The pod loses its files: the turn says so, and moving copies it here again.
  unlinkSync(join(runtimeDir, file));
  first.say("Anyone there?");
  await first.saidError("no longer has this conversation");
  expect((await session(id)).movedFrom.state).toBe("lost");
  expect((await api(path)).body.move.existing).toMatchObject({ lost: true, turns: 2 });
  const copied = await api(path, {});
  expect(copied.body).toMatchObject({ reused: false, session: { id } });
  await waitFor(async () => (await session(id)).movedFrom.state === "ready", {
    label: "copied again",
  });
  first.say("Welcome back [[mock:script:--resume]] [[mock:env:OPTIO_PROMPT]]");
  await first.said("lost an earlier copy");

  // A CLI that can't go on with it, and starts another conversation, is stopped.
  first.say("Go [[mock:other-session]]");
  await first.saidError("could not go on with the copied conversation");
  expect((await session(id)).movedFrom.state).toBe("lost");
}, 120_000);

it("holds a message sent while the conversation is still being copied", async () => {
  const sessionId = randomUUID();
  const { hostId, exporting, daemon } = await machine(sessionId);
  // The daemon takes its time over `open`.
  const real = exporting.answer;
  let release: (() => void) | undefined;
  exporting.answer = (msg) => {
    if (msg.op !== "open") return real(msg);
    release = () => daemon.send(real(msg) as unknown as Json);
    return { type: "session-export-result", requestId: "none" };
  };
  const moved = await api(`/api/local/hosts/${hostId}/sessions/${sessionId}/move`, {});
  const id = moved.body.session.id as string;
  await waitFor(async () => release !== undefined, { label: "the copy started" });
  const page = await chat(id);
  page.say("Early bird [[mock:script:--resume]]");
  await waitFor(async () => page.frames.find((f) => f.status === "thinking"), { label: "waiting" });
  expect((await session(id)).movedFrom.state).toBe("copying");
  release!();
  await page.said("script --resume=present");
}, 120_000);

it("gives the usual message when the pod has no sign-in for the agent", async () => {
  const sessionId = randomUUID();
  const { hostId } = await machine(sessionId, "codex");
  const moved = await api(`/api/local/hosts/${hostId}/sessions/${sessionId}/move`, {});
  const id = moved.body.session.id as string;
  await waitFor(async () => (await session(id)).movedFrom.state === "ready", { label: "copied" });
  const page = await chat(id);
  page.say("Go on");
  await waitFor(async () => page.frames.find((f) => f.blocked === "credentials"), {
    label: "missing sign-in",
  });
  // The conversation is still there for the next try.
  expect((await session(id)).state).toBe("active");
}, 120_000);
