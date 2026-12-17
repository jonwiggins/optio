/**
 * Integration tests for claiming a session started outside Optio
 * (local-claim-service.ts) against real Postgres: the server asks the
 * machine's daemon where the session lives, refuses what it must (no such
 * session, outside the allowlist, still open elsewhere, offline), and opens
 * the rest as an agent terminal resuming the session in its own directory.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { LocalClaimableSession, LocalSessionLookupError } from "@optio/shared";
import * as relay from "./local-relay.js";
import { registerHost } from "./local-host-service.js";
import {
  createTerminal,
  getTerminal,
  handleExit,
  handleSession,
  handleStarted,
  reconcileHello,
  resumeTerminal,
  handleSpawnError,
} from "./local-terminal-service.js";
import { ClaimError, claimSession, deliverSessionLookupResult } from "./local-claim-service.js";

const SESSION = "c1545b8e-d116-4761-8921-38509a508395";
const DIR = "/home/dev/app";

type Answer = { session?: LocalClaimableSession; error?: string; code?: LocalSessionLookupError };

/** A daemon that answers every `session-lookup` with `answer` and records what it was sent. */
class FakeDaemonSocket implements relay.RelaySocket {
  readyState = 1;
  holdLookup?: (requestId: string) => void;
  sent: Array<Record<string, any>> = [];
  constructor(
    private readonly hostId: () => string,
    public answer: Answer,
  ) {}
  send(data: string | Buffer) {
    const msg = JSON.parse(String(data)) as Record<string, any>;
    this.sent.push(msg);
    if (msg.type === "session-lookup") {
      if (this.holdLookup) return this.holdLookup(msg.requestId);
      queueMicrotask(() =>
        deliverSessionLookupResult(this.hostId(), {
          type: "session-lookup-result",
          requestId: msg.requestId,
          ...this.answer,
        }),
      );
    }
  }
  close() {
    this.readyState = 3;
  }
  of(type: string) {
    return this.sent.filter((m) => m.type === type);
  }
}

const found = (over: Partial<LocalClaimableSession> = {}): Answer => ({
  session: {
    agent: "claude-code",
    sessionId: SESSION,
    cwd: `${DIR}/web`,
    dir: `${DIR}/web`,
    ...over,
  },
});

async function makeHost(answer: Answer, capabilities = { claimSessions: true }) {
  const host = await registerHost({
    userId: null,
    workspaceId: null,
    hostname: `it-claim-${Math.random().toString(36).slice(2, 8)}`,
    platform: "darwin",
    arch: "arm64",
    daemonVersion: "0.1.0",
    dirs: [{ path: DIR }],
  });
  const daemon = new FakeDaemonSocket(() => host.id, answer);
  relay.registerDaemon(host.id, null, daemon, capabilities);
  return Object.assign(host, { daemon });
}

const claim = (host: Awaited<ReturnType<typeof makeHost>>, over: Record<string, unknown> = {}) =>
  claimSession({ host, userId: null, workspaceId: null, sessionId: SESSION, ...over });

async function refusal(p: Promise<unknown>): Promise<ClaimError> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ClaimError);
  return err as ClaimError;
}

beforeEach(() => relay.resetRelayForTests());
afterEach(() => relay.resetRelayForTests());

describe("claimSession", () => {
  it("opens the session as an agent terminal resuming it in the dir it ran in", async () => {
    const host = await makeHost(found());
    const { terminal, reused, session } = await claim(host, { sessionId: SESSION.toUpperCase() });
    expect(reused).toBe(false);
    expect(session?.agent).toBe("claude-code");
    expect(terminal).toMatchObject({
      dir: `${DIR}/web`,
      title: "claude-code · web",
      spawnedBy: "manual",
      agentSessionId: null,
      state: "launching",
    });
    await handleStarted(host.id, terminal.id);
    expect((await getTerminal(terminal.id))?.agentSessionId).toBe(SESSION);
    expect(terminal.spec).toEqual({
      claimSession: true,
      kind: "agent",
      agent: "claude-code",
      resumeSessionId: SESSION,
    });
    const [lookup] = host.daemon.of("session-lookup");
    expect(lookup).toMatchObject({ sessionId: SESSION });
    expect(lookup.agent).toBeUndefined();
    const [spawn] = host.daemon.of("spawn");
    expect(spawn).toMatchObject({
      terminalId: terminal.id,
      dir: `${DIR}/web`,
      spec: { kind: "agent", agent: "claude-code", resumeSessionId: SESSION },
    });
  });

  it("never stores a prompt-derived title, including across retention", async () => {
    const { pruneRunData, resetRetentionRest } = await import("./run-retention.js");
    const host = await makeHost(
      found({ title: "private first prompt" } as Partial<LocalClaimableSession>),
    );
    const { terminal } = await claim(host);
    await handleStarted(host.id, terminal.id);
    await handleExit(host.id, terminal.id, 0);
    resetRetentionRest();
    await pruneRunData(new Date(Date.now() + 3 * 86_400_000), 1);
    const row = await getTerminal(terminal.id);
    expect(row?.contentPrunedAt).toBeInstanceOf(Date);
    expect(row?.title).toBe("claude-code · web");
  });
  it("rejects both live and backfilled child histories on a claimed terminal", async () => {
    const { storeSubagent, listSubagents } = await import("./local-subagent-service.js");
    const host = await makeHost(found());
    const { terminal } = await claim(host);
    await handleStarted(host.id, terminal.id);
    const batch = {
      agent: {
        id: "child",
        runtime: "claude",
        parentId: null,
        name: "private",
        status: "completed",
        startedAt: null,
        lastActivityAt: null,
        entryCount: 0,
        toolCalls: 0,
        usage: null,
      },
      entries: [],
    };
    await storeSubagent(host.id, terminal.id, batch);
    expect(await listSubagents(terminal.id)).toEqual([]);
    await handleExit(host.id, terminal.id, 0);
    await storeSubagent(host.id, terminal.id, batch, true);
    expect(await listSubagents(terminal.id)).toEqual([]);
  });

  it("passes the agent, permission mode and title the caller gave", async () => {
    const host = await makeHost(found({ agent: "codex" }));
    const { terminal } = await claim(host, {
      agent: "codex",
      permissionMode: "auto",
      title: "  Mine  ",
    });
    expect(host.daemon.of("session-lookup")[0].agent).toBe("codex");
    expect(terminal.title).toBe("Mine");
    expect(terminal.spec).toMatchObject({ agent: "codex", permissionMode: "auto" });
  });

  it("returns the open terminal for a session Optio already has, asking nobody", async () => {
    const host = await makeHost(found());
    const first = await claim(host);
    const again = await claim(host);
    expect(again.reused).toBe(true);
    expect(again.terminal.id).toBe(first.terminal.id);
    expect(host.daemon.of("session-lookup")).toHaveLength(1);
    expect(host.daemon.of("spawn")).toHaveLength(1);
  });

  it("reserves one terminal across simultaneous claims and reclaims", async () => {
    const host = await makeHost(found());
    const attempts = await Promise.all(Array.from({ length: 12 }, () => claim(host)));
    expect(new Set(attempts.map((a) => a.terminal.id)).size).toBe(1);
    expect(attempts.filter((a) => !a.reused)).toHaveLength(1);
    expect(host.daemon.of("spawn")).toHaveLength(1);
    const first = attempts[0].terminal;
    await handleStarted(host.id, first.id);
    await handleExit(host.id, first.id, 0);
    const done = (await getTerminal(first.id))!;
    const next = await Promise.all([
      claim(host),
      resumeTerminal(done),
      claim(host),
      resumeTerminal(done),
    ]);
    expect(new Set(next.map((a) => a.terminal.id)).size).toBe(1);
    expect(next.filter((a) => !a.reused)).toHaveLength(1);
    expect(host.daemon.of("spawn")).toHaveLength(2);
  });

  it("does not enable backfill for a claim refused by the daemon at spawn", async () => {
    const host = await makeHost(found());
    const { terminal } = await claim(host);
    await handleSpawnError(host.id, terminal.id, "session live");
    expect(await getTerminal(terminal.id)).toMatchObject({ state: "error", agentSessionId: null });
  });

  it("recovers the claimed ID if hello confirms a start that lost its started frame", async () => {
    const host = await makeHost(found());
    const { terminal } = await claim(host, { permissionMode: "default" });
    await reconcileHello(host.id, [{ terminalId: terminal.id, running: true }]);
    expect(await getTerminal(terminal.id)).toMatchObject({
      state: "running",
      agentSessionId: SESSION,
    });
    await handleExit(host.id, terminal.id, 0);
    const resumed = await resumeTerminal((await getTerminal(terminal.id))!);
    expect(resumed.terminal.spec).toMatchObject({
      resumeSessionId: SESSION,
      permissionMode: "default",
    });
  });

  it("does not record an unconfirmed claim after a reconnect", async () => {
    const host = await makeHost(found());
    const { terminal } = await claim(host);
    await reconcileHello(host.id, [{ terminalId: terminal.id, running: false }]);
    expect(await getTerminal(terminal.id)).toMatchObject({ state: "exited", agentSessionId: null });
  });

  it("retains permissions after the daemon refuses to spawn a resumed claim", async () => {
    const host = await makeHost(found());
    const { terminal } = await claim(host, { permissionMode: "default" });
    await handleStarted(host.id, terminal.id);
    await handleExit(host.id, terminal.id, 0);
    const second = await claim(host);
    await handleSpawnError(host.id, second.terminal.id, "session reopened");
    const third = await claim(host);
    expect(third.terminal.spec).toMatchObject({ permissionMode: "default" });
    expect(host.daemon.of("spawn")[2].spec.permissionMode).toBe("default");
  });

  it("keeps an explicit permission choice on a retry even if the first claim failed", async () => {
    const host = await makeHost(found({ agent: "codex" }));
    const { terminal } = await claim(host, { permissionMode: "auto" });
    await handleSpawnError(host.id, terminal.id, "session reopened");
    await claim(host);
    expect(host.daemon.of("spawn")[1].spec.permissionMode).toBe("auto");
  });

  it("retains permissions when a session changes directories without linking the two rows", async () => {
    const host = await makeHost(found());
    const { terminal } = await claim(host, { permissionMode: "default" });
    await handleStarted(host.id, terminal.id);
    await handleExit(host.id, terminal.id, 0);
    host.daemon.answer = found({ dir: DIR, cwd: DIR });
    const next = await claim(host);
    expect(next.terminal).toMatchObject({ dir: DIR, resumedFromTerminalId: null });
    expect(host.daemon.of("spawn")[1].spec.permissionMode).toBe("default");
  });

  it("does not inherit a permission mode from another agent with the same UUID", async () => {
    const host = await makeHost(found());
    const { terminal } = await claim(host, { permissionMode: "default" });
    await handleStarted(host.id, terminal.id);
    await handleExit(host.id, terminal.id, 0);
    host.daemon.answer = found({ agent: "codex" });
    const next = await claim(host);
    expect(next.terminal.spec).not.toHaveProperty("permissionMode");
  });

  it("uses the latest permission choice even when the lookup started before it", async () => {
    const host = await makeHost(found());
    const firstLookup = new Promise<string>((resolve) => {
      host.daemon.holdLookup = resolve;
    });
    const delayed = claim(host);
    const requestId = await firstLookup;
    host.daemon.holdLookup = undefined;
    const { terminal } = await claim(host, { permissionMode: "default" });
    await handleStarted(host.id, terminal.id);
    await handleExit(host.id, terminal.id, 0);
    deliverSessionLookupResult(host.id, { type: "session-lookup-result", requestId, ...found() });
    expect((await delayed).terminal.spec).toMatchObject({ permissionMode: "default" });
  });

  it("never reuses an open session for a different user", async () => {
    const host = await makeHost(found());
    await claim(host);
    const err = await refusal(claim(host, { userId: "8ddb31a6-a949-4b2b-b70c-60c769c1f581" }));
    expect(err.status).toBe(409);
    expect(host.daemon.of("spawn")).toHaveLength(1);
  });

  it("honors explicit permission checks for a reclaim", async () => {
    const host = await makeHost(found());
    const first = await claim(host, { permissionMode: "bypassPermissions" });
    await handleStarted(host.id, first.terminal.id);
    expect((await refusal(claim(host, { permissionMode: "default" }))).status).toBe(409);
    await handleExit(host.id, first.terminal.id, 0);
    const { terminal } = await claim(host, { permissionMode: "default", title: "New name" });
    expect(terminal).toMatchObject({ title: "New name", resumedFromTerminalId: first.terminal.id });
    expect(host.daemon.of("spawn")[1].spec).toMatchObject({
      permissionMode: "default",
      claimSession: true,
    });
  });

  it("resumes from the Optio terminal that ran the session before", async () => {
    const host = await makeHost(found({ dir: DIR, cwd: DIR }));
    const earlier = await createTerminal({
      host,
      userId: null,
      workspaceId: null,
      dir: DIR,
      spec: { kind: "agent", agent: "claude-code", prompt: "hi" },
      title: "Earlier",
    });
    await handleStarted(host.id, earlier.id);
    await handleSession(host.id, earlier.id, SESSION);
    await handleExit(host.id, earlier.id, 0);
    const { terminal } = await claim(host);
    expect(terminal.resumedFromTerminalId).toBe(earlier.id);
    expect(terminal.title).toBe("Earlier");
    expect((await getTerminal(earlier.id))?.resumedByTerminalId).toBe(terminal.id);
  });

  it("refuses a session the machine doesn't have", async () => {
    const host = await makeHost({ error: "No Claude Code or Codex session", code: "not_found" });
    const err = await refusal(claim(host));
    expect(err.status).toBe(404);
    expect(err.details).toBe("not_found");
    expect(host.daemon.of("spawn")).toHaveLength(0);
  });

  it("refuses a session that ran outside the allowlist, saying where it ran", async () => {
    const outside = found({ cwd: "/home/dev/secret", dir: undefined });
    const host = await makeHost({ ...outside, error: "outside", code: "outside_allowlist" });
    const err = await refusal(claim(host));
    expect(err.status).toBe(400);
    expect(err.details).toBe("outside_allowlist");
    expect(err.session?.cwd).toBe("/home/dev/secret");
    expect(err.session).not.toHaveProperty("title");
  });

  it("checks the dir against its own copy of the allowlist too", async () => {
    // A daemon that says yes to a dir the host never shared.
    const host = await makeHost(found({ dir: "/etc", cwd: "/etc" }));
    const err = await refusal(claim(host));
    expect(err.details).toBe("outside_allowlist");
    expect(err.session).not.toHaveProperty("title");
    expect(host.daemon.of("spawn")).toHaveLength(0);
  });

  it("refuses a session still open elsewhere, even with an override", async () => {
    const host = await makeHost(found({ live: "Claude Code (pid 42) has this session open" }));
    const err = await refusal(claim(host));
    expect(err.status).toBe(409);
    expect(err.details).toBe("session_live");
    expect(err.message).toMatch(/pid 42/);
    expect(host.daemon.of("spawn")).toHaveLength(0);
    expect((await refusal(claim(host, { force: true }))).details).toBe("session_live");
    expect(host.daemon.of("spawn")).toHaveLength(0);
  });

  it("refuses a malformed id before asking the machine", async () => {
    const host = await makeHost(found());
    for (const bad of ["../../etc/passwd", `${SESSION}; rm -rf ~`, "abc"]) {
      const err = await refusal(claim(host, { sessionId: bad }));
      expect(err.details).toBe("invalid_id");
    }
    expect(host.daemon.sent).toHaveLength(0);
  });

  it("says so when the machine is offline or its CLI predates claiming", async () => {
    const old = await makeHost(found(), { claimSessions: false });
    const unsupported = await refusal(claim(old));
    expect(unsupported.details).toBe("unsupported");

    const offline = await registerHost({
      userId: null,
      workspaceId: null,
      hostname: "it-claim-offline",
      platform: "darwin",
      arch: "arm64",
      daemonVersion: "0.1.0",
      dirs: [{ path: DIR }],
    });
    const err = await refusal(
      claimSession({ host: offline, userId: null, workspaceId: null, sessionId: SESSION }),
    );
    expect(err.status).toBe(409);
    expect(err.details).toBe("offline");
  });
});
