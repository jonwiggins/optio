/** Real queue, worker and pod pool. Stop at the execution boundary, before
 * any harness, provider or cluster interaction. */
import { Readable } from "node:stream";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { db } from "../db/client.js";
import {
  agentPods,
  prReviewRuns,
  prReviews,
  repos,
  users,
  workRuns,
  prReviewEvents,
  secrets,
  workspaceMembers,
} from "../db/schema.js";
import { authenticateController, issueControllerToken } from "./controller-auth.js";
import { sendControllerReviewMessage } from "./controller-reviews.js";
import { madeBy } from "../test-utils/integration/agent-teams.js";
import { insertRepo, insertTask, insertWorkspace } from "../test-utils/integration/fixtures.js";
import { prReviewRunQueue, startPrReviewWorker } from "../workers/pr-review-worker.js";
import { storeSecret } from "./secret-service.js";
import * as gitTokens from "./git-token-service.js";
import * as runSecrets from "./repo-run-secrets.js";
import { listLogs } from "./run-log-service.js";
import {
  getPrReview,
  listReviewChat,
  postReviewChat,
  reviewPodBinding,
  reReview,
  launchPrReview,
} from "./pr-review-service.js";
import { getPod } from "./agent-pod-pool.js";
import type { PodScope } from "./pod-isolation.js";

const fake = vi.hoisted(() => ({
  launches: [] as { pod: string; script: string; runId: string }[],
  key: "",
  running: true,
  created: 0,
  /** What the CLI prints before it exits; null: it never starts. */
  play: null as { output: unknown[]; code: number } | null,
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
      if (fake.play) return { pid: 1, output: "" };
      throw new Error("Stopped before execution");
    },
    attachRun: async () => {
      const { output, code } = fake.play!;
      const lines = output.map((e) => JSON.stringify(e) + "\n").join("");
      return {
        output: Readable.from([Buffer.from(lines)]),
        exit: Promise.resolve({ kind: "exited", code }),
        close() {},
      };
    },
    deliverStdin: async () => {},
    killRun: async () => false,
    exec: async () => {
      throw new Error("No shell");
    },
    destroy: async () => {},
  }),
}));
let worker: ReturnType<typeof startPrReviewWorker>;
beforeAll(() => {
  vi.stubEnv("OPTIO_STATEFULSET_ENABLED", "false");
  vi.stubEnv("OPTIO_RUNTIME", "fake");
  vi.stubEnv("GITHUB_APP_ID", undefined);
  worker = startPrReviewWorker();
});
beforeEach(async () => {
  fake.launches = [];
  vi.stubEnv("OPTIO_AUTH_DISABLED", "false");
  vi.spyOn(runSecrets, "repoRunSecrets");
  // This file has a private test database. Each case selects its own sign-in.
  await db.delete(secrets).where(eq(secrets.scope, "global"));
  fake.key = randomUUID();
  fake.running = true;
  fake.created = 0;
  fake.play = null;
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

async function draft(
  podScope: PodScope = "run",
  access:
    "personal" | "personal-git" | "personal-oauth" | "organization" | "auth-off" = "organization",
) {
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
  await db.insert(workspaceMembers).values([
    { workspaceId, userId: owner.id, role: "member" },
    { workspaceId, userId: other.id, role: "admin" },
  ]);
  if (access === "auth-off") vi.stubEnv("OPTIO_AUTH_DISABLED", "true");
  await storeSecret("CLAUDE_AUTH_MODE", access === "personal-oauth" ? "oauth-token" : "api-key");
  await storeSecret("GITHUB_TOKEN", randomUUID());
  if (access === "personal-git")
    await storeSecret("GITHUB_TOKEN", randomUUID(), "user", null, owner.id);
  if (access === "personal")
    await storeSecret("ANTHROPIC_API_KEY", fake.key, "user", null, owner.id);
  else if (access === "personal-oauth")
    await storeSecret("CLAUDE_CODE_OAUTH_TOKEN", fake.key, "user", null, owner.id);
  else await storeSecret("ANTHROPIC_API_KEY", fake.key);
  const [review] = await db
    .insert(prReviews)
    .values({
      workspaceId,
      createdBy: access === "auth-off" ? null : owner.id,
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
  const post = (actor: string | null = access === "auth-off" ? null : other.id) =>
    postReviewChat({
      prReviewId: review.id,
      message: "Please explain.",
      userId: actor ?? undefined,
    });
  // Control the interval between a post and its worker claiming the job.
  const queue = async (actor?: string) => {
    vi.spyOn(prReviewRunQueue, "add").mockResolvedValueOnce({} as never);
    const { runId } = await post(actor);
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
  const { repo, review, root, sessionId, queue } = await draft(start);
  await db.update(repos).set({ podScope: end }).where(eq(repos.id, repo.id));
  const chat = await dispatch(await queue());
  expect(chat.errorMessage).toContain("Stopped before execution");
  expect(chat.id).not.toBe(root.id);
  expect(chat.podId).toBe(root.podId);
  expect(chat.resumeSessionId).toBe(sessionId);
  expect(vi.mocked(runSecrets.repoRunSecrets).mock.calls.map(([p]) => p.userId)).toEqual([
    null,
    null,
  ]);
  expect(fake.launches[1].script).toContain(fake.key);
  expect(fake.created).toBe(1);
  expect(fake.launches[1]).toMatchObject({ pod: fake.launches[0].pod, runId: chat.id });
  expect(fake.launches[1].script).toContain("--resume '" + sessionId + "'");
  expect((await getPrReview(review.id))?.state).toBe("ready");
  expect((await getPod(root.podId!))?.activeCount).toBe(0);
});

it("counts a stopped chat's cost with the next one, from what the review recorded", async () => {
  const { root, sessionId, queue } = await draft();
  await db
    .update(prReviewRuns)
    .set({ conversationUsage: { sessionId, costUsd: 0.9 } })
    .where(eq(prReviewRuns.id, root.id));
  const cli = (before: number, total?: number) => ({
    output: [
      { type: "optio.prior-usage", totalCostUSD: before },
      { type: "system", subtype: "init", session_id: sessionId, model: "m" },
      ...(total
        ? [{ type: "result", subtype: "success", result: "ok", total_cost_usd: total }]
        : []),
    ],
    code: total ? 0 : 143,
  });
  fake.play = cli(0.9);
  expect((await dispatch(await queue())).costUsd).toBeNull();
  fake.play = cli(1.35, 1.8);
  expect((await dispatch(await queue())).costUsd).toBe("0.9");
  fake.play = cli(1.8, 2.25);
  expect((await dispatch(await queue())).costUsd).toBe("0.45");
});

it.each(["repo", "run"] as const)(
  "keeps personal %s review chat with its creator",
  async (scope) => {
    const { review, root, post, owner, queue } = await draft(scope, "personal");
    expect(fake.launches[0].script).toContain(fake.key);
    await expect(post()).rejects.toMatchObject({ statusCode: 403 });
    expect(await listReviewChat(review.id)).toHaveLength(0);
    expect((await getPrReview(review.id))?.state).toBe("ready");
    const chat = await dispatch(await queue(owner.id));
    expect(chat.podId).toBe(root.podId);
    expect(fake.launches[1].script).toContain(fake.key);
    expect(vi.mocked(runSecrets.repoRunSecrets).mock.calls.map(([p]) => p.userId)).toEqual([
      owner.id,
      owner.id,
    ]);
  },
);

it.each(["personal-oauth", "personal-git"] as const)(
  "applies the same permissions for %s inputs",
  async (access) => {
    const { post } = await draft("run", access);
    await expect(post()).rejects.toMatchObject({ statusCode: 403 });
    expect(fake.launches).toHaveLength(1);
  },
);

it("keeps an organization turn on organization credentials after new sign-ins", async () => {
  const { owner, other, queue } = await draft();
  const turn = await queue();
  for (const user of [owner, other])
    await storeSecret("ANTHROPIC_API_KEY", randomUUID(), "user", null, user.id);
  await dispatch(turn);
  expect(fake.launches[1].script).toContain(fake.key);
  expect(vi.mocked(runSecrets.repoRunSecrets).mock.calls.map(([p]) => p.userId)).toEqual([
    null,
    null,
  ]);
});

it("does not substitute a personal sign-in when the organization sign-in disappears", async () => {
  const { owner, queue } = await draft();
  const turn = await queue();
  await db.delete(secrets).where(eq(secrets.name, "ANTHROPIC_API_KEY"));
  await storeSecret("ANTHROPIC_API_KEY", fake.key, "user", null, owner.id);
  const chat = await dispatch(turn);
  expect(chat.state).toBe("failed");
  expect(fake.launches).toHaveLength(1);
  expect(vi.mocked(runSecrets.repoRunSecrets).mock.calls.at(-1)?.[0].userId).toBeNull();
});

it("retains the original permissions when the same value moves between scopes", async () => {
  const { owner, other, post, queue } = await draft("repo", "personal");
  const turn = await queue(owner.id);
  await db.update(prReviewEvents).set({ userId: other.id }).where(eq(prReviewEvents.runId, turn));
  expect((await dispatch(turn)).state).toBe("failed");
  expect(runSecrets.repoRunSecrets).toHaveBeenCalledTimes(1);
  await db.delete(secrets).where(eq(secrets.userId, owner.id));
  await storeSecret("ANTHROPIC_API_KEY", fake.key);
  await expect(post()).rejects.toMatchObject({ statusCode: 403 });
  expect(fake.launches).toHaveLength(1);
});

it("keeps organization conversations available without sign-in", async () => {
  const { root, queue } = await draft("run", "auth-off");
  const chat = await dispatch(await queue());
  expect(chat.podId).toBe(root.podId);
  expect(fake.launches[1].script).toContain(fake.key);
});

it("requires a poster when sign-in is enabled", async () => {
  const { post } = await draft();
  await expect(post(null)).rejects.toMatchObject({ statusCode: 403 });
});

async function organizationRun(workspaceId: string) {
  const task = await insertTask({
    workspaceId,
    ownerUserId: null,
    state: "running",
    settings: { controllerAccess: "manage" },
  });
  const issue = () =>
    issueControllerToken({
      kind: "work-run",
      id: task.id,
      workspaceId,
      ownerUserId: null,
      access: "manage",
    });
  const token = await issue();
  const principal = await authenticateController("Bearer " + token);
  if (!principal) throw new Error("Expected a signed organization grant");
  expect(principal.actor).toMatchObject({ workspaceId, userId: null });
  return { task, issue, principal, token };
}

it("lets a signed organization run continue a review it asked for, not a person's", async () => {
  const { review, root, sessionId } = await draft();
  const { task, principal, token } = await organizationRun(review.workspaceId!);
  const add = vi.spyOn(prReviewRunQueue, "add").mockResolvedValueOnce({} as never);
  await expect(
    sendControllerReviewMessage(principal, review.id, "What tests were run?"),
  ).rejects.toThrow("This is a person's work");
  await madeBy(principal, "pr-review", review.id);
  await sendControllerReviewMessage(principal, review.id, "What tests were run?");
  const chat = await dispatch(add.mock.calls[0][1].runId);
  expect(chat.podId).toBe(root.podId);
  expect(chat.resumeSessionId).toBe(sessionId);
  expect(fake.launches).toHaveLength(2);
  expect(vi.mocked(runSecrets.repoRunSecrets).mock.calls.at(-1)?.[0].userId).toBeNull();
  expect(chat.metadata?.controllerGrant).toMatchObject({
    kind: "organization-run",
    runKind: "work-run",
    runId: task.id,
    workspaceId: review.workspaceId,
  });
  expect(JSON.stringify(chat.metadata)).not.toContain(token);
  expect(chat.metadata?.controllerGrant).not.toHaveProperty("nonce");
});

it.each(["private", "unsigned", "wrong workspace", "sign-in disabled", "superseded", "wrong run"])(
  "refuses controller review chat before enqueue (%s)",
  async (reason) => {
    const { review } = await draft("run", reason === "private" ? "personal" : "organization");
    const { principal, issue } = await organizationRun(review.workspaceId!);
    await madeBy(principal, "pr-review", review.id);
    if (reason === "wrong workspace") principal.actor.workspaceId = (await insertWorkspace()).id;
    if (reason === "wrong run") principal.run!.id = randomUUID();
    if (reason === "sign-in disabled") vi.stubEnv("OPTIO_AUTH_DISABLED", "true");
    if (reason === "superseded") await issue();
    const add = vi.spyOn(prReviewRunQueue, "add").mockResolvedValueOnce({} as never);
    const actor = reason === "unsigned" ? { ...principal } : principal;
    const denial =
      reason === "wrong workspace"
        ? { status: 404 }
        : reason === "private" || reason === "superseded"
          ? { statusCode: 403 }
          : { status: 403 };
    await expect(sendControllerReviewMessage(actor, review.id, "Explain")).rejects.toMatchObject(
      denial,
    );
    expect(add).not.toHaveBeenCalled();
    expect(await listReviewChat(review.id)).toHaveLength(0);
    expect((await getPrReview(review.id))?.state).toBe("ready");
  },
);

it.each([
  "stopped",
  "revoked",
  "superseded",
  "sign-in disabled",
  "scope",
  "removed grant",
  "new actor",
])("rechecks the signed organization run at dispatch (%s)", async (reason) => {
  const { review, other } = await draft();
  const { task, principal, issue } = await organizationRun(review.workspaceId!);
  await madeBy(principal, "pr-review", review.id);
  const add = vi.spyOn(prReviewRunQueue, "add").mockResolvedValueOnce({} as never);
  await sendControllerReviewMessage(principal, review.id, "What tests were run?");
  const { runId } = add.mock.calls[0][1];
  const match = eq(workRuns.id, task.id);
  if (reason === "stopped") await db.update(workRuns).set({ state: "completed" }).where(match);
  if (reason === "revoked")
    await db
      .update(workRuns)
      .set({ settings: { controllerAccess: "read" } })
      .where(match);
  if (reason === "superseded") await issue();
  if (reason === "scope")
    await db
      .update(workRuns)
      .set({ workspaceId: (await insertWorkspace()).id })
      .where(match);
  if (reason === "sign-in disabled") vi.stubEnv("OPTIO_AUTH_DISABLED", "true");
  if (reason === "removed grant" || reason === "new actor") {
    const [chat] = await db.select().from(prReviewRuns).where(eq(prReviewRuns.id, runId));
    const metadata = { ...chat.metadata };
    expect(metadata.controllerGrant).toBeDefined();
    delete metadata.controllerGrant;
    await db.update(prReviewRuns).set({ metadata }).where(eq(prReviewRuns.id, runId));
    if (reason === "new actor")
      await db
        .update(prReviewEvents)
        .set({ userId: other.id })
        .where(eq(prReviewEvents.runId, runId));
    else vi.stubEnv("OPTIO_AUTH_DISABLED", "true");
  }
  expect((await dispatch(runId)).state).toBe("failed");
  expect(fake.launches).toHaveLength(1);
  expect(runSecrets.repoRunSecrets).toHaveBeenCalledTimes(1);
  expect((await getPrReview(review.id))?.state).toBe("ready");
});

it.each(["missing", "changed", "other review", "duplicate", "prompt", "replaced"])(
  "requires an intact launch record at dispatch (%s)",
  async (reason) => {
    const { owner, other, review, queue } = await draft();
    const runId = await queue();
    const match = eq(prReviewEvents.runId, runId);
    if (reason === "missing") await db.delete(prReviewEvents).where(match);
    if (reason === "replaced")
      await db.update(prReviewEvents).set({ id: randomUUID() }).where(match);
    if (reason === "changed")
      await db.update(prReviewEvents).set({ userId: owner.id }).where(match);
    if (reason === "other review") {
      const [another] = await db
        .insert(prReviews)
        .values({ ...review, id: randomUUID(), prUrl: review.repoUrl + "/pull/2", prNumber: 2 })
        .returning();
      await db.update(prReviewEvents).set({ prReviewId: another.id }).where(match);
    }
    if (reason === "duplicate")
      await db.insert(prReviewEvents).values({
        prReviewId: review.id,
        runId,
        userId: other.id,
        toState: "reviewing",
        trigger: "launch_chat",
      });
    if (reason === "prompt")
      await db
        .update(prReviewRuns)
        .set({ prompt: "another turn" })
        .where(eq(prReviewRuns.id, runId));
    const chat = await dispatch(runId);
    expect(chat.state).toBe("failed");
    expect(fake.launches).toHaveLength(1);
    expect(runSecrets.repoRunSecrets).toHaveBeenCalledTimes(1);
    expect((await getPrReview(review.id))?.state).toBe("ready");
  },
);

it.each(["creator", "teammate", "no organization key", "relaunch"])(
  "checks the fresh review launcher (%s)",
  async (reason) => {
    const { review, repo, owner, other, root } = await draft("repo", "personal");
    const actor = reason === "creator" ? owner.id : other.id;
    const organizationKey = randomUUID();
    if (reason !== "no organization key") await storeSecret("ANTHROPIC_API_KEY", organizationKey);
    await storeSecret("ANTHROPIC_API_KEY", randomUUID(), "user", null, other.id);

    // Only PR reads are simulated. The worker still resolves the selected
    // scope against real encrypted secrets before attempting a launch.
    const read = vi.spyOn(gitTokens, "getGitPlatformForRepo").mockResolvedValue({
      platform: {
        getPullRequest: async () => ({ title: "Synthetic", body: "", headSha: "abc" }),
        getReviews: async () => [],
        getIssueComments: async () => [],
        getInlineComments: async () => [],
      },
      ri: {},
      token: "synthetic",
    } as never);
    vi.spyOn(prReviewRunQueue, "add").mockResolvedValueOnce({} as never);
    const { run } =
      reason === "relaunch"
        ? await launchPrReview({
            prUrl: review.prUrl,
            workspaceId: review.workspaceId!,
            createdBy: actor,
          })
        : await reReview(review.id, actor);
    expect(read).toHaveBeenCalledWith(
      repo.repoUrl,
      reason === "creator"
        ? { workspaceId: review.workspaceId, userId: owner.id, server: false }
        : { workspaceId: review.workspaceId, userId: undefined, server: true },
    );
    const next = await dispatch(run!.id);
    expect(next.resumeSessionId).toBeNull();
    expect(vi.mocked(runSecrets.repoRunSecrets).mock.calls.at(-1)?.[0].userId).toBe(
      reason === "creator" ? owner.id : null,
    );
    if (reason === "no organization key") {
      expect(next.state).toBe("failed");
      expect(fake.launches).toHaveLength(1);
    } else if (reason === "creator") {
      expect(fake.launches[1].script).toContain(fake.key);
    } else {
      expect(next.podId).not.toBe(root.podId);
      expect(fake.launches[1].script).toContain(organizationKey);
      expect(fake.launches[1].script).not.toContain(fake.key);
    }
  },
);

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
    if (reason === "credentials") await storeSecret("ANTHROPIC_API_KEY", randomUUID());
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
        metadata: { reviewPodBinding: reviewPodBinding(review, id, pod!, null) },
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
