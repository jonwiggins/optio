/** Real queue, worker and pod pool. Stop at the execution boundary, before
 * any harness, provider or cluster interaction. */
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { agentPods, prReviewRuns, prReviews, repos, users } from "../db/schema.js";
import { insertRepo, insertWorkspace } from "../test-utils/integration/fixtures.js";
import { prReviewRunQueue, startPrReviewWorker } from "../workers/pr-review-worker.js";
import { listLogs } from "./run-log-service.js";
import {
  getPrReview,
  listReviewChat,
  postReviewChat,
  reviewPodBinding,
} from "./pr-review-service.js";
import { getPod } from "./agent-pod-pool.js";
import type { PodScope } from "./pod-isolation.js";

const fake = vi.hoisted(() => ({
  launches: [] as { pod: string; script: string; runId: string }[],
  actors: [] as (string | null)[],
  key: "",
  running: true,
  created: 0,
}));
vi.mock("./repo-run-secrets.js", () => ({
  repoRunSecrets: async ({ userId }: { userId: string | null }) => {
    fake.actors.push(userId);
    return { ANTHROPIC_API_KEY: fake.key, GITHUB_TOKEN: "synthetic" };
  },
}));
vi.mock("./git-access-env.js", () => ({
  applyGitAccess: async () => {},
  restrictGitCredentialsToRepo: async () => true,
  requiredGitTokenSecret: () => null,
}));
vi.mock("./container-service.js", () => ({
  getRuntime: () => ({
    create: async ({ name }: { name: string }) => {
      fake.created++;
      return { id: name, name };
    },
    status: async () => ({ state: fake.running ? "running" : "failed" }),
    startRun: async (handle: { name: string }, spec: { script: string; runId: string }) => {
      fake.launches.push({ pod: handle.name, script: spec.script, runId: spec.runId });
      throw new Error("Stopped before execution");
    },
    destroy: async () => {},
  }),
}));
let worker: ReturnType<typeof startPrReviewWorker>;
beforeAll(() => {
  vi.stubEnv("OPTIO_STATEFULSET_ENABLED", "false");
  vi.stubEnv("OPTIO_RUNTIME", "fake");
  worker = startPrReviewWorker();
});
beforeEach(() => {
  fake.launches = [];
  fake.actors = [];
  fake.key = randomUUID();
  fake.running = true;
  fake.created = 0;
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  await worker.close();
  await prReviewRunQueue.close();
  vi.unstubAllEnvs();
});

async function dispatch(runId: string) {
  const done = new Promise<void>((resolve, reject) => {
    const completed = () => {
      worker.off("failed", failed);
      resolve();
    };
    const failed = (_job: unknown, error: Error) => {
      worker.off("completed", completed);
      reject(error);
    };
    worker.once("completed", completed);
    worker.once("failed", failed);
  });
  await prReviewRunQueue.add("process-pr-review-run", { runId });
  await done;
  const [run] = await db.select().from(prReviewRuns).where(eq(prReviewRuns.id, runId));
  return run;
}

async function draft(podScope: PodScope = "run") {
  const { id: workspaceId } = await insertWorkspace();
  const repo = await insertRepo({ workspaceId, podScope, reviewAgentType: "claude-code" });
  const [owner, other] = await db
    .insert(users)
    .values(
      ["owner", "other"].map((key) => ({
        provider: "google",
        externalId: key + randomUUID(),
        email: randomUUID() + "@example.invalid",
        displayName: key,
      })),
    )
    .returning();
  const [review] = await db
    .insert(prReviews)
    .values({
      workspaceId,
      createdBy: owner.id,
      repoUrl: repo.repoUrl,
      repoOwner: "it-org",
      repoName: repo.fullName.split("/")[1],
      prUrl: repo.repoUrl + "/pull/1",
      prNumber: 1,
      headSha: "abc",
      state: "reviewing",
    })
    .returning();
  const [initial] = await db
    .insert(prReviewRuns)
    .values({ prReviewId: review.id, kind: "initial", prompt: "review", state: "queued" })
    .returning();
  const root = await dispatch(initial.id);
  expect(root.errorMessage).toContain("Stopped before execution");
  const sessionId = randomUUID();
  await db
    .update(prReviewRuns)
    .set({ state: "completed", sessionId, errorMessage: null })
    .where(eq(prReviewRuns.id, initial.id));
  await db
    .update(prReviews)
    .set({ state: "ready", errorMessage: null })
    .where(eq(prReviews.id, review.id));
  const post = () =>
    postReviewChat({ prReviewId: review.id, message: "Please explain.", userId: other.id });
  // Control the interval between a post and its worker claiming the job.
  const queue = async () => {
    vi.spyOn(prReviewRunQueue, "add").mockResolvedValueOnce({} as never);
    const { runId } = await post();
    return runId;
  };
  return { repo, review, owner, other, root, sessionId, post, queue };
}

it.each([
  ["repo", "repo"],
  ["run", "run"],
  ["run", "repo"],
  ["repo", "run"],
] as const)("resumes a teammate's review on the original pod from %s to %s", async (start, end) => {
  const { repo, review, owner, root, sessionId, queue } = await draft(start);
  await db.update(repos).set({ podScope: end }).where(eq(repos.id, repo.id));
  const chat = await dispatch(await queue());
  expect(chat.errorMessage).toContain("Stopped before execution");
  expect(chat.id).not.toBe(root.id);
  expect(chat.podId).toBe(root.podId);
  expect(chat.resumeSessionId).toBe(sessionId);
  expect(fake.actors).toEqual([owner.id, owner.id]);
  expect(fake.created).toBe(1);
  expect(fake.launches[1]).toMatchObject({ pod: fake.launches[0].pod, runId: chat.id });
  expect(fake.launches[1].script).toContain("--resume '" + sessionId + "'");
  expect((await getPrReview(review.id))?.state).toBe("ready");
  expect((await getPod(root.podId!))?.activeCount).toBe(0);
});

it.each(["creator", "legacy", "gone"])(
  "rejects an unverifiable %s at post without leaving a turn",
  async (reason) => {
    const { review, root, other, post } = await draft();
    if (reason === "creator")
      await db.update(prReviews).set({ createdBy: other.id }).where(eq(prReviews.id, review.id));
    if (reason === "legacy")
      await db
        .update(prReviewRuns)
        .set({ metadata: { agentType: "claude-code" } })
        .where(eq(prReviewRuns.id, root.id));
    if (reason === "gone") await db.delete(agentPods).where(eq(agentPods.id, root.podId!));
    await expect(post()).rejects.toThrow(/start a new review/i);
    expect(await listReviewChat(review.id)).toHaveLength(0);
    expect((await getPrReview(review.id))?.state).toBe("ready");
  },
);

it.each(["credentials", "workspace", "stopped", "new root with the same session"])(
  "fails closed after enqueue on changed %s",
  async (reason) => {
    const { review, root, queue, sessionId } = await draft("repo");
    const runId = await queue();
    if (reason === "credentials") fake.key = randomUUID();
    if (reason === "workspace")
      await db
        .update(agentPods)
        .set({ workspaceId: randomUUID() })
        .where(eq(agentPods.id, root.podId!));
    if (reason === "stopped") fake.running = false;
    let newerChat: string | undefined;
    if (reason === "new root with the same session") {
      const id = randomUUID();
      const pod = await getPod(root.podId!);
      await db.insert(prReviewRuns).values({
        id,
        metadata: { reviewPodBinding: reviewPodBinding(review, id, pod!) },
        prReviewId: review.id,
        kind: "rereview",
        state: "completed",
        sessionId,
        podId: root.podId,
        lastPodId: root.podId,
      });
      await db.update(prReviews).set({ state: "ready" }).where(eq(prReviews.id, review.id));
      newerChat = await queue();
    }
    const chat = await dispatch(runId);
    expect(chat.state).toBe("failed");
    expect(chat.errorMessage).toMatch(/start a new review/i);
    expect(fake.launches).toHaveLength(1);
    expect(fake.created).toBe(1);
    expect((await getPod(root.podId!))?.activeCount).toBe(0);
    expect((await listReviewChat(review.id)).at(-1)?.content).toMatch(/start a new review/i);
    expect((await listLogs({ prReviewRunId: runId })).at(-1)?.content).toMatch(
      /start a new review/i,
    );
    if (newerChat) {
      // The previous chat cannot release a newer turn's draft.
      expect((await getPrReview(review.id))?.state).toBe("reviewing");
      fake.running = false;
      await dispatch(newerChat);
    }
    expect((await getPrReview(review.id))?.state).toBe("ready");
  },
);

it.each(["submitted", "stale"] as const)(
  "preserves a %s draft after an unavailable session",
  async (state) => {
    const { review, queue } = await draft();
    await db.update(prReviews).set({ state }).where(eq(prReviews.id, review.id));
    const runId = await queue();
    fake.running = false;
    await dispatch(runId);
    expect((await getPrReview(review.id))?.state).toBe(state);
  },
);

it("releases the draft on enqueue failure", async () => {
  const { review, post } = await draft();
  vi.spyOn(prReviewRunQueue, "add").mockRejectedValueOnce(new Error("queue offline"));
  await expect(post()).rejects.toThrow("queue offline");
  expect(await listReviewChat(review.id)).toHaveLength(0);
  expect((await getPrReview(review.id))?.state).toBe("ready");
});
