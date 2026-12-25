/**
 * A private turn can borrow its owner's Codex sign-in when the deployment
 * has no configured key. Never persist the login. Ask the verified socket
 * afresh on each run, including when the owner is on another API replica.
 */
import { randomUUID } from "node:crypto";
import { codexTokenInfo, type LocalDaemonMessage } from "@optio/shared";
import { and, eq, inArray, isNull, or } from "drizzle-orm";
import { db } from "../db/client.js";
import { secrets, sessionShares } from "../db/schema.js";
import { getHost, listHosts, type LocalHostRow } from "./local-host-service.js";
import { HostRequests } from "./local-host-requests.js";
import * as relay from "./local-relay.js";
import { noteCredentialUse } from "./run-credentials.js";
import { isAuthDisabled } from "./oauth/index.js";
import { decrypt, encrypt } from "./secret-service.js";

type Answer = Extract<LocalDaemonMessage, { type: "credentials-result" }>;
type Owner = { userId: string | null; workspaceId: string | null };
export type PairedWork = "job" | { sessionId: string };

const task = "paired-codex-login";
const unavailable = "Codex credentials unavailable. Check the paired machine's sign-in and retry.";
const requests = new HostRequests<Answer>({
  timeoutMs: 45_000,
  timeoutError: () => new Error(unavailable),
  offlineError: () => new Error(unavailable),
});

export function deliverCodexCredentials(hostId: string, msg: Answer): boolean {
  return msg.agent === "codex" && requests.deliver(hostId, msg);
}

function matches(host: LocalHostRow | null, owner: Owner) {
  if (
    !host ||
    host.origin !== "machine" ||
    host.userId !== owner.userId ||
    host.workspaceId !== owner.workspaceId
  )
    return false;
  // Only an explicitly paired, single-user development installation uses
  // the anonymous identity. Never borrow it for organization work.
  return isAuthDisabled()
    ? owner.userId === null && owner.workspaceId === null
    : !!owner.userId && !!owner.workspaceId;
}

function context(hostId: string, owner: Owner, nonce: string) {
  return Buffer.from(JSON.stringify([task, hostId, owner.workspaceId, owner.userId, nonce]));
}

function validate(token: string) {
  const info = codexTokenInfo(token);
  if (info.expiresAt <= Date.now() + 60_000) throw new Error(unavailable);
  return info;
}

relay.onOwnerTask(task, async (hostId, { workspaceId, userId, nonce }) => {
  if (
    (workspaceId !== null && typeof workspaceId !== "string") ||
    (userId !== null && typeof userId !== "string") ||
    typeof nonce !== "string"
  )
    return null;
  const owner = { workspaceId, userId };
  if (!matches(await getHost(hostId), owner)) return null;
  const connection = relay.pairedCodexConnection(hostId, userId, workspaceId);
  if (!connection) return null;
  const result = await requests.ask(hostId, (requestId) => ({
    type: "credentials",
    agent: "codex",
    requestId,
  }));
  if (
    !result.token ||
    !matches(await getHost(hostId), owner) ||
    relay.pairedCodexConnection(hostId, userId, workspaceId) !== connection
  )
    return null;
  validate(result.token);
  // Only a per-request sealed response goes over the inter-replica bus.
  const { iv, ciphertext, authTag, alg } = encrypt(result.token, context(hostId, owner, nonce));
  return {
    alg,
    iv: iv.toString("base64"),
    ciphertext: ciphertext.toString("base64"),
    authTag: authTag.toString("base64"),
  };
});

/**
 * The machine whose Codex sign-in a run without a key borrows, or null for
 * none. Throws when it can't be decided which, or may not be borrowed.
 */
export async function pairedCodexHost(
  owner: Owner,
  work: PairedWork,
): Promise<LocalHostRow | null> {
  if (!owner.userId && !isAuthDisabled()) return null;
  const candidates: LocalHostRow[] = [];
  for (const host of await listHosts(owner.userId)) {
    if (matches(host, owner) && (await relay.hostCapabilities(host.id))?.codexCredentials)
      candidates.push(host);
  }
  if (!candidates.length) return null;
  if (candidates.length !== 1)
    throw new Error(
      "Multiple machines offer Codex credentials. Grant Codex refresh to only one machine.",
    );
  if (owner.userId && owner.workspaceId) {
    const { getUserRole } = await import("./workspace-service.js");
    const role = await getUserRole(owner.workspaceId, owner.userId);
    if (role !== "admin" && role !== "member") throw new Error(unavailable);
  }
  if (work !== "job") {
    // A collaborator can queue work and change files even before a link is
    // revoked. Require a fresh private checkout after any sharing.
    const [shared] = await db
      .select({ id: sessionShares.id })
      .from(sessionShares)
      .where(and(eq(sessionShares.kind, "pod"), eq(sessionShares.targetId, work.sessionId)))
      .limit(1);
    if (shared) throw new Error("Paired Codex credentials require an unshared session.");
  }
  // A damaged key in a more specific scope can look missing after global
  // fallback. Never switch accounts in that case.
  const [key] = await db
    .select({ id: secrets.id })
    .from(secrets)
    .where(
      and(
        inArray(secrets.name, ["OPENAI_API_KEY", "CODEX_AUTH_MODE"]),
        or(
          owner.userId
            ? and(eq(secrets.scope, "user"), eq(secrets.userId, owner.userId))
            : undefined,
          and(
            eq(secrets.scope, "global"),
            or(
              isNull(secrets.workspaceId),
              owner.workspaceId ? eq(secrets.workspaceId, owner.workspaceId) : undefined,
            ),
          ),
        ),
      ),
    )
    .limit(1);
  if (key) throw new Error("Configured Codex credentials require a working OpenAI API key.");
  return candidates[0];
}

export async function pairedCodexLogin(owner: Owner, work: PairedWork): Promise<string | null> {
  const hostId = (await pairedCodexHost(owner, work))?.id;
  if (!hostId) return null;
  const nonce = randomUUID();
  try {
    const reply = await relay.runOnOwner(hostId, task, { ...owner, nonce }, 50_000);
    if (typeof reply === "string" || !reply.result) throw new Error(unavailable);
    const { alg, iv, ciphertext, authTag } = reply.result as Record<string, string>;
    const token = decrypt(
      {
        alg: Number(alg),
        iv: Buffer.from(iv, "base64"),
        ciphertext: Buffer.from(ciphertext, "base64"),
        authTag: Buffer.from(authTag, "base64"),
      },
      context(hostId, owner, nonce),
    );
    const { accountId, expiresAt } = validate(token);
    noteCredentialUse({
      kind: "model-key",
      scope: "personal",
      name: "Codex ChatGPT sign-in (paired machine)",
      value: token,
    });
    return JSON.stringify({ accessToken: token, chatgptAccountId: accountId, expiresAt });
  } catch {
    throw new Error(unavailable);
  }
}
