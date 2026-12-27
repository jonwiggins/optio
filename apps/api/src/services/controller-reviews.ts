import { errorMessage } from "../utils/log-errors.js";
import { auditEvent } from "./audit.js";
import { and, eq } from "drizzle-orm";
import {
  normalizeRepoUrl,
  parsePrUrl,
  type PrReviewVerdict,
  type PrReviewFileComment,
} from "@optio/shared";
import { reviewControllerGrant, type ControllerPrincipal } from "./controller-auth.js";
import { ControllerError, requireReviewWorkspace, tenant } from "./controller-access.js";
import { getControllerWork, pausing } from "./controller-service.js";
import { isAPersons, startMembers, unlessTouched } from "./agent-teams.js";
import { runAsPerson } from "./agent-team-person.js";
import { actsAlone, mayChange, mayEnd, mayRun } from "./agent-team-reach.js";
import { db } from "../db/client.js";
import { repos, prReviewChatMessages } from "../db/schema.js";
import * as reviews from "./pr-review-service.js";
import { agentMergeBlocker } from "./auto-merge-guard.js";
import { mergeConfirmationRequired } from "./deployment-settings.js";

/** `may`: what is about to be done to it. An agent on its own may only have a person's run again. */
async function reviewTarget(p: ControllerPrincipal, id: string, may?: typeof mayChange) {
  const work = await getControllerWork(p, id);
  if (work.kind !== "review") throw new ControllerError(400, "Use a review id");
  if (may) {
    requireReviewWorkspace(p);
    await may(p, work.data);
  }
  return work.data;
}
/** Running a review again replaces its draft, so not over one a person has worked on. */
async function requireNoDraft(p: ControllerPrincipal, row: reviews.PrReview) {
  if (row.userEngaged && ["ready", "stale"].includes(row.state) && (await actsAlone(p)))
    throw new ControllerError(
      409,
      "A person has worked on this review and hasn't submitted it. Ask them before it runs again.",
    );
}
export async function createControllerReview(p: ControllerPrincipal, prUrl: string) {
  requireReviewWorkspace(p);
  const parsed = parsePrUrl(prUrl);
  if (!parsed) throw new ControllerError(400, "Invalid PR URL");
  const repoUrl = normalizeRepoUrl(`https://${parsed.host}/${parsed.owner}/${parsed.repo}`);
  const [repo] = await db
    .select()
    .from(repos)
    .where(and(eq(repos.repoUrl, repoUrl), tenant(repos.workspaceId, p.actor.workspaceId)));
  if (!repo) throw new ControllerError(404, "Repository not found in this workspace");
  const found = p.run ? await reviews.findReviewByUrl(prUrl) : undefined;
  const before = found?.workspaceId === p.actor.workspaceId ? found : undefined;
  if (before) await requireNoDraft(p, before);
  const theirs = !!before && (await isAPersons(before.id));
  // Asked for by an agent, a review the repo started by itself goes on doing that.
  const origin = before && (await actsAlone(p)) ? (before.origin as "auto" | "manual") : undefined;
  const launch = (runId?: string) =>
    reviews.launchPrReview({
      prUrl,
      workspaceId: p.actor.workspaceId ?? undefined,
      createdBy: p.actor.userId ?? undefined,
      expectedWorkspaceId: p.actor.workspaceId,
      runId,
      origin,
    });
  try {
    let result: Awaited<ReturnType<typeof launch>>;
    if (p.run) {
      const [started] = await startMembers(p, [
        {
          kind: "pr-review",
          name: `Review of ${parsed.owner}/${parsed.repo}#${parsed.prNumber}`,
          role: "Reviewer",
          goal: `Review ${prUrl}`,
          lifetime: "finite",
          again: before?.id,
          create: async ({ id }) => {
            const made = await launch(id);
            // Somebody else's, started since.
            const raced = !before && "raced" in made;
            return { runId: made.review.id, theirs: theirs || raced, result: made };
          },
        },
      ]);
      if (!started.ok) throw started.error;
      result = started.result as typeof result;
    } else result = await launch();
    return {
      id: result.review.id,
      state: result.review.state,
      href: `/reviews/${result.review.id}`,
    };
  } catch (err) {
    if (err instanceof reviews.ReviewScopeError) throw new ControllerError(409, err.message);
    throw err;
  }
}
/** Another run of a review: it counts for the team of the agent that asked for it. */
async function reviewAgain(p: ControllerPrincipal, id: string, goal: string, chat?: string) {
  const user = p.actor.userId ?? undefined;
  // Only a person taking it up ends the repo's automatic reviews of it.
  const engages = !(await actsAlone(p));
  const theirs = await isAPersons(id);
  const run = async (runId?: string) => {
    if (!chat) return (await reviews.reReview(id, user, runId, engages)).run;
    return reviews.postReviewChat({
      prReviewId: id,
      message: chat,
      userId: user,
      controllerGrant: user ? undefined : reviewControllerGrant(p),
      runId,
      engages,
    });
  };
  if (!p.run) {
    await runAsPerson([id], run);
    return;
  }
  const [started] = await startMembers(p, [
    {
      kind: "pr-review",
      name: chat ? "Review follow-up" : "Another review",
      role: "Reviewer",
      goal,
      lifetime: "finite",
      theirs,
      again: id,
      create: async ({ id: runId }) => ({ runId: id, result: await run(runId) }),
    },
  ]);
  if (!started.ok) throw started.error;
}
export async function updateControllerReview(
  p: ControllerPrincipal,
  id: string,
  updates: {
    summary?: string | null;
    verdict?: PrReviewVerdict | null;
    fileComments?: PrReviewFileComment[] | null;
  },
) {
  const row = await reviewTarget(p, id, mayChange);
  if (!["ready", "stale"].includes(row.state))
    throw new ControllerError(409, `Cannot edit review in ${row.state} state`);
  await pausing(p, id, (within) => within((tx) => reviews.updatePrReviewDraft(id, updates, tx)));
  return { id, updated: true, href: `/reviews/${id}` };
}
export async function controlControllerReview(
  p: ControllerPrincipal,
  id: string,
  action: "cancel" | "rereview" | "submit",
) {
  const may = { cancel: mayEnd, rereview: mayRun, submit: mayChange }[action];
  const row = await reviewTarget(p, id, may);
  if (action === "submit") {
    if (!["ready", "stale"].includes(row.state))
      throw new ControllerError(409, `Cannot submit review in ${row.state} state`);
    const result = await reviews
      .submitReview(
        id,
        p.actor.userId ?? undefined,
        (await actsAlone(p)) ? { by: "agent", within: unlessTouched(id) } : {},
      )
      .catch((err) => {
        throw err instanceof reviews.ReviewSubmitError
          ? new ControllerError(409, err.message)
          : err;
      });
    return { id, state: result.review.state, reviewUrl: result.reviewUrl };
  }
  if (action === "cancel") await reviews.setControlIntent(id, action);
  // A person's API key asks as it always has: the reconciler starts the run.
  else if (!p.run) await runAsPerson([id], () => reviews.setControlIntent(id, action));
  else {
    if (["reviewing", "queued"].includes(row.state))
      throw new ControllerError(409, "This review is already running");
    await requireNoDraft(p, row);
    await reviewAgain(p, id, `Review ${row.prUrl} again`);
  }
  return { id, action, accepted: true };
}
export async function controllerReviewChat(
  p: ControllerPrincipal,
  id: string,
  limit: number,
  offset: number,
) {
  await reviewTarget(p, id);
  const rows = await db
    .select()
    .from(prReviewChatMessages)
    .where(eq(prReviewChatMessages.prReviewId, id))
    .orderBy(prReviewChatMessages.createdAt, prReviewChatMessages.id)
    .limit(limit + 1)
    .offset(offset);
  return {
    messages: rows.slice(0, limit).map((r) => ({
      id: r.id,
      role: r.role,
      content: r.content.slice(0, 8000),
      truncated: r.content.length > 8000,
      createdAt: r.createdAt,
    })),
    nextOffset: rows.length > limit ? offset + limit : null,
  };
}
export async function sendControllerReviewMessage(
  p: ControllerPrincipal,
  id: string,
  message: string,
) {
  const row = await reviewTarget(p, id, mayChange);
  if (["reviewing", "waiting_ci", "queued"].includes(row.state))
    throw new ControllerError(409, "Wait for the review to finish before sending a message");
  const controllerGrant = p.actor.userId ? undefined : reviewControllerGrant(p);
  if (!p.actor.userId && !controllerGrant)
    throw new ControllerError(
      403,
      "Review chat requires an authenticated workspace member or active organization run.",
    );
  await reviewAgain(p, id, message, message);
  return { id, accepted: true, href: `/reviews/${id}` };
}
export async function controllerPrStatus(p: ControllerPrincipal, id: string) {
  const row = await reviewTarget(p, id);
  return reviews.getPrStatus(row.prUrl, { credentialsWorkspaceId: row.workspaceId ?? null });
}

export async function mergeControllerPr(
  p: ControllerPrincipal,
  id: string,
  mergeMethod: "merge" | "squash" | "rebase",
) {
  requireReviewWorkspace(p);
  const work = await getControllerWork(p, id);
  await mayRun(p, work.data);
  const prUrl = work.kind === "review" || work.kind === "run" ? work.data.prUrl : null;
  if (!prUrl) throw new ControllerError(400, "This work has no pull request");
  // While the deployment's merge confirmation is on, a person merges; an
  // agent run's own token doesn't (auto-merge-guard.ts).
  const agentMerge = (await mergeConfirmationRequired()) ? agentMergeBlocker(p) : null;
  const audit = { via: "mcp", prUrl, mergeMethod, id, runId: p.run?.id, agentId: p.run?.agentId };
  const record = (action: string, success: boolean, reason?: string) =>
    void auditEvent({
      action,
      userId: p.actor.userId,
      workspaceId: p.actor.workspaceId,
      clientIp: null,
      success,
      details: { ...audit, reason },
    });
  if (agentMerge) {
    record("pr.merge", false, "agent_merge_refused");
    throw new ControllerError(403, agentMerge);
  }
  try {
    const merged = await reviews.mergePr({
      prUrl,
      mergeMethod,
      userId: p.actor.userId ?? undefined,
      workspaceId: p.actor.workspaceId,
      credentialsWorkspaceId: work.data.workspaceId ?? null,
    });
    record("pr.merge", true);
    return merged;
  } catch (err) {
    record("pr.merge", false, errorMessage(err));
    throw err;
  }
}
