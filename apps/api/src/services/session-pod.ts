import { and, eq } from "drizzle-orm";
import { parseRepoUrl, type PresetImageId, type ContainerHandle } from "@optio/shared";
import { db } from "../db/client.js";
import { interactiveSessions } from "../db/schema.js";
import { getRepoByUrl } from "./repo-service.js";
import { buildEnvExports, SESSION_CHECKOUT } from "../utils/pod-env.js";
import { getOrCreateWorkflowPod } from "./workflow-pool-service.js";
import { getPod } from "./agent-pod-pool.js";
import { podIsolationKey } from "./pod-isolation.js";
import { getRuntime } from "./container-service.js";
import { applyGitAccess } from "./git-access-env.js";

type Session = typeof interactiveSessions.$inferSelect;

export class SessionRepoPolicyError extends Error {}

/** Interactive harnesses use workflow pods. These do not install repository
 * network isolation or a credential proxy. Recheck even for a warm session. */
export async function sessionRepo(session: Session) {
  if (!session.repoUrl) return;
  // Registration assigns unscoped work to Default. Prefer it to a
  // legacy null registration, but never cross an explicit workspace.
  const repo = await getRepoByUrl(session.repoUrl, session.workspaceId);
  if (repo?.secretProxy)
    throw new SessionRepoPolicyError(
      "This repository requires a secret proxy. Agent sessions cannot isolate credentials this way. Contact the repository administrator.",
    );
  if (repo && repo.networkPolicy !== "unrestricted")
    throw new SessionRepoPolicyError(
      "This repository requires a restricted network. Use a repository task or a terminal-first session that supports this policy.",
    );
  return repo;
}

type SessionRepo = Awaited<ReturnType<typeof sessionRepo>>;

function sessionScope(session: Session) {
  return {
    workspaceId: session.workspaceId,
    ownerUserId: session.userId,
    credentialProfile: { runtime: session.agentRuntime, options: session.agentOptions },
  };
}

/** Validate the original binding even during cleanup after the session ended.
 * Never provision a new pod for a reconnect or a stop request. */
export async function boundSessionPod(session: Session) {
  if (!session.podId || !session.agentRuntime) throw new Error("Session pod unavailable");
  const pod = await getPod(session.podId);
  if (
    !pod?.podName ||
    pod.state !== "ready" ||
    pod.pool !== "standalone" ||
    pod.poolKey !== session.id ||
    pod.workspaceId !== session.workspaceId ||
    pod.isolationKey !== podIsolationKey(sessionScope(session))
  )
    throw new Error("Session pod no longer available");
  return pod;
}

/** A shell shares its own agent's checkout, including during a turn. Never use
 * a bare pod id as authority, or consume the slot reserved for the agent. */
export async function sessionPod(
  session: Session,
  repo: SessionRepo,
  purpose: "turn" | "terminal",
) {
  if (!session.agentRuntime || session.state !== "active") throw new Error("Session is not active");
  if (purpose === "terminal" && session.podId) return boundSessionPod(session);
  const scope = sessionScope(session);
  const pod = await getOrCreateWorkflowPod(session.id, {
    ...scope,
    maxAgentsPerPod: 1,
    imageConfig: repo?.imagePreset ? { preset: repo.imagePreset as PresetImageId } : undefined,
  });
  // Provisioning can be slow. End may have won while we were waiting.
  const [bound] = await db
    .update(interactiveSessions)
    .set({ podId: pod.id })
    .where(and(eq(interactiveSessions.id, session.id), eq(interactiveSessions.state, "active")))
    .returning({ id: interactiveSessions.id });
  if (!bound) throw new Error("Session has ended");
  return pod;
}

/** The shell needs only a git checkout. Provider credentials, setup files,
 * controller tokens and the work's connections are exclusively for the agent. */
export async function sessionGitEnv(session: Session, env: Record<string, string>) {
  // The pod may have taken minutes to start. Read the policy again before
  // obtaining git credentials or preparing a checkout.
  const repo = await sessionRepo(session);
  env.OPTIO_REPO_URL = session.repoUrl;
  env.OPTIO_REPO_BRANCH = session.branch || repo?.defaultBranch || "main";
  await applyGitAccess(env, {
    workspaceId: session.workspaceId,
    ownerUserId: session.userId,
    repoUrl: session.repoUrl,
    helper: false,
  });
  // Scope git's helper to this process and host. A global "store" would
  // leave the token in the home directory shared with interactive shells.
  const parsed = parseRepoUrl(session.repoUrl);
  if (parsed?.platform !== "github" && parsed?.platform !== "gitlab") return;
  const gitlab = parsed.platform === "gitlab";
  if (!(gitlab ? env.GITLAB_TOKEN : env.GITHUB_TOKEN)) return;
  env.GIT_CONFIG_COUNT = "2";
  env.GIT_CONFIG_KEY_0 = "credential.helper";
  env.GIT_CONFIG_VALUE_0 = "";
  env.GIT_CONFIG_KEY_1 = `credential.https://${parsed.host}.helper`;
  env.GIT_CONFIG_VALUE_1 = gitlab
    ? '!f() { if [ "$1" = get ]; then echo username=oauth2; echo "password=$GITLAB_TOKEN"; fi; }; f'
    : '!f() { if [ "$1" = get ]; then echo username=x-access-token; echo "password=$GITHUB_TOKEN"; fi; }; f';
}

/** The setup script goes to a non-tty exec over stdin, never in the tty's
 * environment, URL, argv, history or output. Exec has no exit code, so require
 * a positive acknowledgement and fail closed on EOF, stream failure or timeout. */
export async function prepareSessionShell(session: Session, handle: ContainerHandle) {
  const env: Record<string, string> = {};
  await sessionGitEnv(session, env);
  const parsed = parseRepoUrl(session.repoUrl);
  if (parsed?.platform !== "gitlab") delete env.GITLAB_TOKEN;
  if (parsed?.platform !== "github") delete env.GITHUB_TOKEN;
  const script = [
    "set -e",
    ...buildEnvExports(env),
    ...SESSION_CHECKOUT,
    "command -v tmux >/dev/null",
    "echo OPTIO_CHECKOUT_READY",
    "exit 0",
    "",
  ].join("\n");
  const setup = await getRuntime().exec(handle, ["bash", "-s"], { tty: false });
  try {
    await new Promise<void>((resolve, reject) => {
      const fail = () => reject(new Error("Could not prepare session checkout"));
      const timer = setTimeout(fail, 150_000);
      timer.unref();
      let tail = "";
      setup.stdout.on("data", (chunk) => {
        tail = (tail + chunk.toString()).slice(-128);
      });
      setup.stdout.once("end", () => {
        clearTimeout(timer);
        if (tail.trimEnd().endsWith("OPTIO_CHECKOUT_READY")) resolve();
        else fail();
      });
      for (const stream of [setup.stdout, setup.stderr, setup.stdin])
        stream.on("error", () => {
          clearTimeout(timer);
          fail();
        });
      setup.stderr.resume();
      setup.stdin.write(script);
    });
  } finally {
    setup.close();
  }
}
