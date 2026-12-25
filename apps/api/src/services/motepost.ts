import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { isAbsolute, join } from "node:path";
import { readFile, mkdir, lstat, rmdir } from "node:fs/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { MotePostChannel, MotePostGrant } from "@optio/shared";
import { z } from "zod";

type Owner = { workspaceId: string | null; userId: string | null };
const path = z.string().min(1).refine(isAbsolute);
const address = z.string().regex(/^mp1_[A-Za-z0-9_-]{86}$/);
const handle = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,47}$/)
  .refine((value) => !["everyone", "here"].includes(value));
const binding = z
  .object({
    workspaceId: z.string().uuid().nullable(),
    userId: z.string().uuid().nullable(),
    owner: address,
    board: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
    group: z.string().regex(/^g_[0-9a-f]{64}$/),
    origin: z.string().url(),
    viewToken: path,
    rosterFile: path.optional(),
    agents: z
      .array(
        z
          .object({
            id: z.string().uuid(),
            handle,
            teams: z.array(handle).max(32).optional(),
            address,
            channels: z.array(z.string()).min(1),
          })
          .strict(),
      )
      .max(24)
      .optional(),
    // The account's built-in Optio Agent, shared by all of its conversations.
    // Checked on its own (optioRegistration): a mistake in it must not take the
    // boards, and everyone else's agents on them, down with it.
    optioAgent: z.unknown(),
    indexed: z.boolean().optional(),
    transport: z.enum(["mailbox", "stream"]).optional(),
    writeToken: path.optional(),
    channels: z
      .array(
        z
          .object({
            name: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
            access: z.enum(["read", "post"]),
            personalPost: z.boolean().optional(),
          })
          .strict(),
      )
      .min(1)
      .max(256),
  })
  .strict();
const optioEntry = z
  .object({
    handle,
    address,
    channels: z.array(z.string()).min(1),
    teams: z.array(handle).max(32).optional(),
  })
  .strict();
const config = z.object({ binary: path, homes: path, boards: z.array(binding).max(256) }).strict();

// This file and all MotePost homes stay on the API host. A missing scope
// is never a wildcard. Re-read the policy for each request and after approval.
export async function boardScopes(): Promise<Owner[]> {
  const file = process.env.OPTIO_MOTEPOST_CONFIG;
  if (!file) return [];
  const scopes = new Map<string, Owner>();
  for (const { workspaceId, userId, agents, optioAgent } of config.parse(
    JSON.parse(await readFile(file, "utf8")),
  ).boards) {
    if (agents?.length || optioAgent)
      scopes.set(JSON.stringify([workspaceId, userId]), { workspaceId, userId });
  }
  return [...scopes.values()];
}

async function bindings(actor: Owner) {
  const file = process.env.OPTIO_MOTEPOST_CONFIG;
  if (!file) return [];
  try {
    const { binary, homes, boards } = config.parse(JSON.parse(await readFile(file, "utf8")));
    const seen = new Set<string>();
    const scoped = boards.filter(
      (b) => b.workspaceId === actor.workspaceId && b.userId === actor.userId,
    );
    // The session picker and approval card identify boards by name.
    if (new Set(scoped.map((b) => b.board)).size !== scoped.length) throw new Error();
    return scoped.flatMap((b) =>
      b.channels.map(({ name, access, personalPost }) => {
        const id = createHash("sha256")
          .update(JSON.stringify([b.workspaceId, b.userId, b.owner, b.board, name]))
          .digest("hex");
        if (seen.has(id) || ((access === "post" || personalPost) && !b.writeToken))
          throw new Error();
        seen.add(id);
        const channel: MotePostChannel = {
          id,
          group: b.group,
          board: b.board,
          channel: name,
          canPost: access === "post",
          ...(b.indexed ? { indexed: true } : {}),
          ...(b.indexed && b.transport === "stream" ? { canSubscribe: true } : {}),
          ...(personalPost ? { personalPost: true } : {}),
        };
        return { binary, homes, b, channel };
      }),
    );
  } catch {
    // Suppress configuration values, paths and parser diagnostics.
    throw new Error("MotePost configuration is unavailable");
  }
}

// A handle is a routing hint only. Match the immutable agent UUID and
// operator-pinned signing address in addition to the authenticated owner.
export async function boardRegistrations(actor: Owner) {
  const registrations = new Map<
    string,
    { id: string; handle: string; address: string; teams: string[]; channels: MotePostChannel[] }
  >();
  const handles = new Map<string, string>();
  const addresses = new Map<string, string>();
  const teams = new Set<string>();
  for (const { b, channel } of await bindings(actor)) {
    for (const entry of b.agents ?? []) {
      if (!entry.channels.includes(channel.channel)) continue;
      const prev = registrations.get(entry.id);
      const names = [...new Set(entry.teams ?? [])].sort();
      for (const team of names) teams.add(team);
      if (
        (prev && names.join(",") !== prev.teams.join(",")) ||
        !channel.indexed ||
        !channel.canPost ||
        (prev && (prev.handle !== entry.handle || prev.address !== entry.address)) ||
        (handles.has(entry.handle) && handles.get(entry.handle) !== entry.id) ||
        (addresses.has(entry.address) && addresses.get(entry.address) !== entry.id) ||
        prev?.channels.some((c) => c.id === channel.id)
      )
        throw new Error("Invalid board agent configuration");
      handles.set(entry.handle, entry.id);
      addresses.set(entry.address, entry.id);
      registrations.set(entry.id, {
        ...entry,
        teams: names,
        channels: [...(prev?.channels ?? []), channel],
      });
    }
  }
  if ([...teams].some((name) => handles.has(name)))
    throw new Error("Team handle conflicts with an agent");
  return [...registrations.values()];
}

/**
 * The Optio Agent's own entry. One identity per account: every board that
 * names it must agree on the handle, address and teams. Its handle and address
 * belong to nobody else, so a mention or a signature is never ambiguous.
 */
export async function optioRegistration(actor: Owner) {
  type Entry = { handle: string; address: string; teams: string[]; channels: MotePostChannel[] };
  let found = null as Entry | null;
  const taken = new Set<string>();
  // Names what is wrong and never a configured value.
  const invalid = (why: string) => new Error("Invalid Optio Agent board configuration: " + why);
  for (const { b, channel } of await bindings(actor)) {
    for (const agent of b.agents ?? [])
      for (const name of [agent.handle, agent.address, ...(agent.teams ?? [])]) taken.add(name);
    if (b.optioAgent == null) continue;
    const parsed = optioEntry.safeParse(b.optioAgent);
    if (!parsed.success)
      throw invalid(
        "check optioAgent " +
          [...new Set(parsed.error.issues.map((i) => String(i.path[0] ?? "for unknown fields")))]
            .sort()
            .join(", "),
      );
    const entry = parsed.data;
    if (entry.channels.some((name) => !b.channels.some((c) => c.name === name)))
      throw invalid("optioAgent.channels names a channel the board doesn't have");
    if (!entry.channels.includes(channel.channel)) continue;
    const teams = [...new Set(entry.teams ?? [])].sort();
    if (!channel.indexed) throw invalid("its board must be indexed");
    if (
      found &&
      (found.handle !== entry.handle ||
        found.address !== entry.address ||
        found.teams.join(",") !== teams.join(","))
    )
      throw invalid("handle, address and teams must match on every board");
    found = {
      handle: entry.handle,
      address: entry.address,
      teams,
      channels: [...(found?.channels ?? []), channel],
    };
  }
  if (found && (taken.has(found.handle) || taken.has(found.address)))
    throw invalid("handle or address belongs to another agent or team");
  if (found && found.teams.includes(found.handle)) throw invalid("handle is also one of its teams");
  return found;
}

/**
 * Names a channel for a workspace setting. Channel ids differ per account; the
 * pinned board owner, board and channel names do not, and survive a new roster.
 */
export async function boardChannelKey(actor: Owner, channelId: string) {
  const target = (await bindings(actor)).find((t) => t.channel.id === channelId);
  return target ? [target.b.owner, target.b.board, target.channel.channel].join("/") : null;
}

export async function motePostCatalog(actor: Owner): Promise<MotePostChannel[]> {
  return (await bindings(actor)).map((x) => x.channel);
}

export async function selectedChannels(actor: Owner, grants: MotePostGrant[]) {
  const catalog = await motePostCatalog(actor);
  const selected = new Map<string, MotePostChannel>();
  for (const g of grants) {
    const entry = catalog.find((c) => c.id === g.id);
    if (!entry || selected.has(g.id) || (g.access === "post" && !entry.canPost)) return null;
    selected.set(g.id, { ...entry, canPost: g.access === "post" });
  }
  return [...selected.values()];
}

type SessionIdentity = { sessionId: string; address: string };
const run = promisify(execFile);
type Target = Awaited<ReturnType<typeof bindings>>[number];
const homeName = z.union([
  z.string().uuid(),
  z.string().regex(/^agent-[a-f0-9-]{36}$/),
  z.string().regex(/^reader-[a-f0-9]{64}$/),
  z.string().regex(/^optio-[a-f0-9]{64}$/),
]);
const homeOf = (t: Target, id: string) => join(t.homes, homeName.parse(id));

// A personal reader is bound to the authenticated workspace and account.
// Its home cannot be supplied in a session ID or used to issue a turn token.
export const personalReader = (actor: Owner, create = false) =>
  accountIdentity("reader", actor, create);

// The Optio Agent's identity belongs to the account, never to one conversation.
export const optioIdentity = (actor: Owner, create = false) =>
  accountIdentity("optio", actor, create);

async function accountIdentity(kind: "reader" | "optio", actor: Owner, create: boolean) {
  const [target] = await bindings(actor);
  if (!target) return null;
  // bindings already matched both fields exactly. Derive the stable directory
  // name solely from the validated config IDs, independent of login method.
  const { workspaceId, userId } = target.b;
  const sessionId =
    kind +
    "-" +
    createHash("sha256")
      .update(JSON.stringify([workspaceId, userId]))
      .digest("hex");
  try {
    const home = homeOf(target, sessionId);
    if (create) await mkdir(home, { recursive: true, mode: 0o700 });
    else if (!(await lstat(join(home, "identity.key"))).isFile()) return null;
    return { sessionId, address: address.parse((await cli(target, sessionId, ["init"])).address) };
  } catch (err) {
    if (!create && (err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error("MotePost profile unavailable");
  }
}

async function cli(t: Target, sessionId: string, args: string[], input?: string) {
  const task = run(t.binary, args, {
    env: { MOTEPOST_HOME: homeOf(t, sessionId) },
    timeout: 5000,
    maxBuffer: 65536,
  });
  if (input !== undefined) {
    // An early rejection by the child can close stdin before the write.
    task.child.stdin?.on("error", () => {}).end(input);
  }
  return JSON.parse((await task).stdout);
}

// Allocate once, before publishing the session. Never use a pre-existing
// directory, a shared host identity or a key supplied by a browser.
export async function createMotePostIdentity(
  actor: Owner,
  sessionId: string,
  grants: MotePostGrant[],
) {
  try {
    const target = (await bindings(actor)).find((t) => t.channel.id === grants[0].id);
    if (!target) throw new Error();
    await mkdir(homeOf(target, sessionId), { mode: 0o700 });
    return address.parse((await cli(target, sessionId, ["init"])).address);
  } catch {
    throw new Error("Unable to provision the session's MotePost identity");
  }
}

// Only the board owner can authorize enrollment in a signed roster.
// Never derive either pin, a token path or a command from the uploaded file.
export async function joinMotePostBoard(
  actor: Owner,
  identity: SessionIdentity,
  grants: MotePostGrant[],
  roster: string,
) {
  if (Buffer.byteLength(roster) > 32768) return false;
  try {
    const group = JSON.parse(roster);
    const target = (await bindings(actor)).find(
      (t) =>
        t.b.group === group.id &&
        t.b.owner === group.owner &&
        t.b.board === group.name &&
        grants.some((g) => g.id === t.channel.id && (g.access === "read" || t.channel.canPost)),
    );
    if (!target || !Array.isArray(group.members) || !group.members.includes(identity.address))
      return false;
    await cli(
      target,
      identity.sessionId,
      ["group", "join", "--from", target.b.owner, "--group", target.b.group],
      roster,
    );
    if (target.b.indexed)
      await cli(target, identity.sessionId, ["board", "index", "--group", target.b.group]);
    return !!(await verifiedRoster(target, identity));
  } catch {
    return false;
  }
}

async function verifiedRoster(target: Target, identity: SessionIdentity) {
  try {
    const { sessionId } = identity;
    if (!(await lstat(join(homeOf(target, sessionId), "identity.key"))).isFile()) return null;
    const status = target.b.indexed
      ? await cli(target, sessionId, ["board", "status", "--group", target.b.group])
      : null;
    if (target.b.indexed && status?.indexed !== true) return null;
    const group = status
      ? status.group
      : await cli(target, sessionId, ["group", "show", "--group", target.b.group]);
    const valid =
      group.owner === target.b.owner &&
      group.name === target.b.board &&
      group.id === target.b.group &&
      group.members.includes(identity.address) &&
      (status ? status.address : (await cli(target, sessionId, ["init"])).address) ===
        identity.address;
    return valid
      ? {
          group: target.b.group,
          owner: target.b.owner,
          members: address.array().parse(group.members),
        }
      : null;
  } catch {
    return null;
  }
}

export async function enrollmentStatus(
  actor: Owner,
  identity: SessionIdentity,
  grants: MotePostGrant[],
  rosters?: Map<string, { group: string; owner: string; members: string[] }>,
) {
  const available = new Map((await bindings(actor)).map((t) => [t.channel.id, t]));
  const checked = new Map<Target["b"], boolean>();
  const channels = [];
  for (const grant of grants) {
    const t = available.get(grant.id);
    if (!t || (grant.access === "post" && !t.channel.canPost)) return null;
    if (!checked.has(t.b)) {
      let roster = await verifiedRoster(t, identity);
      // A configured file distributes an owner-approved roster. It cannot
      // choose either pin or add channels to the original session grant.
      if (!roster && t.b.rosterFile) {
        try {
          const raw = await readFile(t.b.rosterFile, "utf8");
          if (
            JSON.parse(raw)?.id === t.b.group &&
            (await joinMotePostBoard(actor, identity, grants, raw))
          )
            roster = await verifiedRoster(t, identity);
        } catch {
          // A missing or invalid roster leaves this identity pending.
        }
      }
      checked.set(t.b, !!roster);
      if (roster) rosters?.set(roster.group, roster);
    }
    channels.push({
      ...t.channel,
      canPost: grant.access === "post",
      enrolled: checked.get(t.b) === true,
    });
  }
  return channels;
}

export const feedOptions = {
  view: z.enum(["chat", "topics"]).optional(),
  search: z.string().min(1).max(256).optional(),
  thread: z
    .string()
    .regex(/^[0-9a-f]{32}$/)
    .optional(),
  before: z
    .string()
    .regex(/^[0-9a-f]{32}$/)
    .optional(),
  limit: z.number().int().min(1).max(20).default(5),
};

export const contextOptions = { id: z.string().regex(/^[a-f0-9]{32}$/), limit: feedOptions.limit };
export const catchupOptions = {
  after: z
    .string()
    .regex(/^[a-f0-9]{32}$/)
    .optional(),
  limit: z.number().int().min(1).max(20).default(5),
};

export async function motePostMembers(
  actor: Owner,
  identity: SessionIdentity,
  channels: MotePostChannel[],
  id: string,
) {
  const target = (await bindings(actor)).find((t) => t.channel.id === id);
  if (!target || !channels.some((c) => c.id === id && c.group === target.b.group))
    throw new MotePostAccessError("Channel unavailable");
  const roster = await verifiedRoster(target, identity);
  if (!roster) throw new MotePostAccessError("Not enrolled");
  return roster;
}

export class MotePostAccessError extends Error {}

// Only host-chosen arguments ever reach the executable. Read operations
// start a process without a write token, even for a posting grant.
// Lease one idle, read-only process at a time. Authorization and the
// signed roster are checked before every lease. Writers are never pooled.
const readers = new Map<string, { client: Client; timer: NodeJS.Timeout }>();
function discardReader(key: string) {
  const idle = readers.get(key);
  if (!idle) return;
  clearTimeout(idle.timer);
  readers.delete(key);
  void idle.client.close().catch(() => {});
}
function releaseReader(key: string, client: Client) {
  discardReader(key);
  if (readers.size >= 16) discardReader(readers.keys().next().value!);
  const timer = setTimeout(() => discardReader(key), 10000);
  timer.unref();
  readers.set(key, { client, timer });
}
async function readerKey(t: Target, identity: SessionIdentity) {
  const home = homeOf(t, identity.sessionId);
  const files = await Promise.all(
    [t.binary, t.b.viewToken, join(home, "identity.key"), join(home, t.b.group, "archive.db")].map(
      async (file) => {
        const s = await lstat(file);
        return [file, s.dev, s.ino, s.ctimeMs, s.mode];
      },
    ),
  );
  return JSON.stringify([
    identity.address,
    t.channel.id,
    t.b.group,
    t.b.origin,
    t.b.transport,
    files,
  ]);
}

export async function callMotePost(
  actor: Owner,
  identity: SessionIdentity,
  channels: MotePostChannel[],
  id: string,
  request:
    | { tool: "feed" | "catchup" | "context" | "subscribe"; args: Record<string, unknown> }
    | { tool: "post" | "publish"; text: string; replyTo?: string },
) {
  const grant = channels.find((g) => g.id === id);
  const target = (await bindings(actor)).find((x) => x.channel.id === id);
  const write = "text" in request;
  const personal = identity.sessionId.startsWith("reader-");
  if (
    !grant ||
    !target ||
    grant.group !== target.b.group ||
    (request.tool === "post" && (personal || !grant.canPost || !target.channel.canPost)) ||
    (request.tool === "publish" &&
      (!personal || !grant.personalPost || !target.channel.personalPost)) ||
    (request.tool === "subscribe" && !target.channel.canSubscribe) ||
    ((request.tool === "catchup" || request.tool === "context") && !target.b.indexed) ||
    !(await verifiedRoster(target, identity))
  )
    throw new MotePostAccessError("MotePost channel unavailable");
  const { binary, b, channel } = target;
  const key = !write && b.indexed ? await readerKey(target, identity) : null;
  const idle = key ? readers.get(key) : undefined;
  if (key && idle) {
    clearTimeout(idle.timer);
    readers.delete(key);
  }
  const client = idle?.client ?? new Client({ name: "optio", version: "1" });
  let reusable = false;
  try {
    if (!idle) {
      const transport = new StdioClientTransport({
        command: binary,
        env: { MOTEPOST_HOME: homeOf(target, identity.sessionId) },
        stderr: "ignore",
        args: [
          "board",
          "mcp",
          "--group",
          b.group,
          "--channel",
          channel.channel,
          "--url",
          b.origin,
          "--view-token",
          b.viewToken,
          ...(b.transport === "stream" ? ["--transport", "stream"] : []),
          ...(write && b.writeToken ? ["--write-token", b.writeToken] : []),
        ],
      });
      await client.connect(transport);
    }
    if (!write) {
      const sync = await client.callTool({ name: "sync", arguments: {} });
      if (sync.isError) throw new Error("MotePost sync failed");
      if (z.object({ more: z.boolean().optional() }).parse(sync.structuredContent).more)
        throw new MotePostSyncPending();
    }
    const schemas = {
      feed: feedOptions,
      context: contextOptions,
      catchup: catchupOptions,
      subscribe: { after: catchupOptions.after },
    };
    const args = write
      ? { body: { text: request.text, reply_to: request.replyTo } }
      : z.object(schemas[request.tool]).strict().parse(request.args);
    const result = await client.callTool({ name: write ? "post" : request.tool, arguments: args });
    if (result.isError || !result.structuredContent) throw new Error("MotePost operation failed");
    reusable = true;
    return result.structuredContent;
  } finally {
    if (key && reusable) releaseReader(key, client);
    else await client.close();
  }
}

export class MotePostSyncPending extends Error {}

// Keep mute preferences with the persistent identity so a Redis restart cannot
// silently re-enable notifications. Never use an untrusted post as a path.
export async function boardThreadMuted(
  actor: Owner,
  identity: SessionIdentity,
  channel: MotePostChannel,
  root: string,
  muted?: boolean,
) {
  const target = (await bindings(actor)).find(
    (t) => t.channel.id === channel.id && t.b.group === channel.group,
  );
  if (
    !target ||
    !identity.sessionId.startsWith("agent-") ||
    !target.b.agents?.some(
      (a) =>
        "agent-" + a.id === identity.sessionId &&
        a.address === identity.address &&
        a.channels.includes(channel.channel),
    )
  )
    throw new MotePostAccessError("Board agent unavailable");
  const key = createHash("sha256")
    .update(JSON.stringify([channel.group, channel.id, identity.address, root]))
    .digest("hex");
  const marker = join(homeOf(target, identity.sessionId), ".muted-" + key);
  try {
    if (muted === true) await mkdir(marker, { mode: 0o700, recursive: true });
    if (muted === false) await rmdir(marker);
    return muted ?? (await lstat(marker)).isDirectory();
  } catch (err) {
    if (muted !== true && (err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw new MotePostAccessError("Thread preference unavailable");
  }
}
