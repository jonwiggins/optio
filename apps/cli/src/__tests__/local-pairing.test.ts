import { afterEach, beforeEach, vi, describe, it, expect } from "vitest";
import { createProgram } from "../program.js";
import { ApiClient } from "../api/client.js";
import { createServer } from "node:http";
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer as createSecureServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket, { WebSocketServer } from "ws";
import type { LocalDaemonMessage } from "@optio/shared";
import { confirmGrants, pairServer, verifiedClient, localServer } from "../local/pairing.js";
import { loadPairings, selectPairing, SessionOwners, pairingStatus } from "../config/pairings.js";
import { saveConfig } from "../config/config-store.js";
import { saveLocalConfig, loadLocalConfig } from "../config/local-store.js";
import { runDaemon } from "../local/supervisor.js";
import { SessionExporter } from "../local/session-export.js";
import { machineSessions } from "../local/session-list.js";
import { addAllowedDir } from "../local/dir-allowlist.js";
import { freshCodexCredentials, hasCodexCredentials } from "../local/codex-credentials.js";
import { freshClaudeCredentials } from "../local/claude-credentials.js";

describe("Optio Local deployment boundary", () => {
  it("can name and manage individual deployments on a running daemon", () => {
    const local = createProgram().commands.find((cmd) => cmd.name() === "local")!;
    expect(local.commands.map((cmd) => cmd.name())).toEqual(
      expect.arrayContaining(["pair", "list", "pause", "reconnect", "grants", "unpair"]),
    );
  });

  it("refuses to redirect API requests, including a registration body, to another origin", async () => {
    let forwarded = false;
    const target = createServer((_req, res) => {
      forwarded = true;
      res.end("{}");
    });
    await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
    const from = createServer((_req, res) => {
      res.writeHead(307, {
        location: "http://127.0.0.1:" + (target.address() as { port: number }).port,
      });
      res.end();
    });
    await new Promise<void>((resolve) => from.listen(0, "127.0.0.1", resolve));
    try {
      const client = new ApiClient({
        server: "http://127.0.0.1:" + (from.address() as { port: number }).port,
        apiKey: "optio_pat_test",
      });
      await expect(
        client.post("/api/local/hosts/register", { dirs: ["/private"] }),
      ).rejects.toThrow();
      expect(forwarded).toBe(false);
    } finally {
      from.close();
      target.close();
    }
  });
});

const ptys = vi.hoisted(() =>
  vi.fn(() => ({
    onData: vi.fn(),
    onExit: vi.fn(),
    write: vi.fn(),
    kill: vi.fn(),
    cols: 80,
    rows: 24,
  })),
);
vi.mock("node-pty", () => ({ spawn: ptys }));
vi.mock("../local/codex-credentials.js", () => ({
  hasCodexCredentials: vi.fn(async () => true),
  freshCodexCredentials: vi.fn(async () => ({
    accessToken: "fake-codex",
    expiresAt: "2030-01-01T00:00:00.000Z",
  })),
}));
vi.mock("../local/claude-credentials.js", () => ({
  hasClaudeCredentials: async () => true,
  freshClaudeCredentials: vi.fn(async () => ({
    creds: { accessToken: "fake-access", expiresAt: null, refreshToken: "never-send" },
    renewed: false,
  })),
}));
vi.mock("../local/cli-probes.js", () => ({
  probeClaudeCli: async () => null,
  probeCodexModels: async () => null,
}));
vi.mock("../local/codex-limits.js", () => ({
  readAgentLimits: () => ({}),
  fetchCodexLimitsLive: async () => null,
}));
vi.mock("../local/aws-profiles.js", () => ({ listAwsProfiles: () => ["private"] }));
vi.mock("../local/codex-sessions.js", () => ({
  codexHomeDir: () => join(home, "codex"),
  CodexSessionFinder: class {
    async scan() {
      return new Map();
    }
  },
}));
vi.mock("../local/git-remote.js", () => ({ detectRepoUrl: async () => undefined }));

let home: string;
const cleanups: Array<() => void> = [];
const execute = { execute: true, remoteDirs: false, refreshClaude: false };
const refresh = { execute: false, remoteDirs: false, refreshClaude: true };
const hostId = randomUUID();
const sharedTerminal = randomUUID();

const migratedSession = randomUUID();

async function deployment() {
  let keys = generateKeyPairSync("ed25519");
  let socket: WebSocket;
  let rejectWs = false;
  const messages: LocalDaemonMessage[] = [];
  const credentials: string[] = [];
  const account = {
    id: randomUUID(),
    email: "test@example.org",
    workspaceId: randomUUID(),
    workspaceRole: "member",
  };
  const host = {
    id: hostId,
    hostname: "laptop",
    userId: account.id,
    workspaceId: account.workspaceId,
    name: "laptop",
  };
  const sessions = [{ terminalId: sharedTerminal, agentSessionId: migratedSession }];
  const requests: string[] = [];
  const registrationWorkspaces: string[] = [];
  const behavior = { failPage: false, role: "member", origin: "machine" };
  const apiKey = "optio_pat_" + randomUUID();
  function proof(...data: unknown[]) {
    return {
      publicKey: keys.publicKey.export({ format: "der", type: "spki" }).toString("base64url"),
      signature: sign(
        null,
        Buffer.from(JSON.stringify(["optio-local:v1", ...data])),
        keys.privateKey,
      ).toString("base64url"),
    };
  }
  const http = createServer((req, res) => {
    const url = new URL(req.url!, "http://localhost");
    if (req.headers.authorization) credentials.push(req.headers.authorization);
    if (url.pathname === "/api/local/identity") {
      res.end(
        JSON.stringify({ ...proof(url.searchParams.get("challenge"), false), authDisabled: false }),
      );
      return;
    }
    if (req.headers.authorization !== "Bearer " + apiKey) {
      res.writeHead(401).end();
      return;
    }
    const workspaceId = req.headers["x-workspace-id"];
    switch (url.pathname) {
      case "/api/auth/me":
        res.end(
          JSON.stringify({
            user:
              workspaceId === host.workspaceId
                ? { ...account, workspaceId, workspaceRole: behavior.role }
                : account,
            authDisabled: false,
          }),
        );
        return;
      case "/api/local/hosts":
        res.end(JSON.stringify({ hosts: [{ ...host, origin: behavior.origin }] }));
        return;
      case "/api/local/hosts/" + hostId + "/session-owners": {
        const after = url.searchParams.get("after");
        requests.push(after ?? "start");
        if (after && behavior.failPage) {
          res.writeHead(503).end();
          return;
        }
        const start = after ? sessions.findIndex((s) => s.terminalId === after) + 1 : 0;
        const page = sessions.slice(start, start + 500);
        res.end(
          JSON.stringify({
            hostId,
            userId: host.userId,
            workspaceId: host.workspaceId,
            sessions: page,
            nextCursor: start + 500 < sessions.length ? page.at(-1)?.terminalId : null,
          }),
        );
        return;
      }
      case "/api/local/hosts/register":
        registrationWorkspaces.push(String(workspaceId));
        res.end(JSON.stringify({ host }));
        return;
      case "/api/local/terminals":
        res.end(
          JSON.stringify({
            terminals: [
              {
                id: sharedTerminal,
                hostId,
                userId: account.id,
                workspaceId: account.workspaceId,
                agentSessionId: migratedSession,
              },
            ],
          }),
        );
        return;
      default:
        res.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const ws = new WebSocketServer({ server: http, path: "/ws/local/daemon" });
  ws.on("connection", (client, req) => {
    if (!req.headers["sec-websocket-protocol"]?.includes("optio-auth-" + apiKey))
      return client.terminate();
    socket = client;
    client.on("message", (raw) => messages.push(JSON.parse(raw.toString())));
    client.send(
      JSON.stringify({
        type: "identity",
        ...proof(
          req.headers["x-optio-local-challenge"],
          rejectWs ? randomUUID() : host.id,
          host.userId,
          host.workspaceId,
        ),
      }),
    );
  });
  cleanups.push(() => {
    for (const peer of ws.clients) peer.terminate();
    ws.close();
    http.close();
  });
  return {
    opts: {
      apiKey,
      server: "http://127.0.0.1:" + (http.address() as { port: number }).port,
      approve: true,
    },
    account,
    host,
    behavior,
    sessions,
    requests,
    registrationWorkspaces,
    credentials,
    messages,
    rotate() {
      keys = generateKeyPairSync("ed25519");
    },
    mismatch() {
      rejectWs = true;
    },
    disconnect() {
      socket.terminate();
    },
    send(msg: unknown) {
      socket.send(JSON.stringify(msg));
    },
    hellos() {
      return messages.filter((m) => m.type === "hello");
    },
    open() {
      return socket?.readyState === WebSocket.OPEN;
    },
  };
}

function cli(...args: string[]) {
  return createProgram().parseAsync(["node", "optio", "local", ...args]);
}

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "optio-pair-")));
  vi.stubEnv("HOME", home);
  vi.stubEnv("XDG_CONFIG_HOME", home);
  vi.stubEnv("OPTIO_LOCAL_HOST_ID", undefined);
  vi.stubEnv("OPTIO_SERVER", undefined);
  vi.stubEnv("OPTIO_TOKEN", "ambient-never-forwarded");
  vi.clearAllMocks();
});
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  rmSync(home, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

it("keeps a live terminal isolated while another origin on the same host pairs, pauses, reconnects and loses grants", async () => {
  const a = await deployment();
  const b = await deployment();
  const legacy = { dirs: [{ path: home }], hostIds: { [a.opts.server]: hostId } };
  saveLocalConfig(legacy);
  const controller = new AbortController();
  const running = runDaemon({ connection: a.opts, signal: controller.signal, remoteDirs: false });
  try {
    await vi.waitFor(() => expect(a.hellos()).toHaveLength(1));
    expect(loadLocalConfig()).toEqual(legacy);
    expect(
      new SessionOwners().owns(selectPairing("default")!.id, migratedSession, sharedTerminal),
    ).toBe(true);
    expect(a.hellos()[0]).toMatchObject({
      hostId,
      dirs: [{ path: home }],
      claudeCredentials: false,
      manageDirs: false,
    });
    const spawn = { type: "spawn", terminalId: sharedTerminal, dir: home, spec: { kind: "shell" } };
    a.send(spawn);
    await vi.waitFor(() =>
      expect(a.messages).toContainEqual({ type: "started", terminalId: sharedTerminal }),
    );
    const pty = ptys.mock.results[0].value;
    expect(ptys.mock.calls[0]).not.toContainEqual(
      expect.objectContaining({ env: expect.objectContaining({ OPTIO_TOKEN: expect.anything() }) }),
    );

    // A machine from before pairings: nobody was asked about titles.
    expect(selectPairing("default")?.grants.execute).toBe(true);
    expect(selectPairing("default")?.grants).not.toHaveProperty("sessionTitles");
    await pairServer("home", b.opts, refresh);
    await vi.waitFor(() => expect(b.hellos()).toHaveLength(1), { timeout: 3000 });
    expect(b.hellos()[0]).toMatchObject({
      hostId,
      dirs: [],
      terminals: [],
      awsProfiles: [],
      manageDirs: false,
      claimSessions: false,
      listSessions: false,
      transcriptBackfill: false,
      refreshLimits: false,
      claudeCredentials: true,
    });
    expect(() => selectPairing()).toThrow(/--pairing/);
    const requestId = "collision";
    const sendCredential = { type: "credentials", requestId };
    a.send(sendCredential);
    b.send(sendCredential);
    b.send({ type: "grants", execute: true });
    b.send(spawn);
    b.send({ type: "dirs", requestId, op: "add", path: home });
    b.send({
      type: "transcript-request",
      requestId,
      terminalId: sharedTerminal,
      agentSessionId: randomUUID(),
      agent: "codex",
    });
    b.send({ type: "kill", terminalId: sharedTerminal });
    await vi.waitFor(() => {
      expect(b.messages).toContainEqual({
        type: "credentials-result",
        requestId,
        token: "fake-access",
        expiresAt: null,
      });
      for (const type of ["dirs-result", "transcript-backfill"])
        expect(b.messages).toContainEqual(
          expect.objectContaining({ type, error: expect.any(String) }),
        );
      expect(b.messages).toContainEqual(expect.objectContaining({ type: "spawn-error" }));
      expect(a.messages).toContainEqual(
        expect.objectContaining({ type: "credentials-result", error: expect.any(String) }),
      );
    });
    expect(ptys).toHaveBeenCalledTimes(1);
    expect(pty.kill).not.toHaveBeenCalled();
    expect(JSON.stringify(a.messages)).not.toContain("fake-access");
    expect(selectPairing("home")?.dirs).toEqual([]);

    // Hold a request across reconnect. A later socket must never receive a stale reply.
    type Renewal = Awaited<ReturnType<typeof freshClaudeCredentials>>;
    let finish!: (value: Renewal) => void;
    vi.mocked(freshClaudeCredentials).mockReturnValueOnce(
      new Promise<Renewal>((resolve) => {
        finish = resolve;
      }),
    );
    b.send({ type: "credentials", requestId: "late" });
    await vi.waitFor(() => expect(freshClaudeCredentials).toHaveBeenCalledTimes(2));
    await cli("pause", "home");
    await vi.waitFor(() => expect(b.open()).toBe(false), { timeout: 3000 });
    expect(a.open()).toBe(true);
    await cli("reconnect", "home");
    await vi.waitFor(() => expect(b.hellos()).toHaveLength(2), { timeout: 3000 });
    finish({ creds: { accessToken: "must-not-leak", expiresAt: null }, renewed: false });
    await cli("grants", "home", "--approve", "--execute");
    await vi.waitFor(() => expect(b.hellos()).toHaveLength(3), { timeout: 3000 });
    b.send(sendCredential);
    await vi.waitFor(() =>
      expect(b.messages).toContainEqual(
        expect.objectContaining({ type: "credentials-result", error: expect.any(String) }),
      ),
    );
    expect(freshClaudeCredentials).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(b.messages)).not.toMatch(/must-not-leak|never-send/);
    expect(pty.kill).not.toHaveBeenCalled();

    await addAllowedDir(home, { pairing: selectPairing("home") });
    b.send({
      type: "transcript-request",
      requestId: "other",
      terminalId: sharedTerminal,
      agentSessionId: migratedSession,
      agent: "codex",
    });
    b.send({ type: "session-lookup", requestId: "other", sessionId: migratedSession });
    await vi.waitFor(() => {
      expect(b.messages).toContainEqual(
        expect.objectContaining({
          type: "transcript-backfill",
          requestId: "other",
          entries: [],
          error: "Session unavailable for this deployment",
        }),
      );
      expect(b.messages).toContainEqual(
        expect.objectContaining({
          type: "session-lookup-result",
          requestId: "other",
          error: "Session unavailable",
        }),
      );
    });
    b.send(spawn);
    await vi.waitFor(() => expect(ptys).toHaveBeenCalledTimes(2));
    b.send({
      type: "input",
      terminalId: sharedTerminal,
      dataB64: Buffer.from("b").toString("base64"),
    });
    await vi.waitFor(() => expect(ptys.mock.results[1].value.write).toHaveBeenCalled());
    expect(pty.write).not.toHaveBeenCalled();
    const beforeUnpair = b.messages.length;
    await cli("unpair", "home");
    // A frame arriving before the next config poll must not regain access.
    if (b.open()) b.send(sendCredential);
    await vi.waitFor(() => expect(b.open()).toBe(false), { timeout: 3000 });
    expect(pty.kill).not.toHaveBeenCalled();
    expect(a.hellos()).toHaveLength(1);
    expect(b.messages.slice(beforeUnpair)).toEqual([
      { type: "exit", terminalId: sharedTerminal, exitCode: null },
    ]);
    const audit = readFileSync(join(home, "optio", "local-audit.jsonl"), "utf8");
    expect(audit).toContain('"result":"sent"');
    expect(audit).toContain('"result":"cancelled"');
    expect(audit).toContain('"event":"grants"');
    expect(audit).not.toMatch(/fake-access|optio_pat_|never-send|must-not-leak|collision/);
    expect(statSync(join(home, "optio", "pairings.json")).mode & 0o777).toBe(0o600);
  } finally {
    controller.abort();
    await running;
  }
}, 15000);

it("restarts with both pinned hosts and per-origin credentials, refusing a new server identity before sending a PAT", async () => {
  const a = await deployment();
  const b = await deployment();
  await pairServer("a", a.opts, refresh);
  await pairServer("b", b.opts, refresh);
  const drive = async (n: number) => {
    const controller = new AbortController();
    const running = runDaemon({ connection: {}, signal: controller.signal });
    try {
      await vi.waitFor(
        () => {
          expect(a.hellos()).toHaveLength(n);
          expect(b.hellos()).toHaveLength(n);
        },
        { timeout: 3000 },
      );
      if (n === 2) {
        a.mismatch();
        a.disconnect();
        await vi.waitFor(
          () => expect(pairingStatus(selectPairing("a")!).state).toBe("identity mismatch"),
          { timeout: 4000 },
        );
        expect(b.open()).toBe(true);
        expect(a.hellos()).toHaveLength(n);
      }
    } finally {
      controller.abort();
      await running;
    }
  };
  await drive(1);
  const previous = loadPairings();
  await drive(2);
  expect(loadPairings()).toEqual(previous);
  expect(a.credentials.every((c) => c === "Bearer " + a.opts.apiKey)).toBe(true);
  expect(b.credentials.every((c) => c === "Bearer " + b.opts.apiKey)).toBe(true);
  a.rotate();
  const before = a.credentials.length;
  await expect(verifiedClient({ ...previous[0], publicKey: "" })).rejects.toThrow(
    /pinned identity/,
  );
  await expect(verifiedClient(previous[0])).rejects.toThrow(/identity/);
  expect(a.credentials).toHaveLength(before);
  b.account.id = randomUUID();
  await expect(verifiedClient(previous[1])).rejects.toThrow(/Account or workspace/);
}, 10000);

it("keeps durable transcript ownership separate from server-assigned terminal ids", () => {
  const id = randomUUID();
  const owner = new SessionOwners();
  expect(owner.bind("first", id, sharedTerminal)).toBe(true);
  const restart = new SessionOwners();
  expect(restart.owns("first", id, sharedTerminal)).toBe(true);
  expect(restart.owns("first", id, "different")).toBe(false);
  expect(restart.owns("second", id, sharedTerminal)).toBe(false);
  expect(restart.bind("second", id.toUpperCase(), sharedTerminal)).toBe(false);
});

it("rejects remote plaintext, embedded credentials, disabled TLS validation and a self-signed certificate", async () => {
  for (const url of [
    "http://example.org",
    "http://localhost.example.org",
    "https://token@example.org",
    "https://example.org/?key=1",
  ])
    expect(() => localServer(url)).toThrow();
  // Reuse the repo's self-signed test IdP keypair. There is no dependency
  // on OpenSSL or a developer's trust store for this negative handshake.
  const fixtures = new URL("../../../api/src/test-utils/saml/", import.meta.url);
  const key = new URL("idp-key.pem", fixtures);
  const cert = new URL("idp-cert.pem", fixtures);
  const seen = vi.fn();
  const server = createSecureServer({ key: readFileSync(key), cert: readFileSync(cert) }, seen);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const url = "https://127.0.0.1:" + (server.address() as { port: number }).port;
    await expect(
      pairServer("tls", { server: url, apiKey: "optio_pat_test", approve: true }, execute),
    ).rejects.toThrow(/Could not reach/);
    expect(seen).not.toHaveBeenCalled();
    vi.stubEnv("NODE_TLS_REJECT_UNAUTHORIZED", "0");
    expect(() => localServer(url)).toThrow(/verification/);
  } finally {
    server.close();
  }
});

it("requires approval, scopes the token to an exact server and declines a mismatched legacy account", async () => {
  const a = await deployment();
  const b = await deployment();
  vi.stubEnv("OPTIO_SERVER", a.opts.server);
  vi.stubEnv("OPTIO_TOKEN", a.opts.apiKey);
  await expect(
    pairServer("other", { server: b.opts.server, approve: true }, refresh),
  ).rejects.toThrow(/optio login/);
  expect(b.credentials).toHaveLength(0);
  expect(loadPairings()).toHaveLength(0);
  saveLocalConfig({ dirs: [{ path: home }], hostIds: { [a.opts.server]: randomUUID() } });
  await expect(pairServer("first", a.opts, execute, "first")).rejects.toThrow(
    /Previously registered host/,
  );
  expect(loadPairings()).toHaveLength(0);
});

it("requires explicit local approval in unattended mode", async () => {
  const a = await deployment();
  const previous = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
  try {
    await expect(pairServer("dev", { ...a.opts, approve: false }, execute)).rejects.toThrow(
      /approval required/,
    );
    expect(loadPairings()).toHaveLength(0);
  } finally {
    if (previous) Object.defineProperty(process.stdin, "isTTY", previous);
    else Reflect.deleteProperty(process.stdin, "isTTY");
  }
});

it("retries a failed migration page before any connection serves requests and restores old sessions", async () => {
  const a = await deployment();
  const b = await deployment();
  const old = {
    terminalId: "ffffffff-ffff-4fff-bfff-ffffffffffff",
    agentSessionId: randomUUID(),
  } as const;
  a.sessions.splice(
    0,
    a.sessions.length,
    ...Array.from({ length: 500 }, () => ({
      terminalId: randomUUID(),
      agentSessionId: randomUUID(),
    })).sort((a, b) => a.terminalId.localeCompare(b.terminalId)),
    old,
  );
  a.behavior.failPage = true;
  saveLocalConfig({ dirs: [{ path: home }], hostIds: { [a.opts.server]: hostId } });
  const abort = new AbortController();
  // Stop the old implementation, which skips the new paging endpoint.
  const timeout = setTimeout(() => abort.abort(), 2000);
  try {
    await expect(runDaemon({ connection: a.opts, signal: abort.signal })).rejects.toThrow(
      /migration/,
    );
  } finally {
    clearTimeout(timeout);
  }
  const first = selectPairing("default")!;
  expect(a.hellos()).toHaveLength(0);
  expect(new SessionOwners().owns(first.id, a.sessions[0].agentSessionId)).toBe(false);
  await pairServer("home", b.opts, execute);
  a.behavior.failPage = false;
  const controller = new AbortController();
  const running = runDaemon({ connection: {}, signal: controller.signal });
  try {
    await vi.waitFor(
      () => {
        expect(a.hellos()).toHaveLength(1);
        expect(b.hellos()).toHaveLength(1);
      },
      { timeout: 3000 },
    );
    expect(a.requests).toEqual([
      "start",
      a.sessions[499].terminalId,
      "start",
      a.sessions[499].terminalId,
    ]);
    expect(new SessionOwners().owns(first.id, old.agentSessionId, old.terminalId)).toBe(true);
    expect(new SessionOwners().owns(selectPairing("home")!.id, old.agentSessionId)).toBe(false);
  } finally {
    controller.abort();
    await running;
  }
}, 10000);

it("resolves a provisioned host's workspace from its row and requires membership there", async () => {
  const a = await deployment();
  a.behavior.origin = "coder";
  a.host.workspaceId = randomUUID();
  vi.stubEnv("OPTIO_SERVER", a.opts.server);
  vi.stubEnv("OPTIO_TOKEN", a.opts.apiKey);
  vi.stubEnv("OPTIO_LOCAL_HOST_ID", a.host.id);
  const controller = new AbortController();
  const running = runDaemon({ connection: {}, signal: controller.signal, dirs: [home] });
  try {
    await Promise.race([
      running,
      vi.waitFor(() => expect(a.hellos()).toHaveLength(1), { timeout: 3000 }),
    ]);
    expect(a.registrationWorkspaces).toEqual([a.host.workspaceId]);
    expect(loadPairings()).toHaveLength(0);
  } finally {
    controller.abort();
    await running;
  }
  a.behavior.role = "viewer";
  await expect(runDaemon({ connection: {}, signal: controller.signal })).rejects.toThrow(/member/);
  expect(a.registrationWorkspaces).toHaveLength(1);
});

// Preserve the CLI error instead of exiting the test process.
vi.mock("../utils/errors.js", () => ({
  friendlyError: (err: unknown) => {
    throw err;
  },
}));

function targetCli(...args: string[]) {
  return createProgram().parseAsync(["node", "optio", ...args]);
}

it("rejects an explicit foreign server even when there is only one pairing", async () => {
  const a = await deployment();
  const b = await deployment();
  await pairServer("a", a.opts, refresh);
  await expect(targetCli("--server", b.opts.server, "local", "add", home)).rejects.toThrow(
    /selected pairing/,
  );
  expect(selectPairing("a")?.dirs).toEqual([]);
});

it("checks explicit selectors for every Local operation while leaving offline controls offline", async () => {
  const a = await deployment();
  const b = await deployment();
  await pairServer("a", a.opts, refresh);
  await pairServer("b", b.opts, execute);
  const keyB = new URL(b.opts.server).host;
  saveConfig({
    currentHost: keyB,
    hosts: { [keyB]: { server: b.opts.server, workspaceId: b.account.workspaceId } },
  });
  vi.stubEnv("OPTIO_SERVER", b.opts.server);
  vi.stubEnv("OPTIO_TOKEN", b.opts.apiKey);
  const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Offline"));
  try {
    const before = loadPairings();
    for (const [key, value] of [
      ["--server", b.opts.server],
      ["--workspace", b.account.workspaceId],
      ["--api-key", b.opts.apiKey],
    ]) {
      for (const args of [
        ["add", home, "--pairing", "a"],
        ["remove", home, "--pairing", "a"],
        ["dirs", "--pairing", "a"],
        ["grants", "a", "--approve", "--execute"],
        ["pause", "a"],
        ["reconnect", "a"],
        ["unpair", "a"],
        ["status", "--pairing", "a"],
        ["claim", randomUUID(), "--pairing", "a"],
      ]) {
        await expect(targetCli(key, value, "local", ...args)).rejects.toThrow(/selected pairing/);
      }
    }
    for (const connection of [
      { server: b.opts.server },
      { workspace: b.account.workspaceId },
      { apiKey: b.opts.apiKey },
    ]) {
      await expect(
        runDaemon({ pairing: "a", connection, signal: AbortSignal.abort() }),
      ).rejects.toThrow(/selected pairing/);
    }
    await expect(
      targetCli("--server", a.opts.server, "--workspace", b.account.workspaceId, "local", "list"),
    ).rejects.toThrow(/selected pairing/);
    expect(loadPairings()).toEqual(before);
    const matching = [
      "--server",
      a.opts.server + "/",
      "--workspace",
      a.account.workspaceId,
      "--api-key",
      a.opts.apiKey,
      "local",
    ];
    await targetCli(...matching, "add", home, "--pairing", "a");
    expect(selectPairing("a")?.dirs).toEqual([{ path: home }]);
    await cli("remove", home, "--pairing", "a");
    await targetCli(...matching, "grants", "a", "--approve", "--execute");
    expect(selectPairing("a")?.grants).toEqual(execute);
    await targetCli(...matching, "pause", "a");
    expect(selectPairing("a")?.paused).toBe(true);
    await cli("reconnect", "a");
    expect(selectPairing("a")?.paused).toBe(false);
    await targetCli(...matching, "unpair", "a");
    expect(loadPairings()).toEqual([before[1]]);
    expect(network).not.toHaveBeenCalled();
  } finally {
    network.mockRestore();
  }
});

it("says who can use a shared Codex login on a deployment with no sign-in", async () => {
  const a = await deployment();
  const pair = await pairServer("a", a.opts, { ...execute, refreshCodex: true });
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  try {
    const text = async (userId: string | null) => {
      stderr.mockClear();
      await confirmGrants({ ...pair, userId }, true);
      return stderr.mock.calls.join("");
    };
    expect(await text(pair.userId)).not.toMatch(/anyone who can reach/);
    expect(await text(null)).toMatch(/anyone who can reach its API .* your ChatGPT login/);
  } finally {
    stderr.mockRestore();
  }
});

it("hands no session over without the execute grant", async () => {
  const a = await deployment();
  const b = await deployment();
  await pairServer("a", a.opts, refresh);
  await pairServer("b", b.opts, execute);
  const controller = new AbortController();
  const running = runDaemon({ connection: {}, signal: controller.signal });
  try {
    await vi.waitFor(() => expect([a.hellos().length, b.hellos().length]).toEqual([1, 1]));
    expect(a.hellos()[0].exportSessions).toBe(false);
    expect(b.hellos()[0].exportSessions).toBe(true);
    const answer = vi.spyOn(SessionExporter.prototype, "answer");
    const request = { type: "session-export", sessionId: "c1545b8e-d116-4761-8921-38509a508395" };
    for (const op of ["inspect", "open", "read", "history"])
      a.send({ ...request, requestId: op, op, exportId: "e", offset: 0 });
    for (const requestId of ["inspect", "open", "read", "history"])
      await vi.waitFor(() =>
        expect(a.messages).toContainEqual({
          type: "session-export-result",
          requestId,
          error: "Local execution is disabled for this deployment",
          code: "not_found",
        }),
      );
    expect(answer).not.toHaveBeenCalled();
    b.send({ ...request, requestId: "allowed", op: "inspect" });
    await vi.waitFor(() => expect(answer).toHaveBeenCalledOnce());
    answer.mockRestore();
  } finally {
    controller.abort();
    await running;
  }
});

it("requires a separate Codex grant and refuses delayed answers after revocation", async () => {
  const a = await deployment();
  const b = await deployment();
  await pairServer("a", a.opts, refresh);
  await pairServer("b", b.opts, { ...execute, execute: false });
  const controller = new AbortController();
  const running = runDaemon({ connection: {}, signal: controller.signal });
  try {
    await vi.waitFor(() => expect([a.hellos().length, b.hellos().length]).toEqual([1, 1]));
    expect(hasCodexCredentials).not.toHaveBeenCalled();
    const request = { type: "credentials", requestId: "codex-request", agent: "codex" };
    a.send(request);
    b.send(request);
    a.send({ ...request, agent: "unknown" });
    a.send({ ...request, agent: null });
    for (const peer of [a, b]) {
      expect(peer.hellos()[0].codexCredentials).toBe(false);
      await vi.waitFor(() =>
        expect(peer.messages).toContainEqual(
          expect.objectContaining({
            type: "credentials-result",
            agent: "codex",
            error: expect.any(String),
          }),
        ),
      );
    }
    expect(freshCodexCredentials).not.toHaveBeenCalled();
    expect(freshClaudeCredentials).not.toHaveBeenCalled();

    await cli("grants", "b", "--refresh-codex", "--approve");
    await vi.waitFor(() => expect(b.hellos()).toHaveLength(2), { timeout: 3000 });
    expect(b.hellos()[1]).toMatchObject({
      codexCredentials: true,
      claudeCredentials: false,
      dirs: [],
      manageDirs: false,
    });
    b.send(request);
    b.send({ type: "credentials", requestId: "claude-request" });
    await vi.waitFor(() =>
      expect(b.messages).toContainEqual({
        type: "credentials-result",
        requestId: "codex-request",
        agent: "codex",
        token: "fake-codex",
        expiresAt: "2030-01-01T00:00:00.000Z",
      }),
    );
    expect(freshClaudeCredentials).not.toHaveBeenCalled();
    expect(JSON.stringify(a.messages)).not.toContain("fake-codex");

    type Renewal = Awaited<ReturnType<typeof freshCodexCredentials>>;
    let finish!: (value: Renewal) => void;
    vi.mocked(freshCodexCredentials).mockReturnValueOnce(
      new Promise<Renewal>((resolve) => {
        finish = resolve;
      }),
    );
    b.send({ ...request, requestId: "late" });
    await vi.waitFor(() => expect(freshCodexCredentials).toHaveBeenCalledTimes(2));
    await cli("grants", "b", "--refresh-claude", "--approve");
    await vi.waitFor(() => expect(b.hellos()).toHaveLength(3), { timeout: 3000 });
    expect(b.hellos()[2].codexCredentials).toBe(false);
    finish({ accessToken: "late-codex", expiresAt: "2030-01-01T00:00:00.000Z" });
    await vi.waitFor(() => {
      const log = readFileSync(join(home, "optio", "local-audit.jsonl"), "utf8");
      expect(log).toContain('"agent":"codex"');
      expect(log).toContain('"result":"cancelled"');
      expect(log).not.toMatch(/fake-codex|late-codex|codex-request/);
    });
    expect(JSON.stringify(b.messages)).not.toContain("late-codex");

    await cli("grants", "b", "--refresh-claude", "--refresh-codex", "--approve");
    await vi.waitFor(() => expect(b.hellos()).toHaveLength(4), { timeout: 3000 });
    expect(b.hellos()[3]).toMatchObject({
      codexCredentials: true,
      claudeCredentials: true,
      dirs: [],
      manageDirs: false,
    });
    expect(ptys).not.toHaveBeenCalled();
  } finally {
    controller.abort();
    await running;
  }
});

it("lists this machine's sessions to the pairing they may go to, and keeps titles when told to", async () => {
  vi.stubEnv("CLAUDE_CONFIG_DIR", join(home, "claude"));
  const shared = join(home, "shared");
  const project = join(home, "claude", "projects", "p");
  mkdirSync(shared);
  mkdirSync(project, { recursive: true });
  const write = (id: string, cwd: string) =>
    writeFileSync(
      join(project, id + ".jsonl"),
      [
        { sessionId: id, cwd },
        { type: "ai-title", sessionId: id, aiTitle: "Payroll" },
      ]
        .map((r) => JSON.stringify(r) + "\n")
        .join(""),
    );
  const mine = randomUUID();
  const theirs = randomUUID();
  write(mine, shared);
  write(theirs, shared);
  write(randomUUID(), home);
  const a = await deployment();
  // Paired before titles were asked about.
  await pairServer("a", a.opts, execute);
  await addAllowedDir(shared, { pairing: selectPairing("a") });
  // Bound to another deployment on this machine.
  new SessionOwners().bind("another-pairing", theirs, randomUUID());
  const controller = new AbortController();
  const running = runDaemon({ connection: {}, signal: controller.signal });
  let asked = 0;
  const answer = async () => {
    const requestId = "list-" + ++asked;
    a.send({ type: "session-list", requestId, query: {} });
    return vi.waitFor(() => {
      const m = a.messages.find(
        (m) => m.type === "session-list-result" && m.requestId === requestId,
      );
      if (m?.type !== "session-list-result") throw new Error("no answer yet");
      return m;
    });
  };
  const list = async () => {
    const { page } = await answer();
    if (!page) throw new Error("no page");
    return page;
  };
  const reconnected = (n: number) =>
    vi.waitFor(() => expect(a.hellos()).toHaveLength(n), { timeout: 3000 });
  try {
    await reconnected(1);
    expect(a.hellos()[0]).toMatchObject({ listSessions: true });
    const page = await list();
    expect(page.sessions).toEqual([expect.objectContaining({ sessionId: mine, dir: shared })]);
    // Nobody chose titles for this pairing: none, and how to get them.
    expect(page.sessions[0]).not.toHaveProperty("title");
    expect(page).toMatchObject({
      hiddenCount: 1,
      titlesHidden: true,
      titlesCommand: "optio local grants a --execute --session-titles",
    });

    await cli("grants", "a", "--approve", "--execute", "--no-session-titles");
    await reconnected(2);
    expect(await list()).toMatchObject({ titlesHidden: true });
    // Replacing the grants without naming titles must not turn them back on.
    await cli("grants", "a", "--approve", "--execute");
    await reconnected(3);
    const hidden = await list();
    expect(hidden.titlesHidden).toBe(true);
    expect(hidden.sessions[0]).not.toHaveProperty("title");
    await cli("grants", "a", "--approve", "--execute", "--session-titles");
    await reconnected(4);
    const titled = await list();
    expect(titled.sessions[0].title).toBe("Payroll");
    expect(titled).not.toHaveProperty("titlesCommand");

    // Another deployment that runs agents here: how much runs elsewhere is about it.
    const b = await deployment();
    await pairServer("b", b.opts, execute);
    expect(await list()).toMatchObject({
      sessions: [{ sessionId: mine }],
      hiddenCount: null,
      missingCount: null,
      unverifiedCount: null,
    });

    // Taken by another pairing while the list was being made.
    const real = machineSessions.list.bind(machineSessions);
    vi.spyOn(machineSessions, "list").mockImplementationOnce(async (opts) => {
      const made = await real(opts);
      vi.spyOn(SessionOwners.prototype, "available").mockReturnValue(false);
      return made;
    });
    const taken = await answer();
    expect(taken.error).toBeTruthy();
    expect(JSON.stringify(taken)).not.toContain(mine);
  } finally {
    vi.restoreAllMocks();
    controller.abort();
    await running;
  }
}, 15000);

it("sends titles for a new pairing unless told not to, and says so when it is approved", async () => {
  let said = "";
  vi.spyOn(process.stderr, "write").mockImplementation((s) => ((said += String(s)), true));
  try {
    const flags = (d: Awaited<ReturnType<typeof deployment>>) =>
      ["--approve", "--server", d.opts.server, "--api-key", d.opts.apiKey] as const;
    await cli("pair", "a", "--execute", ...flags(await deployment()));
    expect(selectPairing("a")?.grants.sessionTitles).toBe(true);
    expect(said).toContain("with their titles. Pass --no-session-titles");
    await cli("pair", "b", "--execute", "--no-session-titles", ...flags(await deployment()));
    expect(selectPairing("b")?.grants.sessionTitles).toBe(false);
    await cli("pair", "c", "--refresh-claude", ...flags(await deployment()));
    expect(selectPairing("c")?.grants).not.toHaveProperty("sessionTitles");
    said = "";
    await cli("grants", "c", "--execute", "--approve");
    expect(selectPairing("c")?.grants).not.toHaveProperty("sessionTitles");
    expect(said).toContain("without their titles. Pass --session-titles");
  } finally {
    vi.restoreAllMocks();
  }
});
