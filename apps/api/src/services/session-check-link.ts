import {
  collectWorkLinks,
  normalizeRepoUrl,
  parseRepoUrl,
  workLinkFromUrl,
  workLinkIdentity,
  type WorkLink,
} from "@optio/shared";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { db } from "../db/client.js";
import {
  interactiveSessions,
  localHosts,
  localTerminals,
  repos,
  sessionPrs,
  taskPrs,
  tasks,
  workspaces,
} from "../db/schema.js";
import { isPromptPruned } from "./pruned-run.js";
import { isAuthDisabled } from "./oauth/index.js";

export type CheckSource = { prUrl: string; sessionId?: string; taskId?: string };

/** A task's primary PR and its detection record must both name this exact repository and PR. */
async function taskCheckLink(
  taskId: string,
  prUrl: string,
  repoUrl: string,
  number: number,
): Promise<WorkLink | null> {
  const [task] = await db
    .select({
      url: taskPrs.url,
      runTarget: tasks.runTarget,
      metadata: tasks.metadata,
      localDir: tasks.localDir,
      dirs: localHosts.dirs,
    })
    .from(tasks)
    .innerJoin(
      taskPrs,
      and(
        eq(taskPrs.taskId, tasks.id),
        eq(taskPrs.url, tasks.prUrl),
        eq(taskPrs.number, tasks.prNumber),
        eq(taskPrs.repoUrl, tasks.repoUrl),
        inArray(taskPrs.source, ["branch", "tool_call"]),
      ),
    )
    .leftJoin(localHosts, eq(localHosts.id, tasks.localHostId))
    .where(
      and(
        eq(tasks.id, taskId),
        eq(tasks.taskType, "coding"),
        eq(tasks.prUrl, prUrl),
        eq(tasks.prNumber, number),
        eq(tasks.repoUrl, repoUrl),
        isNull(tasks.ownerUserId),
        isNull(tasks.workspaceId),
        isNull(tasks.createdBy),
        isNull(localHosts.userId),
        isNull(localHosts.workspaceId),
      ),
    );
  if (!task || isPromptPruned(task)) return null;
  if (task.runTarget === "local") {
    if (!task.localDir || !task.dirs) return null;
    const { allowlistEntryFor } = await import("./local-run-service.js");
    const checkout = allowlistEntryFor({ dirs: task.dirs }, task.localDir);
    if (!checkout?.repoUrl || normalizeRepoUrl(checkout.repoUrl) !== repoUrl) return null;
  } else if (task.runTarget !== "cluster") return null;
  return workLinkFromUrl(task.url);
}

/**
 * A Work link can name a private repository absent from the deployment's
 * catalog. Check the exact PR on an unowned, unscoped session or task.
 * Never pass the caller's URL to a credential resolver on this path.
 */
export async function sessionCheckLink(source: CheckSource): Promise<WorkLink | null> {
  const link = await savedCheckLink(source);
  if (!link) return null;
  const target = parseRepoUrl(link.url);
  if (target?.host !== "github.com" || target.platform !== "github") return null;

  // The registered lookup uses normalized URLs and can miss :443, /tree/main
  // or a query string. Match provider identities across all workspaces, using
  // the same eligible scopes as getRepoByUrl(url, null). Only a saved link
  // reaches this point, and no registration supplies credentials here.
  const registrations = await db
    .select({ repoUrl: repos.repoUrl, workspaceId: repos.workspaceId, slug: workspaces.slug })
    .from(repos)
    .leftJoin(workspaces, eq(repos.workspaceId, workspaces.id));
  let foreignMatch = false;
  for (const { repoUrl, workspaceId, slug } of registrations) {
    const repo = parseRepoUrl(repoUrl);
    if (repo?.host !== target.host) continue;
    if (
      githubName(repo.owner) !== target.owner.toLowerCase() ||
      githubName(repo.repo).replace(/\.git$/, "") !== target.repo.toLowerCase()
    )
      continue;
    if (workspaceId === null || slug === "default") return link;
    foreignMatch = true;
  }
  return foreignMatch ? null : link;
}

// GitHub names are case-insensitive. A URL may spell a letter as a percent escape.
function githubName(part: string): string {
  try {
    return decodeURIComponent(part).toLowerCase();
  } catch {
    return part.toLowerCase();
  }
}

async function savedCheckLink({ sessionId, taskId, prUrl }: CheckSource): Promise<WorkLink | null> {
  if (!isAuthDisabled() || (taskId && sessionId)) return null;
  const match = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/([1-9]\d*)$/.exec(prUrl);
  if (
    !match ||
    !Number.isSafeInteger(Number(match[3])) ||
    /\.git$/i.test(match[2]) ||
    [match[1], match[2]].some((part) => part === "." || part === "..")
  )
    return null;
  const target = workLinkFromUrl(prUrl);
  if (!target || target.url !== prUrl || target.kind !== "pr") return null;
  // GitHub paths and badge keys are case-insensitive. A .git suffix can
  // be stripped by a clone parser, so reject it in every case above.
  const repoUrl = normalizeRepoUrl(`https://github.com/${match[1]}/${match[2]}`);
  const key = workLinkIdentity(target);
  const find = (links: WorkLink[]) => {
    for (const row of links) {
      const link = workLinkFromUrl(row.url);
      if (
        link &&
        link.url === row.url &&
        link.provider === "github" &&
        workLinkIdentity(link) === key
      )
        return link;
    }
    return null;
  };

  if (taskId) return taskCheckLink(taskId, prUrl, repoUrl, Number(match[3]));
  if (!sessionId) return null;

  const [terminal] = await db
    .select({
      links: localTerminals.links,
      ticketUrl: localTerminals.ticketUrl,
      ticketSource: localTerminals.ticketSource,
      ticketExternalId: localTerminals.ticketExternalId,
    })
    .from(localTerminals)
    .innerJoin(localHosts, eq(localTerminals.hostId, localHosts.id))
    .where(
      and(
        eq(localTerminals.id, sessionId),
        isNull(localTerminals.userId),
        isNull(localTerminals.workspaceId),
        isNull(localTerminals.contentPrunedAt),
        isNull(localHosts.userId),
        isNull(localHosts.workspaceId),
      ),
    );
  if (terminal) return find(collectWorkLinks(terminal));

  const [session] = await db
    .select({ links: interactiveSessions.links })
    .from(interactiveSessions)
    .where(
      and(
        eq(interactiveSessions.id, sessionId),
        isNull(interactiveSessions.userId),
        isNull(interactiveSessions.workspaceId),
        eq(interactiveSessions.assistant, false),
      ),
    );
  if (!session) return null;
  const link = find(session.links);
  if (link) return link;
  const [tracked] = await db
    .select({ url: sessionPrs.prUrl })
    .from(sessionPrs)
    .where(
      and(
        eq(sessionPrs.sessionId, sessionId),
        eq(sessionPrs.prUrl, prUrl),
        eq(sessionPrs.prNumber, Number(match[3])),
      ),
    );
  return tracked ? workLinkFromUrl(tracked.url) : null;
}
