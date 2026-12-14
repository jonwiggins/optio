import { and, eq, isNotNull, or } from "drizzle-orm";
import {
  summarizeChecks,
  summarizeReviews,
  workLinkFromUrl,
  workLinkIdentity,
  type CICheck,
  type GitPlatform,
  type RepoIdentifier,
  type PrCheckDetails,
  type TicketSource,
  type WorkLink,
  type WorkLinkState,
  type WorkLinkStatus,
} from "@optio/shared";
import { getTicketProvider } from "@optio/ticket-providers";
import { db } from "../db/client.js";
import { ticketProviders } from "../db/schema.js";
import { logger } from "../logger.js";
import { isAuthDisabled } from "./oauth/index.js";
import { getRedisClient } from "./event-bus.js";
import { getGitPlatformForRepo } from "./git-token-service.js";
import type { CheckSource } from "./session-check-link.js";
import { publicPrChecks } from "./pr-checks.js";
import { retrieveSecret } from "./secret-service.js";

/**
 * Where the PRs and tickets a session's badges name stand, asked of their
 * hosts with the caller's own access (their GitHub / GitLab token, falling
 * back to the deployment's; the workspace's Linear / Jira provider) and
 * cached in Redis so a rail full of sessions polls each host once a minute,
 * not once per viewer per badge. A link the host cannot answer for (no
 * token, no access, no provider) is `state: null` and cached briefly, so a
 * private repo never turns into a request per render.
 */

/** Open things change; a merged / closed / done one is remembered longer. */
const TTL_LIVE_S = 60;
const TTL_SETTLED_S = 15 * 60;
const TTL_UNKNOWN_S = 2 * 60;
const CONCURRENCY = 4;

export interface WorkLinkStatusContext {
  userId?: string | null;
  workspaceId?: string | null;
}

/** The badge response stays summary-only. These rows never leave the cache via the URL batch endpoint. */
type CachedStatus = WorkLinkStatus & {
  snapshot?: (PrCheckDetails & { headSha: string }) | null;
};

function captureChecks(ctx: WorkLinkStatusContext, link: WorkLink): boolean {
  return !ctx.userId && !ctx.workspaceId && isAuthDisabled() && link.provider === "github";
}

function cacheKey(ctx: WorkLinkStatusContext, link: WorkLink): string {
  // Access differs per user (a private repo one person can see), so the
  // cache is per user; the organization's token answers for everyone else.
  return `optio:work-link-status:${ctx.workspaceId ?? "global"}:${ctx.userId ?? "org"}:${workLinkIdentity(link)}`;
}

function ttlFor(status: WorkLinkStatus): number {
  if (!status.state) return TTL_UNKNOWN_S;
  return status.state === "open" || status.state === "draft" || status.state === "in_progress"
    ? TTL_LIVE_S
    : TTL_SETTLED_S;
}

/** The repo a GitHub / GitLab link belongs to, and its number. */
function repoOf(link: WorkLink): { repoUrl: string; number: number } | null {
  const m = /^(https?:\/\/.+?)\/(?:pull|issues|-\/merge_requests|-\/issues)\/(\d+)$/.exec(link.url);
  if (!m) return null;
  return { repoUrl: m[1], number: Number(m[2]) };
}

function badgeSnapshot(headSha: string, checks: CICheck[]) {
  return {
    headSha,
    partial: true,
    checks: checks.slice(0, 100).map(({ name, status, conclusion }) => ({
      name: name.slice(0, 512),
      status: conclusion ?? status,
    })),
  };
}

async function prStatus(
  platform: GitPlatform,
  ri: RepoIdentifier,
  number: number,
  capture: boolean,
): Promise<Omit<CachedStatus, "url">> {
  const pr = await platform.getPullRequest(ri, number);
  const state: WorkLinkState = pr.merged
    ? "merged"
    : pr.state === "closed"
      ? "closed"
      : pr.draft
        ? "draft"
        : "open";
  if (state !== "open" && state !== "draft") return { state };
  const [checks, reviews] = await Promise.all([
    pr.headSha ? platform.getCIChecks(ri, pr.headSha).catch(() => null) : Promise.resolve(null),
    platform.getReviews(ri, number).catch(() => []),
  ]);
  const status: Omit<CachedStatus, "url"> = {
    state,
    checks: summarizeChecks(checks ?? []),
    review: summarizeReviews(reviews),
  };
  if (capture) {
    // Only the badge's names and verdicts, for the exact head it read. The
    // watcher can see fewer jobs than the registered repo detail endpoint.
    status.snapshot = checks ? badgeSnapshot(pr.headSha, checks) : null;
  }
  return status;
}

async function gitLinkStatus(
  link: WorkLink,
  ctx: WorkLinkStatusContext,
): Promise<Omit<CachedStatus, "url">> {
  const capture = captureChecks(ctx, link);
  const target = repoOf(link);
  if (!target) return { state: null };
  const { platform, ri } = await getGitPlatformForRepo(target.repoUrl, {
    userId: ctx.userId ?? undefined,
    workspaceId: ctx.workspaceId,
  });
  if (link.kind === "pr") return prStatus(platform, ri, target.number, capture);
  if (!platform.getIssue) return { state: null };
  const issue = await platform.getIssue(ri, target.number);
  // A bare `#N` on GitHub may be a PR; the issue endpoint says so.
  if (issue.isPullRequest) return prStatus(platform, ri, target.number, capture);
  return { state: issue.state === "closed" ? "done" : "open" };
}

/**
 * A provider for a ticket source that the asking workspace may use,
 * credentials merged in (as the ticket sweep does): one that belongs to that
 * workspace, or a deployment-wide one (no workspace of its own, see
 * `TicketRoute`), which answers for every workspace as all providers did
 * before they had one. Another workspace's provider is never used; only a
 * deployment with sign-in off (one tenant, callers have no workspace) may
 * use any. A provider whose workspace was deleted answers nobody.
 */
async function ticketProviderConfig(
  source: TicketSource,
  workspaceId: string | null | undefined,
  pick: (config: Record<string, unknown>) => boolean,
): Promise<Record<string, unknown> | null> {
  const usable = isAuthDisabled()
    ? or(isNotNull(ticketProviders.workspaceId), eq(ticketProviders.deploymentWide, true))
    : workspaceId
      ? or(eq(ticketProviders.workspaceId, workspaceId), eq(ticketProviders.deploymentWide, true))
      : eq(ticketProviders.deploymentWide, true);
  const rows = await db
    .select()
    .from(ticketProviders)
    .where(and(eq(ticketProviders.source, source), eq(ticketProviders.enabled, true), usable));
  for (const row of rows) {
    let config = { ...(row.config ?? {}) };
    try {
      config = {
        ...config,
        ...JSON.parse(await retrieveSecret(`ticket-provider:${row.id}`, "ticket-provider")),
      };
    } catch {
      // No stored credentials — the config may carry them.
    }
    if (pick(config)) return config;
  }
  return null;
}

async function ticketLinkStatus(
  link: WorkLink,
  ctx: WorkLinkStatusContext,
): Promise<Omit<WorkLinkStatus, "url">> {
  const source = link.provider as TicketSource;
  const host = (() => {
    try {
      return new URL(link.url).host.toLowerCase();
    } catch {
      return "";
    }
  })();
  const config = await ticketProviderConfig(source, ctx.workspaceId, (c) => {
    if (source !== "jira") return true;
    // A Jira key is only meaningful at the site the link points at.
    try {
      return new URL(String(c.baseUrl ?? "")).host.toLowerCase() === host;
    } catch {
      return false;
    }
  });
  if (!config) return { state: null };
  const provider = getTicketProvider(source);
  if (!provider.fetchTicketState) return { state: null };
  return { state: await provider.fetchTicketState(link.label, config) };
}

async function lookup(link: WorkLink, ctx: WorkLinkStatusContext): Promise<CachedStatus> {
  try {
    const status =
      link.provider === "github" || link.provider === "gitlab"
        ? await gitLinkStatus(link, ctx)
        : await ticketLinkStatus(link, ctx);
    return { url: link.url, ...status };
  } catch (err) {
    logger.debug({ err, url: link.url }, "[work-links] status lookup failed");
    return { url: link.url, state: null };
  }
}

/** Run `fn` over `items` with at most `limit` in flight. */
async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    }),
  );
  return out;
}

/**
 * The status of each URL, keyed by the URL as given. URLs that name no PR /
 * ticket are left out; the rest always answer (with `state: null` when the
 * host could not be asked).
 */
export async function getWorkLinkStatuses(
  urls: string[],
  ctx: WorkLinkStatusContext,
): Promise<WorkLinkStatus[]> {
  return (await readStatuses(urls, ctx)).map(({ snapshot: _snapshot, ...badge }) => badge);
}

/** On expansion, read individual jobs with the same access as the verified badge. */
export async function getSessionLinkChecks(source: CheckSource) {
  const { sessionCheckLink } = await import("./session-check-link.js");
  const link = await sessionCheckLink(source);
  if (!link) return null;
  const target = repoOf(link);
  if (!target) return null;
  const ctx = { userId: null, workspaceId: null };
  const { platform, ri } = await getGitPlatformForRepo(target.repoUrl, {
    userId: undefined,
    workspaceId: null,
  });
  const key = workLinkIdentity(link);
  if (
    ri.host !== "github.com" ||
    ri.platform !== "github" ||
    `https://github.com/${ri.owner}/${ri.repo}`.toLowerCase() !== target.repoUrl.toLowerCase()
  )
    return null;

  // A merged or closed PR still has a head, even though its badge no longer polls CI.
  const pr = await platform.getPullRequest(ri, target.number);
  if (pr.number != null && pr.number !== target.number) return null;
  if (pr.url) {
    const confirmed = workLinkFromUrl(pr.url);
    if (
      !confirmed ||
      confirmed.kind !== "pr" ||
      confirmed.url !== pr.url ||
      workLinkIdentity(confirmed) !== key
    )
      return null;
  }
  if (!pr.headSha) throw new Error("No PR head");
  const details = await platform.getCheckDetails?.(ri, pr.headSha).catch(() => null);
  if (details) return publicPrChecks(ri, pr.headSha, details);

  // A partial result is useful when the token can only read the badge. Never
  // serve a previous commit's jobs after a push, even with a warm cache.
  const cached = await getRedisClient()
    .get(cacheKey(ctx, link))
    .catch(() => null);
  if (cached) {
    const { snapshot } = JSON.parse(cached) as CachedStatus;
    if (snapshot && snapshot.headSha === pr.headSha) return { ...snapshot, sessionSnapshot: true };
  }
  const checks = await platform.getCIChecks(ri, pr.headSha);
  return { ...badgeSnapshot(pr.headSha, checks), sessionSnapshot: true };
}

// Concurrent badge requests for the same viewer and PR share the provider read.
const inFlight = new Map<string, Promise<CachedStatus>>();

async function readStatuses(urls: string[], ctx: WorkLinkStatusContext): Promise<CachedStatus[]> {
  const links = new Map<string, WorkLink>();
  for (const url of urls) {
    const link = workLinkFromUrl(url);
    if (link && !links.has(url)) links.set(url, link);
  }
  if (links.size === 0) return [];

  const redis = getRedisClient();
  const entries = [...links.entries()];
  const cached = await Promise.all(
    entries.map(([, link]) => redis.get(cacheKey(ctx, link)).catch(() => null)),
  );

  const results: CachedStatus[] = [];
  const misses: [string, WorkLink][] = [];
  entries.forEach(([url, link], i) => {
    const hit = cached[i];
    if (hit) {
      try {
        results.push({ ...(JSON.parse(hit) as CachedStatus), url });
        return;
      } catch {
        // Fall through to a fresh lookup.
      }
    }
    misses.push([url, link]);
  });

  // The same PR under two URLs (`/issues/N` and `/pull/N`) is looked up once.
  const byIdentity = new Map<string, [string, WorkLink][]>();
  for (const miss of misses) {
    const id = workLinkIdentity(miss[1]);
    byIdentity.set(id, [...(byIdentity.get(id) ?? []), miss]);
  }
  const fresh = await mapLimit([...byIdentity.values()], CONCURRENCY, async (group) => {
    const [, link] = group[0];
    const key = cacheKey(ctx, link);
    let read = inFlight.get(key);
    if (!read) {
      read = lookup(link, ctx)
        .then(async (status) => {
          const { url: _url, ...body } = status;
          await redis.set(key, JSON.stringify(body), "EX", ttlFor(status)).catch(() => undefined);
          return status;
        })
        .finally(() => inFlight.delete(key));
      inFlight.set(key, read);
    }
    const { url: _url, ...body } = await read;
    return group.map(([url]) => ({ ...body, url }));
  });
  for (const statuses of fresh) results.push(...statuses);
  return results;
}
