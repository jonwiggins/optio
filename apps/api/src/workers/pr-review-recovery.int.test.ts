import { afterAll, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { CODEX_AUTH_MODE_ERROR } from "@optio/shared";
import { db } from "../db/client.js";
import { prReviewRuns, prReviews, secrets, users } from "../db/schema.js";
import { insertRepo, insertTask, insertWorkspace } from "../test-utils/integration/fixtures.js";
import {
  buildAgentEnvironment,
  connectionShellEnv,
} from "../services/agent-environment-service.js";
import { storeSecret } from "../services/secret-service.js";
import { prReviewRunQueue, startPrReviewWorker } from "./pr-review-worker.js";
import { taskQueue, startTaskWorker } from "./task-worker.js";
import { getClaudeAuthToken } from "../services/auth-service.js";
import { getCachedTokenValidation } from "./token-validation-worker.js";
import { repoPodEnv } from "../services/repo-pool-service.js";

// Prevent any external access even if mode resolution regresses.
vi.mock("../services/agent-environment-service.js", () => ({
  buildAgentEnvironment: vi.fn().mockResolvedValue({}),
  connectionShellEnv: vi.fn().mockResolvedValue({ EXPLICIT_WORK_ENV: "synthetic-app" }),
}));
vi.mock("../services/git-access-env.js", () => ({
  requiredGitTokenSecret: () => null,
  applyGitAccess: vi.fn(),
}));
vi.mock("../services/auth-service.js", () => ({
  getClaudeAuthToken: vi.fn().mockReturnValue({ available: true, token: "synthetic-max" }),
}));
vi.mock("./token-validation-worker.js", () => ({
  getCachedTokenValidation: vi.fn().mockResolvedValue({ tokenExists: true, valid: false }),
}));
// Capture the final per-run environment and stop before provisioning any pod.
vi.mock("../services/repo-pool-service.js", () => ({
  repoPodEnv: vi.fn().mockRejectedValue(new Error("Secret not found: TEST_STOP_BEFORE_POD")),
  updateWorktreeState: vi.fn().mockResolvedValue(undefined),
}));

afterAll(async () => {
  await prReviewRunQueue.close();
  await taskQueue.close();
});

it("fails a Codex PR review before launch when its creator's saved mode cannot be read", async () => {
  const { id: workspaceId } = await insertWorkspace();
  const repo = await insertRepo({ workspaceId, reviewAgentType: "codex" });
  const [user] = await db
    .insert(users)
    .values({
      provider: "google",
      externalId: "review-owner",
      email: "review@example.invalid",
      displayName: "Reviewer",
    })
    .returning();
  await storeSecret("OPENAI_API_KEY", "synthetic-key");
  await storeSecret("CODEX_AUTH_MODE", "api-key");
  await storeSecret("CODEX_AUTH_MODE", "app-server", "user", undefined, user.id);
  await db
    .update(secrets)
    .set({ authTag: Buffer.alloc(16) })
    .where(and(eq(secrets.name, "CODEX_AUTH_MODE"), eq(secrets.userId, user.id)));
  const failed = await runReview(repo, user.id);
  expect(failed).toMatchObject({
    state: "failed",
    errorMessage: "AgentCredentialError: " + CODEX_AUTH_MODE_ERROR,
  });
  expect(buildAgentEnvironment).not.toHaveBeenCalled();
});

async function runReview(repo: Awaited<ReturnType<typeof insertRepo>>, createdBy: string | null) {
  const [review] = await db
    .insert(prReviews)
    .values({
      workspaceId: repo.workspaceId,
      createdBy,
      repoUrl: repo.repoUrl,
      repoOwner: "it-org",
      repoName: repo.fullName.split("/")[1],
      prUrl: repo.repoUrl + "/pull/1",
      prNumber: 1,
      headSha: "abc",
      state: "reviewing",
    })
    .returning();
  const [run] = await db
    .insert(prReviewRuns)
    .values({ prReviewId: review.id, state: "queued" })
    .returning();
  const worker = startPrReviewWorker();
  try {
    const processed = new Promise<void>((resolve, reject) => {
      worker.once("completed", () => resolve());
      worker.once("failed", (_, err) => reject(err));
    });
    await prReviewRunQueue.add("process-pr-review-run", { runId: run.id });
    await processed;
    const [failed] = await db.select().from(prReviewRuns).where(eq(prReviewRuns.id, run.id));
    return failed;
  } finally {
    await worker.close();
  }
}

it.each(["oauth-token", "max-subscription", "api-key"])(
  "Codex task and PR review bypass unrelated Claude %s credentials and preflight",
  async (mode) => {
    const { id: workspaceId } = await insertWorkspace();
    const repo = await insertRepo({ workspaceId, reviewAgentType: "codex" });
    await storeSecret("OPENAI_API_KEY", "synthetic-openai");
    await storeSecret("CLAUDE_AUTH_MODE", mode);
    await storeSecret("CLAUDE_CODE_OAUTH_TOKEN", "synthetic-claude");
    await storeSecret("ANTHROPIC_API_KEY", "synthetic-anthropic");
    vi.mocked(repoPodEnv).mockClear();
    const task = await insertTask({
      workspaceId,
      repoUrl: repo.repoUrl,
      agentType: "codex",
      state: "queued",
    });
    const worker = startTaskWorker();
    try {
      const job = await taskQueue.add("process-task", { taskId: task.id });
      await vi.waitFor(async () => expect(await job.isCompleted()).toBe(true), { timeout: 5000 });
    } finally {
      await worker.close();
    }
    expect(vi.mocked(repoPodEnv).mock.calls[0]?.[0]).toMatchObject({
      EXPLICIT_WORK_ENV: "synthetic-app",
    });
    const failed = await runReview(repo, null);
    expect(failed.errorMessage).toContain("TEST_STOP_BEFORE_POD");
    expect(repoPodEnv).toHaveBeenCalledTimes(2);
    for (const [env] of vi.mocked(repoPodEnv).mock.calls) {
      expect(env.OPENAI_API_KEY).toBe("synthetic-openai");
      expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
      expect(env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(env.EXPLICIT_WORK_ENV).toBe("synthetic-app");
    }
    expect(getCachedTokenValidation).not.toHaveBeenCalled();
    expect(getClaudeAuthToken).not.toHaveBeenCalled();
    expect(connectionShellEnv).toHaveBeenCalledWith(
      expect.objectContaining({
        repoUrl: repo.repoUrl,
        agentType: "codex",
        workspaceId,
        ownerUserId: null,
        connectionSecrets: false,
      }),
    );
    expect(buildAgentEnvironment).toHaveBeenCalledWith(
      expect.objectContaining({
        repoUrl: repo.repoUrl,
        agentType: "codex",
        workspaceId,
        ownerUserId: null,
        connectionSecrets: false,
      }),
      expect.anything(),
      expect.anything(),
    );
  },
);
