import { logger } from "../logger.js";
import {
  ACCOUNT_DISABLED_MESSAGE,
  signInAccountCheck,
  type SignInLink,
} from "../services/offboarding.js";
import { LdapAuthError, ldapAuthenticate } from "../services/auth/ldap.js";
import { clientNameSchema, ldapLoginSchema } from "../schemas/sign-in.js";
import { getCallbackUrl } from "../services/oauth/provider.js";
import type { OAuthTokens, OAuthUser } from "../services/oauth/provider.js";
import { getSamlProvider } from "../services/oauth/index.js";
import type { OAuthFlowState } from "../services/oauth/provider.js";
import { createHash, randomBytes } from "node:crypto";
import {
  auditEvent,
  auditPersonEvent,
  auditSignIn,
  auditSignInFailure,
} from "../services/audit.js";
import { joinWorkspacesByEmailDomain } from "../services/workspace-service.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import {
  getClaudeAuthToken,
  getClaudeUsage,
  invalidateCredentialsCache,
  invalidateUsageCache,
} from "../services/auth-service.js";
import { getRecentAuthFailures } from "../services/auth-failure-detector.js";
import { getOAuthProvider, listEnabledProviders, isAuthDisabled } from "../services/oauth/index.js";
import {
  SIGN_IN_PROVIDERS,
  completeSignIn,
  accessDecision,
  resolveProviderConfig,
  type SignInProviderName,
} from "../services/sign-in-config-service.js";

async function signInLinkFor(providerName: string, profile: OAuthUser): Promise<SignInLink> {
  const { scimAccountFor } = await import("../services/scim.js");
  const config = isSignInProvider(providerName)
    ? await resolveProviderConfig(providerName).catch(() => null)
    : null;
  const providerLinks = config?.settings?.linkByEmail === true;
  return {
    linkByEmail: linkAccountsByEmailEnabled() || providerLinks,
    claimAccount: await scimAccountFor(providerName, profile).catch((err) => {
      logger.warn({ err }, "SCIM account lookup failed");
      return null;
    }),
  };
}

/**
 * The groups the sign-in brings, plus the ones SCIM provisioned for the
 * account it lands in — so required groups, admin groups and team mappings
 * work whichever of them supplies the groups.
 */
const providerGroupsAtSignIn = new WeakMap<OAuthUser, string[]>();

async function withProvisionedGroups(
  providerName: string,
  profile: OAuthUser,
  link: SignInLink,
): Promise<OAuthUser> {
  const { scimGroupsForSignIn } = await import("../services/scim.js");
  const provisioned = await scimGroupsForSignIn(
    providerName,
    profile.externalId,
    link.claimAccount ?? null,
  ).catch((err) => {
    logger.warn({ err }, "SCIM groups lookup failed");
    return [] as string[];
  });
  if (provisioned.length === 0) return profile;
  const combined = {
    ...profile,
    groups: [...new Set([...(profile.groups ?? []), ...provisioned])],
  };
  providerGroupsAtSignIn.set(combined, profile.groups ?? []);
  return combined;
}

const isSignInProvider = (name: string): name is SignInProviderName =>
  (SIGN_IN_PROVIDERS as readonly string[]).includes(name);
import {
  createSession,
  linkAccountsByEmailEnabled,
  createWsToken,
  loginSessionId,
  revokeSession,
  validateSession,
} from "../services/session-service.js";
import { createApiKey, listApiKeys, revokeApiKey } from "../services/api-key-service.js";
import { cliKeyExpiry } from "../services/credential-lifetimes.js";
import { storeUserGitHubTokens } from "../services/github-token-service.js";
import {
  deploymentAdminAccess,
  SESSION_COOKIE_NAME,
  requireDeploymentAdmin,
  requireRole,
} from "../plugins/auth.js";
import { getRedisClient } from "../services/event-bus.js";
import {
  clearLoginFailures,
  loginAttemptsExhausted,
  recordLoginFailure,
} from "../services/login-attempt-limit.js";
import { ErrorResponseSchema, IdParamsSchema } from "../schemas/common.js";
import { canAccessHost, getHost } from "../services/local-host-service.js";
import { refreshClaudeTokenFromHost } from "../services/local-auth-refresh-service.js";

// ── Request / response schemas for the auth endpoints ───────────────────

const ExchangeCodeBodySchema = z
  .object({
    code: z.string().describe("One-time auth code issued by the OAuth callback"),
    browserVerifier: z.string().min(43).max(128),
  })
  .describe("Body for exchanging a one-time auth code for a session token");

const CliStartBodySchema = z
  .object({
    provider: z.string(),
    callback: z.string(),
    state: z.string(),
    code_challenge: z.string(),
    code_challenge_method: z.string().optional(),
    client_name: clientNameSchema
      .optional()
      .describe("Names the key a native app's sign-in creates (e.g. iPhone)"),
    client_version: z.string().optional(),
  })
  .describe("Body for starting the CLI PKCE login flow");

const CliTokenBodySchema = z
  .object({
    code: z.string(),
    code_verifier: z.string(),
  })
  .describe("Body for exchanging a CLI auth code + PKCE verifier for a PAT");

const ApiKeyBodySchema = z
  .object({
    name: z.string().optional(),
    expiresAt: z.string().optional().describe("ISO-8601 expiry"),
  })
  .describe("Body for creating an API key");

const AuthProvidersResponseSchema = z
  .object({
    providers: z.array(z.unknown()),
    authDisabled: z.boolean(),
    /** Nobody can sign in yet: the setup wizard's Sign-in step configures the first provider. */
    setupRequired: z.boolean().optional(),
    /** `POST /api/auth/cli/start` accepts the native app's callback (`optio://auth/callback`). */
    appSignIn: z.boolean().optional(),
  })
  .describe("Enabled OAuth providers + auth config");

const AuthStatusResponseSchema = z
  .object({
    subscription: z
      .object({
        available: z.boolean(),
        expiresAt: z.string().optional().nullable(),
        error: z.string().optional(),
        expired: z.boolean(),
        lastValidated: z.string().optional().nullable(),
      })
      .passthrough(),
  })
  .describe("Claude subscription / OAuth token status");

const AuthUsageResponseSchema = z
  .object({
    usage: z.unknown(),
  })
  .describe("Claude usage info + recent auth failures");

const AuthRefreshResponseSchema = z
  .object({
    subscription: z.unknown(),
    authFailures: z.unknown(),
  })
  .describe("Result of refreshing the cached credential state");

const AuthMeResponseSchema = z
  .object({
    user: z.unknown(),
    authDisabled: z.boolean(),
  })
  .describe("Current authenticated user");

const WsTokenResponseSchema = z
  .object({
    token: z.string(),
  })
  .describe("Short-lived WebSocket auth token");

const ExchangeCodeResponseSchema = z
  .object({
    token: z.string(),
  })
  .describe("Session token issued in exchange for a one-time auth code");

const CliStartResponseSchema = z
  .object({
    url: z.string().describe("Provider authorize URL the CLI should open in the browser"),
    redirectUri: z
      .string()
      .describe(
        "Where the provider sends the browser back to. A native app on another device " +
          "relays it to the server when it is a localhost address",
      ),
  })
  .describe("CLI login start result");

const CliTokenResponseSchema = z
  .object({
    token: z.string().describe("Personal access token"),
    tokenId: z.string(),
    expiresAt: z
      .string()
      .nullable()
      .optional()
      .describe("When the key expires (the deployment's CLI key lifetime); null: never"),
    user: z.object({
      id: z.string(),
      email: z.string().nullable().optional(),
      displayName: z.string().nullable().optional(),
    }),
  })
  .describe("CLI token exchange result");

const ApiKeyCreatedResponseSchema = z
  .unknown()
  .describe("Newly-minted API key (token, tokenId, name, expiresAt)");

const ApiKeyListResponseSchema = z
  .object({
    keys: z.array(z.unknown()),
  })
  .describe("API keys owned by the current user");

const OkResponseSchema = z.object({ ok: z.boolean() });

const WEB_URL = process.env.PUBLIC_URL ?? "http://localhost:3000";

/**
 * Where the native app's sign-in ends: its own URL scheme. One fixed address, so
 * the redirect can't be pointed anywhere else. A scheme isn't proof of which app
 * is asking; the code in it is useless without the PKCE verifier of whoever
 * started the flow.
 */
const APP_CALLBACK = "optio://auth/callback";

/**
 * The key a CLI or app login creates: named after the client and the day, and
 * expiring when the deployment sets a CLI key lifetime
 * (services/credential-lifetimes.ts).
 */
async function createCliKey(userId: string, client = "CLI") {
  const name = `${client} (${new Date().toISOString().slice(0, 10)})`;
  const expiresAt = await cliKeyExpiry();
  return expiresAt ? createApiKey(userId, name, expiresAt) : createApiKey(userId, name);
}

// Redis key prefixes and TTLs
const OAUTH_STATE_PREFIX = "oauth_state:";
const OAUTH_STATE_TTL_SECS = 600; // 10 minutes
const AUTH_CODE_PREFIX = "auth_code:";
const AUTH_CODE_TTL_SECS = 300; // 5 minutes

async function addOAuthState(
  state: string,
  provider: string,
  browserChallenge?: string,
  flow?: OAuthFlowState,
): Promise<void> {
  const redis = getRedisClient();
  await redis.setex(
    `${OAUTH_STATE_PREFIX}${state}`,
    OAUTH_STATE_TTL_SECS,
    JSON.stringify({ provider, browserChallenge, flow }),
  );
}

async function consumeOAuthState(
  state: string,
): Promise<{ provider: string; browserChallenge?: string; flow?: OAuthFlowState } | null> {
  const redis = getRedisClient();
  const raw = await redis.getdel(`${OAUTH_STATE_PREFIX}${state}`);
  if (!raw) return null;
  return JSON.parse(raw) as { provider: string; browserChallenge?: string; flow?: OAuthFlowState };
}

async function addAuthCode(code: string, token: string, browserChallenge: string): Promise<void> {
  const redis = getRedisClient();
  await redis.setex(
    `${AUTH_CODE_PREFIX}${code}`,
    AUTH_CODE_TTL_SECS,
    JSON.stringify({ token, browserChallenge }),
  );
}

async function consumeAuthCode(
  code: string,
): Promise<{ token: string; browserChallenge: string } | null> {
  const redis = getRedisClient();
  const raw = await redis.getdel(`${AUTH_CODE_PREFIX}${code}`);
  if (!raw) return null;
  return JSON.parse(raw) as { token: string; browserChallenge: string };
}

/** What an LDAP sign-in that failed for any reason but the password says (details go to the log). */
const LDAP_UNAVAILABLE =
  "Sign-in with the directory isn't working right now — ask an administrator to check the API's log";

// Stricter rate limit for auth endpoints (10 req/min vs 100 req/min global)
const AUTH_RATE_LIMIT = {
  config: {
    rateLimit: {
      max: 10,
      timeWindow: "1 minute",
    },
  },
};

/**
 * Ends a redirect sign-in that failed: back to the app that started it, which
 * has no login page to land on, else the web's login page.
 */
async function redirectSignInError(reply: FastifyReply, error: string, state?: string) {
  const dotIdx = state?.indexOf(".") ?? -1;
  if (state && dotIdx > 0) {
    const cliState = state.slice(dotIdx + 1);
    const redis = getRedisClient();
    const raw = await redis.get(`cli_flow:${cliState}`);
    // Only the app's flow ends here: a CLI login still waits on its loopback
    // callback, and its person may go back and approve after all.
    if (raw && (JSON.parse(raw) as { callback: string }).callback === APP_CALLBACK) {
      await redis.del(`cli_flow:${cliState}`);
      const url = new URL(APP_CALLBACK);
      url.searchParams.set("error", error);
      url.searchParams.set("state", cliState);
      return reply.redirect(url.toString());
    }
  }
  return reply.redirect(`${WEB_URL}/login?error=${error}`);
}

export async function authRoutes(rawApp: FastifyInstance) {
  const app = rawApp.withTypeProvider<ZodTypeProvider>();

  async function completeRedirectSignIn(
    req: FastifyRequest,
    reply: FastifyReply,
    providerName: string,
    state: string,
    vouched: OAuthUser,
    tokens?: OAuthTokens,
    browserChallenge?: string,
  ) {
    const link = await signInLinkFor(providerName, vouched);
    const profile = await withProvisionedGroups(providerName, vouched, link);
    // Who may sign in with this provider (Settings → Sign-in → allowed
    // domains): refused before any account is created.
    const config = isSignInProvider(providerName)
      ? await resolveProviderConfig(providerName)
      : null;
    const decision = accessDecision(profile, {
      allowedDomains: config?.allowedDomains ?? [],
      allowedEmails: config?.allowedEmails,
      settings: config?.settings,
    });
    if (decision !== "allowed") {
      app.log.info(
        { provider: providerName, domain: profile.email.split("@")[1], decision },
        "Sign-in refused by who may sign in",
      );
      void auditSignInFailure(req, {
        provider: providerName,
        reason: decision,
        email: profile.email,
      });
      return redirectSignInError(reply, decision, state);
    }
    const refused = await signInAccountCheck(providerName, profile, req, link);
    if (refused !== "allowed") return redirectSignInError(reply, refused, state);
    const session = await createSession(providerName, profile, link);
    // Workspaces that let people with this (verified) email domain in.
    await joinWorkspacesByEmailDomain(
      session.user.id,
      profile.email,
      profile.emailVerified === true,
    ).catch((err) => app.log.warn({ err }, "auto-join by email domain failed"));
    // Deployment admins named by the environment, and the first sign-in
    // after the wizard's Sign-in step (it makes this person the deployment
    // admin and their workspace the organization's).
    await completeSignIn(
      {
        id: session.user.id,
        email: profile.email,
        emailVerified: (profile.emailVerifiedByProvider ?? profile.emailVerified) === true,
        directoryEmail: profile.directoryEmail,
        provider: providerName,
      },
      // A missing groups claim is no statement: it must not revoke group access.
      {
        provider: providerName,
        groups: profile.groupsClaimMissing
          ? undefined
          : (providerGroupsAtSignIn.get(profile) ?? profile.groups),
      },
    ).catch((err) => app.log.warn({ err }, "sign-in completion step failed"));

    void auditSignIn(req, {
      provider: providerName,
      userId: session.user.id,
      via: state.indexOf(".") > 0 ? "cli" : "web",
    });

    // Store GitHub App user tokens for git/API operations
    if (providerName === "github" && tokens?.refreshToken && tokens.expiresIn) {
      await storeUserGitHubTokens(session.user.id, {
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        expiresIn: tokens.expiresIn,
      });
    }

    // Check if this is a CLI flow (state contains a dot separator with cliState suffix)
    const dotIdx = state.indexOf(".");
    if (dotIdx > 0) {
      const cliState = state.slice(dotIdx + 1);
      const redis = getRedisClient();
      const cliRaw = await redis.getdel(`cli_flow:${cliState}`);
      if (cliRaw) {
        const cliFlow = JSON.parse(cliRaw) as {
          callback: string;
          codeChallenge: string;
          codeChallengeMethod: string;
          client?: string;
        };

        // Mint a one-time CLI auth code
        const cliCode = randomBytes(32).toString("hex");
        await redis.setex(
          `cli_code:${cliCode}`,
          300, // 5 minutes
          JSON.stringify({
            sessionToken: session.token,
            codeChallenge: cliFlow.codeChallenge,
            codeChallengeMethod: cliFlow.codeChallengeMethod,
            client: cliFlow.client,
          }),
        );

        // Redirect to the CLI's loopback callback, or the app's own scheme
        const callbackUrl = new URL(cliFlow.callback);
        callbackUrl.searchParams.set("code", cliCode);
        callbackUrl.searchParams.set("state", cliState);
        return reply.redirect(callbackUrl.toString());
      }
    }

    // Standard web flow: generate a short-lived auth code and redirect to the web app's callback.
    // The web app exchanges the code for the session token server-side and
    // sets the HttpOnly cookie on its own origin — avoiding cross-origin
    // cookie issues when API and web run on different origins.
    const authCode = randomBytes(32).toString("hex");
    if (!browserChallenge) {
      await revokeSession(session.token);
      return reply.redirect(`${WEB_URL}/login?error=invalid_state`);
    }
    await addAuthCode(authCode, session.token, browserChallenge);
    reply.redirect(`${WEB_URL}/auth/callback?code=${authCode}`);
  }

  // ─── Existing Claude auth endpoints ───

  // Plaintext response — hidden from the spec since it's consumed by agents
  // via a non-JSON content type and the schema can't express "text/plain".
  app.get(
    "/api/auth/claude-token",
    {
      preHandler: [requireRole("admin"), requireDeploymentAdmin],
      schema: {
        hide: true,
        operationId: "getClaudeToken",
        summary: "Get the current Claude auth token (plain text)",
        description:
          "Return the active Claude OAuth token as plain text for agent " +
          "pods. Returns 503 if no token is configured. Hidden from the " +
          "public spec because the response is text/plain, not JSON.",
        tags: ["Auth & Sessions"],
      },
    },
    async (_req, reply) => {
      const result = getClaudeAuthToken();
      if (!result.available || !result.token) {
        return reply.status(503).send({ error: result.error ?? "Token not available" });
      }
      reply.type("text/plain").send(result.token);
    },
  );

  app.post(
    "/api/auth/claude-token/refresh-from-host",
    {
      preHandler: [requireRole("admin"), requireDeploymentAdmin],
      schema: {
        operationId: "refreshClaudeTokenFromHost",
        summary: "Refresh the Claude OAuth token from a paired machine",
        description:
          "Asks the Optio Local daemon on one of the caller's own machines for " +
          "that machine's Claude Code login (access token only), validates it " +
          "against Anthropic, and stores it as CLAUDE_CODE_OAUTH_TOKEN — the " +
          "no-copy/paste alternative to the Secrets page. Requires a deployment admin. The host must be " +
          "online and have advertised `claudeCredentials`.",
        tags: ["Auth & Sessions"],
        body: z.object({ hostId: z.string().uuid() }),
        response: {
          200: z.object({ ok: z.literal(true), hostId: z.string() }),
          404: ErrorResponseSchema,
          409: z.object({ ok: z.literal(false), error: z.string() }),
        },
      },
    },
    async (req, reply) => {
      const host = await getHost(req.body.hostId);
      if (!host || !canAccessHost(host, req.user?.id)) {
        return reply.status(404).send({ error: "Host not found" });
      }
      const outcome = await refreshClaudeTokenFromHost(host, "manual");
      if (!outcome.ok) return reply.status(409).send(outcome);
      reply.send(outcome);
    },
  );

  app.get(
    "/api/auth/status",
    {
      schema: {
        operationId: "getAuthStatus",
        summary: "Get Claude authentication status",
        description:
          "Return whether a Claude subscription / OAuth token is available " +
          "and still valid. Probes the Anthropic API to detect expired tokens.",
        tags: ["Auth & Sessions"],
        response: { 200: AuthStatusResponseSchema },
      },
    },
    async (_req, reply) => {
      let result = getClaudeAuthToken();
      // Fallback: check secrets store for oauth-token mode (k8s deployments)
      if (!result.available) {
        try {
          const { retrieveSecret } = await import("../services/secret-service.js");
          const token = await retrieveSecret("CLAUDE_CODE_OAUTH_TOKEN").catch(() => null);
          if (token) {
            result = { available: true, token: token };
          }
        } catch {}
      }

      // Check the background worker's cached validation first to avoid
      // an extra API call on every status poll
      let expired = false;
      let lastValidated: string | null = null;
      try {
        const { getCachedTokenValidation } = await import("../workers/token-validation-worker.js");
        const cached = await getCachedTokenValidation();
        if (cached) {
          lastValidated = cached.lastValidated;
          if (cached.tokenExists && !cached.valid) {
            expired = true;
            result.available = false;
            result.error = cached.error ?? "OAuth token has expired — please paste a new one";
          }
        }
      } catch {
        // Worker cache unavailable — fall through to live validation
      }

      // If no cached result, validate the token against the Anthropic API directly
      if (!expired && lastValidated === null && result.available && result.token) {
        try {
          const res = await fetch("https://api.anthropic.com/api/oauth/usage", {
            headers: {
              Authorization: `Bearer ${result.token}`,
              "anthropic-beta": "oauth-2025-04-20",
            },
          });
          if (res.status === 401) {
            expired = true;
            result.available = false;
            result.error = "OAuth token has expired — please paste a new one";
          }
          lastValidated = new Date().toISOString();
        } catch {
          // Network error — don't mark as expired, just skip validation
        }
      }

      reply.send({
        subscription: {
          available: result.available,
          expiresAt: result.expiresAt,
          error: result.error,
          expired,
          lastValidated,
        },
      });
    },
  );

  app.get(
    "/api/auth/usage",
    {
      schema: {
        operationId: "getAuthUsage",
        summary: "Get Claude usage and recent auth failures",
        description:
          "Return the current Claude usage statistics plus recent " +
          "auth failure counts for Claude and GitHub. `fresh=1` bypasses the " +
          "5-minute cache (the upstream endpoint is rate-limited — use sparingly).",
        tags: ["Auth & Sessions"],
        querystring: z.object({ fresh: z.enum(["1"]).optional() }),
        response: { 200: AuthUsageResponseSchema },
      },
    },
    async (req, reply) => {
      if (req.query.fresh === "1") invalidateUsageCache();
      const [usage, authFailures] = await Promise.all([
        getClaudeUsage(),
        getRecentAuthFailures().catch(() => ({ claude: false, github: false })),
      ]);
      // hasRecentAuthFailure kept for backward compat (true if either token type has failures)
      const hasRecentAuthFailure = authFailures.claude || authFailures.github;
      reply.send({ usage: { ...usage, hasRecentAuthFailure, authFailures } });
    },
  );

  app.post(
    "/api/auth/refresh",
    {
      preHandler: [requireDeploymentAdmin],
      schema: {
        operationId: "refreshAuthCache",
        summary: "Refresh the credential cache",
        description:
          "Invalidate the in-process credential cache and return the current " +
          "subscription / auth failure state.",
        tags: ["Auth & Sessions"],
        response: { 200: AuthRefreshResponseSchema },
      },
    },
    async (_req, reply) => {
      invalidateCredentialsCache();
      const result = getClaudeAuthToken();
      const authFailures = await getRecentAuthFailures().catch(() => ({
        claude: false,
        github: false,
      }));
      reply.send({
        subscription: {
          available: result.available,
          expiresAt: result.expiresAt,
          error: result.error,
        },
        authFailures,
      });
    },
  );

  // ─── OAuth endpoints ───

  app.get(
    "/api/auth/providers",
    {
      schema: {
        operationId: "listAuthProviders",
        summary: "List enabled OAuth providers",
        description:
          "Return the enabled OAuth provider list and whether auth is " +
          "globally disabled. Publicly accessible — the web UI calls this " +
          "before showing the login page.",
        tags: ["Auth & Sessions"],
        security: [],
        response: { 200: AuthProvidersResponseSchema },
      },
    },
    async (_req, reply) => {
      const providers = await listEnabledProviders();
      reply.send({
        providers,
        authDisabled: isAuthDisabled(),
        setupRequired: !isAuthDisabled() && providers.length === 0,
        appSignIn: true,
      });
    },
  );

  /** Initiate OAuth flow — redirects to provider. */
  app.get(
    "/api/auth/:provider/login",
    {
      ...AUTH_RATE_LIMIT,
      schema: {
        hide: true,
        operationId: "oauthLogin",
        summary: "Initiate OAuth login (redirects to provider)",
        description:
          "Kicks off an OAuth authorization-code flow. Generates a " +
          "single-use state token, stores it in Redis, and 302-redirects " +
          "to the provider's authorize URL. Hidden from the public spec " +
          "because the response is a 302 with a provider-specific URL.",
        tags: ["Auth & Sessions"],
        security: [],
        params: z.object({ provider: z.string() }),
        querystring: z.object({
          browserChallenge: z
            .string()
            .regex(/^[A-Za-z0-9_-]{43}$/)
            .optional(),
        }),
      },
    },
    async (req, reply) => {
      const providerName = req.params.provider;
      if (
        (providerName === "gitea" || providerName === "bitbucket") &&
        !(await listEnabledProviders()).some((entry) => entry.name === providerName)
      ) {
        return reply.status(404).send({ error: "Sign-in provider is not enabled" });
      }
      const provider = getOAuthProvider(providerName);
      if (!provider || (providerName === "saml" && !(await resolveProviderConfig("saml")))) {
        return reply.status(404).send({ error: `Unknown provider: ${providerName}` });
      }

      const state = randomBytes(16).toString("hex");
      const { browserChallenge } = req.query;
      if (!browserChallenge) {
        return reply.status(400).send({ error: "Start sign-in from the web app" });
      }
      const flow = provider.beginFlow?.();
      await addOAuthState(state, providerName, browserChallenge, flow);

      if (provider.prepare) await provider.prepare();
      const url = await provider.authorizeUrl(state, flow);
      reply.redirect(url);
    },
  );

  /** OAuth callback — exchange code, create session, redirect to web. */
  app.get(
    "/api/auth/:provider/callback",
    {
      ...AUTH_RATE_LIMIT,
      schema: {
        hide: true,
        operationId: "oauthCallback",
        summary: "OAuth callback (redirects to web UI)",
        description:
          "OAuth provider callback. Exchanges the auth code for provider " +
          "tokens, creates a session, and 302-redirects to the web app's " +
          "callback URL with a short-lived exchange code. Hidden from the " +
          "public spec because the response is a 302.",
        tags: ["Auth & Sessions"],
        security: [],
        params: z.object({ provider: z.string() }),
        querystring: z.object({
          code: z.string().optional(),
          state: z.string().optional(),
          error: z.string().optional(),
        }),
      },
    },
    async (req, reply) => {
      const { provider: providerName } = req.params;
      const { code, state, error } = req.query;

      if (error) {
        void auditSignInFailure(req, { provider: providerName, reason: "provider_error" });
        // Only a state this server issued may end a flow.
        const issued = state && (await getRedisClient().get(`${OAUTH_STATE_PREFIX}${state}`));
        return redirectSignInError(reply, "provider_error", issued ? state : undefined);
      }

      if (!code || !state) {
        void auditSignInFailure(req, { provider: providerName, reason: "missing_params" });
        return reply.redirect(`${WEB_URL}/login?error=missing_params`);
      }

      // Verify state
      const storedState = await consumeOAuthState(state);
      if (!storedState || storedState.provider !== providerName) {
        void auditSignInFailure(req, { provider: providerName, reason: "invalid_state" });
        return reply.redirect(`${WEB_URL}/login?error=invalid_state`);
      }

      const provider = getOAuthProvider(providerName);
      if (!provider) {
        void auditSignInFailure(req, { provider: providerName, reason: "unknown_provider" });
        return redirectSignInError(reply, "unknown_provider", state);
      }

      try {
        const tokens = await provider.exchangeCode(code, storedState.flow);
        const profile = await provider.fetchUser(tokens.accessToken, tokens);
        return await completeRedirectSignIn(
          req,
          reply,
          providerName,
          state,
          profile,
          tokens,
          storedState.browserChallenge,
        );
      } catch (err) {
        app.log.error(err, "OAuth callback failed");
        void auditSignInFailure(req, { provider: providerName, reason: "auth_failed" });
        return redirectSignInError(reply, "auth_failed", state);
      }
    },
  );

  /**
   * The LDAP / Active Directory password form. The browser gets a one-time
   * code for `/auth/callback` like the redirect flows do; the CLI
   * (`cli: true`) gets a personal access token straight away.
   */
  app.post(
    "/api/auth/ldap/login",
    {
      ...AUTH_RATE_LIMIT,
      schema: {
        operationId: "ldapLogin",
        summary: "Sign in with an LDAP / Active Directory username and password",
        tags: ["Auth & Sessions"],
        security: [],
        body: ldapLoginSchema,
        querystring: z.object({
          browserChallenge: z
            .string()
            .regex(/^[A-Za-z0-9_-]{43}$/)
            .optional(),
        }),
        response: {
          200: z.union([
            z.object({ code: z.string() }),
            z.object({
              token: z.string(),
              tokenId: z.string(),
              expiresAt: z.string().nullable().optional(),
              user: z.object({
                id: z.string(),
                email: z.string().nullable().optional(),
                displayName: z.string().nullable().optional(),
              }),
            }),
          ]),
          400: ErrorResponseSchema,
          401: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
          429: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const config = await resolveProviderConfig("ldap");
      if (!config) return reply.status(404).send({ error: "LDAP sign-in isn't configured" });
      const { browserChallenge } = req.query;
      if (!req.body.cli && !browserChallenge) {
        return reply.status(400).send({ error: "Start sign-in from the web app" });
      }
      const settings = config.settings as import("@optio/shared").LdapSignInSettings;
      const { username } = req.body;
      // Per account as well as per address (AUTH_RATE_LIMIT): guesses at one
      // person's password spread over many addresses are limited too.
      if (await loginAttemptsExhausted("ldap", username)) {
        app.log.warn({ username }, "LDAP sign-in refused: too many failed attempts");
        void auditSignInFailure(req, { provider: "ldap", reason: "too_many_attempts", username });
        return reply
          .status(429)
          .send({ error: "Too many failed sign-ins for this account — try again later" });
      }
      let found;
      try {
        found = await ldapAuthenticate(
          {
            url: settings.url,
            startTls: settings.startTls,
            caPem: settings.caPem,
            insecureSkipVerify: settings.insecureSkipVerify,
            bindDn: settings.bindDn,
            bindPassword: config.clientSecret,
            userBaseDn: settings.userBaseDn,
            userFilter: settings.userFilter,
            usernameAttribute: settings.usernameAttribute,
            emailAttribute: settings.emailAttribute,
            displayNameAttribute: settings.displayNameAttribute,
            groupMode: settings.groupMode,
            groupBaseDn: settings.groupBaseDn,
            groupFilter: settings.groupFilter,
          },
          username,
          req.body.password,
        );
      } catch (err) {
        if (err instanceof LdapAuthError) {
          void auditSignInFailure(req, {
            provider: "ldap",
            reason: err.code,
            username,
          });
          if (err.code === "invalid_credentials" || err.code === "user_not_found") {
            app.log.info({ code: err.code, username }, "LDAP sign-in refused");
            await recordLoginFailure("ldap", username);
            return reply.status(401).send({ error: "Wrong username or password" });
          }
          if (err.code === "account_disabled") {
            // Checked after the password: it tells the person nothing new.
            app.log.info({ code: err.code, username }, "LDAP sign-in refused");
            return reply.status(403).send({ error: err.message });
          }
          // The directory's address, TLS trouble, duplicate entries: for the
          // log, never for someone who isn't signed in.
          app.log.warn({ code: err.code, username, reason: err.message }, "LDAP sign-in failed");
          return reply.status(403).send({ error: LDAP_UNAVAILABLE });
        }
        app.log.error({ err, username }, "LDAP sign-in failed");
        return reply.status(403).send({ error: LDAP_UNAVAILABLE });
      }
      await clearLoginFailures("ldap", username);
      // The directory's address is authoritative only when the deployment
      // says so (`trustEmail`); otherwise it answers LDAP's own allowed
      // domains but grants nothing by email (services/oauth/provider.ts).
      const trusted = settings.trustEmail === true && !!found.email;
      const vouched: OAuthUser = {
        externalId: found.externalId,
        email: found.email,
        displayName: found.displayName,
        username: found.username,
        emailVerified: trusted,
        emailVerifiedByProvider: trusted,
        directoryEmail: !!found.email && !trusted,
        groups: found.groups,
      };
      const link = await signInLinkFor("ldap", vouched);
      const profile = await withProvisionedGroups("ldap", vouched, link);
      const decision = accessDecision(profile, {
        allowedDomains: config.allowedDomains,
        settings: config.settings,
      });
      if (decision !== "allowed") {
        void auditSignInFailure(req, {
          provider: "ldap",
          reason: decision,
          username: req.body.username,
          email: vouched.email,
        });
        return reply.status(403).send({
          error:
            decision === "group_not_allowed"
              ? "You aren't in a group allowed to use Optio"
              : "Your email address isn't from a domain allowed to sign in here",
        });
      }
      const refused = await signInAccountCheck("ldap", profile, req, link);
      if (refused !== "allowed") return reply.status(403).send({ error: ACCOUNT_DISABLED_MESSAGE });
      const session = await createSession("ldap", profile, link);
      await joinWorkspacesByEmailDomain(
        session.user.id,
        vouched.email,
        vouched.emailVerified === true,
      ).catch((err) => app.log.warn({ err }, "auto-join by email domain failed"));
      await completeSignIn(
        {
          id: session.user.id,
          email: vouched.email,
          emailVerified: vouched.emailVerified === true,
          directoryEmail: vouched.directoryEmail,
          provider: "ldap",
        },
        { provider: "ldap", groups: providerGroupsAtSignIn.get(profile) ?? profile.groups },
      ).catch((err) => app.log.warn({ err }, "sign-in completion step failed"));
      void auditSignIn(req, {
        provider: "ldap",
        userId: session.user.id,
        via: req.body.cli ? "cli" : "web",
      });
      if (req.body.cli) {
        await revokeSession(session.token);
        const result = await createCliKey(session.user.id, req.body.client_name);
        return reply.send({
          token: result.token,
          tokenId: result.tokenId,
          expiresAt: result.expiresAt,
          user: {
            id: session.user.id,
            email: session.user.email,
            displayName: session.user.displayName,
          },
        });
      }
      const authCode = randomBytes(32).toString("hex");
      await addAuthCode(authCode, session.token, browserChallenge!);
      reply.send({ code: authCode });
    },
  );

  /**
   * SAML's assertion consumer service: the identity provider posts the
   * SAMLResponse here with the sign-in's state as RelayState
   * (services/oauth/saml.ts checks the signature, the request it answers,
   * the audience and the validity window).
   */
  app.post(
    "/api/auth/saml/callback",
    {
      ...AUTH_RATE_LIMIT,
      schema: {
        hide: true,
        operationId: "samlCallback",
        summary: "SAML assertion consumer service (redirects to web UI)",
        tags: ["Auth & Sessions"],
        security: [],
        body: z.object({
          SAMLResponse: z.string().min(1).max(1_000_000),
          RelayState: z.string().max(200).optional(),
        }),
      },
    },
    async (req, reply) => {
      const state = req.body.RelayState;
      if (!state) {
        void auditSignInFailure(req, { provider: "saml", reason: "missing_params" });
        return reply.redirect(`${WEB_URL}/login?error=missing_params`);
      }
      const storedState = await consumeOAuthState(state);
      if (!storedState || storedState.provider !== "saml") {
        void auditSignInFailure(req, { provider: "saml", reason: "invalid_state" });
        return reply.redirect(`${WEB_URL}/login?error=invalid_state`);
      }
      try {
        const profile = await getSamlProvider().validateResponse(req.body.SAMLResponse, state);
        return await completeRedirectSignIn(
          req,
          reply,
          "saml",
          state,
          profile,
          undefined,
          storedState.browserChallenge,
        );
      } catch (err) {
        app.log.error(err, "SAML sign-in failed");
        void auditSignInFailure(req, { provider: "saml", reason: "auth_failed" });
        return redirectSignInError(reply, "auth_failed", state);
      }
    },
  );

  /** Optio's SAML service-provider metadata, for the identity provider. */
  app.get(
    "/api/auth/saml/metadata",
    {
      schema: {
        hide: true,
        operationId: "samlMetadata",
        summary: "SAML service-provider metadata (XML)",
        tags: ["Auth & Sessions"],
        security: [],
      },
    },
    async (_req, reply) => {
      const xml = await getSamlProvider()
        .metadata()
        .catch(() => null);
      if (!xml) return reply.status(404).send({ error: "SAML sign-in isn't configured" });
      reply.type("application/samlmetadata+xml").send(xml);
    },
  );

  app.post(
    "/api/auth/exchange-code",
    {
      ...AUTH_RATE_LIMIT,
      schema: {
        operationId: "exchangeAuthCode",
        summary: "Exchange a short-lived auth code for a session token",
        description:
          "After the OAuth callback redirects to the web app with a " +
          "one-time code, the web app exchanges it here for the session " +
          "token. One-time use, 5-minute TTL.",
        tags: ["Auth & Sessions"],
        security: [],
        body: ExchangeCodeBodySchema,
        response: { 200: ExchangeCodeResponseSchema, 400: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const { code, browserVerifier } = req.body;

      const entry = await consumeAuthCode(code);
      if (
        !entry ||
        createHash("sha256").update(browserVerifier).digest("base64url") !== entry.browserChallenge
      ) {
        return reply.status(400).send({ error: "Invalid or expired code" });
      }

      const user = await validateSession(entry.token);
      if (!user) {
        return reply.status(400).send({ error: "Session expired" });
      }

      reply.send({ token: entry.token });
    },
  );

  app.get(
    "/api/auth/me",
    {
      schema: {
        operationId: "getCurrentUser",
        summary: "Get the current authenticated user",
        description:
          "Return the current user based on the session cookie or Bearer " +
          "token. When auth is disabled, returns a synthetic local user.",
        tags: ["Auth & Sessions"],
        response: { 200: AuthMeResponseSchema, 401: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      if (isAuthDisabled()) {
        return reply.send({
          user: {
            id: "local",
            provider: "local",
            email: "dev@localhost",
            displayName: "Local Dev",
            canManageDeploymentSecrets: true,
            username: null,
            avatarUrl: null,
          },
          authDisabled: true,
        });
      }

      // If the auth plugin already resolved the user (with workspace role), use it.
      if (req.user) {
        const access = await deploymentAdminAccess(req);
        const role = req.user.workspaceRole;
        // Same pair of gates as POST /api/secrets with scope "global".
        const canManageDeploymentSecrets =
          access.allowed && (role === "admin" || role === "member");
        return reply.send({
          user: { ...req.user, deploymentAdmin: access.designated, canManageDeploymentSecrets },
          authDisabled: false,
        });
      }

      // Fallback for requests that bypass the middleware or when identity is
      // checked with a raw token (e.g. CLI boot or some tests).
      // Resolve token: Bearer header (BFF proxy) → session cookie (direct)
      const authHeader = req.headers.authorization;
      let token: string | undefined;
      if (authHeader?.startsWith("Bearer ")) {
        token = authHeader.slice(7);
      } else {
        const cookieHeader = req.headers.cookie;
        const match = cookieHeader?.match(new RegExp(`(?:^|;\\s*)${SESSION_COOKIE_NAME}=([^;]*)`));
        token = match ? decodeURIComponent(match[1]) : undefined;
      }

      if (!token) {
        return reply.status(401).send({ error: "Not authenticated" });
      }

      const user = await validateSession(token);
      if (!user) {
        return reply.status(401).send({ error: "Invalid or expired session" });
      }

      reply.send({ user, authDisabled: false });
    },
  );

  app.get(
    "/api/auth/ws-token",
    {
      schema: {
        operationId: "getWebSocketToken",
        summary: "Get a short-lived WebSocket auth token",
        description:
          "Mint a short-lived token that the web UI uses when opening " +
          "WebSocket connections. The token is passed via the " +
          "`Sec-WebSocket-Protocol` header so the raw session token never " +
          "crosses the wire twice.",
        tags: ["Auth & Sessions"],
        response: { 200: WsTokenResponseSchema, 401: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      if (isAuthDisabled()) {
        // Auth disabled — return a dummy token (WS connections won't be checked)
        return reply.send({ token: "auth-disabled" });
      }

      if (!req.user) {
        return reply.status(401).send({ error: "Not authenticated" });
      }

      const token = await createWsToken(req.user.id, loginSessionId(req.user));
      return reply.send({ token });
    },
  );

  // ─── CLI login flow ───

  const CLI_STATE_PREFIX = "cli_flow:";
  const CLI_STATE_TTL_SECS = 600; // 10 minutes
  const CLI_CODE_PREFIX = "cli_code:";

  const CLI_RATE_LIMIT = {
    config: {
      rateLimit: {
        max: 20,
        timeWindow: "1 minute",
      },
    },
  };

  function validateCliCallback(callback: string): string | null {
    if (callback === APP_CALLBACK) return null;
    let parsed: URL;
    try {
      parsed = new URL(callback);
    } catch {
      return "Callback must be a valid URL";
    }

    if (parsed.protocol !== "http:") {
      return "CLI callback must use http:// loopback";
    }
    if (parsed.username || parsed.password) {
      return "CLI callback must not include credentials";
    }

    const hostname = parsed.hostname.toLowerCase();
    const isLoopback = hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]";
    if (!isLoopback) {
      return "CLI callback must target localhost or a loopback address";
    }

    return null;
  }

  app.post(
    "/api/auth/cli/start",
    {
      ...CLI_RATE_LIMIT,
      schema: {
        operationId: "startCliLogin",
        summary: "Start a CLI login flow",
        description:
          "Begin a PKCE-backed CLI login flow. The CLI posts its loopback " +
          "callback (the native app `optio://auth/callback`), PKCE challenge, and a client-chosen state; the API " +
          "stores the state in Redis and returns the provider authorize URL " +
          "the CLI should open in the browser. Publicly accessible so the " +
          "CLI can bootstrap before any credentials exist.",
        tags: ["Auth & Sessions"],
        security: [],
        body: CliStartBodySchema,
        response: {
          200: CliStartResponseSchema,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const {
        provider,
        callback,
        state: cliState,
        code_challenge,
        code_challenge_method,
        client_name,
      } = req.body;

      const oauthProvider = getOAuthProvider(provider);
      if (!oauthProvider) {
        return reply.status(404).send({ error: `Unknown provider: ${provider}` });
      }

      const callbackError = validateCliCallback(callback);
      if (callbackError) {
        return reply.status(400).send({ error: callbackError });
      }

      const pkceMethod = code_challenge_method ?? "S256";
      if (pkceMethod !== "S256") {
        return reply.status(400).send({ error: "Only S256 PKCE is supported" });
      }

      // Store CLI flow data in Redis
      const redis = getRedisClient();
      await redis.setex(
        `${CLI_STATE_PREFIX}${cliState}`,
        CLI_STATE_TTL_SECS,
        JSON.stringify({
          provider,
          callback,
          codeChallenge: code_challenge,
          codeChallengeMethod: pkceMethod,
          client: callback === APP_CALLBACK ? (client_name ?? "Optio app") : undefined,
        }),
      );

      // Create the OAuth state that embeds the CLI state
      const oauthState = randomBytes(16).toString("hex") + "." + cliState;
      const flow = oauthProvider.beginFlow?.();
      await addOAuthState(oauthState, provider, undefined, flow);

      if (oauthProvider.prepare) await oauthProvider.prepare();
      const url = await oauthProvider.authorizeUrl(oauthState, flow);
      reply.send({ url, redirectUri: getCallbackUrl(provider) });
    },
  );

  app.post(
    "/api/auth/cli/token",
    {
      ...CLI_RATE_LIMIT,
      schema: {
        operationId: "exchangeCliToken",
        summary: "Exchange a CLI auth code for a personal access token",
        description:
          "Second leg of the CLI login flow. The CLI posts the auth code " +
          "it received on its loopback callback plus the PKCE verifier. " +
          "The API validates PKCE, revokes the temporary web session, and " +
          "mints a personal access token the CLI can use going forward.",
        tags: ["Auth & Sessions"],
        security: [],
        body: CliTokenBodySchema,
        response: { 200: CliTokenResponseSchema, 400: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const { code, code_verifier } = req.body;

      // Look up the CLI code entry in Redis
      const redis = getRedisClient();
      const raw = await redis.getdel(`${CLI_CODE_PREFIX}${code}`);
      if (!raw) {
        return reply.status(400).send({ error: "Invalid or expired code" });
      }

      const entry = JSON.parse(raw) as {
        sessionToken: string;
        codeChallenge: string;
        codeChallengeMethod: string;
        client?: string;
      };

      // Verify PKCE: hash the verifier and compare with the stored challenge
      const { createHash } = await import("node:crypto");
      const computedChallenge = createHash("sha256").update(code_verifier).digest("base64url");
      if (computedChallenge !== entry.codeChallenge) {
        return reply.status(400).send({ error: "PKCE verification failed" });
      }

      // Validate the underlying session to get the user
      const user = await validateSession(entry.sessionToken);
      if (!user) {
        return reply.status(400).send({ error: "Session expired" });
      }

      // Revoke the temporary web session — the CLI will use the PAT instead
      await revokeSession(entry.sessionToken);

      // Create a PAT for the CLI (expiring when the deployment sets a CLI key lifetime)
      const result = await createCliKey(user.id, entry.client);
      void auditPersonEvent(req, {
        action: "api_key.create",
        userId: user.id,
        details: { id: result.tokenId, name: result.name, via: entry.client ? "app" : "cli" },
      });

      reply.send({
        token: result.token,
        tokenId: result.tokenId,
        expiresAt: result.expiresAt,
        user: {
          id: user.id,
          email: user.email,
          displayName: user.displayName,
        },
      });
    },
  );

  // ─── API Key management ───

  app.post(
    "/api/auth/api-keys",
    {
      schema: {
        operationId: "createApiKey",
        summary: "Create a personal access token",
        description:
          "Mint a new personal access token for the current user. " + "Authenticated users only.",
        tags: ["Auth & Sessions"],
        body: ApiKeyBodySchema,
        response: { 201: ApiKeyCreatedResponseSchema, 401: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      if (!req.user) {
        return reply.status(401).send({ error: "Not authenticated" });
      }

      const name = req.body.name || `API Key (${new Date().toISOString().slice(0, 10)})`;
      const expiresAt = req.body.expiresAt ? new Date(req.body.expiresAt) : undefined;

      const result = await createApiKey(req.user.id, name, expiresAt);
      void auditEvent({
        req,
        action: "api_key.create",
        details: { id: result.tokenId, name, via: "settings", expiresAt },
      });
      reply.status(201).send(result);
    },
  );

  app.get(
    "/api/auth/api-keys",
    {
      schema: {
        operationId: "listApiKeys",
        summary: "List my personal access tokens",
        description: "Return the current user's API keys (without the raw secret values).",
        tags: ["Auth & Sessions"],
        response: { 200: ApiKeyListResponseSchema, 401: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      if (!req.user) {
        return reply.status(401).send({ error: "Not authenticated" });
      }

      const keys = await listApiKeys(req.user.id);
      reply.send({ keys });
    },
  );

  app.delete(
    "/api/auth/api-keys/:id",
    {
      schema: {
        operationId: "revokeApiKey",
        summary: "Revoke a personal access token",
        description: "Revoke a personal access token owned by the current user.",
        tags: ["Auth & Sessions"],
        params: IdParamsSchema,
        response: {
          200: OkResponseSchema,
          401: ErrorResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      if (!req.user) {
        return reply.status(401).send({ error: "Not authenticated" });
      }

      const revoked = await revokeApiKey(req.params.id, req.user.id);
      if (!revoked) {
        return reply.status(404).send({ error: "API key not found" });
      }
      void auditEvent({ req, action: "api_key.delete", details: { id: req.params.id } });
      reply.send({ ok: true });
    },
  );

  app.post(
    "/api/auth/logout",
    {
      ...AUTH_RATE_LIMIT,
      schema: {
        operationId: "logout",
        summary: "Log out",
        description:
          "Revoke the current session token and clear the session cookie. " +
          "Safe to call even when no session exists.",
        tags: ["Auth & Sessions"],
        response: { 200: OkResponseSchema },
      },
    },
    async (req, reply) => {
      // Resolve token: Bearer header (BFF proxy) → session cookie (direct)
      const authHeader = req.headers.authorization;
      let token: string | undefined;
      if (authHeader?.startsWith("Bearer ")) {
        token = authHeader.slice(7);
      } else {
        const cookieHeader = req.headers.cookie;
        const match = cookieHeader?.match(new RegExp(`(?:^|;\\s*)${SESSION_COOKIE_NAME}=([^;]*)`));
        token = match ? decodeURIComponent(match[1]) : undefined;
      }

      if (token) {
        await revokeSession(token);
      }
      if (req.user) void auditEvent({ req, action: "auth.sign_out" });

      const secure =
        process.env.PUBLIC_URL?.startsWith("https://") || process.env.NODE_ENV === "production"
          ? " Secure;"
          : "";
      reply
        .header(
          "Set-Cookie",
          `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly;${secure} SameSite=Lax; Max-Age=0`,
        )
        .send({ ok: true });
    },
  );
}
