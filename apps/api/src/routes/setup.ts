import { errorText } from "../utils/log-errors.js";
import { githubRepoApiUrl } from "../services/git-platform/github-url.js";
import { parseRepoUrl as parsePlatformRepoUrl, resolveRepoPlatform } from "@optio/shared";
import { getGitToken, isTrustedGitHost } from "../services/git-token-service.js";
import { scopeToRepo } from "../services/shared-git-token-policy.js";
import { createGitPlatform } from "../services/git-platform/index.js";
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { parseRepoUrl } from "@optio/shared";
import { checkRuntimeHealth } from "../services/container-service.js";
import { listSecrets, retrieveSecret } from "../services/secret-service.js";
import { isSubscriptionAvailable } from "../services/auth-service.js";
import { isGitHubAppConfigured, getInstallationToken } from "../services/github-app-service.js";
import { isAuthDisabled } from "../services/oauth/index.js";
import { ErrorResponseSchema } from "../schemas/common.js";
import { guardedFetch } from "../utils/outbound-url.js";
import { featureAllows } from "@optio/shared";
import { requireDeploymentAdmin } from "../plugins/auth.js";

const tokenSchema = z.object({ token: z.string().min(1) }).describe("Body with a required token");
const gitlabTokenSchema = z
  .object({
    token: z.string().min(1),
    host: z
      .string()
      .optional()
      .describe("Optional self-hosted GitLab host; defaults to gitlab.com"),
  })
  .describe("GitLab token + optional host");
const awsCredentialsSchema = z
  .object({
    accessKeyId: z.string().min(1),
    secretAccessKey: z.string().min(1),
    sessionToken: z.string().optional(),
    region: z.string().min(1),
  })
  .describe("AWS credentials + region for CodeCommit access");
const keySchema = z.object({ key: z.string().min(1) }).describe("Body with a required API key");
const reposBodySchema = z
  .object({
    token: z
      .string()
      .optional()
      .describe("Optional GitHub PAT; if omitted uses the installed GitHub App"),
  })
  .describe("Body for listing the authenticated user's GitHub repos");
const validateRepoSchema = z
  .object({
    repoUrl: z.string().min(1),
    token: z.string().optional(),
    gitPlatform: z.enum(["github", "gitlab", "codecommit"]).optional(),
  })
  .describe("Body for validating access to a specific repo URL");

const ValidationResultSchema = z
  .object({
    valid: z.boolean(),
    error: z.string().optional(),
    user: z.object({ login: z.string(), name: z.string() }).optional(),
  })
  .passthrough()
  .describe("Result of an upstream credential probe");

const SetupStatusStepsSchema = z.record(z.object({ done: z.boolean(), label: z.string() }));

const SetupStatusResponseSchema = z
  .object({
    isSetUp: z.boolean(),
    steps: SetupStatusStepsSchema,
  })
  .describe("Initial setup progress summary — setup admin only (GET /api/setup/steps)");

/**
 * Public payload of GET /api/setup/status: only whether setup completed.
 * The per-integration credential flags are deliberately NOT public — they
 * are served by the admin-gated GET /api/setup/steps (SetupStatusResponseSchema).
 */
const SetupStatusPublicResponseSchema = z
  .object({
    isSetUp: z.boolean(),
  })
  .describe("Whether initial setup has completed (public; no credential detail)");

const ReposListResponseSchema = z
  .object({
    repos: z.array(z.unknown()),
    error: z.string().optional(),
  })
  .describe("List of the authenticated user's repos, from the git provider");

const SETUP_POST_RATE_LIMIT = {
  max: 5,
  timeWindow: "15 minutes",
};

const SETUP_STATUS_RATE_LIMIT = {
  max: 20,
  timeWindow: "1 minute",
};

const requireSetupAdmin = async (req: FastifyRequest, reply: FastifyReply) => {
  if (isAuthDisabled()) return;
  if (!req.user) return reply.status(401).send({ error: "Authentication required" });
  if (req.user.workspaceRole !== "admin") {
    return reply.status(403).send({
      error: "Admin role required for setup operations",
    });
  }
};

function sanitizeError(err: unknown): string {
  if (process.env.NODE_ENV !== "production") return errorText(err);
  return "An unexpected error occurred";
}

/**
 * Shared computation behind both setup-status endpoints. The public
 * /api/setup/status returns only `isSetUp`; the per-step credential flags are
 * served exclusively by the admin-gated /api/setup/steps, so an
 * unauthenticated caller cannot enumerate which credential integrations are
 * configured. Path-based infrastructure blocks cannot be relied on for this:
 * HTTP routers match raw request paths, so percent-encoded variants of the
 * path reach the same handler — the payload itself must be split.
 *
 * Mode detection infers from the set of stored secret names rather than
 * decrypting workspace-scoped secrets: the AAD binding
 * (`name|scope|workspaceId`, see #319) requires the caller's workspaceId,
 * which the public endpoint does not have. Inferring from names avoids that
 * read-after-write asymmetry and keeps both endpoints consistent.
 */
async function computeSetupStatus(): Promise<z.infer<typeof SetupStatusResponseSchema>> {
  const secrets = await listSecrets();
  const secretNames = secrets.map((s) => s.name);

  const hasAnthropicKey = secretNames.includes("ANTHROPIC_API_KEY");
  const hasOpenAIKey = secretNames.includes("OPENAI_API_KEY");
  // Without GitHub offered (OPTIO_GIT_PLATFORMS) only GITLAB_TOKEN counts.
  const hasGitToken =
    (featureAllows("gitPlatforms", "github") &&
      (secretNames.includes("GITHUB_TOKEN") || isGitHubAppConfigured())) ||
    (featureAllows("gitPlatforms", "gitlab") && secretNames.includes("GITLAB_TOKEN"));

  const usingSubscription = isSubscriptionAvailable();
  const hasOauthToken = secretNames.includes("CLAUDE_CODE_OAUTH_TOKEN");
  // Claude Vertex AI is detected by Claude-specific GCP project secret
  const hasClaudeVertexAi = secretNames.includes("CLAUDE_VERTEX_PROJECT_ID");

  const hasCopilotToken = secretNames.includes("COPILOT_GITHUB_TOKEN");

  const hasOpencodeBaseUrl = secretNames.includes("OPENCODE_DEFAULT_BASE_URL");
  // An OpenCode Zen / Go key signs OpenCode in by itself (the wizard's
  // "Use OpenCode Zen / Go API key" option stores nothing else).
  const hasOpencodeKey = secretNames.includes("OPENCODE_API_KEY");
  const opencodeConfigured =
    hasAnthropicKey || hasOpenAIKey || hasOpencodeKey || hasOpencodeBaseUrl;

  const hasGeminiKey = secretNames.includes("GEMINI_API_KEY");
  // Vertex AI mode is signaled by GOOGLE_CLOUD_PROJECT (written by the
  // wizard alongside GEMINI_AUTH_MODE="vertex-ai") — distinct from API
  // key mode.
  const hasGeminiVertexAi = secretNames.includes("GOOGLE_CLOUD_PROJECT");

  const hasCursorKey = secretNames.includes("CURSOR_API_KEY");

  const hasAnyAgentKey =
    hasAnthropicKey ||
    hasOpenAIKey ||
    usingSubscription ||
    hasOauthToken ||
    hasClaudeVertexAi ||
    hasCopilotToken ||
    hasGeminiKey ||
    hasGeminiVertexAi ||
    hasOpencodeKey ||
    hasOpencodeBaseUrl ||
    hasCursorKey;

  let runtimeHealthy = false;
  try {
    runtimeHealthy = await checkRuntimeHealth();
  } catch {
    /* non-critical */
  }

  // Runtime health is a separate step for the wizard; it must not gate
  // isSetUp, or a container-runtime blip traps users in the wizard.
  // Keep an already-configured installation reachable during migration.
  // Otherwise SetupCheck redirects everyone (including non-admins) away
  // from Settings and Local. The old URL is never a usable agent key.
  const legacyCodexSetup =
    secretNames.includes("CODEX_APP_SERVER_URL") && secretNames.includes("CODEX_AUTH_MODE");
  const isSetUp = (hasAnyAgentKey || legacyCodexSetup) && hasGitToken;

  return {
    isSetUp,
    steps: {
      runtime: { done: runtimeHealthy, label: "Container runtime" },
      gitToken: { done: hasGitToken, label: "Git provider token" },
      anthropicKey: {
        done: hasAnthropicKey || usingSubscription || hasOauthToken || hasClaudeVertexAi,
        label: "Claude credentials",
      },
      openaiKey: { done: hasOpenAIKey, label: "OpenAI API key" },
      copilotToken: { done: hasCopilotToken, label: "GitHub Copilot token" },
      opencodeConfigured: {
        done: opencodeConfigured,
        label: "OpenCode configured",
      },
      geminiKey: { done: hasGeminiKey || hasGeminiVertexAi, label: "Google Gemini API key" },
      cursorKey: { done: hasCursorKey, label: "Cursor API key" },
      anyAgentKey: { done: hasAnyAgentKey, label: "At least one agent API key" },
    },
  };
}

export async function setupRoutes(rawApp: FastifyInstance) {
  const app = rawApp.withTypeProvider<ZodTypeProvider>();

  app.get(
    "/api/setup/status",
    {
      config: { rateLimit: SETUP_STATUS_RATE_LIMIT },
      schema: {
        operationId: "getSetupStatus",
        summary: "Get initial setup status",
        description:
          "Return whether Optio has completed its initial setup. This endpoint is public — " +
          "the frontend polls it to decide whether to show the setup wizard. It deliberately " +
          "returns ONLY isSetUp: the per-step credential breakdown requires an authenticated " +
          "setup admin at GET /api/setup/steps.",
        tags: ["Setup & Settings"],
        security: [],
        response: { 200: SetupStatusPublicResponseSchema },
      },
    },
    async (_req, reply) => {
      const { isSetUp } = await computeSetupStatus();
      reply.send({ isSetUp });
    },
  );

  app.get(
    "/api/setup/steps",
    {
      config: { rateLimit: SETUP_STATUS_RATE_LIMIT },
      preHandler: [requireSetupAdmin],
      schema: {
        operationId: "getSetupSteps",
        summary: "Get detailed setup progress (setup admin only)",
        description:
          "Return the full initial-setup progress summary — isSetUp plus the per-step " +
          "breakdown (container runtime, git token, agent API keys, etc.). Requires an " +
          "authenticated workspace admin (requireSetupAdmin); unlike /api/setup/status this " +
          "route is not public, so the credential flags stay behind auth.",
        tags: ["Setup & Settings"],
        response: { 200: SetupStatusResponseSchema },
      },
    },
    async (_req, reply) => {
      reply.send(await computeSetupStatus());
    },
  );

  app.post(
    "/api/setup/validate/github-token",
    {
      config: { rateLimit: SETUP_POST_RATE_LIMIT },
      preHandler: [requireSetupAdmin],
      schema: {
        operationId: "validateGitHubToken",
        summary: "Validate a GitHub personal access token",
        description:
          "Probe `api.github.com/user` with the provided token to verify it " +
          "works. Rate limited to 5/15min per IP. Publicly accessible during " +
          "initial setup, admin-only afterward.",
        tags: ["Setup & Settings"],
        body: tokenSchema,
        response: { 200: ValidationResultSchema, 400: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const { token } = req.body;

      try {
        const res = await fetch("https://api.github.com/user", {
          headers: { Authorization: `Bearer ${token}`, "User-Agent": "Optio" },
        });
        if (!res.ok) {
          return reply.send({ valid: false, error: `GitHub returned ${res.status}` });
        }
        const user = (await res.json()) as { login: string; name: string | null };
        // GitHub returns `name: null` for accounts without a display name.
        reply.send({ valid: true, user: { login: user.login, name: user.name || user.login } });
      } catch (err) {
        app.log.error(err, "GitHub token validation failed");
        reply.send({ valid: false, error: sanitizeError(err) });
      }
    },
  );

  app.post(
    "/api/setup/validate/gitlab-token",
    {
      config: { rateLimit: SETUP_POST_RATE_LIMIT },
      preHandler: [requireSetupAdmin],
      schema: {
        operationId: "validateGitLabToken",
        summary: "Validate a GitLab token",
        description: "Probe GitLab's /user endpoint with the provided token and optional host.",
        tags: ["Setup & Settings"],
        body: gitlabTokenSchema,
        response: { 200: ValidationResultSchema, 400: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const { token, host } = req.body;
      const gitlabHost = host ?? "gitlab.com";
      try {
        // The host is typed by the person: vetted and pinned like any
        // outbound URL (utils/outbound-url.ts).
        const res = await guardedFetch(`https://${gitlabHost}/api/v4/user`, {
          headers: { Authorization: `Bearer ${token}`, "User-Agent": "Optio" },
          redirect: "error",
        });
        if (!res.ok) {
          return reply.send({ valid: false, error: `GitLab returned ${res.status}` });
        }
        const user = (await res.json()) as { username: string; name: string | null };
        reply.send({
          valid: true,
          user: { login: user.username, name: user.name || user.username },
        });
      } catch (err) {
        app.log.error(err, "GitLab token validation failed");
        reply.send({ valid: false, error: sanitizeError(err) });
      }
    },
  );

  app.post(
    "/api/setup/validate/aws-credentials",
    {
      config: { rateLimit: SETUP_POST_RATE_LIMIT },
      preHandler: [requireSetupAdmin],
      schema: {
        operationId: "validateAwsCredentials",
        summary: "Validate AWS credentials for CodeCommit",
        description:
          "Confirms the supplied AWS credentials by calling sts:GetCallerIdentity " +
          "and codecommit:ListRepositories in the given region.",
        tags: ["Setup & Settings"],
        body: awsCredentialsSchema,
        response: { 200: ValidationResultSchema, 400: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const { accessKeyId, secretAccessKey, sessionToken, region } = req.body;
      try {
        const { STSClient, GetCallerIdentityCommand } = await import("@aws-sdk/client-sts");
        const { CodeCommitClient: CC, ListRepositoriesCommand } =
          await import("@aws-sdk/client-codecommit");
        const credentials = {
          accessKeyId,
          secretAccessKey,
          ...(sessionToken ? { sessionToken } : {}),
        };
        const sts = new STSClient({ region, credentials });
        const id = await sts.send(new GetCallerIdentityCommand({}));
        const cc = new CC({ region, credentials });
        await cc.send(new ListRepositoriesCommand({}));
        reply.send({
          valid: true,
          user: {
            login: id.Arn ?? "aws",
            name: id.Account ? `AWS account ${id.Account}` : "AWS",
          },
        });
      } catch (err) {
        app.log.error(err, "AWS credential validation failed");
        reply.send({ valid: false, error: sanitizeError(err) });
      }
    },
  );

  app.post(
    "/api/setup/repos/codecommit",
    {
      config: { rateLimit: SETUP_POST_RATE_LIMIT },
      preHandler: [requireSetupAdmin],
      schema: {
        operationId: "listSetupCodeCommitRepos",
        summary: "List CodeCommit repositories for setup",
        description: "List CodeCommit repos in the given region accessible to the supplied creds.",
        tags: ["Setup & Settings"],
        body: awsCredentialsSchema,
        response: { 200: ReposListResponseSchema, 400: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const { accessKeyId, secretAccessKey, sessionToken, region } = req.body;
      try {
        const {
          CodeCommitClient: CC,
          ListRepositoriesCommand,
          GetRepositoryCommand,
        } = await import("@aws-sdk/client-codecommit");
        const credentials = {
          accessKeyId,
          secretAccessKey,
          ...(sessionToken ? { sessionToken } : {}),
        };
        const cc = new CC({ region, credentials });
        const list = await cc.send(new ListRepositoriesCommand({}));
        const names = (list.repositories ?? []).map((r) => r.repositoryName).filter(Boolean) as
          string[] | [];
        const details = await Promise.all(
          names.slice(0, 50).map((name) =>
            cc
              .send(new GetRepositoryCommand({ repositoryName: name }))
              .then((d) => d.repositoryMetadata)
              .catch(() => null),
          ),
        );
        const repos = details
          .filter((d): d is NonNullable<typeof d> => Boolean(d))
          .map((d) => ({
            fullName: d.repositoryName ?? "",
            cloneUrl:
              d.cloneUrlHttp ??
              `https://git-codecommit.${region}.amazonaws.com/v1/repos/${d.repositoryName}`,
            htmlUrl: `https://${region}.console.aws.amazon.com/codesuite/codecommit/repositories/${d.repositoryName}/browse`,
            defaultBranch: d.defaultBranch ?? "main",
            isPrivate: true,
            description: d.repositoryDescription ?? null,
            language: null,
            pushedAt: d.lastModifiedDate ? new Date(d.lastModifiedDate).toISOString() : "",
          }));
        reply.send({ repos });
      } catch (err) {
        app.log.error(err, "CodeCommit repo listing failed");
        reply.send({ repos: [], error: sanitizeError(err) });
      }
    },
  );

  app.post(
    "/api/setup/validate/anthropic-key",
    {
      config: { rateLimit: SETUP_POST_RATE_LIMIT },
      preHandler: [requireSetupAdmin],
      schema: {
        operationId: "validateAnthropicKey",
        summary: "Validate an Anthropic API key",
        description: "Probe Anthropic's /v1/models endpoint with the provided key.",
        tags: ["Setup & Settings"],
        body: keySchema,
        response: { 200: ValidationResultSchema, 400: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const { key } = req.body;

      try {
        const res = await fetch("https://api.anthropic.com/v1/models", {
          headers: {
            "x-api-key": key,
            "anthropic-version": "2023-06-01",
          },
        });
        if (res.ok) {
          reply.send({ valid: true });
        } else {
          const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
          reply.send({ valid: false, error: body.error?.message ?? `API returned ${res.status}` });
        }
      } catch (err) {
        app.log.error(err, "Anthropic key validation failed");
        reply.send({ valid: false, error: sanitizeError(err) });
      }
    },
  );

  app.post(
    "/api/setup/validate/copilot-token",
    {
      config: { rateLimit: SETUP_POST_RATE_LIMIT },
      preHandler: [requireSetupAdmin],
      schema: {
        operationId: "validateCopilotToken",
        summary: "Validate a GitHub Copilot token",
        description:
          "Probe GitHub's /user endpoint with the provided token. Classic " +
          "PATs (`ghp_*`) are rejected — Copilot CLI requires a fine-grained PAT.",
        tags: ["Setup & Settings"],
        body: tokenSchema,
        response: { 200: ValidationResultSchema, 400: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const { token } = req.body;

      if (token.startsWith("ghp_")) {
        return reply.send({
          valid: false,
          error:
            "Classic personal access tokens (ghp_) are not supported by Copilot. Use a fine-grained PAT with the Copilot Requests permission.",
        });
      }

      try {
        const res = await fetch("https://api.github.com/user", {
          headers: { Authorization: `Bearer ${token}`, "User-Agent": "Optio" },
        });
        if (!res.ok) {
          return reply.send({ valid: false, error: `GitHub returned ${res.status}` });
        }
        const user = (await res.json()) as { login: string; name: string | null };
        // GitHub returns `name: null` for accounts without a display name.
        reply.send({ valid: true, user: { login: user.login, name: user.name || user.login } });
      } catch (err) {
        app.log.error(err, "Copilot token validation failed");
        reply.send({ valid: false, error: sanitizeError(err) });
      }
    },
  );

  app.post(
    "/api/setup/validate/openai-key",
    {
      config: { rateLimit: SETUP_POST_RATE_LIMIT },
      preHandler: [requireSetupAdmin],
      schema: {
        operationId: "validateOpenAIKey",
        summary: "Validate an OpenAI API key",
        description: "Probe OpenAI's /v1/models endpoint with the provided key.",
        tags: ["Setup & Settings"],
        body: keySchema,
        response: { 200: ValidationResultSchema, 400: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const { key } = req.body;

      try {
        const res = await fetch("https://api.openai.com/v1/models", {
          headers: { Authorization: `Bearer ${key}` },
        });
        if (res.ok) {
          reply.send({ valid: true });
        } else {
          const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
          reply.send({ valid: false, error: body.error?.message ?? `API returned ${res.status}` });
        }
      } catch (err) {
        app.log.error(err, "OpenAI key validation failed");
        reply.send({ valid: false, error: sanitizeError(err) });
      }
    },
  );

  app.post(
    "/api/setup/validate/gemini-key",
    {
      config: { rateLimit: SETUP_POST_RATE_LIMIT },
      preHandler: [requireSetupAdmin],
      schema: {
        operationId: "validateGeminiKey",
        summary: "Validate a Google Gemini API key",
        description: "Probe Google's generativelanguage API with the provided key.",
        tags: ["Setup & Settings"],
        body: keySchema,
        response: { 200: ValidationResultSchema, 400: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const { key } = req.body;

      try {
        const res = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(key)}`,
        );
        if (res.ok) {
          reply.send({ valid: true });
        } else {
          const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
          reply.send({ valid: false, error: body.error?.message ?? `API returned ${res.status}` });
        }
      } catch (err) {
        app.log.error(err, "Gemini key validation failed");
        reply.send({ valid: false, error: sanitizeError(err) });
      }
    },
  );

  app.post(
    "/api/setup/repos",
    {
      config: { rateLimit: SETUP_POST_RATE_LIMIT },
      preHandler: [requireSetupAdmin],
      schema: {
        operationId: "listSetupGitHubRepos",
        summary: "List GitHub repos available for setup",
        description:
          "List the authenticated user's recent GitHub repos, used by the " +
          "setup wizard's repo picker. If no token is supplied, falls back " +
          "to the GitHub App installation token.",
        tags: ["Setup & Settings"],
        body: reposBodySchema,
        response: { 200: ReposListResponseSchema, 400: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const token = req.body.token;
      if (!token) {
        await requireDeploymentAdmin(req, reply);
        if (reply.sent) return;
      }

      let effectiveToken = token || null;
      if (!effectiveToken && isGitHubAppConfigured()) {
        try {
          effectiveToken = await getInstallationToken();
        } catch {
          return reply.send({ repos: [], error: "Failed to get GitHub App token" });
        }
      }
      if (!effectiveToken) {
        return reply.status(400).send({ error: "Token is required" });
      }

      try {
        const headers = { Authorization: `Bearer ${effectiveToken}`, "User-Agent": "Optio" };

        const apiUrl = token
          ? "https://api.github.com/user/repos?sort=pushed&direction=desc&per_page=20&affiliation=owner,collaborator,organization_member"
          : "https://api.github.com/installation/repositories?sort=pushed&direction=desc&per_page=20";
        const res = await fetch(apiUrl, { headers });
        if (!res.ok) {
          return reply.send({ repos: [], error: `GitHub returned ${res.status}` });
        }

        type RepoItem = {
          full_name: string;
          html_url: string;
          clone_url: string;
          default_branch: string;
          private: boolean;
          description: string | null;
          language: string | null;
          pushed_at: string;
        };

        const json = (await res.json()) as RepoItem[] | { repositories: RepoItem[] };
        const data: RepoItem[] = Array.isArray(json) ? json : json.repositories;

        const repos = data.map((r) => ({
          fullName: r.full_name,
          cloneUrl: r.clone_url,
          htmlUrl: r.html_url,
          defaultBranch: r.default_branch,
          isPrivate: r.private,
          description: r.description,
          language: r.language,
          pushedAt: r.pushed_at,
        }));

        reply.send({ repos });
      } catch (err) {
        app.log.error(err, "Repo listing failed");
        reply.send({ repos: [], error: sanitizeError(err) });
      }
    },
  );

  app.post(
    "/api/setup/repos/gitlab",
    {
      config: { rateLimit: SETUP_POST_RATE_LIMIT },
      preHandler: [requireSetupAdmin],
      schema: {
        operationId: "listSetupGitLabRepos",
        summary: "List GitLab projects available for setup",
        description: "List GitLab projects accessible to the provided token.",
        tags: ["Setup & Settings"],
        body: gitlabTokenSchema,
        response: { 200: ReposListResponseSchema, 400: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const { token, host } = req.body;
      const gitlabHost = host ?? "gitlab.com";
      try {
        const res = await guardedFetch(
          `https://${gitlabHost}/api/v4/projects?membership=true&order_by=last_activity_at&sort=desc&per_page=20`,
          {
            headers: { Authorization: `Bearer ${token}`, "User-Agent": "Optio" },
            redirect: "error",
          },
        );
        if (!res.ok) {
          return reply.send({ repos: [], error: `GitLab returned ${res.status}` });
        }

        const data = (await res.json()) as Array<{
          path_with_namespace: string;
          web_url: string;
          http_url_to_repo: string;
          default_branch: string;
          visibility: string;
          description: string | null;
          last_activity_at: string;
        }>;

        const repos = data.map((r) => ({
          fullName: r.path_with_namespace,
          cloneUrl: r.http_url_to_repo,
          htmlUrl: r.web_url,
          defaultBranch: r.default_branch ?? "main",
          isPrivate: r.visibility !== "public",
          description: r.description,
          language: null,
          pushedAt: r.last_activity_at,
        }));

        reply.send({ repos });
      } catch (err) {
        app.log.error(err, "GitLab repo listing failed");
        reply.send({ repos: [], error: sanitizeError(err) });
      }
    },
  );

  app.post(
    "/api/setup/validate/repo",
    {
      config: { rateLimit: SETUP_POST_RATE_LIMIT },
      preHandler: [requireSetupAdmin],
      schema: {
        operationId: "validateRepoAccess",
        summary: "Validate access to a specific repo",
        description:
          "Check whether Optio can access a given GitHub repo URL using the " +
          "supplied token (or the configured GitHub App).",
        tags: ["Setup & Settings"],
        body: validateRepoSchema,
        response: { 200: ValidationResultSchema, 400: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const { repoUrl, token, gitPlatform } = req.body;
      if (!token) {
        await requireDeploymentAdmin(req, reply);
        if (reply.sent) return;
      }

      try {
        const ri = parsePlatformRepoUrl(
          repoUrl,
          resolveRepoPlatform(repoUrl, gitPlatform) ?? undefined,
        );
        if (gitPlatform && ri && ri.platform !== "github") {
          let platformToken = token ?? null;
          if (!platformToken) {
            if (!(await isTrustedGitHost(ri))) {
              return reply.send({
                valid: false,
                error:
                  "A deployment operator must list this host in GITHUB_HOSTS / GITLAB_HOSTS before using stored credentials.",
              });
            }
            platformToken = await getGitToken(
              ri.platform,
              await scopeToRepo(
                {
                  userId: req.user?.id,
                  workspaceId: req.user?.workspaceId ?? null,
                  host: ri.host,
                },
                repoUrl,
              ),
            ).catch(() => null);
          }
          if (!platformToken) {
            return reply.send({ valid: false, error: `No ${ri.platform} token configured` });
          }
          try {
            const meta = await createGitPlatform(ri.platform, platformToken).getRepoMetadata(ri);
            return reply.send({ valid: true, repo: meta });
          } catch (err) {
            const status = (err as { status?: unknown }).status;
            return reply.send({
              valid: false,
              error:
                typeof status === "number"
                  ? `Repository not accessible (${status})`
                  : sanitizeError(err),
            });
          }
        }

        const parsed = parseRepoUrl(repoUrl);
        if (!parsed || parsed.host !== "github.com") {
          return reply.send({ valid: false, error: "Could not parse GitHub repo from URL" });
        }
        let metadataUrl: string;
        try {
          metadataUrl = githubRepoApiUrl(parsed);
        } catch {
          return reply.send({ valid: false, error: "Invalid GitHub repository name" });
        }
        const headers: Record<string, string> = { "User-Agent": "Optio" };
        let repoToken: string | null = token ?? null;
        if (!repoToken) repoToken = await retrieveSecret("GITHUB_TOKEN").catch(() => null);
        if (!repoToken && isGitHubAppConfigured()) {
          repoToken = await getInstallationToken().catch(() => null);
        }
        if (repoToken) headers["Authorization"] = `Bearer ${repoToken}`;

        const res = await fetch(metadataUrl, { headers, redirect: "error" });
        if (res.ok) {
          const data = (await res.json()) as {
            full_name: string;
            default_branch: string;
            private: boolean;
          };
          reply.send({
            valid: true,
            repo: {
              fullName: data.full_name,
              defaultBranch: data.default_branch,
              isPrivate: data.private,
            },
          });
        } else {
          reply.send({ valid: false, error: `Repository not accessible (${res.status})` });
        }
      } catch (err) {
        app.log.error(err, "Repo validation failed");
        reply.send({ valid: false, error: sanitizeError(err) });
      }
    },
  );
}
