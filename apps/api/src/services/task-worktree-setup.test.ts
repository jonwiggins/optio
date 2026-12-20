import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  taskWorktreeSetupLines,
  trustedWorktreeSetup,
  worktreeInstallLines,
} from "./task-worktree-setup.js";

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
  // The generated shell contains literal absolute paths, including quoted paths.
  if (!/^[/a-zA-Z0-9_.-]+$/.test(root)) throw new Error("Unsupported fixture directory");
  const script = ["set -e", `cd /workspace/repo`, `git fetch -q origin`, ...lines]
    .join("\n")
    .replaceAll("/workspace/", `${root}/workspace/`)
    .replaceAll("/home/agent/", `${root}/home/agent/`);
  return execFileSync("bash", ["-s"], {
    input: script,
    env: { ...gitEnv, ...env },
    encoding: "utf8",
    stdio: "pipe",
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

describe("repository worktree commands", () => {
  const setup = {
    defaultBranch: "main",
    worktreeSetup: {
      commands: [
        'test -z "${GITHUB_TOKEN:-}${OPTIO_PROMPT:-}${OPTIO_WORK_SETUP_COMMANDS:-}"',
        "mkdir -p .venv",
        "printf '%s\\n' \"$PWD\" >> .venv/installed",
      ].join("\n"),
      reviews: true,
    },
  };
  function install(
    resetWorktree: boolean,
    opts: {
      review?: boolean;
      restart?: boolean;
      commands?: string;
      branch?: string;
      reviews?: boolean;
    } = {},
  ) {
    const branch = opts.branch ?? "main";
    const configured = trustedWorktreeSetup(
      {
        ...setup,
        worktreeSetup: {
          reviews: opts.reviews ?? true,
          commands: opts.commands ?? setup.worktreeSetup.commands,
        },
      },
      opts.review ?? false,
    );
    return inPod(
      [
        ...taskWorktreeSetupLines(taskId, branch, { resetWorktree }),
        `cd /workspace/tasks/${taskId}`,
        ...worktreeInstallLines(branch, configured),
        "touch /workspace/agent-started",
        "echo agent-started",
      ],
      {
        GITHUB_TOKEN: "fake",
        OPTIO_PROMPT: "fake",
        OPTIO_WORK_SETUP_COMMANDS: "fake",
        OPTIO_RESTART_FROM_BRANCH: String(!!opts.restart),
      },
    );
  }

  it("installs in a new checkout, keeps ignored files on a retry and reinstalls on a replacement", () => {
    const installed = join(worktree, ".venv/installed");
    // A normal dependency directory the repo ignores.
    writeFileSync(join(repo, ".git/info/exclude"), ".venv/\n");
    expect(install(false)).toContain("agent-started");
    expect(readFileSync(installed, "utf8")).toBe(worktree + "\n");
    expect(existsSync(join(repo, ".venv"))).toBe(false);
    install(true);
    expect(readFileSync(installed, "utf8")).toBe(worktree + "\n");
    sweepRemovesWorktree();
    install(true);
    expect(readFileSync(installed, "utf8")).toBe(worktree + "\n");
  });

  it("automatically retries a clean failed checkout and never launches on repeat failure", () => {
    const failed = { commands: "false" };
    expect(() => install(false, failed)).toThrow(/worktree setup failed/);
    expect(() => install(true, failed)).toThrow(/worktree setup failed/);
    expect(install(true)).toContain("agent-started");
    expect(readFileSync(join(worktree, ".venv/installed"), "utf8")).toBe(worktree + "\n");
  });

  it("keeps partial dependencies until inspected, even after correcting the command", () => {
    writeFileSync(join(repo, ".git/info/exclude"), ".venv/\n");
    const failed = { commands: "mkdir .venv && touch .venv/partial && false" };
    // A same-pod retry whose previous worktree was released creates a new checkout.
    sweepRemovesWorktree();
    expect(() => install(true, failed)).toThrow(/worktree setup failed/);
    expect(() => install(true, failed)).toThrow(/Inspect it before retrying/);
    expect(() => install(true)).toThrow(/git status --ignored/);
    expect(existsSync(join(root, "workspace/agent-started"))).toBe(false);
    expect(existsSync(join(worktree, ".venv/partial"))).toBe(true);
    expect(existsSync(join(worktree, ".venv/installed"))).toBe(false);
    // After inspecting and clearing the leftovers, retry gets a fresh checkout.
    rmSync(join(worktree, ".venv"), { recursive: true });
    expect(install(true)).toContain("agent-started");
    expect(existsSync(join(root, "workspace/agent-started"))).toBe(true);
    expect(readFileSync(join(worktree, ".venv/installed"), "utf8")).toBe(worktree + "\n");
  });

  it.each([".env.local", ".venv/partial", "README.md"])(
    "retains user edits to %s after a failed install",
    (file) => {
      writeFileSync(join(repo, ".git/info/exclude"), ".venv/\n.env.local\n");
      const commands =
        file === ".venv/partial" ? "mkdir .venv && touch .venv/partial && false" : "false";
      expect(() => install(false, { commands })).toThrow(/worktree setup failed/);
      const saved = join(worktree, file);
      writeFileSync(saved, "private work");
      // Neither a same-pod reset nor a fresh start on the same volume may discard the files.
      for (const reset of [true, false]) {
        expect(() => install(reset)).toThrow(/Inspect it before retrying/);
        expect(readFileSync(saved, "utf8")).toBe("private work");
        expect(existsSync(join(root, "workspace/agent-started"))).toBe(false);
      }
    },
  );

  it("keeps ignored author files in a launched checkout, even with a spurious pending marker", () => {
    writeFileSync(join(repo, ".git/info/exclude"), ".venv/\n.optio-run-token\n");
    install(false);
    writeFileSync(join(worktree, ".optio-run-token"), "test-token");
    const saved = join(worktree, ".venv/author");
    writeFileSync(saved, "private work");
    expect(install(true, { commands: "false" })).toContain("agent-started");
    expect(readFileSync(saved, "utf8")).toBe("private work");

    const meta = git(worktree, "rev-parse", "--absolute-git-dir");
    writeFileSync(join(meta, "optio-worktree-setup-pending"), mainSha);
    expect(() => install(true)).toThrow(/already launched/);
    expect(readFileSync(saved, "utf8")).toBe("private work");
  });

  it("keeps untracked user files when an incomplete checkout needs inspection", () => {
    expect(() => install(false, { commands: "false" })).toThrow(/worktree setup failed/);
    writeFileSync(join(worktree, "keep"), "unsaved");
    expect(() => install(true)).toThrow(/Inspect it before retrying/);
    expect(readFileSync(join(worktree, "keep"), "utf8")).toBe("unsaved");
  });

  it("refuses to replace an incomplete checkout with later commits", () => {
    expect(() => install(false, { commands: "false" })).toThrow(/worktree setup failed/);
    writeFileSync(join(worktree, "keep"), "unpublished");
    git(worktree, "add", "keep");
    git(worktree, "commit", "-q", "-m", "saved work");
    expect(() => install(true)).toThrow(/checkout changed/);
    expect(readFileSync(join(worktree, "keep"), "utf8")).toBe("unpublished");
  });

  it("never installs into a restored PR after a failed install", () => {
    expect(() => install(false, { commands: "false" })).toThrow(/worktree setup failed/);
    expect(install(true, { restart: true, commands: "false" })).toContain("agent-started");
    expect(git(worktree, "rev-parse", "HEAD")).toBe(prSha);
  });

  it("requires review opt-in and only prepares a fresh default branch", () => {
    const installed = join(worktree, ".venv/installed");
    expect(
      trustedWorktreeSetup({ defaultBranch: "main", worktreeSetup: null }, false),
    ).toBeUndefined();
    expect(
      trustedWorktreeSetup({ defaultBranch: "main", worktreeSetup: { commands: "true" } }, true),
    ).toBeUndefined();
    install(false, { review: true, reviews: false });
    expect(existsSync(installed)).toBe(false);
    install(false, { review: true });
    expect(readFileSync(installed, "utf8")).toBe(worktree + "\n");
    install(false, { review: true, restart: true });
    expect(git(worktree, "rev-parse", "HEAD")).toBe(prSha);
    expect(existsSync(installed)).toBe(false);
    git(repo, "push", "-q", "origin", prSha + ":refs/heads/feature");
    install(false, { branch: "feature", review: true });
    expect(existsSync(installed)).toBe(false);
    install(false, { branch: "feature" });
    expect(existsSync(installed)).toBe(false);
  });

  it("stops before agent launch on a failing install or a checkout that changed", () => {
    expect(() => install(false, { commands: "false | true\necho should-not-run" })).toThrow(
      /worktree setup failed/,
    );
    expect(() =>
      inPod([
        ...taskWorktreeSetupLines(taskId, "main"),
        `cd /workspace/tasks/${taskId}`,
        `git checkout -q --detach ${prSha}`,
        ...worktreeInstallLines("main", trustedWorktreeSetup(setup, false)),
      ]),
    ).toThrow(/Unexpected checkout/);
  });
});
