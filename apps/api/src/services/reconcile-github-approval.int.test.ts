import { afterAll, afterEach, expect, it, vi } from "vitest";
import { reconcileRepo, TaskState } from "@optio/shared";
import { insertRepo } from "../test-utils/integration/fixtures.js";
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
  const repo = await insertRepo({ reviewEnabled: true, reviewTrigger: "manual", autoMerge: true });
  const slug = repo.fullName.toUpperCase();
  const prUrl = `https://github.com/${slug}/pull/42`;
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
          state: mode === "comment" ? "COMMENTED" : "APPROVED",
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
    repoUrl: `https://github.com:443/${slug}${mode === "extra-path" ? "/tree/main" : ""}`,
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
  if (["write", "revoked", "moved-after-read", "different-repo-id"].includes(mode))
    expect(action.kind).toBe("autoMergePr");
  executing = true;
  const outcome = await executeAction(action, snapshot);
  if (mode === "external-pending") expect(outcome.reason).toBe("pr_checks_pending");
  if (mode === "external-failure") expect(outcome.reason).toBe("pr_checks_failing");
  if (mode === "write")
    expect(merges).toHaveBeenCalledExactlyOnceWith({ sha: head, merge_method: "squash" }, "error");
  else expect(merges).not.toHaveBeenCalled();
  if (mode === "write" || mode === "revoked") expect(permissions).toHaveBeenCalledTimes(2);
});
