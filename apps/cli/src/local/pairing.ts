import { createHash, createPublicKey, randomBytes, randomUUID, verify } from "node:crypto";
import { createInterface } from "node:readline/promises";
import type { LocalHost } from "@optio/shared";
import { ApiClient, storedHostFor } from "../api/client.js";
import { getServerUrl, loadConfig } from "../config/config-store.js";
import { loadCredentials } from "../config/credentials-store.js";
import { loadLocalConfig } from "../config/local-store.js";
import {
  audit,
  editPairings,
  loadPairings,
  pairingsExist,
  selectPairing,
  type Grants,
  type Pairing,
} from "../config/pairings.js";
import { hostIdentity } from "./host-identity.js";

export class IdentityError extends Error {}

interface Proof {
  publicKey: string;
  signature: string;
}
type Account = Pick<Pairing, "userId" | "workspaceId" | "account">;
export interface PairOptions {
  server?: string;
  apiKey?: string;
  workspace?: string;
  approve?: boolean;
}

function loopback(server: string) {
  return ["localhost", "127.0.0.1", "[::1]"].includes(new URL(server).hostname);
}

export function localServer(server: string) {
  const url = new URL(server);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !(url.protocol === "https:" || (url.protocol === "http:" && loopback(server)))
  ) {
    throw new Error("Use a clean HTTPS server URL (HTTP is allowed only on loopback)");
  }
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0")
    throw new Error("Enable TLS certificate verification for Optio Local");
  return url.href.replace(/\/+$/, "");
}

export function challenge() {
  return randomBytes(32).toString("base64url");
}

export function verifyIdentity(
  proof: Proof,
  nonce: string,
  scope: [boolean] | [string, string | null, string | null],
  expected?: string,
) {
  try {
    const key = createPublicKey({
      key: Buffer.from(proof.publicKey, "base64url"),
      type: "spki",
      format: "der",
    });
    if (
      (expected === undefined || proof.publicKey === expected) &&
      key.asymmetricKeyType === "ed25519" &&
      verify(
        null,
        Buffer.from(JSON.stringify(["optio-local:v1", nonce, ...scope])),
        key,
        Buffer.from(proof.signature, "base64url"),
      )
    )
      return;
  } catch {
    /* Invalid proof. */
  }
  throw new IdentityError(
    "Server identity changed or could not be verified. Check the deployment before pairing again.",
  );
}

async function identify(server: string, expected?: string) {
  const nonce = challenge();
  const proof = await new ApiClient({ server: localServer(server), isolated: true }).get<
    Proof & { authDisabled: boolean }
  >("/api/local/identity?challenge=" + nonce);
  verifyIdentity(proof, nonce, [proof.authDisabled], expected);
  if (typeof proof.authDisabled !== "boolean" || (proof.authDisabled && !loopback(server))) {
    throw new IdentityError(
      "Remote deployments require sign-in. For development use a trusted loopback endpoint.",
    );
  }
  return proof;
}

async function accountOf(
  client: ApiClient,
  authDisabled: boolean,
  discoverHost = false,
): Promise<Account> {
  const { user, authDisabled: disabled } = await client.get<{
    user: { id: string; email: string; workspaceId?: string; workspaceRole?: string };
    authDisabled: boolean;
  }>("/api/auth/me");
  if (
    authDisabled !== disabled ||
    !user ||
    (disabled
      ? user.id !== "local"
      : !user.id ||
        !user.workspaceId ||
        (!discoverHost && !["admin", "member"].includes(user.workspaceRole ?? "")) ||
        (client.getWorkspaceId() && user.workspaceId !== client.getWorkspaceId()))
  ) {
    throw new IdentityError(
      "Verify your account and active workspace. Local requires a workspace member.",
    );
  }
  return {
    userId: disabled ? null : user.id,
    workspaceId: disabled ? null : user.workspaceId!,
    account: user.email || user.id,
  };
}

// Probe with no credentials first. A changed identity, even on localhost,
// receives neither a PAT nor the list of directories or live terminals.
export async function verifiedClient(pair: Pairing, valid = () => true) {
  if (!pair.publicKey) throw new IdentityError("Local pairing has no pinned identity");
  const identity = await identify(pair.server, pair.publicKey);
  if (identity.authDisabled !== (pair.userId === null) || !valid())
    throw new IdentityError("Local pairing changed");
  const client = new ApiClient({
    server: pair.server,
    isolated: true,
    apiKey: pair.token,
    workspaceId: pair.workspaceId ?? undefined,
  });
  const account = await accountOf(client, identity.authDisabled);
  if (account.userId !== pair.userId || account.workspaceId !== pair.workspaceId)
    throw new IdentityError("Account or workspace changed. Check your pairing.");
  return client;
}

export function publicPairing(pair: Pairing) {
  const { name, server, account, userId, workspaceId, hostId } = pair;
  const fingerprint =
    "SHA256:" +
    createHash("sha256").update(Buffer.from(pair.publicKey, "base64url")).digest("base64url");
  return { name, server, fingerprint, account, userId, workspaceId, hostId };
}

export async function confirmGrants(pair: Pairing, approve?: boolean) {
  process.stderr.write(
    JSON.stringify(
      { ...publicPairing(pair), grants: pair.grants, folders: pair.dirs.map((d) => d.path) },
      null,
      2,
    ) + "\n",
  );
  if (pair.grants.execute)
    process.stderr.write(
      "Shell access runs commands as you and can read files and credentials anywhere your account can, beyond the starting directory. Use a separate OS account for different trust levels.\n",
    );
  if (pair.grants.execute)
    process.stderr.write(
      !pair.grants.sessionTitles
        ? "It can list the Claude Code and Codex sessions in the starting directories, without their titles. Pass --session-titles to send titles too.\n"
        : "It can list the Claude Code and Codex sessions in the starting directories, with their titles. Pass --no-session-titles to keep titles on this machine.\n",
    );
  if (pair.grants.remoteDirs)
    process.stderr.write(
      "The deployment can add and remove starting directories on this machine.\n",
    );
  if (pair.grants.refreshClaude)
    process.stderr.write(
      "The deployment can request this machine's Claude access token, including automatic renewal.\n",
    );
  if (pair.grants.refreshCodex)
    process.stderr.write(
      "The deployment can request this machine's Codex ChatGPT access token, including automatic renewal. Its pods can use your account and plan limits. Only approve deployments you trust.\n" +
        (pair.userId === null
          ? "Sign-in is disabled on this deployment: anyone who can reach its API can run work with your ChatGPT login.\n"
          : ""),
    );
  if (approve) return;
  if (!process.stdin.isTTY)
    throw new Error("Local approval required. Review the grants and rerun with --approve.");
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    if (
      (await rl.question("Approve these settings on this machine? [y/N] ")).trim().toLowerCase() !==
      "y"
    )
      throw new Error("Pairing cancelled");
  } finally {
    rl.close();
  }
}

// Keep even an unpaired local status or claim --host request on its
// chosen origin. Generic CLI commands have different environment defaults.
async function onboardingClient(opts: PairOptions, discoverHost = false) {
  const config = loadConfig();
  const target = getServerUrl(config, opts.server ?? process.env.OPTIO_SERVER);
  if (!target) throw new Error("Specify --server <url> or run optio login first");
  const server = localServer(target);
  const previous = loadPairings().find((p) => p.server === server);
  const identity = await identify(server, previous?.publicKey);
  const key = storedHostFor(config, server);
  const envMatches = process.env.OPTIO_SERVER?.replace(/\/+$/, "") === server;
  const explicit = opts.apiKey ?? (envMatches ? process.env.OPTIO_TOKEN : undefined);
  const token = identity.authDisabled
    ? undefined
    : (explicit ?? (key ? loadCredentials().hosts[key]?.token : undefined));
  if (!identity.authDisabled && !token?.startsWith("optio_pat_"))
    throw new Error(
      "Run optio login for this server, or supply both OPTIO_SERVER and OPTIO_TOKEN for this pairing",
    );
  const client = new ApiClient({
    server,
    isolated: true,
    apiKey: token,
    workspaceId: opts.workspace ?? (!explicit && key ? config.hosts[key]?.workspaceId : undefined),
  });
  const account = await accountOf(client, identity.authDisabled, discoverHost);
  return { client, identity, account, server, target, token };
}

// Only CLI flags constrain a previously approved destination. Ambient
// credentials or a later login for another server must never redirect it.
// No network calls here: pausing and revoking must also work while offline.
export function hasExplicitTarget(opts: PairOptions) {
  return opts.server !== undefined || opts.workspace !== undefined || opts.apiKey !== undefined;
}

export function matchesTarget(pair: Pairing, opts: PairOptions) {
  return (
    (opts.server === undefined || localServer(opts.server) === pair.server) &&
    (opts.workspace === undefined || opts.workspace === pair.workspaceId) &&
    (opts.apiKey === undefined || opts.apiKey === pair.token)
  );
}

export function checkTarget(pair: Pairing | undefined, opts: PairOptions) {
  if (pair ? !matchesTarget(pair, opts) : hasExplicitTarget(opts))
    throw new Error("Explicit server, workspace or API key does not match the selected pairing");
}

export function directoryPairing(opts: PairOptions & { pairing?: string }) {
  const pair = selectPairing(opts.pairing);
  checkTarget(pair, opts);
  return pair;
}

export async function commandPairing(opts: PairOptions & { pairing?: string }) {
  const pair = selectPairing(opts.pairing);
  if (!pair) return { client: (await onboardingClient(opts)).client, pair };
  checkTarget(pair, opts);
  return { pair, client: await verifiedClient(pair) };
}

export async function pairServer(
  name: string,
  opts: PairOptions,
  grants: Grants,
  mode: "named" | "first" | "provisioned" = "named",
): Promise<Pairing> {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(name))
    throw new Error("Choose a short pairing name using letters, numbers, _ or -");
  if (loadPairings().some((p) => p.name === name))
    throw new Error("That name is already paired. Use optio local grants to update permissions.");
  const { client, identity, account, server, target, token } = await onboardingClient(
    opts,
    mode === "provisioned",
  );
  const id = randomUUID();
  const machine = hostIdentity({ env: mode === "provisioned" ? process.env : {} });
  const old = loadLocalConfig();
  if (
    !pairingsExist() &&
    mode === "named" &&
    (old.dirs.length || Object.keys(old.hostIds).length)
  ) {
    throw new Error(
      "Run optio local up for your original deployment first to approve the migration, then add this pairing.",
    );
  }
  const legacy = mode === "first" ? old : undefined;
  const hostId = machine.hostId ?? legacy?.hostIds[target] ?? legacy?.hostIds[server];
  let hostname = machine.hostname.slice(0, 216) + "-" + id;
  if (hostId) {
    const { hosts } = await client.get<{ hosts: LocalHost[] }>("/api/local/hosts");
    const host = hosts.find(
      (h) =>
        h.id === hostId &&
        h.userId === account.userId &&
        (mode === "provisioned" || h.workspaceId === account.workspaceId),
    );
    if (!host)
      throw new IdentityError(
        "Previously registered host unavailable for this account and workspace. Check your login or create a fresh named pairing.",
      );
    if (mode === "provisioned") {
      // The bundle includes a host id and owner PAT. The PAT initially
      // selects the owner's default workspace, which may be a different one.
      if (!host.origin || host.origin === "machine" || !token || !host.workspaceId)
        throw new IdentityError("Expected an authenticated, pre-registered remote workspace");
      const scoped = await accountOf(
        new ApiClient({ server, isolated: true, apiKey: token, workspaceId: host.workspaceId }),
        false,
      );
      if (scoped.userId !== host.userId || scoped.workspaceId !== host.workspaceId)
        throw new IdentityError("Remote workspace owner changed");
      account.workspaceId = scoped.workspaceId;
    }
    hostname = host.hostname;
  } else if (legacy && Object.keys(legacy.hostIds).length > 0) {
    throw new IdentityError(
      "Existing directories belong to another server. Use optio local pair for a new deployment.",
    );
  }
  const pair: Pairing = {
    id,
    name,
    revision: randomUUID(),
    paused: false,
    ...(legacy && hostId ? { pendingImport: true } : {}),
    server,
    publicKey: identity.publicKey,
    ...account,
    token,
    hostId,
    hostname,
    dirs: legacy?.dirs.map(({ path }) => ({ path })) ?? [],
    grants: { ...grants },
  };
  // This machine ran Optio before it could be asked about titles: leave them off.
  if (pair.pendingImport && pair.grants.sessionTitles) delete pair.grants.sessionTitles;
  // Managed workspaces have a single pre-registered host, explicitly provisioned
  // by Optio. They never join the local store or inherit machine credentials.
  if (mode === "provisioned") {
    // The provisioned host id and account bind this workspace across restarts.
    pair.id = createHash("sha256")
      .update(JSON.stringify([server, pair.publicKey, pair.userId, pair.workspaceId, pair.hostId]))
      .digest("hex");
    return pair;
  }
  checkTarget(pair, opts);
  await confirmGrants(pair, opts.approve);
  editPairings((pairs) => {
    if (
      pairs.some(
        (p) =>
          p.name === name ||
          (p.publicKey === pair.publicKey &&
            p.server === pair.server &&
            p.userId === pair.userId &&
            p.workspaceId === pair.workspaceId),
      )
    )
      throw new Error("Deployment or name already paired");
    pairs.push(pair);
  });
  audit(pair, "paired");
  return pair;
}
