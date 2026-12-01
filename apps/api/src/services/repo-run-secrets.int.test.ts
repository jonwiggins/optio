/**
 * Which stored provider keys reach an OpenCode Repo Task or PR-review pod,
 * through the real secret store. A pod has two sources of env: the repo
 * pod's own (`repoPodEnv`, shared by every run in it) and the run's
 * (`repoRunSecrets`, what both workers resolve, over the adapter's env).
 *
 * With a custom base URL neither may carry a stored provider key: the run
 * talks to that endpoint with the placeholder only, and a PR-review pod
 * reads a diff anyone wrote.
 *
 * GROQ_API_KEY is left out of the pod-env assertions: stored as an
 * organization secret it is in the repo pod's env like any other one, as
 * before this rule existed.
 */
import { and, eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { getAdapter, OPENCODE_PLACEHOLDER_KEY } from "@optio/agent-adapters";
import { db } from "../db/client.js";
import { secrets } from "../db/schema.js";
import { repoPodEnv } from "./repo-pool-service.js";
import { repoRunSecrets } from "./repo-run-secrets.js";
import { resolvePodSecrets, storeSecret } from "./secret-service.js";

const REPO_URL = "https://github.com/it-org/opencode-keys";
const BASE_URL = "http://llm.internal/v1";
const STORED = {
  ANTHROPIC_API_KEY: "stored-anthropic",
  OPENAI_API_KEY: "stored-openai",
  GROQ_API_KEY: "stored-groq",
  OPENCODE_API_KEY: "stored-zen",
};
/** The keys that must reach a pod only as a run's own sign-in. */
const SIGN_IN_KEYS = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENCODE_API_KEY"];

/** A run's env as both workers build it: the adapter's, then the resolved secrets. */
async function runEnv(agentType: string, opencodeBaseUrl: string | undefined) {
  const config = getAdapter("opencode").buildContainerConfig({
    taskId: "run-1",
    prompt: "p",
    repoUrl: REPO_URL,
    repoBranch: "main",
    opencodeBaseUrl,
  });
  const resolved = await repoRunSecrets({
    agentType,
    secretNames: [...config.requiredSecrets, "GITHUB_TOKEN"],
    repoUrl: REPO_URL,
    workspaceId: null,
    userId: null,
    opencodeBaseUrl,
  });
  return { ...config.env, ...resolved };
}

beforeAll(async () => {
  for (const [name, value] of Object.entries(STORED)) await storeSecret(name, value);
  await storeSecret("GITHUB_TOKEN", "stored-git");
  await storeSecret("NPM_TOKEN", "stored-npm");
  // A repo-scoped Zen key takes the same routes as an organization one.
  await storeSecret("OPENCODE_API_KEY", "stored-zen-repo", REPO_URL);
});

describe("OpenCode provider keys in a Repo Task / PR-review pod", () => {
  it("the repo pod's own env carries setup secrets but no agent sign-in key", async () => {
    const env = await repoPodEnv({}, REPO_URL, null);
    expect(env.NPM_TOKEN).toBe("stored-npm");
    for (const name of SIGN_IN_KEYS) expect(env[name], name).toBeUndefined();
    expect(Object.values(env)).not.toContain("stored-zen");
    expect(Object.values(env)).not.toContain("stored-zen-repo");
  });

  it("with a custom base URL, the run gets the placeholder and no stored provider key", async () => {
    const env = await runEnv("opencode", BASE_URL);
    expect(env.OPENAI_BASE_URL).toBe(BASE_URL);
    expect(env.OPENAI_API_KEY).toBe(OPENCODE_PLACEHOLDER_KEY);
    expect(env.GITHUB_TOKEN).toBe("stored-git");
    for (const name of ["ANTHROPIC_API_KEY", "GROQ_API_KEY", "OPENCODE_API_KEY"]) {
      expect(env[name], name).toBeUndefined();
    }
    const values = Object.values({ ...env, ...(await repoPodEnv(env, REPO_URL, null)) });
    for (const stored of ["stored-anthropic", "stored-openai", "stored-zen", "stored-zen-repo"]) {
      expect(values, stored).not.toContain(stored);
    }
  });

  it("without a base URL, the run gets every stored key (the repo's own first)", async () => {
    const env = await runEnv("opencode", undefined);
    expect(env).toMatchObject({ ...STORED, OPENCODE_API_KEY: "stored-zen-repo" });
  });

  it("another agent's run is given none of OpenCode's keys by this route", async () => {
    const resolved = await repoRunSecrets({
      agentType: "claude-code",
      secretNames: ["GITHUB_TOKEN"],
      repoUrl: REPO_URL,
      workspaceId: null,
      userId: null,
      opencodeBaseUrl: undefined,
    });
    expect(resolved).toEqual({ GITHUB_TOKEN: "stored-git" });
  });

  it("a Zen key cannot be picked as a pod secret either", async () => {
    const picked = await resolvePodSecrets(["OPENCODE_API_KEY", "NPM_TOKEN"], {
      repoUrl: REPO_URL,
      workspaceId: null,
    });
    expect(picked.env).toEqual({ NPM_TOKEN: "stored-npm" });
  });

  it("a stored key that no longer decrypts is that error, not 'no key stored'", async () => {
    // Runs last: it damages the organization rows.
    for (const name of Object.keys(STORED)) {
      await db
        .update(secrets)
        .set({ authTag: Buffer.alloc(16) })
        .where(and(eq(secrets.name, name), eq(secrets.scope, "global")));
    }
    await db.delete(secrets).where(eq(secrets.scope, REPO_URL));
    await expect(runEnv("opencode", undefined)).rejects.toThrow(/Failed to decrypt stored secret/);
  });
});
