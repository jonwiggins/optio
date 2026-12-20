/** A PR review started by the real worker reads the real connection shell env
 * from Postgres: the pod's start script gets the allowlisted literal base URL
 * and config, never a literal secret from the same connection. */
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { prReviewRuns, prReviews, users } from "../db/schema.js";
import { insertRepo, insertWorkspace } from "../test-utils/integration/fixtures.js";
import { prReviewRunQueue, startPrReviewWorker } from "./pr-review-worker.js";
import { storeSecret } from "../services/secret-service.js";
import { createConnection, createProvider } from "../services/connection-service.js";
import { repoPodEnv } from "../services/repo-pool-service.js";

const runtime = vi.hoisted(() => ({ scripts: [] as string[] }));

vi.mock("../services/agent-environment-service.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/agent-environment-service.js")>();
  return { ...actual, buildAgentEnvironment: vi.fn().mockResolvedValue({}) };
});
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
vi.mock("../services/repo-pool-service.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/repo-pool-service.js")>();
  return {
    ...actual,
    repoPodEnv: vi.fn().mockResolvedValue({}),
    getOrCreateRepoPod: vi.fn().mockResolvedValue({
      id: "00000000-0000-4000-8000-000000000001",
      podName: "review-pod",
      podId: "review-pod",
      isolationKey: "review-test-isolation",
    }),
    releaseRepoPodTask: vi.fn().mockResolvedValue(undefined),
    updateWorktreeState: vi.fn().mockResolvedValue(undefined),
  };
});
vi.mock("../services/container-service.js", () => ({
  getRuntime: () => ({
    create: async () => ({}),
    status: async () => ({ state: "running" }),
    startRun: async (_handle: unknown, spec: { script: string }) => {
      runtime.scripts.push(spec.script);
      throw new Error("Stopped before execution");
    },
    destroy: async () => {},
  }),
}));

beforeAll(() => {
  vi.stubEnv("OPTIO_STATEFULSET_ENABLED", "false");
  vi.stubEnv("GITHUB_APP_ID", undefined);
});
afterAll(async () => {
  await prReviewRunQueue.close();
  vi.unstubAllEnvs();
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

it("puts the connection's literal allowlisted shell env in the review pod's start script", async () => {
  const { id: workspaceId } = await insertWorkspace();
  const repo = await insertRepo({ workspaceId, reviewAgentType: "codex" });
  const [user] = await db
    .insert(users)
    .values({
      provider: "google",
      externalId: "review-env-owner",
      email: "review-env@example.invalid",
      displayName: "Reviewer",
    })
    .returning();
  await storeSecret("OPENAI_API_KEY", "synthetic-openai");
  await storeSecret("CODEX_AUTH_MODE", "api-key");
  const gateway = await createProvider({
    slug: `review-gateway-${workspaceId.slice(0, 8)}`,
    name: "Review gateway",
    type: "http",
    requiredSecrets: [],
    shellEnv: {
      ANTHROPIC_BASE_URL: "http://litellm:4000",
      OPENCODE_MODEL: "coding-router",
      OPENAI_BASE_URL: "{{GATEWAY_URL}}",
      GATEWAY_TOKEN: "literal-token",
      AWS_SECRET_ACCESS_KEY: "literal-secret",
    },
  });
  await createConnection(
    {
      name: "Review gateway",
      providerSlug: gateway.slug,
      config: {},
      assignments: [{ repoId: null }],
    },
    workspaceId,
  );
  runtime.scripts.length = 0;
  vi.mocked(repoPodEnv).mockClear();

  const failed = await runReview(repo, user.id);
  expect(failed.errorMessage).toContain("Stopped before execution");
  expect(repoPodEnv).toHaveBeenCalledTimes(1);
  expect(vi.mocked(repoPodEnv).mock.calls[0]?.[0]).toMatchObject({
    ANTHROPIC_BASE_URL: "http://litellm:4000",
    OPENCODE_MODEL: "coding-router",
  });
  expect(vi.mocked(repoPodEnv).mock.calls[0]?.[0]).not.toHaveProperty("GATEWAY_TOKEN");
  expect(runtime.scripts).toHaveLength(1);
  const script = runtime.scripts[0];
  expect(script).toContain("export ANTHROPIC_BASE_URL='http://litellm:4000'");
  expect(script).toContain("export OPENCODE_MODEL='coding-router'");
  expect(script).not.toContain("GATEWAY_TOKEN");
  expect(script).not.toContain("literal-token");
  expect(script).not.toContain("OPENAI_BASE_URL");
  expect(script).not.toContain("AWS_SECRET_ACCESS_KEY");
  expect(script).not.toContain("literal-secret");
});
