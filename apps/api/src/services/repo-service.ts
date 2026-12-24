import { eq, and, isNull } from "drizzle-orm";
import { db } from "../db/client.js";
import { repos, users, workspaces } from "../db/schema.js";
import { encrypt, decrypt, ALG_AES_256_GCM_V1 } from "./secret-service.js";
import { normalizeRepoUrl, resolveRepoPlatform, type GitPlatformType } from "@optio/shared";

export interface RepoRecord {
  id: string;
  repoUrl: string;
  gitPlatform: string;
  workspaceId: string | null;
  fullName: string;
  defaultBranch: string;
  isPrivate: boolean;
  imagePreset: string | null;
  extraPackages: string | null;
  setupCommands: string | null;
  worktreeSetup: typeof repos.$inferSelect.worktreeSetup;
  customDockerfile: string | null;
  autoMerge: boolean;
  /** When / by whom "merge automatically" was confirmed (shared work/auto-merge.ts). */
  autoMergeConfirmedAt?: Date | null;
  autoMergeConfirmedBy?: string | null;
  cautiousMode: boolean;
  defaultAgentType: string;
  promptTemplateOverride: string | null;
  claudeModel: string | null;
  claudeContextWindow: string | null;
  claudeThinking: boolean;
  claudeEffort: string | null;
  copilotModel: string | null;
  copilotEffort: string | null;
  opencodeModel: string | null;
  opencodeAgent: string | null;
  opencodeProvider: string | null;
  opencodeBaseUrl: string | null;
  cursorModel: string | null;
  geminiModel: string | null;
  geminiApprovalMode: string | null;
  maxTurnsCoding: number | null;
  maxTurnsReview: number | null;
  autoResume: boolean;
  planningModeEnabled: boolean;
  maxConcurrentTasks: number;
  maxPodInstances: number;
  maxAgentsPerPod: number;
  /** "repo" | "run"; null = the deployment's default (pod-isolation.ts). */
  podScope: "repo" | "run" | null;
  reviewEnabled: boolean;
  reviewTrigger: string | null;
  reviewPromptTemplate: string | null;
  /** "thorough" | "light"; null = the workspace's (review-defaults.ts). */
  reviewDepth?: string | null;
  testCommand: string | null;
  reviewAgentType: string | null;
  reviewModel: string | null;
  maxAutoResumes: number | null;
  externalReviewMode: string;
  externalReviewFilters: {
    skipDrafts?: boolean;
    skipOptioAuthored?: boolean;
    includeAuthors?: string[];
    excludeAuthors?: string[];
    includeLabels?: string[];
    excludeLabels?: string[];
  } | null;
  externalReviewWaitForCi: boolean;
  slackWebhookUrl: string | null;
  slackChannel: string | null;
  slackNotifyOn: string[] | null;
  slackEnabled: boolean;
  networkPolicy: string;
  secretProxy: boolean;
  offPeakOnly: boolean;
  cpuRequest: string | null;
  cpuLimit: string | null;
  memoryRequest: string | null;
  memoryLimit: string | null;
  dockerInDocker: boolean;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Decrypt the encrypted Slack webhook URL from a raw DB row and map to RepoRecord shape.
 */
function decryptRepoRow(row: typeof repos.$inferSelect): RepoRecord {
  let slackWebhookUrl: string | null = null;
  if (row.encryptedSlackWebhookUrl && row.slackWebhookUrlIv && row.slackWebhookUrlAuthTag) {
    const aad = Buffer.from(`repo:${row.id}:slackWebhookUrl`);
    slackWebhookUrl = decrypt(
      {
        alg: row.slackWebhookUrlAlg ?? ALG_AES_256_GCM_V1,
        iv: row.slackWebhookUrlIv,
        ciphertext: row.encryptedSlackWebhookUrl,
        authTag: row.slackWebhookUrlAuthTag,
      },
      aad,
      `repo ${row.id} slackWebhookUrl`,
    );
  }
  const {
    encryptedSlackWebhookUrl: _e,
    slackWebhookUrlIv: _iv,
    slackWebhookUrlAuthTag: _tag,
    slackWebhookUrlAlg: _alg,
    ...rest
  } = row;
  return { ...rest, slackWebhookUrl };
}

export async function listRepos(workspaceId?: string | null): Promise<RepoRecord[]> {
  const rows = workspaceId
    ? await db.select().from(repos).where(eq(repos.workspaceId, workspaceId))
    : await db.select().from(repos);
  return rows.map(decryptRepoRow);
}

export async function getRepo(id: string): Promise<RepoRecord | null> {
  const [repo] = await db.select().from(repos).where(eq(repos.id, id));
  if (!repo) return null;
  return decryptRepoRow(repo);
}

export async function getDefaultWorkspaceId(): Promise<string | null> {
  const [ws] = await db
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(eq(workspaces.slug, "default"));
  return ws?.id ?? null;
}

export async function getRepoByUrl(
  repoUrl: string,
  workspaceId?: string | null,
): Promise<RepoRecord | null> {
  const normalized = normalizeRepoUrl(repoUrl);
  const conditions = [eq(repos.repoUrl, normalized)];
  if (workspaceId) {
    conditions.push(eq(repos.workspaceId, workspaceId));
  } else {
    // When no workspace is specified, try the default workspace first,
    // then fall back to any repo with a NULL workspace_id
    const defaultWsId = await getDefaultWorkspaceId();
    if (defaultWsId) {
      const [repo] = await db
        .select()
        .from(repos)
        .where(and(eq(repos.repoUrl, normalized), eq(repos.workspaceId, defaultWsId)));
      if (repo) return decryptRepoRow(repo);
    }
    conditions.push(isNull(repos.workspaceId));
  }
  const [repo] = await db
    .select()
    .from(repos)
    .where(and(...conditions));
  if (!repo) return null;
  return decryptRepoRow(repo);
}

/**
 * The repo row for a URL when exactly one workspace registered it. Only for
 * a deployment-wide ticket provider (one with no workspace of its own), whose
 * tickets follow the repo; a provider with a workspace reads that
 * workspace's row (`getRepoByUrl(url, workspaceId)`).
 */
export async function getUniqueRepoByUrl(repoUrl: string): Promise<RepoRecord | null> {
  const matches = await db
    .select()
    .from(repos)
    .where(eq(repos.repoUrl, normalizeRepoUrl(repoUrl)));
  return matches.length === 1 ? decryptRepoRow(matches[0]) : null;
}

export async function createRepo(data: {
  repoUrl: string;
  fullName: string;
  defaultBranch?: string;
  isPrivate?: boolean;
  workspaceId?: string | null;
  /** The platform the person chose; a known host's own platform wins over it. */
  gitPlatform?: GitPlatformType;
}): Promise<RepoRecord> {
  // Ensure repos always have a workspace assigned — prevents NULL workspace_id
  // rows which bypass the (repo_url, workspace_id) unique constraint
  const workspaceId = data.workspaceId || (await getDefaultWorkspaceId()) || undefined;

  const gitPlatform = resolveRepoPlatform(data.repoUrl, data.gitPlatform) ?? "github";

  const [repo] = await db
    .insert(repos)
    .values({
      repoUrl: normalizeRepoUrl(data.repoUrl),
      gitPlatform,
      fullName: data.fullName,
      defaultBranch: data.defaultBranch ?? "main",
      isPrivate: data.isPrivate ?? false,
      workspaceId,
    })
    .onConflictDoUpdate({
      target: [repos.repoUrl, repos.workspaceId],
      set: {
        gitPlatform,
        fullName: data.fullName,
        defaultBranch: data.defaultBranch ?? "main",
        isPrivate: data.isPrivate ?? false,
        updatedAt: new Date(),
      },
    })
    .returning();
  return decryptRepoRow(repo);
}

/** The name the repo page shows for who confirmed automatic merging; null when unknown. */
export async function autoMergeConfirmerName(
  userId: string | null | undefined,
): Promise<string | null> {
  if (!userId) return null;
  const [row] = await db
    .select({ displayName: users.displayName, email: users.email })
    .from(users)
    .where(eq(users.id, userId));
  return row ? row.displayName || row.email : null;
}

export async function updateRepo(
  id: string,
  data: {
    imagePreset?: string;
    extraPackages?: string;
    setupCommands?: string;
    worktreeSetup?: RepoRecord["worktreeSetup"];
    customDockerfile?: string | null;
    autoMerge?: boolean;
    autoMergeConfirmedAt?: Date | null;
    autoMergeConfirmedBy?: string | null;
    defaultAgentType?: string;
    promptTemplateOverride?: string | null;
    defaultBranch?: string;
    claudeModel?: string;
    claudeContextWindow?: string;
    claudeThinking?: boolean;
    claudeEffort?: string;
    openclawModel?: string | null;
    openclawAgent?: string | null;
    maxTurnsCoding?: number;
    maxTurnsReview?: number;
    autoResume?: boolean;
    maxConcurrentTasks?: number;
    maxPodInstances?: number;
    maxAgentsPerPod?: number;
    podScope?: "repo" | "run" | null;
    reviewEnabled?: boolean;
    reviewTrigger?: string;
    reviewPromptTemplate?: string | null;
    reviewDepth?: "thorough" | "light" | null;
    testCommand?: string;
    reviewAgentType?: string | null;
    reviewModel?: string | null;
    externalReviewMode?: string;
    externalReviewFilters?: {
      skipDrafts?: boolean;
      skipOptioAuthored?: boolean;
      includeAuthors?: string[];
      excludeAuthors?: string[];
      includeLabels?: string[];
      excludeLabels?: string[];
    } | null;
    externalReviewWaitForCi?: boolean;
    slackWebhookUrl?: string | null;
    slackChannel?: string | null;
    slackNotifyOn?: string[];
    slackEnabled?: boolean;
    networkPolicy?: string;
    secretProxy?: boolean;
    offPeakOnly?: boolean;
    cpuRequest?: string | null;
    cpuLimit?: string | null;
    memoryRequest?: string | null;
    memoryLimit?: string | null;
    dockerInDocker?: boolean;
  },
): Promise<RepoRecord | null> {
  // Extract slackWebhookUrl for encryption; pass everything else through
  const { slackWebhookUrl, ...restData } = data;
  const setData: Record<string, unknown> = { ...restData, updatedAt: new Date() };
  // Merging off clears its confirmation (shared work/auto-merge.ts), so
  // turning it on again (by any writer, the config apply included) needs a
  // new one.
  if (restData.autoMerge === false) {
    setData.autoMergeConfirmedAt = null;
    setData.autoMergeConfirmedBy = null;
  }

  if (slackWebhookUrl !== undefined) {
    if (slackWebhookUrl === null) {
      setData.encryptedSlackWebhookUrl = null;
      setData.slackWebhookUrlIv = null;
      setData.slackWebhookUrlAuthTag = null;
    } else {
      const aad = Buffer.from(`repo:${id}:slackWebhookUrl`);
      const blob = encrypt(slackWebhookUrl, aad);
      setData.encryptedSlackWebhookUrl = blob.ciphertext;
      setData.slackWebhookUrlIv = blob.iv;
      setData.slackWebhookUrlAuthTag = blob.authTag;
      setData.slackWebhookUrlAlg = blob.alg;
    }
  }

  const [repo] = await db.update(repos).set(setData).where(eq(repos.id, id)).returning();
  if (!repo) return null;
  return decryptRepoRow(repo);
}

export async function deleteRepo(id: string): Promise<void> {
  // Look up the repo URL before deletion for PVC cleanup
  const repo = await getRepo(id);
  if (repo) {
    try {
      const { cleanupCachePvcsForRepo, cleanupHomePvcsForRepo } =
        await import("./shared-directory-service.js");
      await cleanupCachePvcsForRepo(repo.repoUrl);
      await cleanupHomePvcsForRepo(repo.repoUrl);
    } catch {
      // PVC cleanup is best-effort — don't block repo deletion
    }
  }
  await db.delete(repos).where(eq(repos.id, id));
}

/**
 * The branch work on `repoUrl` starts from when none was given: the repo's
 * configured default branch, or "main" for a repo Optio does not know. A
 * repo whose default is `master` must never get `main` (#643): the pod's
 * clone of `origin/main` fails and the task dies in a crash loop.
 */
export async function repoDefaultBranch(
  repoUrl: string,
  workspaceId?: string | null,
): Promise<string> {
  const repo = await getRepoByUrl(repoUrl, workspaceId).catch(() => null);
  return repo?.defaultBranch?.trim() || "main";
}
