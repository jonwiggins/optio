import { afterAll, afterEach, expect, it, vi } from "vitest";
import { reconcileRepo, TaskState } from "@optio/shared";
import { insertRepo, insertWorkspace } from "../test-utils/integration/fixtures.js";
import { createRepo, updateRepo } from "./repo-service.js";
import { createTask, transitionTask } from "./task-service.js";
import { attachTaskPr } from "./task-pr-service.js";
import { buildWorldSnapshot } from "./reconcile-snapshot.js";
import { executeAction } from "./reconcile-executor.js";
import { getRedisClient } from "./event-bus.js";
import { reconcileQueue } from "./reconcile-queue.js";

// Only the network and credential source are fake. The attachment and both
// policy checks exercise persisted tasks with the actual GitHub adapter.
vi.mock("./github-token-service.js", () => ({ getGitHubToken: async () => "fixture" }));
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  await reconcileQueue.close();
  const { prWatcherQueue } = await import("../workers/pr-watcher-worker.js");
  await prWatcherQueue.close();
  await getRedisClient().quit();
});

it.each([
  "write",
  "port-comment",
  "port-canonical-task",
  "port-padded",
  "port-duplicate",
  "duplicate-after-read",
  "other-workspace",
  "read",
  "revoked",
  "reused-login",
  "unknown-permission",
  "no-identity",
  "comment",
  "extra-path",
  "transferred",
  "moved-after-read",
  "different-repo-id",
  "external-pending",
  "external-failure",
  "external-unreadable",
  "partial-native",
  "no-native-access",
])("checks current GitHub policy and CI through the merge call (%s)", async (mode) => {
  const workspaceId = (await insertWorkspace()).id;
  const slug = `It-Org/Repo-${mode}`;
  const canonical = `https://github.com/${slug}`;
  const port = `https://github.com:${mode === "port-padded" ? "0443" : "443"}/${slug}`;
  const register = (repoUrl: string) => createRepo({ repoUrl, fullName: slug, workspaceId });
  const repo = await register(mode.startsWith("port-") ? port : canonical);
  await updateRepo(repo.id, { reviewEnabled: true, reviewTrigger: "manual", autoMerge: true });
  if (mode === "port-duplicate") await register(canonical);
  if (mode === "other-workspace") {
    await insertRepo({
      repoUrl: port.toLowerCase(),
      fullName: slug,
      workspaceId: (await insertWorkspace()).id,
      cautiousMode: true,
    });
  }
  const prUrl = `${canonical}/pull/42`;
  const merges = vi.fn();
  const permissions = vi.fn();
  let executing = false;
  let attached = false;
  const user = { login: "reviewer", id: 17 };
  const head = "abc123";
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith("/pulls/42/merge")) {
      merges(JSON.parse(String(init?.body)), init?.redirect);
      return Response.json({ merged: true });
    }
    if (path.endsWith("/pulls/42")) {
      const moved =
        (attached && mode === "transferred") || (executing && mode === "moved-after-read");
      const name = moved ? "another/repo" : slug;
      const id = executing && mode === "different-repo-id" ? 2 : 1;
      return Response.json({
        number: 42,
        state: "open",
        user: { login: "owner" },
        mergeable: true,
        html_url: `https://github.com/${name}/pull/42`,
        head: { sha: head },
        base: { ref: "main", repo: { id, full_name: name } },
      });
    }
    if (path.endsWith("/pulls/42/reviews"))
      return Response.json([
        {
          state: ["comment", "port-comment", "port-canonical-task", "port-padded"].includes(mode)
            ? "COMMENTED"
            : "APPROVED",
          commit_id: head,
          user: mode === "no-identity" ? { login: user.login } : user,
        },
      ]);
    if (path.endsWith("/collaborators/reviewer/permission")) {
      permissions();
      if (mode === "unknown-permission")
        return Response.json({ message: "denied" }, { status: 403 });
      return Response.json({
        permission: mode === "read" || (executing && mode === "revoked") ? "read" : "write",
        user: mode === "reused-login" ? { ...user, id: 18 } : user,
      });
    }
    if (path.endsWith("/abc123/check-runs")) {
      if (executing && mode === "no-native-access")
        return Response.json({ message: "denied" }, { status: 403 });
      return Response.json({
        total_count: executing && mode === "partial-native" ? 2 : 1,
        check_runs: [
          { id: 9, name: "test", head_sha: head, status: "completed", conclusion: "success" },
        ],
      });
    }
    if (path.endsWith("/abc123/status")) {
      if (mode === "external-unreadable")
        return Response.json({ message: "denied" }, { status: 403 });
      const state =
        mode === "external-failure"
          ? "failure"
          : mode === "external-pending"
            ? "pending"
            : "success";
      return Response.json({
        total_count: 1,
        state,
        sha: head,
        statuses: [{ context: "external", state }],
      });
    }
    throw new Error(`Unexpected GitHub request ${path}`);
  });
  const task = await createTask({
    title: "Example",
    prompt: "test",
    agentType: "claude-code",
    autoMerge: true,
    workspaceId,
    repoUrl:
      mode === "port-canonical-task" || mode === "port-padded"
        ? canonical
        : `${port}${mode === "extra-path" ? "/tree/main" : ""}`,
  });
  await attachTaskPr(task, prUrl);
  attached = true;
  for (const state of [
    TaskState.QUEUED,
    TaskState.PROVISIONING,
    TaskState.RUNNING,
    TaskState.PR_OPENED,
  ])
    await transitionTask(task.id, state, "test");
  const snapshot = (await buildWorldSnapshot({ kind: "repo", id: task.id }))!;
  expect(snapshot.settings.reviewEnabled).toBe(true);
  const action = reconcileRepo(snapshot);
  if (mode === "duplicate-after-read") await register(port);
  if (mode === "port-duplicate") expect(snapshot.settings.autoMerge).toBe(false);
  if (
    ["write", "revoked", "moved-after-read", "different-repo-id", "duplicate-after-read"].includes(
      mode,
    )
  )
    expect(action.kind).toBe("autoMergePr");
  executing = true;
  const outcome = await executeAction(action, snapshot);
  if (mode === "external-pending") expect(outcome.reason).toBe("pr_checks_pending");
  if (mode === "external-failure") expect(outcome.reason).toBe("pr_checks_failing");
  if (mode === "write" || mode === "other-workspace")
    expect(merges).toHaveBeenCalledExactlyOnceWith({ sha: head, merge_method: "squash" }, "error");
  else expect(merges).not.toHaveBeenCalled();
  if (mode === "write" || mode === "revoked") expect(permissions).toHaveBeenCalledTimes(2);
});

it.each([
  ["?diff=split", true],
  ["#discussion_r123", true],
  ["?diff=split#discussion_r123", true],
  ["?wrong-origin", false],
  ["?wrong-number", false],
])("settles only the attached PR after GitHub recovers (%s)", async (suffix, matches) => {
  const repoUrl = "https://github.com/it-org/settled";
  const url = `${repoUrl}/pull/42`;
  let unavailable = true;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (raw) => {
    if (unavailable) throw new Error("lookup failed");
    const path = new URL(String(raw)).pathname;
    if (path.endsWith("/pulls/42"))
      return Response.json({
        number: 42,
        state: "closed",
        merged: true,
        head: { sha: "abc" },
        html_url:
          suffix === "?wrong-origin"
            ? url.replace("github.com", "github.com:444")
            : suffix === "?wrong-number"
              ? url.replace("42", "43")
              : url,
        base: { ref: "main", repo: { full_name: "it-org/settled", id: 101 } },
      });
    if (path.endsWith("/pulls/42/reviews")) return Response.json([]);
    if (path.endsWith("/abc/check-runs")) return Response.json({ total_count: 0, check_runs: [] });
    throw new Error(`Unexpected GitHub request ${path}`);
  });
  const task = await createTask({
    title: "Example",
    prompt: "test",
    agentType: "claude-code",
    repoUrl,
    autoMerge: false,
  });
  await attachTaskPr(task, url + suffix);
  unavailable = false;
  for (const state of [
    TaskState.QUEUED,
    TaskState.PROVISIONING,
    TaskState.RUNNING,
    TaskState.PR_OPENED,
  ])
    await transitionTask(task.id, state, "test");
  const snapshot = (await buildWorldSnapshot({ kind: "repo", id: task.id }))!;
  expect(snapshot.pr?.merged).toBe(true);
  expect(snapshot.pr?.url).toBe(url + suffix);
  expect(reconcileRepo(snapshot)).toMatchObject(
    matches
      ? { kind: "transition", to: TaskState.COMPLETED }
      : { kind: "noop", reason: "pr_target_mismatch" },
  );
});
