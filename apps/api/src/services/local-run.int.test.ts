/**
 * Integration tests for local runs — Jobs and Repo Tasks whose run location
 * is the owner's own machine — against real Postgres + Redis. A fake daemon
 * socket on the in-memory relay receives the spawn / kill frames; the daemon
 * handlers (started / exit / links / usage / spawn-error) drive the run's
 * state through local-run-service.syncLinkedRun.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { TaskState, WorkflowRunState } from "@optio/shared";
import { db } from "../db/client.js";
import { localTerminals, tasks, workflowRuns, workRuns } from "../db/schema.js";
// No git platform in this tier: a created PR is adopted on its call's word.
vi.mock("./git-token-service.js", () => ({
  getGitPlatformForRepo: vi.fn().mockRejectedValue(new Error("no token in tests")),
}));

import * as relay from "./local-relay.js";
import { deleteHost, mergeHosts, registerHost } from "./local-host-service.js";
import {
  flushParkedTerminals,
  getTerminal,
  handleExit,
  handleLinks,
  handleSession,
  handleSpawnError,
  handleStarted,
  handleTranscript,
  handleUsage,
  killTerminal,
  startTerminal,
} from "./local-terminal-service.js";
import {
  cancelWorkflowRun,
  createWorkflow,
  createWorkflowRun,
  getWorkflowRun,
} from "./workflow-service.js";
import * as taskService from "./task-service.js";
import {
  dispatchLocalTask,
  dispatchLocalWorkflowRun,
  killLinkedTerminal,
} from "./local-run-service.js";

/** A transcript batch: a Bash call and its result. */
function toolCall(seq: number, id: string, command: string, result: string, isError = false) {
  return [
    {
      seq,
      role: "assistant",
      kind: "tool_use",
      text: `$ ${command}`,
      detail: JSON.stringify({ command }),
      toolName: "Bash",
      toolUseId: id,
      isError: false,
      at: null,
    },
    {
      seq: seq + 1,
      role: "tool",
      kind: "tool_result",
      text: result,
      detail: null,
      toolName: null,
      toolUseId: id,
      isError,
      at: null,
    },
  ];
}

class FakeDaemonSocket implements relay.RelaySocket {
  readyState = 1;
  sent: string[] = [];
  send(data: string | Buffer) {
    this.sent.push(String(data));
  }
  close() {
    this.readyState = 3;
  }
  messages(): Array<Record<string, unknown>> {
    return this.sent.map((s) => JSON.parse(s));
  }
  spawns() {
    return this.messages().filter((m) => m.type === "spawn");
  }
}

const REPO_URL = "https://github.com/acme/optio";
const DIRS = [{ path: "/home/dev/optio", repoUrl: REPO_URL }, { path: "/home/dev/scratch" }];

async function makeHost(online = true) {
  const host = await registerHost({
    userId: null,
    workspaceId: null,
    hostname: `it-local-run-${Math.random().toString(36).slice(2, 8)}`,
    platform: "darwin",
    arch: "arm64",
    daemonVersion: "0.1.0",
    dirs: DIRS,
  });
  const daemon = new FakeDaemonSocket();
  if (online) relay.registerDaemon(host.id, null, daemon);
  return { host, daemon };
}

async function makeLocalJob(
  hostId: string,
  overrides: Partial<Parameters<typeof createWorkflow>[0]> = {},
) {
  return createWorkflow({
    name: `local-job-${Math.random().toString(36).slice(2, 8)}`,
    promptTemplate: "Say hello to {{name}}",
    agentRuntime: "claude-code",
    maxRetries: 1,
    runTarget: "local",
    localHostId: hostId,
    localDir: "/home/dev/scratch",
    localSessionMode: "headless",
    ...overrides,
  });
}

async function makeLocalTask(hostId: string, overrides: Record<string, unknown> = {}) {
  const task = await taskService.createTask({
    title: "Fix the flaky test",
    prompt: "Make it deterministic.",
    repoUrl: REPO_URL,
    repoBranch: "main",
    agentType: "claude-code",
    runTarget: "local",
    localHostId: hostId,
    localDir: "/home/dev/optio",
    localSessionMode: "headless",
    ...overrides,
  });
  await taskService.transitionTask(task.id, TaskState.QUEUED, "test");
  return await taskService.getTask(task.id);
}

beforeEach(() => relay.resetRelayForTests());
afterEach(() => relay.resetRelayForTests());

describe("local job runs", () => {
  it("spawns an agent terminal for a queued run and mirrors its lifecycle onto the run", async () => {
    const { host, daemon } = await makeHost();
    const workflow = await makeLocalJob(host.id);
    const run = await createWorkflowRun(workflow.id, { params: { name: "Ada" } });

    const terminal = await dispatchLocalWorkflowRun(run, workflow, "Say hello to Ada");
    expect(terminal).not.toBeNull();
    expect(terminal!.spawnedBy).toBe("job");
    expect(terminal!.workflowRunId).toBe(run.id);
    expect(terminal!.state).toBe("launching");

    const [spawn] = daemon.spawns();
    expect(spawn).toMatchObject({
      terminalId: terminal!.id,
      dir: "/home/dev/scratch",
      spec: { kind: "agent", agent: "claude-code", prompt: "Say hello to Ada", mode: "headless" },
    });

    // launching → the run is running with the terminal linked.
    let fresh = await getWorkflowRun(run.id);
    expect(fresh.state).toBe(WorkflowRunState.RUNNING);
    expect(fresh.localTerminalId).toBe(terminal!.id);
    expect(fresh.startedAt).not.toBeNull();

    await handleStarted(host.id, terminal!.id);
    await handleSession(host.id, terminal!.id, "sess-42");
    await handleUsage(host.id, terminal!.id, {
      inputTokens: 1200,
      outputTokens: 300,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      turns: 2,
      model: "claude-sonnet-4-5",
      costUsd: 0.0421,
      updatedAt: new Date().toISOString(),
    });
    fresh = (await getWorkflowRun(run.id))!;
    expect(fresh.state).toBe(WorkflowRunState.RUNNING);
    expect(fresh.costUsd).toBe("0.0421");
    expect(fresh.inputTokens).toBe(1200);

    await handleExit(host.id, terminal!.id, 0);
    fresh = (await getWorkflowRun(run.id))!;
    expect(fresh.state).toBe(WorkflowRunState.COMPLETED);
    expect(fresh.finishedAt).not.toBeNull();
    expect(fresh.errorMessage).toBeNull();
    expect(fresh.modelUsed).toBe("claude-sonnet-4-5");
    expect((fresh.output as Record<string, unknown>).agentSessionId).toBe("sess-42");
  });

  it("is idempotent while the terminal is alive and replaces it only once dead", async () => {
    const { host, daemon } = await makeHost();
    const workflow = await makeLocalJob(host.id);
    const run = await createWorkflowRun(workflow.id);

    const first = await dispatchLocalWorkflowRun(run, workflow, "hi");
    const again = await dispatchLocalWorkflowRun(await getWorkflowRun(run.id), workflow, "hi");
    expect(again?.id).toBe(first!.id);
    expect(daemon.spawns()).toHaveLength(1);

    // Two dispatchers racing on a fresh run: exactly one terminal.
    const run2 = await createWorkflowRun(workflow.id);
    const [a, b] = await Promise.all([
      dispatchLocalWorkflowRun(run2, workflow, "hi"),
      dispatchLocalWorkflowRun(run2, workflow, "hi"),
    ]);
    expect(a?.id).toBe(b?.id);
    expect(daemon.spawns()).toHaveLength(2);
  });

  it("fails the run on a non-zero exit and on a spawn error", async () => {
    const { host, daemon } = await makeHost();
    const workflow = await makeLocalJob(host.id);

    const run = await createWorkflowRun(workflow.id);
    const t = (await dispatchLocalWorkflowRun(run, workflow, "hi"))!;
    await handleStarted(host.id, t.id);
    const seen = await getWorkflowRun(run.id);
    await handleExit(host.id, t.id, 2);
    // A dispatcher that looked before it ended doesn't start another agent.
    expect(await dispatchLocalWorkflowRun(seen, workflow, "hi")).toBeNull();
    expect(daemon.spawns()).toHaveLength(1);
    const failed = await getWorkflowRun(run.id);
    expect(failed.state).toBe(WorkflowRunState.FAILED);
    expect(failed.errorMessage).toContain("exited with code 2");

    const run2 = await createWorkflowRun(workflow.id);
    const t2 = (await dispatchLocalWorkflowRun(run2, workflow, "hi"))!;
    expect(daemon.spawns()).toHaveLength(2);
    await handleSpawnError(host.id, t2.id, "claude: command not found");
    const errored = await getWorkflowRun(run2.id);
    expect(errored.state).toBe(WorkflowRunState.FAILED);
    expect(errored.errorMessage).toBe("claude: command not found");
  });

  it("parks the terminal while the host is offline and starts it on reconnect", async () => {
    const { host } = await makeHost(false);
    const workflow = await makeLocalJob(host.id);
    const run = await createWorkflowRun(workflow.id);

    const t = (await dispatchLocalWorkflowRun(run, workflow, "hi"))!;
    expect(t.state).toBe("pending");
    expect(t.pendingReason).toBe("host_offline");
    expect((await getWorkflowRun(run.id)).state).toBe(WorkflowRunState.QUEUED);
    expect((await getWorkflowRun(run.id)).localTerminalId).toBe(t.id);

    const daemon = new FakeDaemonSocket();
    relay.registerDaemon(host.id, null, daemon);
    await flushParkedTerminals(host.id);
    expect(daemon.spawns()).toHaveLength(1);
    expect((await getWorkflowRun(run.id)).state).toBe(WorkflowRunState.RUNNING);
  });

  it("fails a run whose agent runtime cannot run locally, with retries exhausted", async () => {
    const { host, daemon } = await makeHost();
    const workflow = await makeLocalJob(host.id, { agentRuntime: "copilot", maxRetries: 3 });
    const run = await createWorkflowRun(workflow.id);

    expect(await dispatchLocalWorkflowRun(run, workflow, "hi")).toBeNull();
    expect(daemon.spawns()).toHaveLength(0);
    const failed = await getWorkflowRun(run.id);
    expect(failed.state).toBe(WorkflowRunState.FAILED);
    expect(failed.errorMessage).toContain("copilot");
    expect(failed.retryCount).toBe(3);
  });

  it("cancelling a local run kills its terminal", async () => {
    const { host, daemon } = await makeHost();
    const workflow = await makeLocalJob(host.id);
    const run = await createWorkflowRun(workflow.id);
    const t = (await dispatchLocalWorkflowRun(run, workflow, "hi"))!;
    await handleStarted(host.id, t.id);

    const cancelled = await cancelWorkflowRun(run.id);
    expect(cancelled.state).toBe(WorkflowRunState.FAILED);
    expect(cancelled.errorMessage).toBe("Cancelled by user");
    await vi.waitFor(
      () => {
        expect(daemon.messages().some((m) => m.type === "kill" && m.terminalId === t.id)).toBe(
          true,
        );
      },
      { timeout: 2000 },
    );

    // The daemon's exit for the killed process changes nothing further.
    await handleExit(host.id, t.id, 143);
    const after = await getWorkflowRun(run.id);
    expect(after.state).toBe(WorkflowRunState.FAILED);
    expect(after.errorMessage).toBe("Cancelled by user");
  });
});

describe("killing a local run's session", () => {
  it("finishes an interactive job run: closing the session is how it ends", async () => {
    const { host, daemon } = await makeHost();
    const workflow = await makeLocalJob(host.id, { localSessionMode: "interactive" });
    const run = await createWorkflowRun(workflow.id, { params: { name: "Ada" } });
    const t = (await dispatchLocalWorkflowRun(run, workflow, "hi"))!;
    await handleStarted(host.id, t.id);
    await killTerminal((await getTerminal(t.id))!);
    expect(daemon.sent.some((m) => m.includes('"kill"'))).toBe(true);
    await handleExit(host.id, t.id, 129);
    const fresh = await getWorkflowRun(run.id);
    expect(fresh.state).toBe(WorkflowRunState.COMPLETED);
    expect(fresh.errorMessage).toBeNull();
  });

  it("stops a headless job run for good: no retry", async () => {
    const { host } = await makeHost();
    const workflow = await makeLocalJob(host.id, { maxRetries: 3 });
    const run = await createWorkflowRun(workflow.id, { params: { name: "Ada" } });
    const t = (await dispatchLocalWorkflowRun(run, workflow, "hi"))!;
    await handleStarted(host.id, t.id);
    await killTerminal((await getTerminal(t.id))!);
    await handleExit(host.id, t.id, 143);
    const fresh = await getWorkflowRun(run.id);
    expect(fresh.state).toBe(WorkflowRunState.FAILED);
    expect(fresh.errorMessage).toBe("Stopped by user");
    // The retry budget is spent, as a cancel leaves it.
    expect(fresh.retryCount).toBe(3);
  });

  it("cancels a headless task without a PR instead of failing it", async () => {
    const { host } = await makeHost();
    const task = await makeLocalTask(host.id);
    const t = (await dispatchLocalTask(task))!;
    await handleStarted(host.id, t.id);
    await killTerminal((await getTerminal(t.id))!);
    await handleExit(host.id, t.id, 143);
    expect((await taskService.getTask(task.id)).state).toBe(TaskState.CANCELLED);
  });
});

describe("local run agent parameters", () => {
  it("hands a Codex job its model and reasoning effort", async () => {
    const { host, daemon } = await makeHost();
    const workflow = await makeLocalJob(host.id, {
      agentRuntime: "codex",
      agentOptions: { copilotModel: "gpt-5.6-sol", copilotEffort: "xhigh" },
    });
    const run = await createWorkflowRun(workflow.id, { params: { name: "Ada" } });
    await dispatchLocalWorkflowRun(run, workflow, "Say hello to Ada");
    const [spawn] = daemon.spawns();
    expect(spawn.spec).toMatchObject({
      kind: "agent",
      agent: "codex",
      model: "gpt-5.6-sol",
      effort: "xhigh",
    });
    expect(spawn.spec).not.toHaveProperty("permissionMode");
  });

  it("hands a Claude Code task its model, effort and permission mode", async () => {
    const { host, daemon } = await makeHost();
    const task = await makeLocalTask(host.id, {
      metadata: {
        agentOptions: {
          claudeModel: "sonnet",
          claudeEffort: "low",
          claudePermissionMode: "default",
          claudeThinking: false,
        },
      },
    });
    await dispatchLocalTask(task);
    const [spawn] = daemon.spawns();
    expect(spawn.spec).toMatchObject({
      model: "sonnet",
      effort: "low",
      permissionMode: "default",
    });
  });
});

describe("local repo tasks", () => {
  it("runs in the checkout, promotes to pr_opened on the PR it created, and stays there after exit", async () => {
    const { host, daemon } = await makeHost();
    const task = await makeLocalTask(host.id);

    const t = (await dispatchLocalTask(task))!;
    expect(t.spawnedBy).toBe("task");
    expect(t.taskId).toBe(task.id);
    const [spawn] = daemon.spawns();
    expect(spawn.dir).toBe("/home/dev/optio");
    const spec = spawn.spec as Record<string, unknown>;
    expect(spec).toMatchObject({ kind: "agent", agent: "claude-code", mode: "headless" });
    expect(String(spec.prompt)).toContain("Make it deterministic.");
    expect(String(spec.prompt)).toContain(`optio/task-${task.id}`);
    expect(String(spec.prompt)).toContain("gh pr create");

    // launching → provisioning; started → running.
    expect((await taskService.getTask(task.id)).state).toBe(TaskState.PROVISIONING);
    expect((await taskService.getTask(task.id)).localTerminalId).toBe(t.id);
    await handleStarted(host.id, t.id);
    expect((await taskService.getTask(task.id)).state).toBe(TaskState.RUNNING);

    await handleSession(host.id, t.id, "claude-sess-1");
    expect((await taskService.getTask(task.id)).sessionId).toBe("claude-sess-1");

    // PR links the agent prints (its own repo's included) and PRs it only
    // looks at are not adopted; the PR its create call returned is.
    await handleLinks(host.id, t.id, [
      { url: "https://github.com/other/repo/pull/1", kind: "pr", provider: "github", label: "#1" },
      { url: `${REPO_URL}/pull/812`, kind: "pr", provider: "github", label: "#812" },
    ]);
    await handleTranscript(
      host.id,
      t.id,
      toolCall(1, "view", "gh pr view 812", `url: ${REPO_URL}/pull/812`),
    );
    expect((await taskService.getTask(task.id)).state).toBe(TaskState.RUNNING);
    expect((await taskService.getTask(task.id)).prUrl).toBeNull();
    await handleTranscript(
      host.id,
      t.id,
      toolCall(
        3,
        "create",
        "git push -u origin HEAD && gh pr create --fill",
        `${REPO_URL}/pull/77\n`,
      ),
    );
    let fresh = await taskService.getTask(task.id);
    expect(fresh.state).toBe(TaskState.PR_OPENED);
    expect(fresh.prUrl).toBe(`${REPO_URL}/pull/77`);
    expect(fresh.prNumber).toBe(77);

    await handleExit(host.id, t.id, 0);
    fresh = (await taskService.getTask(task.id))!;
    expect(fresh.state).toBe(TaskState.PR_OPENED);
  });

  it("completes on a clean exit without a PR and fails on a non-zero exit", async () => {
    const { host } = await makeHost();

    const done = await makeLocalTask(host.id);
    const t1 = (await dispatchLocalTask(done))!;
    await handleStarted(host.id, t1.id);
    await handleExit(host.id, t1.id, 0);
    expect((await taskService.getTask(done.id)).state).toBe(TaskState.COMPLETED);

    const broken = await makeLocalTask(host.id);
    const t2 = (await dispatchLocalTask(broken))!;
    await handleStarted(host.id, t2.id);
    await handleExit(host.id, t2.id, 1);
    const failed = await taskService.getTask(broken.id);
    expect(failed.state).toBe(TaskState.FAILED);
    expect(failed.errorMessage).toContain("exited with code 1");
  });

  it("a PR printed before a non-zero exit still lands the task in pr_opened", async () => {
    const { host } = await makeHost();
    const task = await makeLocalTask(host.id);
    const t = (await dispatchLocalTask(task))!;
    await handleStarted(host.id, t.id);
    // The transcript lands right before the exit on a fast agent.
    await handleTranscript(
      host.id,
      t.id,
      toolCall(1, "c", "gh pr create --fill", `${REPO_URL}/pull/5`),
    );
    await handleExit(host.id, t.id, 1);
    const fresh = await taskService.getTask(task.id);
    expect(fresh.state).toBe(TaskState.PR_OPENED);
    expect(fresh.prUrl).toBe(`${REPO_URL}/pull/5`);
  });

  it("fails the task at dispatch when the directory left the allowlist", async () => {
    const { host, daemon } = await makeHost();
    const task = await makeLocalTask(host.id, { localDir: "/home/dev/gone" });
    expect(await dispatchLocalTask(task)).toBeNull();
    expect(daemon.spawns()).toHaveLength(0);
    const failed = await taskService.getTask(task.id);
    expect(failed.state).toBe(TaskState.FAILED);
    expect(failed.errorMessage).toContain("/home/dev/gone");
  });

  it("cancelling a running local task kills its terminal; a resume spawns a fresh one", async () => {
    const { host, daemon } = await makeHost();
    const task = await makeLocalTask(host.id);
    const t = (await dispatchLocalTask(task))!;
    await handleStarted(host.id, t.id);

    await taskService.transitionTask(task.id, TaskState.CANCELLED, "user_cancel");
    await vi.waitFor(
      () => {
        expect(daemon.messages().some((m) => m.type === "kill" && m.terminalId === t.id)).toBe(
          true,
        );
      },
      { timeout: 2000 },
    );
    await handleExit(host.id, t.id, 143);
    expect((await taskService.getTask(task.id)).state).toBe(TaskState.CANCELLED);

    // Retry → queued → the worker dispatches again with a new terminal; the
    // resume prompt rides along and Claude Code resumes its own session.
    await taskService.transitionTask(task.id, TaskState.QUEUED, "user_retry");
    await db.update(tasks).set({ sessionId: "claude-sess-9" }).where(eq(tasks.id, task.id));
    const t2 = (await dispatchLocalTask(await taskService.getTask(task.id), {
      resumePrompt: "CI is red, fix it.",
      resumeSessionId: "claude-sess-9",
    }))!;
    expect(t2.id).not.toBe(t.id);
    const spawn = daemon.spawns().at(-1)!;
    expect(spawn.spec).toMatchObject({ kind: "agent", resumeSessionId: "claude-sess-9" });
    expect(String((spawn.spec as Record<string, unknown>).prompt).startsWith("CI is red")).toBe(
      true,
    );
    expect((await taskService.getTask(task.id)).localTerminalId).toBe(t2.id);
  });

  it("killLinkedTerminal is a no-op for dead or unknown terminals", async () => {
    const { host, daemon } = await makeHost();
    const task = await makeLocalTask(host.id);
    const t = (await dispatchLocalTask(task))!;
    await handleStarted(host.id, t.id);
    await handleExit(host.id, t.id, 0);
    const sentBefore = daemon.sent.length;
    await killLinkedTerminal(t.id, "test");
    await killLinkedTerminal("00000000-0000-0000-0000-000000000000", "test");
    expect(daemon.sent.length).toBe(sentBefore);
    expect((await getTerminal(t.id))!.state).toBe("exited");
  });
});

describe("workflow_runs ↔ local_terminals bookkeeping", () => {
  it("ignores frames from a superseded terminal", async () => {
    const { host } = await makeHost();
    const workflow = await makeLocalJob(host.id);
    const run = await createWorkflowRun(workflow.id);
    const t1 = (await dispatchLocalWorkflowRun(run, workflow, "hi"))!;
    await handleStarted(host.id, t1.id);
    await handleExit(host.id, t1.id, 1);
    // Retry: back to queued, new attempt.
    await db
      .update(workflowRuns)
      .set({ state: WorkflowRunState.QUEUED, finishedAt: null, errorMessage: null })
      .where(eq(workflowRuns.id, run.id));
    const t2 = (await dispatchLocalWorkflowRun(await getWorkflowRun(run.id), workflow, "hi"))!;
    expect(t2.id).not.toBe(t1.id);
    expect((await getWorkflowRun(run.id)).state).toBe(WorkflowRunState.RUNNING);
    // A late frame for the old terminal must not touch the new attempt.
    await handleLinks(host.id, t1.id, []);
    expect((await getWorkflowRun(run.id)).state).toBe(WorkflowRunState.RUNNING);
    expect((await getWorkflowRun(run.id)).localTerminalId).toBe(t2.id);
  });
});

/** Waits until `n` statements of this test's database wait for a lock. */
const waiting = (n: number) =>
  vi.waitFor(
    async () => {
      const [row] = await db.execute<{ n: number }>(sql`SELECT count(*)::int AS n
        FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`);
      expect(row.n).toBe(n);
    },
    { timeout: 10_000, interval: 5 },
  );

describe("two dispatchers of one run", () => {
  // Every submit queues two jobs for it: its own, and the reconciler's.
  const kinds = {
    async task(hostId: string) {
      const task = await makeLocalTask(hostId);
      return {
        dispatch: async () => dispatchLocalTask(await taskService.getTask(task.id)),
        read: () => taskService.getTask(task.id),
      };
    },
    async job(hostId: string) {
      const workflow = await makeLocalJob(hostId);
      const { id } = await createWorkflowRun(workflow.id);
      return {
        dispatch: async () => dispatchLocalWorkflowRun(await getWorkflowRun(id), workflow, "hi"),
        read: () => getWorkflowRun(id),
      };
    },
  };

  it.each(["task", "job"] as const)(
    "start one agent when the second comes while the first is making its terminal (%s)",
    async (kind) => {
      const { host, daemon } = await makeHost();
      const run = await kinds[kind](host.id);
      const going = await db.transaction(async (tx) => {
        // Terminals can be read, not made, until both are past their first look.
        await tx.execute(sql`LOCK TABLE local_terminals IN SHARE MODE`);
        const first = run.dispatch();
        await waiting(1);
        // Nobody is told of a terminal that doesn't exist yet.
        expect((await run.read()).localTerminalId).toBeNull();
        const second = run.dispatch();
        await waiting(2);
        return [first, second];
      });
      const [a, b] = await Promise.all(going);

      expect(daemon.spawns()).toHaveLength(1);
      const { localTerminalId } = await run.read();
      expect([a?.id, b?.id]).toEqual([localTerminalId, localTerminalId]);
      const terminalId = String(daemon.spawns()[0].terminalId);
      expect(terminalId).toBe(localTerminalId);
      await handleStarted(host.id, terminalId);
      expect((await run.read()).state).toBe("running");
    },
  );
});

describe("a person stops the run while it is being dispatched", () => {
  /** Runs `act` while a dispatch is inserting the task's terminal, its row locked. */
  async function duringDispatch<T>(taskId: string, act: () => Promise<T>) {
    const task = await taskService.getTask(taskId);
    const [dispatched, acted] = await db.transaction(async (tx) => {
      await tx.execute(sql`LOCK TABLE local_terminals IN SHARE MODE`);
      const first = dispatchLocalTask(task);
      await waiting(1);
      const second = act();
      await waiting(2);
      return [first, second] as const;
    });
    return { terminal: (await dispatched)!, result: await acted };
  }

  /** The terminal never started, or its daemon was told to stop it after the spawn. */
  const stopped = (daemon: FakeDaemonSocket, terminalId: string) =>
    vi.waitFor(async () => {
      const last = daemon
        .messages()
        .filter((m) => m.terminalId === terminalId)
        .at(-1);
      if (last) expect(last.type).toBe("kill");
      else expect((await getTerminal(terminalId))!.state).toBe("error");
    });

  it("a cancel stops the terminal linked after it read the task", async () => {
    const { host, daemon } = await makeHost();
    const task = await makeLocalTask(host.id);
    const { terminal } = await duringDispatch(task.id, () =>
      taskService.transitionTask(task.id, TaskState.CANCELLED, "user_cancel"),
    );
    await stopped(daemon, terminal.id);
    expect((await taskService.getTask(task.id)).state).toBe(TaskState.CANCELLED);
  });

  it("a redo stops the terminal it unlinked, which no longer moves the task", async () => {
    const { host, daemon } = await makeHost();
    const task = await makeLocalTask(host.id);
    const { terminal: old } = await duringDispatch(task.id, () =>
      taskService.forceRedoTask(task.id),
    );
    await stopped(daemon, old.id);
    await handleExit(host.id, old.id, 143);
    const redone = await taskService.getTask(task.id);
    expect(redone).toMatchObject({ state: "queued", localTerminalId: null });

    const next = (await dispatchLocalTask(redone))!;
    expect(next.id).not.toBe(old.id);
    await handleStarted(host.id, next.id);
    expect(await taskService.getTask(task.id)).toMatchObject({
      state: "running",
      localTerminalId: next.id,
    });
  });

  it("the agent a redo stopped doesn't end the task it left", async () => {
    const { host, daemon } = await makeHost();
    const task = await makeLocalTask(host.id);
    const old = (await dispatchLocalTask(task))!;
    await handleStarted(host.id, old.id);
    await handleSession(host.id, old.id, "claude-sess-old");
    await taskService.forceRedoTask(task.id);
    await stopped(daemon, old.id);
    await handleExit(host.id, old.id, 143);
    expect((await getTerminal(old.id))!.state).toBe("exited");
    expect(await taskService.getTask(task.id)).toMatchObject({
      state: "queued",
      localTerminalId: null,
      sessionId: null,
    });
  });

  it("a terminal unlinked while it reports its start doesn't move the task", async () => {
    const { host } = await makeHost(false);
    const task = await makeLocalTask(host.id);
    await dispatchLocalTask(task);
    relay.registerDaemon(host.id, null, new FakeDaemonSocket());
    const both = await db.transaction(async (tx) => {
      await tx.select().from(workRuns).where(eq(workRuns.id, task.id)).for("update");
      const redone = taskService.forceRedoTask(task.id);
      await waiting(1);
      // Reads the task still linked, then waits behind the redo to move it.
      const flushed = flushParkedTerminals(host.id);
      await waiting(2);
      return [redone, flushed];
    });
    await Promise.all(both);
    expect(await taskService.getTask(task.id)).toMatchObject({
      state: "queued",
      localTerminalId: null,
    });
  });

  it("a cancelled run doesn't start when its machine comes back", async () => {
    const { host } = await makeHost(false);
    const task = await makeLocalTask(host.id);
    const parked = (await dispatchLocalTask(task))!;
    await killTerminal(parked);
    // Whoever read it before the cancel tries to start it after.
    expect((await startTerminal(parked)).state).toBe("error");

    const daemon = new FakeDaemonSocket();
    relay.registerDaemon(host.id, null, daemon);
    await flushParkedTerminals(host.id);
    expect(daemon.spawns()).toHaveLength(0);
  });

  it("a kill that saw the terminal waiting stops it once it has started", async () => {
    const { host } = await makeHost(false);
    const parked = (await dispatchLocalTask(await makeLocalTask(host.id)))!;
    const daemon = new FakeDaemonSocket();
    relay.registerDaemon(host.id, null, daemon);
    await flushParkedTerminals(host.id);
    await killTerminal(parked);
    expect(daemon.messages().map((m) => m.type)).toEqual(["spawn", "kill"]);
  });

  it("a kill that came before the spawn went out follows it", async () => {
    const { host } = await makeHost(false);
    const task = await makeLocalTask(host.id);
    const parked = (await dispatchLocalTask(task))!;
    const daemon = new FakeDaemonSocket();
    relay.registerDaemon(host.id, null, daemon);
    const flushed = await db.transaction(async (tx) => {
      // Claimed, and held up in moving the task along: nothing sent yet.
      await tx.select().from(workRuns).where(eq(workRuns.id, task.id)).for("update");
      const flushing = flushParkedTerminals(host.id);
      await waiting(1);
      expect(daemon.sent).toEqual([]);
      await db
        .update(localTerminals)
        .set({ attentionReason: "killed" })
        .where(eq(localTerminals.id, parked.id));
      return [flushing];
    });
    await flushed[0];
    expect(daemon.messages().map((m) => m.type)).toEqual(["spawn", "kill"]);
  });
});

describe("a machine unpaired or merged while a run is dispatched to it", () => {
  it.each(["unpaired", "merged"] as const)("%s: neither fails on the other", async (how) => {
    const { host, daemon } = await makeHost();
    const { host: other } = await makeHost();
    const task = await makeLocalTask(host.id);
    const [removing, dispatching] = await db.transaction(async (tx) => {
      // Holds the dispatch at the run's row, the machine's removal behind it.
      await tx.select().from(workRuns).where(eq(workRuns.id, task.id)).for("update");
      const dispatching = dispatchLocalTask(task);
      await waiting(1);
      const removing = how === "unpaired" ? deleteHost(host.id) : mergeHosts(host.id, other.id);
      await waiting(2);
      return [removing, dispatching] as const;
    });
    await expect(removing).resolves.toBeTruthy();
    await dispatching;
    expect((await taskService.getTask(task.id)).errorMessage).toBeNull();
    expect(daemon.spawns().length).toBeLessThanOrEqual(1);
  });

  it.each(["unpaired", "merged"] as const)("%s first: the run says so", async (how) => {
    const { host, daemon } = await makeHost();
    const { host: other } = await makeHost();
    const task = await makeLocalTask(host.id);
    const [removing, dispatching] = await db.transaction(async (tx) => {
      // The removal has the machine and waits for the run; the dispatch comes after it.
      await tx.select().from(workRuns).where(eq(workRuns.id, task.id)).for("update");
      const removing = how === "unpaired" ? deleteHost(host.id) : mergeHosts(host.id, other.id);
      await waiting(1);
      const dispatching = dispatchLocalTask(task);
      await waiting(2);
      return [removing, dispatching] as const;
    });
    await expect(removing).resolves.toBeTruthy();
    expect(await dispatching).toBeNull();
    expect(daemon.spawns()).toHaveLength(0);
    expect(await taskService.getTask(task.id)).toMatchObject({
      state: "failed",
      errorMessage: expect.stringContaining("no longer paired"),
    });
  });
});
