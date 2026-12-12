import { opencodeRunSecrets } from "./opencode-provider-secrets.js";
import { resolveSecretsForTask } from "./secret-service.js";

/**
 * The secrets a Repo Task or PR review run is given by name: the ones its
 * adapter requires and its git token (each must be stored), plus, for
 * OpenCode, its provider keys under their own rule (`opencodeRunSecrets`:
 * any stored one, or none at all with a custom base URL). The task worker
 * and the PR-review worker both resolve through here, so the rule cannot
 * differ between them.
 */
export async function repoRunSecrets(run: {
  agentType: string;
  secretNames: string[];
  repoUrl: string;
  workspaceId: string | null | undefined;
  userId: string | null | undefined;
  opencodeBaseUrl: unknown;
}): Promise<Record<string, string>> {
  const resolved = await resolveSecretsForTask(
    run.secretNames,
    run.repoUrl,
    run.workspaceId,
    run.userId,
  );
  if (run.agentType === "opencode") {
    Object.assign(
      resolved,
      await opencodeRunSecrets(
        (name) =>
          resolveSecretsForTask([name], run.repoUrl, run.workspaceId, run.userId).then(
            (values) => values[name] ?? null,
            notStored,
          ),
        run.opencodeBaseUrl,
      ),
    );
  }
  return resolved;
}

/**
 * Null for a secret that is not stored. Anything else (a row that no longer
 * decrypts, the database) is the run's error as it stands, not "no key".
 */
function notStored(err: unknown): null {
  if (err instanceof Error && err.message.startsWith("Secret not found:")) return null;
  throw err;
}
