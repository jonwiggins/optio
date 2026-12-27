/**
 * Posting a review: nothing waits for a slow platform, it is posted once, and
 * one nobody could confirm is never posted again without a person.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { prReviewEvents, prReviews } from "../db/schema.js";
import { insertRepo } from "../test-utils/integration/fixtures.js";
import {
  connect,
  madeBy,
  membersOf,
  person,
  withRootAgent,
} from "../test-utils/integration/agent-teams.js";
import * as teams from "./agent-teams.js";
import * as gitTokens from "./git-token-service.js";
import { transitionPrReview } from "./pr-review-service.js";
import { settleSubmissions, submitReview } from "./pr-review-submit.js";

vi.mock("./reconcile-queue.js", () => ({ enqueueReconcile: vi.fn(async () => {}) }));
beforeEach(() => vi.restoreAllMocks());

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const timedOut = () => new DOMException("The operation timed out", "TimeoutError");

/** A platform that keeps what it is sent. `post` runs first and may throw. */
function platform(post: () => Promise<void> = async () => {}, type = "github") {
  const posted: { body: string; at: Date }[] = [];
  const git = {
    posted,
    post,
    lost: false,
    find: async (sent: { body: string; since: Date }) =>
      posted.some((r) => r.body === sent.body && r.at >= sent.since)
        ? { url: "https://example.test/found" }
        : null,
  };
  vi.spyOn(gitTokens, "getGitPlatformForRepo").mockResolvedValue({
    ri: {},
    token: "synthetic",
    platform: {
      type,
      submitReview: async (_ri: unknown, _n: number, review: { body: string }) => {
        await git.post();
        posted.push({ body: review.body, at: new Date() });
        if (git.lost) throw timedOut();
        return { url: "https://example.test/review" };
      },
      findPostedReview: (_ri: unknown, _n: number, sent: never) => git.find(sent),
    },
  } as never);
  return git;
}
let number = 0;
async function draft(over: Partial<typeof prReviews.$inferInsert> = {}) {
  const w = await withRootAgent();
  const repo = await insertRepo({ workspaceId: w.ws.id });
  const n = ++number;
  const [review] = await db
    .insert(prReviews)
    .values({
      workspaceId: w.ws.id,
      prUrl: `${repo.repoUrl}/pull/${n}`,
      prNumber: n,
      repoOwner: "o",
      repoName: "r",
      repoUrl: repo.repoUrl,
      headSha: "abc",
      state: "ready",
      verdict: "comment",
      summary: "Looks fine",
      ...over,
    })
    .returning();
  return { ...w, w, id: review.id };
}
const read = async (id: string) =>
  (await db.select().from(prReviews).where(eq(prReviews.id, id)))[0];
const change = (id: string, to: Partial<typeof prReviews.$inferInsert>) =>
  db.update(prReviews).set(to).where(eq(prReviews.id, id));
const timed = async (what: () => Promise<unknown>) => {
  const from = Date.now();
  await what();
  return Date.now() - from;
};

describe("submitting a review", () => {
  it("holds nothing up while the platform is slow, however many are sent", async () => {
    let waiting = 0;
    const git = platform(async () => {
      waiting++;
      await sleep(3000);
    });
    const drafts: (Awaited<ReturnType<typeof draft>> & {
      call: Awaited<ReturnType<typeof connect>>;
    })[] = [];
    for (let i = 0; i < 12; i++) {
      const d = await draft();
      await madeBy(d.agentP, "pr-review", d.id);
      drafts.push({ ...d, call: await connect(d.agentP) });
    }
    const act = await person(drafts[0].w);
    const all = drafts.map((d) => d.call("control_review", { id: d.id, action: "submit" }));
    await vi.waitFor(() => expect(waiting).toBe(12), { timeout: 2500 });
    expect(await timed(() => db.execute(sql`select 1`))).toBeLessThan(500);
    // A person's edit is told at once, and a person's Stop isn't kept waiting either.
    let edited: unknown;
    expect(
      await timed(async () => {
        edited = await act("PATCH", `/api/pr-reviews/${drafts[0].id}`, { summary: "Mine" });
      }),
    ).toBeLessThan(1000);
    expect(edited).toMatchObject({
      status: 400,
      body: { error: expect.stringContaining("being submitted right now") },
    });
    const [m] = await membersOf(drafts[1].agent.id);
    expect(await timed(() => teams.stopTeam(m.teamId, { byPerson: true }))).toBeLessThan(1000);
    expect(git.posted).toEqual([]);
    for (const r of await Promise.all(all)) expect(r.error).toBeNull();
    expect(git.posted).toHaveLength(12);
    expect(await read(drafts[0].id)).toMatchObject({
      state: "submitted",
      summary: "Looks fine",
      submission: null,
    });
    // What was refused left no mark: it is still the agent's.
    expect(await teams.isAPersons(drafts[0].id)).toBe(false);
  }, 20_000);

  it("posts it once when an agent and people submit together", async () => {
    for (let round = 0; round < 10; round++) {
      const git = platform(() => sleep(40));
      const d = await draft();
      await madeBy(d.agentP, "pr-review", d.id);
      const call = await connect(d.agentP);
      const act = await person(d.w);
      const answers = await Promise.all([
        call("control_review", { id: d.id, action: "submit" }).then((r) => !r.error),
        act("POST", `/api/pr-reviews/${d.id}/submit`).then((r) => r.status === 200),
        act("POST", `/api/pr-reviews/${d.id}/submit`).then((r) => r.status === 200),
      ]);
      expect(git.posted, `round ${round}`).toHaveLength(1);
      expect(answers.filter(Boolean), `round ${round}`).toHaveLength(1);
      expect((await read(d.id)).state).toBe("submitted");
    }
  });

  it("can be tried again when the platform refused it", async () => {
    const git = platform(async () => {
      throw Object.assign(new Error("GitHub API error 422"), { status: 422 });
    });
    const { id } = await draft();
    await expect(submitReview(id)).rejects.toThrow("422");
    expect(await read(id)).toMatchObject({ state: "ready", submission: null, errorMessage: null });
    git.post = async () => {};
    await submitReview(id, undefined, { by: "repo" });
    expect(git.posted).toHaveLength(1);
  });

  it("stays stopped when a person stops it as it is posted", async () => {
    const git = platform(() => sleep(300));
    const { id } = await draft();
    const sending = submitReview(id);
    await vi.waitFor(async () => expect((await read(id)).submission).toBeTruthy());
    await transitionPrReview(id, "cancelled" as never, "user_cancel");
    await sending;
    expect(git.posted).toHaveLength(1);
    const now = await read(id);
    expect(now).toMatchObject({ state: "cancelled", submission: null });
    expect(now.submittedAt).toBeTruthy();
  });
});

describe("a review nobody knows was posted", () => {
  /** The platform gave no answer, and doesn't have it. */
  async function unanswered() {
    const git = platform(async () => {
      throw timedOut();
    });
    const d = await draft();
    await expect(submitReview(d.id)).rejects.toThrow("couldn't confirm");
    git.post = async () => {};
    return { ...d, git };
  }

  it("is taken as submitted when the platform has it after all", async () => {
    const git = platform();
    git.lost = true;
    const { id } = await draft();
    expect(await submitReview(id)).toMatchObject({ reviewUrl: "https://example.test/found" });
    expect(git.posted).toHaveLength(1);
    expect(await read(id)).toMatchObject({ state: "submitted", submission: null });
  });

  it("says when line comments may be missing", async () => {
    const git = platform(undefined, "gitlab");
    git.lost = true;
    const { id } = await draft({ fileComments: [{ path: "a.ts", line: 1, body: "Why?" }] });
    expect((await submitReview(id)).note).toContain("line comments may be missing");
  });

  it("is shown, and waits for a person: no agent, repo or sweep posts it again", async () => {
    const { id, git, agentP, w } = await unanswered();
    const shown = await (await person(w))("GET", `/api/pr-reviews/${id}`);
    expect(shown.body.review).toMatchObject({
      state: "ready",
      submission: { unconfirmed: true },
      errorMessage: expect.stringContaining("couldn't confirm"),
    });
    const events = await db.select().from(prReviewEvents).where(eq(prReviewEvents.prReviewId, id));
    expect(events.map((e) => e.trigger)).toContain("submit_unconfirmed");
    await madeBy(agentP, "pr-review", id);
    const call = await connect(agentP);
    expect((await call("control_review", { id, action: "submit" })).error).toContain(
      "Only a person can submit it again",
    );
    // Nor by changing a word of it first.
    await call("update_review", { id, changes: { summary: "Looks fine!" }, summary: "x" });
    expect((await call("control_review", { id, action: "submit" })).error).toContain(
      "Only a person can submit it again",
    );
    await change(id, { summary: "Looks fine" });
    await expect(submitReview(id, undefined, { by: "repo" })).rejects.toThrow("Only a person");
    await settleSubmissions();
    expect(git.posted).toEqual([]);

    // A person's second try looks first, and posts what isn't there.
    git.find = async () => {
      throw new Error("offline");
    };
    await expect(submitReview(id)).rejects.toThrow("couldn't check");
    expect(git.posted).toEqual([]);
    git.find = async () => null;
    await submitReview(id);
    expect(git.posted).toHaveLength(1);
    expect(await read(id)).toMatchObject({
      state: "submitted",
      submission: null,
      errorMessage: null,
    });
  });

  it("isn't posted twice when it shows up later", async () => {
    for (const who of ["person", "sweep"] as const) {
      const { id, git } = await unanswered();
      git.posted.push({ body: "Looks fine", at: new Date() });
      if (who === "person") await submitReview(id);
      else await settleSubmissions();
      expect(git.posted, who).toHaveLength(1);
      expect(await read(id), who).toMatchObject({ state: "submitted", errorMessage: null });
    }
  });

  it("is posted when the person has changed it since", async () => {
    const { id, git } = await unanswered();
    git.posted.push({ body: "Looks fine", at: new Date() });
    await change(id, { summary: "On second thought" });
    await submitReview(id);
    expect(git.posted.map((r) => r.body)).toEqual(["Looks fine", "On second thought"]);
  });

  it("is found again after the API stopped while posting it", async () => {
    for (const arrived of [true, false]) {
      const git = platform(() => new Promise(() => {}));
      const { id } = await draft();
      void submitReview(id);
      await vi.waitFor(async () => expect((await read(id)).submission).toBeTruthy());
      // Still being posted, as far as anybody knows.
      await settleSubmissions();
      await expect(submitReview(id)).rejects.toThrow("right now");
      const { submission } = await read(id);
      const at = new Date(Date.now() - 6 * 60_000);
      await change(id, { submission: { ...submission!, at: at.toISOString() } });
      if (arrived) git.posted.push({ body: "Looks fine", at });
      await settleSubmissions();
      expect(await read(id), `arrived: ${arrived}`).toMatchObject(
        arrived
          ? { state: "submitted", submission: null }
          : { state: "ready", submission: { unconfirmed: true } },
      );
      expect(git.posted).toHaveLength(arrived ? 1 : 0);
    }
  });
});
