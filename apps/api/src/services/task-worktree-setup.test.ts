import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { taskWorktreeSetupLines } from "./task-worktree-setup.js";

/**
 * Runs the real setup lines with bash against a real repository laid out
 * like a repo pod (`<root>/workspace/repo`, `<root>/workspace/tasks/<id>`),
 * the pod's absolute paths moved under a temp root.
 */
const taskId = "0f2e1c1a-1111-4222-8333-444444444444";
const taskBranch = `optio/task-${taskId}`;

let root: string;
let repo: string;
let worktree: string;
let mainSha: string;
let prSha: string;

const gitEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, env: gitEnv, encoding: "utf8" }).trim();
}

function inPod(lines: string[], env: Record<string, string> = {}): string {
  const script = ["set -e", `cd /workspace/repo`, `git fetch -q origin`, ...lines]
    .join("\n")
    .replaceAll("/workspace/", `${root}/workspace/`)
    .replaceAll("/home/agent/", `${root}/home/agent/`);
  return execFileSync("bash", ["-c", script], {
    env: { ...gitEnv, ...env },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/** One task run: the setup the task worker asks for, as the pod runs it. */
function setup(opts: { resetWorktree: boolean; restartFromBranch?: boolean }): string {
  return inPod(
    taskWorktreeSetupLines(taskId, "main", { resetWorktree: opts.resetWorktree }),
    opts.restartFromBranch ? { OPTIO_RESTART_FROM_BRANCH: "true" } : {},
  );
}

/** What the worktree sweep runs to release a worktree (`repo-cleanup-worker.ts`). */
function sweepRemovesWorktree(): void {
  inPod([
    `cd /workspace/repo && git worktree remove --force /workspace/tasks/${taskId} 2>/dev/null; rm -rf /workspace/tasks/${taskId}`,
  ]);
}

/** The agent's work in the worktree: a commit, pushed as the task's PR branch. */
function agentPushesPr(): string {
  writeFileSync(join(worktree, "feature.txt"), "the agent's work\n");
  git(worktree, "add", "feature.txt");
  git(worktree, "commit", "-q", "-m", "feat: the agent's work");
  git(worktree, "push", "-q", "origin", taskBranch);
  return git(worktree, "rev-parse", "HEAD");
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "optio-worktree-setup-")));
  const origin = join(root, "origin.git");
  const seed = join(root, "seed");
  repo = join(root, "workspace", "repo");
  worktree = join(root, "workspace", "tasks", taskId);
  mkdirSync(join(root, "workspace", "tasks"), { recursive: true });

  git(root, "init", "-q", "--bare", "-b", "main", origin);
  git(root, "init", "-q", "-b", "main", seed);
  writeFileSync(join(seed, "README.md"), "hello\n");
  git(seed, "add", "README.md");
  git(seed, "commit", "-q", "-m", "init");
  git(seed, "push", "-q", origin, "main");
  mainSha = git(seed, "rev-parse", "HEAD");
  git(root, "clone", "-q", origin, repo);

  // The task's first run: a fresh worktree, then a PR.
  setup({ resetWorktree: false });
  prSha = agentPushesPr();
  expect(prSha).not.toBe(mainSha);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("task worktree setup", () => {
  it("a restart from the PR branch makes the worktree from that branch", () => {
    setup({ resetWorktree: false, restartFromBranch: true });
    expect(git(worktree, "rev-parse", "HEAD")).toBe(prSha);
    expect(git(worktree, "rev-parse", "--abbrev-ref", "HEAD")).toBe(taskBranch);
  });

  it("a same-pod retry cleans the worktree it finds and keeps its commits", () => {
    writeFileSync(join(worktree, "README.md"), "half-done edit\n");
    writeFileSync(join(worktree, "scratch.txt"), "left behind\n");
    const out = setup({ resetWorktree: true });
    expect(out).toContain("Resetting existing worktree for retry");
    expect(git(worktree, "rev-parse", "HEAD")).toBe(prSha);
    expect(git(worktree, "status", "--porcelain")).toBe("");
    expect(existsSync(join(worktree, "scratch.txt"))).toBe(false);
  });

  // A task that had retried once (retry_count > 0) keeps asking for a reset
  // on its last pod. Once the sweep has released its worktree (the opt-in
  // OPTIO_PRESERVED_WORKTREE_RETENTION_MS does that to a failed task with an
  // open PR), a restart must still start from the PR branch, not from the
  // repo branch with the PR's commits gone.
  it("a same-pod restart whose worktree was released starts from the PR branch", () => {
    sweepRemovesWorktree();
    expect(existsSync(worktree)).toBe(false);

    const out = setup({ resetWorktree: true, restartFromBranch: true });
    expect(out).toContain("No existing worktree found");
    expect(git(worktree, "rev-parse", "HEAD")).toBe(prSha);
    expect(git(worktree, "rev-parse", "--abbrev-ref", "HEAD")).toBe(taskBranch);
    expect(existsSync(join(worktree, "feature.txt"))).toBe(true);
  });

  it("a same-pod retry whose worktree was released, with no restart from the branch, starts from the repo branch", () => {
    sweepRemovesWorktree();
    setup({ resetWorktree: true });
    expect(git(worktree, "rev-parse", "HEAD")).toBe(mainSha);
    expect(git(worktree, "rev-parse", "--abbrev-ref", "HEAD")).toBe(taskBranch);
  });

  it("a restart from the branch falls back to the repo branch when no PR branch was pushed", () => {
    git(repo, "push", "-q", "origin", "--delete", taskBranch);
    sweepRemovesWorktree();
    for (const resetWorktree of [true, false]) {
      setup({ resetWorktree, restartFromBranch: true });
      expect(git(worktree, "rev-parse", "HEAD")).toBe(mainSha);
      sweepRemovesWorktree();
    }
  });
});
