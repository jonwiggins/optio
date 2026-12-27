/**
 * Posting a review: nothing waits for a slow platform, it is posted once, and
 * one nobody could confirm is never posted again without a person.
 */
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { prReviewEvents, prReviewRuns, prReviews, repos } from "../db/schema.js";
import { insertRepo } from "../test-utils/integration/fixtures.js";
import {
  connect,
  madeBy,
  membersOf,
  person,
  withRootAgent,
} from "../test-utils/integration/agent-teams.js";
import * as teams from "./agent-teams.js";
import { setOutboundDefaults } from "../utils/outbound-url.js";
import { GitLabPlatform } from "./git-platform/gitlab.js";
import { oursAmong } from "./git-platform/review-post.js";
import * as gitTokens from "./git-token-service.js";
import { launchPrReview, parseReviewOutput, transitionPrReview } from "./pr-review-service.js";
import { enqueueReconcile } from "./reconcile-queue.js";
import { buildWorldSnapshot } from "./reconcile-snapshot.js";
import { settleSubmissions, submitReview } from "./pr-review-submit.js";
import { pollPrs } from "../workers/pr-watcher-worker.js";

vi.mock("./reconcile-queue.js", () => ({ enqueueReconcile: vi.fn(async () => {}) }));
beforeEach(() => vi.restoreAllMocks());

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const timedOut = () => new DOMException("The operation timed out", "TimeoutError");

/** A platform that keeps what it is sent. `post` runs first and may throw. */
function platform(post: () => Promise<void> = async () => {}, type = "github") {
  const posted: { body: string; at: Date; by?: string }[] = [];
  const git = {
    posted,
    post,
    lost: false,
    looked: 0,
    account: "optio" as string | null,
    find: async (sent: { body: string; since: Date; account: string | null }) =>
      oursAmong(
        posted
          .filter((r) => r.body === sent.body && r.at >= sent.since)
          .map((r) => ({ url: "https://example.test/found", author: r.by ?? "optio" })),
        sent.account,
      ),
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
      postingAccount: async () => git.account,
      findPostedReview: (_ri: unknown, _n: number, sent: never) => {
        git.looked++;
        return git.find(sent);
      },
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

  it("stays unconfirmed when the platform refuses the person's next try", async () => {
    const { id, git, agentP } = await unanswered();
    const { submission: first } = await read(id);
    git.post = async () => {
      throw Object.assign(new Error("GitHub API error 422"), { status: 422 });
    };
    await expect(submitReview(id)).rejects.toThrow("422");
    expect(await read(id)).toMatchObject({
      state: "ready",
      submission: { id: first!.id, at: first!.at, unconfirmed: true },
      errorMessage: expect.stringContaining("couldn't confirm"),
    });
    git.post = async () => {};
    await madeBy(agentP, "pr-review", id);
    const call = await connect(agentP);
    expect((await call("control_review", { id, action: "submit" })).error).toContain(
      "Only a person can submit it again",
    );
    await expect(submitReview(id, undefined, { by: "repo" })).rejects.toThrow("Only a person");
    expect(git.posted).toEqual([]);
  });

  it("is still looked for from the first try when a second gets no answer either", async () => {
    const { id, git } = await unanswered();
    const at = new Date(Date.now() - 10 * 60_000);
    const { submission } = await read(id);
    await change(id, { submission: { ...submission!, at: at.toISOString() } });
    git.post = async () => {
      throw timedOut();
    };
    await expect(submitReview(id)).rejects.toThrow("couldn't confirm");
    git.posted.push({ body: "Looks fine", at });
    git.post = async () => {};
    await submitReview(id);
    expect(git.posted).toHaveLength(1);
    expect((await read(id)).state).toBe("submitted");
  });

  it("isn't mistaken for another with no text", async () => {
    for (const [type, verdict, comments, sure] of [
      ["github", "approve", 0, true],
      ["github", "approve", 1, false],
      ["github", "comment", 0, false],
      ["codecommit", "comment", 1, false],
    ] as const) {
      const git = platform(undefined, type);
      git.lost = true;
      const { id } = await draft({
        verdict,
        summary: "",
        fileComments: comments ? [{ path: "a.ts", line: 1, body: "Why?" }] : null,
      });
      const what = `${type} ${verdict} ${comments}`;
      if (sure) await submitReview(id);
      else await expect(submitReview(id), what).rejects.toThrow("couldn't confirm");
      expect((await read(id)).state, what).toBe(sure ? "submitted" : "ready");
    }
  });

  it("is told by what the platform answered, never in its words", async () => {
    const git = platform();
    for (const [err, said] of [
      [Object.assign(new Error("API error 502: token=hunter2"), { status: 502 }), "answered 502"],
      [timedOut(), "didn't answer"],
    ] as const) {
      git.post = async () => {
        throw err;
      };
      const { id } = await draft();
      await expect(submitReview(id)).rejects.toThrow(`posted (GitHub ${said}). Look`);
      const now = await read(id);
      expect(now.submission).toMatchObject({ unconfirmed: true });
      expect(now.submission).not.toHaveProperty("retryAfter");
      expect(now.errorMessage).toContain(`(GitHub ${said})`);
      expect(now.errorMessage).not.toContain("hunter2");
    }
  });

  it("is about the earlier draft once the review was done again", async () => {
    const { id, git } = await unanswered();
    const { prUrl, workspaceId } = await read(id);
    const { platform: known } = await gitTokens.getGitPlatformForRepo("", {});
    Object.assign(known, {
      getPullRequest: async () => ({ headSha: "def", title: "T", body: "", state: "open" }),
      getCIChecks: async () => [],
      getReviews: async () => [],
      getInlineComments: async () => [],
      getIssueComments: async () => [],
    });
    await launchPrReview({ prUrl, workspaceId: workspaceId!, origin: "manual" });
    expect(await read(id)).toMatchObject({
      submission: { unconfirmed: true, earlier: true },
      errorMessage: null,
    });
    await change(id, { state: "ready", verdict: "comment", summary: "New" });
    await submitReview(id);
    expect(git.posted.map((r) => r.body)).toEqual(["New"]);
    expect((await read(id)).submission).toBeNull();
  });

  it("is about the earlier draft once Re-review has made another", async () => {
    const { id } = await unanswered();
    await change(id, { state: "reviewing" });
    const [run] = await db
      .insert(prReviewRuns)
      .values({ prReviewId: id, kind: "rereview", prompt: "", resultSummary: "New" })
      .returning();
    await parseReviewOutput(run.id);
    expect(await read(id)).toMatchObject({
      state: "ready",
      summary: "New",
      submission: { unconfirmed: true, earlier: true },
    });
  });

  describe("by the repo's automatic posting", () => {
    const answered = (status: number) => async () => {
      throw Object.assign(new Error(`GitHub API error ${status}`), { status });
    };
    const byRepo = (id: string) => submitReview(id, undefined, { by: "repo" });
    /** What the reconciler makes of it. */
    async function wouldSubmit(id: string) {
      const snapshot = await buildWorldSnapshot({ kind: "pr-review", id });
      return (snapshot!.run.spec as { autoSubmitOnReady: boolean }).autoSubmitOnReady;
    }
    async function auto(status: number | null) {
      const git = platform(
        status
          ? answered(status)
          : async () => {
              throw timedOut();
            },
      );
      const d = await draft({ origin: "auto" });
      const { repoUrl } = await read(d.id);
      await db
        .update(repos)
        .set({ externalReviewMode: "on_pr_post" })
        .where(eq(repos.repoUrl, repoUrl));
      expect(await wouldSubmit(d.id)).toBe(true);
      await expect(byRepo(d.id)).rejects.toThrow("couldn't confirm");
      return { ...d, git };
    }
    const aMinuteLater = async (id: string) => {
      const { submission } = await read(id);
      expect(Date.parse(submission!.retryAfter!)).toBeGreaterThan(Date.now() + 50_000);
      await change(id, { submission: { ...submission!, retryAfter: new Date().toISOString() } });
    };

    it("is tried once more a minute after a 5xx, then waits for a person", async () => {
      const { id, git, agentP } = await auto(502);
      expect(enqueueReconcile).toHaveBeenCalledWith(
        { kind: "pr-review", id },
        expect.objectContaining({ delayMs: expect.any(Number) }),
      );
      expect(await wouldSubmit(id)).toBe(false);
      await expect(byRepo(id)).rejects.toThrow("Only a person");
      await aMinuteLater(id);
      // Still not an agent.
      await madeBy(agentP, "pr-review", id);
      const call = await connect(agentP);
      expect((await call("control_review", { id, action: "submit" })).error).toContain(
        "Only a person can submit it again",
      );
      expect(await wouldSubmit(id)).toBe(true);
      const looked = git.looked;
      await expect(byRepo(id)).rejects.toThrow("couldn't confirm");
      expect(git.looked).toBeGreaterThan(looked);
      expect((await read(id)).submission).not.toHaveProperty("retryAfter");
      expect(await wouldSubmit(id)).toBe(false);
      await expect(byRepo(id)).rejects.toThrow("Only a person");
      expect(git.posted).toEqual([]);
    });

    it("posts it the second time only when a whole look finds nothing", async () => {
      const { id, git } = await auto(503);
      await aMinuteLater(id);
      git.post = async () => {};
      const look = git.find;
      git.find = async () => {
        throw new Error("offline");
      };
      await expect(byRepo(id)).rejects.toThrow("couldn't check");
      git.find = async () => ({ url: "https://example.test/maybe", sure: false });
      await expect(byRepo(id)).rejects.toThrow("can't tell whether");
      expect(git.posted).toEqual([]);
      git.find = look;
      await byRepo(id);
      expect(git.posted).toHaveLength(1);
      expect((await read(id)).state).toBe("submitted");
    });

    it("has no second try left once the platform refused it", async () => {
      const { id, git } = await auto(502);
      await aMinuteLater(id);
      git.post = answered(422);
      await expect(byRepo(id)).rejects.toThrow("422");
      expect(await wouldSubmit(id)).toBe(false);
    });

    it("isn't tried again after no answer, but a new draft is posted", async () => {
      const { id, git } = await auto(null);
      expect((await read(id)).submission).not.toHaveProperty("retryAfter");
      expect(await wouldSubmit(id)).toBe(false);
      await change(id, { summary: "A new run's draft" });
      expect(await wouldSubmit(id)).toBe(true);
      git.post = async () => {};
      await byRepo(id);
      expect(git.posted.map((r) => r.body)).toEqual(["A new run's draft"]);
    });

    describe("never posts an edit made meanwhile", () => {
      type Draft = Awaited<ReturnType<typeof draft>>;
      const edits: Record<string, (d: Draft) => Promise<unknown>> = {
        "a person's": async ({ w, id }) =>
          (await person(w))("PATCH", `/api/pr-reviews/${id}`, { summary: "Half" }),
        "an agent's": async ({ agentP, id }) => {
          await madeBy(agentP, "pr-review", id);
          const call = await connect(agentP);
          return call("update_review", { id, changes: { summary: "Half" }, summary: "x" });
        },
        "the text alone": ({ id }) => change(id, { summary: "Half" }),
        "a person's interest alone": ({ id }) => change(id, { userEngaged: true }),
      };
      for (const [whose, edit] of Object.entries(edits)) {
        const kept = whose.includes("interest") ? "Looks fine" : "Half";
        it(`${whose}, as it signs in for the first post`, async () => {
          const git = platform();
          const known = await gitTokens.getGitPlatformForRepo("", {});
          const d = await draft({ origin: "auto" });
          vi.mocked(gitTokens.getGitPlatformForRepo).mockImplementationOnce(async () => {
            await edit(d);
            return known;
          });
          await expect(byRepo(d.id)).rejects.toThrow("changed before it was posted");
          expect(git.posted).toEqual([]);
          // As if nothing had happened: no claim, no notice, and the person can submit it.
          expect(await read(d.id)).toMatchObject({
            state: "ready",
            summary: kept,
            submission: null,
            errorMessage: null,
          });
          await submitReview(d.id);
          expect(git.posted.map((r) => r.body)).toEqual([kept]);
          expect((await read(d.id)).state).toBe("submitted");
        });

        it(`${whose}, as it looks for the one before`, async () => {
          const { git, ...d } = await auto(502);
          await aMinuteLater(d.id);
          git.post = async () => {};
          const { submission, errorMessage } = await read(d.id);
          git.find = async () => {
            git.find = async () => null;
            await edit(d);
            return null;
          };
          await expect(byRepo(d.id)).rejects.toThrow("changed before it was posted");
          expect(git.posted).toEqual([]);
          // The earlier post is still unconfirmed, as before.
          expect(await read(d.id)).toMatchObject({
            state: "ready",
            summary: kept,
            submission,
            errorMessage,
          });
          await submitReview(d.id);
          expect(git.posted.map((r) => r.body)).toEqual([kept]);
          expect(await read(d.id)).toMatchObject({ state: "submitted", errorMessage: null });
        });
      }
    });
  });

  describe("an approval on GitLab", () => {
    /** Enough of GitLab for the real adapter. `fault` decides what happens to the next text. */
    function gitlab() {
      const notes: { body: string; system: boolean; created_at: string; author: object }[] = [];
      const add = (body: string, system = false) =>
        notes.unshift({
          body,
          system,
          created_at: new Date().toISOString(),
          author: { username: "optio" },
        });
      const server = {
        approved: false,
        fault: null as null | "arrived, 502" | "arrived, no answer" | "502",
        texts: () => notes.filter((n) => !n.system).map((n) => n.body),
      };
      const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
      const restore = setOutboundDefaults({
        resolveHost: async () => [{ address: "93.184.216.34", family: 4 }],
        fetchImpl: async (input: string | URL, init?: RequestInit) => {
          const full = new URL(String(input)).pathname;
          const post = init?.method === "POST";
          const sent = post && init?.body ? JSON.parse(String(init.body)) : {};
          if (full.endsWith("/user")) return json({ username: "optio" });
          if (full.endsWith("/approvals")) return json({ user_has_approved: server.approved });
          if (full.endsWith("/unapprove")) {
            server.approved = false;
            return json({});
          }
          if (full.endsWith("/approve")) {
            if (server.approved) return json({ message: "401 Unauthorized" }, 401);
            server.approved = true;
            add("approved this merge request", true);
            return json({});
          }
          if (full.endsWith("/discussions") || (post && full.endsWith("/notes"))) {
            const { fault } = server;
            if (fault !== "502") add(sent.body);
            if (fault === "arrived, no answer") throw new TypeError("fetch failed");
            return fault ? json({ message: "down" }, 502) : json({});
          }
          if (full.endsWith("/notes")) return json(notes);
          return json({});
        },
      });
      onTestFinished(restore);
      vi.spyOn(gitTokens, "getGitPlatformForRepo").mockResolvedValue({
        ri: {
          platform: "gitlab",
          host: "gitlab.com",
          owner: "o",
          repo: "r",
          apiBaseUrl: "https://gitlab.com/api/v4",
        },
        token: "synthetic",
        platform: new GitLabPlatform("synthetic"),
      });
      return server;
    }
    const approval = {
      origin: "auto",
      verdict: "approve",
      summary: "Ship it",
      fileComments: [{ path: "a.ts", line: 1, body: "Nice" }],
    };
    const whole = ["**a.ts:1**\n\nNice", "Ship it"];

    for (const by of ["person", "repo"] as const) {
      const again = async (id: string) => {
        if (by === "repo") {
          const { submission } = await read(id);
          await change(id, {
            submission: { ...submission!, retryAfter: new Date().toISOString() },
          });
        }
        return submitReview(id, undefined, { by });
      };

      it(`posts the text on the next try when only the approval arrived (${by})`, async () => {
        const server = gitlab();
        server.fault = "502";
        const { id } = await draft(approval);
        await expect(submitReview(id, undefined, { by })).rejects.toThrow("GitLab answered 502");
        expect(server).toMatchObject({ approved: true });
        await settleSubmissions();
        const now = await read(id);
        expect(now).toMatchObject({ state: "ready", submission: { unconfirmed: true } });
        expect(!!now.submission!.retryAfter).toBe(by === "repo");
        server.fault = null;
        await again(id);
        expect(server.texts()).toEqual(whole);
        expect(server.approved).toBe(true);
        expect((await read(id)).state).toBe("submitted");
      });

      for (const fault of ["arrived, 502", "arrived, no answer"] as const)
        it(`never posts the text twice: ${fault} (${by})`, async () => {
          const server = gitlab();
          server.fault = fault;
          const { id } = await draft(approval);
          const { note } = await submitReview(id, undefined, { by });
          expect(note).toContain("line comments may be missing");
          expect(server.texts()).toEqual(["Ship it"]);
          expect((await read(id)).state).toBe("submitted");
        });

      it(`never posts the text twice when it shows up only later (${by})`, async () => {
        const server = gitlab();
        server.fault = "arrived, 502";
        const { id } = await draft(approval);
        const look = vi
          .spyOn(GitLabPlatform.prototype, "findPostedReview")
          .mockRejectedValueOnce(new Error("offline"));
        await expect(submitReview(id, undefined, { by })).rejects.toThrow("couldn't confirm");
        look.mockRestore();
        server.fault = null;
        await again(id);
        expect(server.texts()).toEqual(["Ship it"]);
        expect((await read(id)).state).toBe("submitted");
      });
    }
  });

  it("isn't mistaken for someone else's with the same text", async () => {
    const { id, git } = await unanswered();
    expect((await read(id)).submission).toMatchObject({ account: "optio" });
    git.posted.push({ body: "Looks fine", at: new Date(), by: "stranger" });
    await settleSubmissions();
    expect(await read(id)).toMatchObject({ state: "ready", submission: { unconfirmed: true } });
    await submitReview(id);
    expect(git.posted).toHaveLength(2);
  });

  it("is left to the person when nobody can tell whose it is", async () => {
    const git = platform();
    git.lost = true;
    git.account = null;
    const { id } = await draft();
    await expect(submitReview(id)).rejects.toThrow("couldn't confirm");
    await settleSubmissions();
    expect(await read(id)).toMatchObject({ state: "ready", submission: { unconfirmed: true } });
    git.lost = false;
    await expect(submitReview(id)).rejects.toThrow("can't tell whether");
    expect(git.posted).toHaveLength(1);
    await change(id, { summary: "Looks fine to me" });
    await submitReview(id);
    expect(git.posted).toHaveLength(2);
  });

  it("is left to the person when only its line comments could show it", async () => {
    const git = platform(async () => {
      throw timedOut();
    }, "gitlab");
    const { id } = await draft({
      summary: "",
      fileComments: [{ path: "a.ts", line: 1, body: "Why?" }],
    });
    await expect(submitReview(id)).rejects.toThrow("couldn't confirm");
    git.post = async () => {};
    await expect(submitReview(id)).rejects.toThrow("can't tell whether");
    expect(git.posted).toEqual([]);
  });

  it("doesn't hold up the PR watcher, or the others, while a platform is down", async () => {
    await db.delete(prReviews);
    const git = platform();
    const ids: string[] = [];
    for (const summary of ["Down 1", "Down 2", "Up"]) {
      const { id } = await draft({ summary });
      const at = new Date(Date.now() - 6 * 60_000);
      await change(id, {
        submission: {
          id: randomUUID(),
          at: at.toISOString(),
          event: "COMMENT",
          body: summary,
          digest: "x",
          lineComments: 0,
          account: "optio",
        },
      });
      git.posted.push({ body: summary, at });
      ids.push(id);
    }
    const look = git.find;
    let release = () => {};
    const down = new Promise<void>((r) => (release = r));
    git.find = async (sent) => {
      if (sent.body !== "Up") await down;
      return look(sent);
    };
    expect(await timed(() => pollPrs())).toBeLessThan(5000);
    await vi.waitFor(async () => expect((await read(ids[2])).submission).toBeNull(), 5000);
    expect((await read(ids[0])).submission).toBeTruthy();
    release();
    await vi.waitFor(async () => expect((await read(ids[0])).submission).toBeNull(), 5000);
  }, 20_000);

  it("is posted when the person has changed it since", async () => {
    const { id, git } = await unanswered();
    git.posted.push({ body: "Looks fine", at: new Date() });
    await change(id, { summary: "On second thought" });
    // Whether the earlier one arrived makes no difference, so a lookup that fails doesn't either.
    git.find = async () => {
      throw new Error("offline");
    };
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
