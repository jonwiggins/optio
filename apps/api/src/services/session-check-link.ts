import {
  collectWorkLinks,
  normalizeRepoUrl,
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
} from "../db/schema.js";
import { isAuthDisabled } from "./oauth/index.js";

/**
 * A Work link can name a private repository absent from the deployment's
 * catalog. Reuse only the exact badge on an unowned, unscoped session.
 * Never pass the caller's URL to a credential resolver on this path.
 */
export async function sessionCheckLink(sessionId: string, prUrl: string): Promise<WorkLink | null> {
  if (!isAuthDisabled()) return null;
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

  // The normal resolver already checked Default and unscoped registrations.
  // A registration belonging only to another workspace stays unavailable.
  const [registered] = await db
    .select({ id: repos.id })
    .from(repos)
    .where(inArray(repos.repoUrl, [repoUrl, `${repoUrl}.git`]))
    .limit(1);
  if (registered) return null;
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
