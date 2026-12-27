/** Credentials for the controller MCP and the legacy inter-agent HTTP API.
 * Run credentials are never user sessions. They are usable only here, expire
 * after 24 hours, and are checked against the live run on every request.
 * Redis keeps the current grant per attempt, so issuing a new one invalidates
 * the previous attempt even if that run is resumed within the expiry window.
 */
import type { MotePostChannel, WorkSettings } from "@optio/shared";
import { persistentBoardAccess } from "./board-delivery.js";
import { enrollmentStatus } from "./motepost.js";
import { conversationExposed } from "./board-exposure.js";
import { optioBoardAccess, type OptioBoardAccess } from "./optio-board.js";
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client.js";
import { workRuns, workDefinitions, interactiveSessions, sessionChatTurns } from "../db/schema.js";
import { getRedisClient } from "./event-bus.js";
import { getPersistentAgentTurn, getPersistentAgentUnscoped } from "./persistent-agent-service.js";
import { validateApiKey } from "./api-key-service.js";
import { getUserRole } from "./workspace-service.js";
import { accessNotingDeploymentAdmin } from "./deployment-admin-audit.js";
import { isAuthDisabled } from "./oauth/index.js";
import { mayPreviewInstance, type PreviewOrigin } from "./instance-preview-access.js";
import type { Actor } from "./ownership.js";
import { startedByPerson, writesNeedApproval, type TurnOrigin } from "./turn-origin.js";

export interface ControllerPrincipal {
  actor: Actor;
  /** When present this credential can ONLY use these MotePost channels. */
  motePost?: { address: string; channels: (MotePostChannel & { enrolled: boolean })[] };
  /** The board credential of an Optio Agent turn: the account's one identity. */
  optioBoard?: OptioBoardAccess;
  access: "read" | "manage";
  name: string;
  /** `confirmWrites` is already true for a turn no person started (turn-origin.ts)
   * and for a conversation that has read the message board (board-exposure.ts). */
  sessionPolicy?: {
    confirmWrites: boolean;
    /** The workspace lets it write without asking; board text it has read is why it asks. */
    boardMarked?: boolean;
    enabledTools: string[];
    instancePreview?: boolean;
    origin: TurnOrigin;
  };
  /** Its open membership of an agent team, when an agent started it (agent-teams.ts). */
  teamMemberId?: string;
  /** Its credential reports to its team and reads its own inbox, and does nothing else. */
  teamOnly?: boolean;
  run?: {
    kind: "work-run" | "turn" | "session-turn";
    sessionId?: string;
    id: string;
    agentId?: string;
    slug?: string;
  };
}

const Grant = z
  .object({
    kind: z.enum(["work-run", "turn", "session-turn"]),
    id: z.string().uuid(),
    workspaceId: z.string().uuid().nullable(),
    ownerUserId: z.string().uuid().nullable(),
    access: z.enum(["read", "manage", "messages", "motepost", "team"]),
    nonce: z.string().uuid(),
    exp: z.number().int(),
  })
  .strict();
type Grant = z.infer<typeof Grant>;
const TTL = 24 * 60 * 60;
const PREFIX = "optio_run_";
/** The Redis key holding a run's current grant nonce: the newest issue is the only valid one. */
export const controllerGrantKey = (g: Pick<Grant, "kind" | "id" | "access">) =>
  `optio:controller-grant:${g.kind}:${g.id}:${g.access === "messages" || g.access === "motepost" ? g.access : "mcp"}`;
const key = controllerGrantKey;

function signature(body: string): Buffer {
  const root = process.env.OPTIO_ENCRYPTION_KEY;
  if (!root) throw new Error("OPTIO_ENCRYPTION_KEY required for controller credentials");
  return createHmac("sha256", root).update(`optio-controller:v1:${body}`).digest();
}

export async function issueControllerToken(input: Omit<Grant, "nonce" | "exp">): Promise<string> {
  const grant: Grant = { ...input, nonce: randomUUID(), exp: Math.floor(Date.now() / 1000) + TTL };
  const body = Buffer.from(JSON.stringify(grant)).toString("base64url");
  const token = `${PREFIX}${body}.${signature(body).toString("base64url")}`;
  await getRedisClient().set(key(grant), grant.nonce, "EX", TTL);
  return token;
}

/** Pure verification before touching Redis or the database. */
function parseControllerToken(token: string): Grant | null {
  if (!token.startsWith(PREFIX) || token.length > 2048) return null;
  try {
    const parts = token.slice(PREFIX.length).split(".");
    if (parts.length !== 2) return null;
    const actual = Buffer.from(parts[1], "base64url");
    const expected = signature(parts[0]);
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
    const g = Grant.parse(JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")));
    return g.exp > Math.floor(Date.now() / 1000) ? g : null;
  } catch {
    return null;
  }
}

export async function validateControllerToken(
  token: string,
  purpose: "mcp" | "messages" = "mcp",
): Promise<ControllerPrincipal | null> {
  const g = parseControllerToken(token);
  if (!g || (g.access === "messages") !== (purpose === "messages")) return null;
  if ((await getRedisClient().get(key(g))) !== g.nonce) return null;
  const principal = await liveControllerPrincipal(g, purpose);
  if (principal && g.access === "manage" && !g.ownerUserId && g.workspaceId)
    organizationRuns.set(principal, g);
  return principal;
}

// A workspace-scoped run may post to an organization review without acting as
// a user. Only retain the authenticated attempt for the life of this principal.
// Never put a bearer token or its Redis nonce into a review or queue payload.
const organizationRuns = new WeakMap<ControllerPrincipal, Grant>();
const ReviewControllerGrant = z
  .object({
    kind: z.literal("organization-run"),
    runKind: Grant.shape.kind,
    runId: Grant.shape.id,
    workspaceId: z.string().uuid(),
    exp: Grant.shape.exp,
    proof: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();
export type ReviewControllerGrant = z.infer<typeof ReviewControllerGrant>;

function reviewProof(g: Grant) {
  return signature(
    "review-chat:v1:" + JSON.stringify([g.kind, g.id, g.workspaceId, g.exp, g.nonce]),
  );
}

export function reviewControllerGrant(p: ControllerPrincipal): ReviewControllerGrant | undefined {
  const g = organizationRuns.get(p);
  if (
    !g?.workspaceId ||
    g.workspaceId !== p.actor.workspaceId ||
    p.actor.userId !== null ||
    p.run?.kind !== g.kind ||
    p.run.id !== g.id ||
    p.access !== "manage" ||
    isAuthDisabled()
  )
    return undefined;
  return {
    kind: "organization-run",
    runKind: g.kind,
    runId: g.id,
    workspaceId: g.workspaceId,
    exp: g.exp,
    proof: reviewProof(g).toString("hex"),
  };
}

/** Recheck both the attempt and its live permission, including on dispatch. */
export async function liveReviewControllerGrant(raw: unknown, workspaceId: string | null) {
  const parsed = ReviewControllerGrant.safeParse(raw);
  if (!parsed.success || isAuthDisabled()) return false;
  const { runKind: kind, runId: id, workspaceId: scope, exp, proof } = parsed.data;
  if (scope !== workspaceId || exp <= Math.floor(Date.now() / 1000)) return false;
  const access = "manage";
  const nonce = await getRedisClient().get(key({ kind, id, access }));
  if (!nonce) return false;
  const grant: Grant = { kind, id, workspaceId, exp, ownerUserId: null, access, nonce };
  if (!timingSafeEqual(reviewProof(grant), Buffer.from(proof, "hex"))) return false;
  return !!(await liveControllerPrincipal(grant, "mcp"));
}

async function liveControllerPrincipal(
  g: Grant,
  purpose: "mcp" | "messages",
): Promise<ControllerPrincipal | null> {
  let owner: string | null;
  let workspace: string | null;
  let settings: WorkSettings | null;
  let name: string;
  let previewOrigin: PreviewOrigin | undefined;
  let assistant = false;
  let sessionPolicy: ControllerPrincipal["sessionPolicy"];
  let run: NonNullable<ControllerPrincipal["run"]> = { kind: g.kind, id: g.id };
  if (g.kind === "session-turn") {
    if (purpose === "messages") return null;
    const [turn] = await db.select().from(sessionChatTurns).where(eq(sessionChatTurns.id, g.id));
    if (!turn || turn.state !== "running" || turn.finishedAt) return null;
    const [session] = await db
      .select()
      .from(interactiveSessions)
      .where(eq(interactiveSessions.id, turn.sessionId));
    if (!session || session.state !== "active" || !session.agentRuntime) return null;
    owner = session.userId;
    workspace = session.workspaceId;
    settings = session.settings;
    name = session.title ?? "Interactive session";
    assistant = session.assistant;
    const { getSettings } = await import("./optio-settings-service.js");
    if (session.assistant && startedByPerson(turn.origin)) previewOrigin = turn;
    const policy = session.assistant ? await getSettings(workspace) : null;
    const boardMarked = assistant && (await conversationExposed(session.id));
    sessionPolicy = {
      confirmWrites:
        writesNeedApproval(policy?.confirmWrites ?? true, turn.origin) ||
        // It has read what a team member wrote, which may be what it acts on.
        !!turn.readMemberTextAt ||
        boardMarked,
      boardMarked: boardMarked && policy?.confirmWrites === false,
      origin: turn.origin,
      enabledTools: policy?.enabledTools ?? [],
    };
    run = { ...run, sessionId: session.id };
  } else if (g.kind === "turn") {
    const turn = await getPersistentAgentTurn(g.id);
    if (!turn || turn.finishedAt || turn.haltReason || turn.execState === "exited") return null;
    const agent = await getPersistentAgentUnscoped(turn.agentId);
    if (
      !agent ||
      !agent.enabled ||
      agent.controlIntent ||
      !["running", "provisioning"].includes(agent.state)
    )
      return null;
    owner = agent.ownerUserId;
    workspace = agent.workspaceId;
    settings = agent.settings;
    name = agent.name;
    run = { ...run, agentId: agent.id, slug: agent.slug };
  } else {
    if (purpose === "messages") return null;
    const [row] = await db.select().from(workRuns).where(eq(workRuns.id, g.id));
    if (
      !row ||
      row.controlIntent ||
      row.recoveryRequired ||
      row.execState === "exited" ||
      !["running", "provisioning"].includes(row.state) ||
      row.taskType !== "coding"
    )
      return null;
    owner = row.ownerUserId;
    workspace = row.workspaceId;
    name = row.title ?? "Optio work";
    settings = row.settings;
    if (row.kind === "standalone") {
      if (!row.workId) return null;
      const [definition] = await db
        .select()
        .from(workDefinitions)
        .where(eq(workDefinitions.id, row.workId));
      if (!definition || definition.workspaceId !== workspace || definition.ownerUserId !== owner)
        return null;
      settings = definition.settings;
      name = row.title ?? definition.name;
    }
  }
  if (workspace !== g.workspaceId || owner !== g.ownerUserId) return null;
  // A member's credential is worth what its part in the team is worth now, on
  // this call: nothing once it is over, its last report while it is being ended.
  const { standingOf } = await import("./agent-teams.js");
  const { standing, member } = await standingOf(g.kind, g.id);
  if (standing === "over") return null;
  if (
    standing !== "none" &&
    standing !== "active" &&
    (purpose !== "mcp" || g.access === "motepost")
  )
    return null;
  const finishing = standing === "finishing";
  const teamMemberId = standing === "active" || finishing ? member?.id : undefined;
  let motePost: ControllerPrincipal["motePost"];
  let optioBoard: OptioBoardAccess | undefined;
  if (g.access === "motepost" && g.kind === "turn" && run.agentId) {
    const agent = await getPersistentAgentUnscoped(run.agentId);
    if (!agent || agent.workspaceId !== workspace || agent.ownerUserId !== owner) return null;
    const access = await persistentBoardAccess(agent);
    if (!access) return null;
    motePost = access;
  } else if (g.access === "motepost" && assistant) {
    // Which board, channels and key come from the operator's file, live.
    optioBoard = (await optioBoardAccess({ userId: owner, workspaceId: workspace })) ?? undefined;
    if (!optioBoard) return null;
    motePost = { address: optioBoard.address, channels: optioBoard.channels };
  } else if (g.access === "motepost") {
    if (
      g.kind !== "session-turn" ||
      !run.sessionId ||
      !settings?.motePost?.length ||
      !settings.motePostAddress
    )
      return null;
    const allowed = await enrollmentStatus(
      { userId: owner, workspaceId: workspace },
      { sessionId: run.sessionId, address: settings.motePostAddress },
      settings.motePost,
    );
    if (!allowed?.length) return null;
    motePost = { address: settings.motePostAddress, channels: allowed };
  } else if (g.access === "team") {
    if (!teamMemberId) return null;
  } else if (
    purpose === "mcp" &&
    settings?.controllerAccess !== "manage" &&
    settings?.controllerAccess !== g.access
  )
    return null;
  // A removed member or a newly read-only owner cannot keep delegating writes.
  const role = owner && workspace ? await getUserRole(workspace, owner) : null;
  if (owner && workspace && (!role || role === "viewer")) return null;
  if (assistant && sessionPolicy) {
    sessionPolicy.instancePreview =
      !!previewOrigin && (await mayPreviewInstance(previewOrigin, owner, workspace, role));
  }
  return {
    actor: { workspaceId: workspace, userId: owner, isAdmin: false },
    access:
      (g.access === "manage" || g.access === "messages") && !finishing && standing !== "released"
        ? "manage"
        : "read",
    ...(teamMemberId ? { teamMemberId } : {}),
    ...(g.access === "team" || finishing ? { teamOnly: true } : {}),
    ...(motePost ? { motePost } : {}),
    ...(optioBoard ? { optioBoard } : {}),
    name,
    run,
    sessionPolicy,
  };
}

/** PATs use the caller's current workspace role; a run can never pick its workspace. */
export async function authenticateController(
  authorization: string | undefined,
  workspaceId?: string,
): Promise<ControllerPrincipal | null> {
  if (!authorization) {
    return isAuthDisabled() && !workspaceId
      ? {
          actor: { userId: null, workspaceId: null, isAdmin: true },
          access: "manage",
          name: "Local operator",
        }
      : null;
  }
  if (!authorization.startsWith("Bearer ")) return null;
  const token = authorization.slice(7);
  if (token.startsWith(PREFIX)) {
    const principal = await validateControllerToken(token);
    if (workspaceId && principal?.actor.workspaceId !== workspaceId) return null;
    return principal;
  }
  const user = await validateApiKey(token);
  if (!user) return null;
  const ws = workspaceId ?? user.workspaceId;
  if (!ws || !z.string().uuid().safeParse(ws).success) return null;
  // /api/mcp sits outside the auth plugin: a deployment admin acting here
  // through the grant is noted in the workspace's activity log here.
  const role = (await accessNotingDeploymentAdmin(ws, user.id))?.role;
  if (!role) return null;
  return {
    actor: { userId: user.id, workspaceId: ws, isAdmin: role === "admin" },
    access: role === "viewer" ? "read" : "manage",
    name: user.displayName,
  };
}
