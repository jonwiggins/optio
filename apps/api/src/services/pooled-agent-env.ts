import type { PairedWork } from "./paired-codex.js";
import { getAdapter, OPENCODE_PLACEHOLDER_KEY } from "@optio/agent-adapters";
import { opencodeProviderSecrets } from "./opencode-provider-secrets.js";
import { piProviderSecrets } from "./pi-provider-secrets.js";
import { agentOptionsEnv } from "./agent-options-env.js";
import { podProviderRuntime, resolveProviderForWork } from "./model-provider-service.js";
import {
  credentialRuntime,
  claudeDefaultAuthMode,
  resolveCredentialForWork,
  type CredentialRuntime,
} from "./agent-credential-service.js";
import {
  resolveSecretsForTask,
  retrieveSecretWithFallback,
  resolvedSecretOwner,
} from "./secret-service.js";

/** The secret each of Claude Code's auth modes reads. */
const CLAUDE_SIGN_IN: Record<string, string> = {
  "api-key": "ANTHROPIC_API_KEY",
  "oauth-token": "CLAUDE_CODE_OAUTH_TOKEN",
};

/**
 * Whose sign-in `pooledAgentEnv` gives Claude Code or Codex when the work
 * picks none, by the same lookups: the owner's own secret, the
 * organization's, or one borrowed from a machine. Null when there is none, or
 * it can't be said.
 */
export async function defaultSignIn(
  agent: "claude-code" | "codex",
  workspaceId: string | null,
  ownerUserId: string | null,
  pairedWork: PairedWork,
): Promise<{ owner: "own" | "organization" } | { machine: string } | null> {
  const ownerOf = (name: string) => resolvedSecretOwner(name, "global", workspaceId, ownerUserId);
  if (agent === "codex") {
    const owner = await ownerOf("OPENAI_API_KEY");
    if (owner) return { owner };
    const { pairedCodexHost } = await import("./paired-codex.js");
    const host = await pairedCodexHost({ userId: ownerUserId, workspaceId }, pairedWork).catch(
      () => null,
    );
    return host && { machine: host.name };
  }
  const mode = await claudeDefaultAuthMode(agent, workspaceId, ownerUserId);
  // The deployment's own login.
  if (mode === "max-subscription") return { owner: "organization" };
  const owner = mode && CLAUDE_SIGN_IN[mode] ? await ownerOf(CLAUDE_SIGN_IN[mode]) : null;
  return owner && { owner };
}

/**
 * What an agent needs in a pooled pod — for a Job run or a persistent
 * agent's turn — to run `buildPooledAgentCommand`: its sign-in (an API key,
 * an OAuth token, the deployment's Max subscription, or the model provider
 * the work picked) and its parameters (model, effort, approval mode, …) as
 * the env the command builder reads. The prompt travels as `OPTIO_PROMPT`.
 */
export async function pooledAgentEnv(
  agent: {
    agentRuntime: string;
    agentOptions: Record<string, string | boolean> | null;
    model?: string | null;
  },
  prompt: string,
  workspaceId: string | null,
  ownerUserId: string | null,
  pairedWork?: PairedWork,
): Promise<Record<string, string>> {
  const adapter = getAdapter(agent.agentRuntime);
  // A model provider (Bedrock) picked for the work replaces the agent's own
  // sign-in: no Anthropic / OpenAI key is needed then.
  const providerRow = await resolveProviderForWork({
    agentType: agent.agentRuntime,
    agentOptions: agent.agentOptions,
    workspaceId,
    ownerUserId,
    runsOn: "pod",
  });
  const providerRuntime = providerRow ? podProviderRuntime(providerRow, agent.agentRuntime) : null;
  // A credential picked for the work (one of the agent's sign-in secrets):
  // its value signs the agent in and sets the auth mode, over the deployment's.
  const picked = providerRuntime
    ? null
    : await resolveCredentialForWork({
        agentType: agent.agentRuntime,
        agentOptions: agent.agentOptions,
        workspaceId,
        ownerUserId,
        runsOn: "pod",
      });
  const credential = picked ? credentialRuntime(agent.agentRuntime, picked) : null;
  const secret = (name: string) =>
    retrieveSecretWithFallback(name, "global", workspaceId, ownerUserId).catch(() => null);
  const resolvedSecrets = providerRuntime
    ? {}
    : await pooledProviderSecrets(
        adapter,
        agent,
        secret,
        async (names) => {
          try {
            return await resolveSecretsForTask(names, "", workspaceId, ownerUserId);
          } catch (err) {
            if (
              pairedWork &&
              agent.agentRuntime === "codex" &&
              !credential &&
              err instanceof Error &&
              err.message === "Secret not found: OPENAI_API_KEY (scope: global)"
            ) {
              const { pairedCodexLogin } = await import("./paired-codex.js");
              const login = await pairedCodexLogin(
                { userId: ownerUserId, workspaceId },
                pairedWork,
              );
              if (login) return { OPTIO_PAIRED_CODEX: login };
            }
            throw err;
          }
        },
        credential,
      );
  const claudeAuthMode = providerRuntime
    ? "bedrock"
    : (credential?.claudeAuthMode ??
      (await claudeDefaultAuthMode(agent.agentRuntime, workspaceId, ownerUserId)));

  const env: Record<string, string> = {
    ...resolvedSecrets,
    ...(providerRuntime?.env ?? {}),
    ...(providerRuntime?.codexConfig.length
      ? { OPTIO_CODEX_PROVIDER_CONFIG: JSON.stringify(providerRuntime.codexConfig) }
      : {}),
    OPTIO_PROMPT: prompt,
    OPTIO_AGENT_TYPE: agent.agentRuntime,
    ...(claudeAuthMode ? { OPTIO_AUTH_MODE: claudeAuthMode } : {}),
    // `model` is the legacy field.
    ...agentOptionsEnv(agent.agentRuntime, agent.agentOptions, agent.model),
  };

  // OpenCode's custom endpoint: what the adapter puts in a Repo Task's env,
  // for the pooled command that reads the same variables.
  if (agent.agentRuntime === "opencode" && env.OPTIO_OPENCODE_BASE_URL) {
    env.OPENAI_BASE_URL = env.OPTIO_OPENCODE_BASE_URL;
    env.OPENAI_API_KEY ||= OPENCODE_PLACEHOLDER_KEY;
  }
  if (claudeAuthMode === "api-key") {
    const apiKey = await secret(CLAUDE_SIGN_IN["api-key"]);
    if (apiKey) env.ANTHROPIC_API_KEY = apiKey;
  }
  if (claudeAuthMode === "oauth-token") {
    const oauthToken = await secret(CLAUDE_SIGN_IN["oauth-token"]);
    if (!oauthToken) {
      throw new Error("OAuth token mode selected but no CLAUDE_CODE_OAUTH_TOKEN secret found");
    }
    env.CLAUDE_CODE_OAUTH_TOKEN = oauthToken;
  }
  if (claudeAuthMode === "max-subscription") {
    const { getClaudeAuthToken } = await import("./auth-service.js");
    const authResult = getClaudeAuthToken();
    if (!authResult.available || !authResult.token) {
      throw new Error(`Max subscription auth failed: ${authResult.error ?? "Token not available"}`);
    }
    env.CLAUDE_CODE_OAUTH_TOKEN = authResult.token;
  }
  // The picked credential is this work's explicit choice: it beats everything above.
  if (credential) {
    Object.assign(env, credential.env);
    if (credential.codexAuthMode) env.OPTIO_CODEX_AUTH_MODE = credential.codexAuthMode;
  }
  return env;
}

/**
 * The sign-in secrets a pooled agent needs. Every adapter but OpenCode names
 * each one (`validateSecrets([]).missing`, resolved with `resolveRequired`,
 * which throws for a name that is not stored). OpenCode takes any one
 * provider key, or none at all with a custom base URL — a rule that contract
 * cannot express, which is why its `missing` reads "A or B".
 */
export async function pooledProviderSecrets(
  adapter: { validateSecrets(available: string[], mode?: string): { missing: string[] } },
  agent: { agentRuntime: string; agentOptions: Record<string, string | boolean> | null },
  secret: (name: string) => Promise<string | null>,
  resolveRequired: (names: string[]) => Promise<Record<string, string>>,
  credential: CredentialRuntime | null = null,
): Promise<Record<string, string>> {
  if (agent.agentRuntime === "pi") return piProviderSecrets(secret, credential);
  if (agent.agentRuntime !== "opencode") {
    // A picked credential supplies its own secret.
    const missing = adapter
      .validateSecrets([], credential?.codexAuthMode)
      .missing.filter((name) => !(credential && name in credential.env));
    return resolveRequired(missing);
  }
  return opencodeProviderSecrets(secret, agent.agentOptions?.opencodeBaseUrl);
}
