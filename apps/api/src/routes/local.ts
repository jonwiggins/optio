import { errorMessage } from "../utils/log-errors.js";
import {
  subagentHistoryParams,
  subagentHistoryQuery,
  subagentSchema,
} from "../schemas/subagent.js";
import { listSubagents, subagentHistory } from "../services/local-subagent-service.js";
import { cancelAsPerson, editAsPerson, runAsPerson } from "../services/agent-team-person.js";
import { canJoinSession } from "../services/session-sharing-service.js";
/**
 * REST surface for Optio Local (hosts, terminals, blueprints, triggers).
 * All resources are user-scoped: hosts are personal machines, and every
 * ownership miss is a 404. See docs/optio-local.md.
 */
import { LimitsRefreshError, refreshHostLimits } from "../services/local-limits-service.js";
import { modelProviderIdFrom, parseSessionKey } from "@optio/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { db } from "../db/client.js";
import { repos } from "../db/schema.js";
import { eq } from "drizzle-orm";
import {
  LOCAL_MAX_CONCURRENT_AGENTS_CAP,
  parseRepoUrl,
  type LocalTerminalSpec,
} from "@optio/shared";
import { logger } from "../logger.js";
import { requireRole } from "../plugins/auth.js";
import { ErrorResponseSchema, EmptyResponseSchema } from "../schemas/common.js";
import {
  LocalBlueprintSchema,
  LocalHostDirSchema,
  LocalHostSchema,
  SessionMovePreviewSchema,
  LocalTerminalSchema,
  LocalTerminalSpecSchema,
  LocalTranscriptEntrySchema,
  LocalTriggerSchema,
} from "../schemas/local.js";
import { InteractiveSessionSchema } from "../schemas/session.js";
import { logAction } from "../services/optio-action-service.js";
import { localProof, localChallenge } from "../services/local-identity.js";
import { isAuthDisabled } from "../services/oauth/index.js";
import * as hostService from "../services/local-host-service.js";
import * as relay from "../services/local-relay.js";
import * as terminalService from "../services/local-terminal-service.js";
import * as blueprintService from "../services/local-blueprint-service.js";
import { HostDirError, changeHostDir } from "../services/local-dirs-service.js";
import { ClaimError, claimSession } from "../services/local-claim-service.js";
import { SessionListError, listMachineSessions } from "../services/local-session-list-service.js";
import { MoveError, moveSession, previewMove } from "../services/session-move-service.js";
import * as triggerService from "../services/trigger-service.js";
import {
  CreateTriggerBodySchema,
  UpdateTriggerBodySchema,
  replyTriggerError,
} from "../schemas/trigger.js";
import { getGitPlatformForRepo } from "../services/git-token-service.js";
import { buildTicketPrompt } from "../services/ticket-context.js";
import { runtimeRefusal } from "../services/feature-guard.js";

const registerHostSchema = z
  .object({
    name: z.string().min(1).max(100).optional(),
    hostname: z.string().min(1).max(255),
    platform: z.string().min(1).max(50),
    arch: z.string().max(50).optional(),
    daemonVersion: z.string().max(50).optional(),
    dirs: z.array(LocalHostDirSchema).max(200).default([]),
    hostId: z
      .string()
      .uuid()
      .optional()
      .describe(
        "The id this server gave the daemon last time; keeps the machine's row when its hostname changes",
      ),
  })
  .describe("Daemon host registration (the daemon's last host id, else user + hostname)");

const createTerminalSchema = z
  .object({
    hostId: z.string().uuid(),
    dir: z.string().min(1).max(1000).optional(),
    title: z.string().max(200).optional(),
    spec: LocalTerminalSpecSchema.optional(),
    ticket: z
      .object({
        repoId: z.string().min(1),
        issueNumber: z.number().int().positive(),
        title: z.string().min(1),
        body: z.string().optional(),
        agentType: z.string().optional(),
      })
      .optional()
      .describe("Start the terminal seeded with an issue's context"),
    agentOptions: z
      .record(z.union([z.string(), z.boolean()]))
      .nullable()
      .optional()
      .describe(
        "Agent spawns: `modelProvider` (a model provider id) runs the agent through that provider with the machine's own AWS credentials",
      ),
  })
  .describe("Spawn a terminal on a local host");

const blueprintBodySchema = z
  .object({
    name: z.string().min(1).max(100),
    description: z.string().max(2000).optional(),
    hostId: z.string().uuid().optional(),
    dir: z.string().max(1000).optional(),
    repoUrl: z.string().max(500).optional(),
    baseBranch: z
      .string()
      .max(200)
      .nullish()
      .describe("Agent spawns work on a new branch off this base and open a PR; null = as-is"),
    commandTemplate: z
      .string()
      .max(4000)
      .describe("Inline prompt / command template; may be empty when promptTemplateId is set"),
    runTitle: z
      .string()
      .max(200)
      .nullish()
      .describe(
        "Name each run gets: a {{param}} template rendered with the trigger's params; null = the definition's name",
      ),
    promptTemplateId: z
      .string()
      .uuid()
      .nullish()
      .describe(
        "Saved prompt (Prompts library) used as the agent prompt instead of commandTemplate",
      ),
    agent: z
      .enum(["claude-code", "codex", "cursor", "gemini", "opencode"])
      .nullish()
      .describe("Run the rendered template as this agent (gets attention hooks); null = shell"),
    spawnMode: z.enum(["auto", "hold"]).optional(),
    sessionMode: z
      .enum(["interactive", "headless"])
      .optional()
      .describe("Agent spawns: stay open for chat (default) or exit when the turn is done"),
    agentOptions: z
      .record(z.string().max(64), z.union([z.string().max(200), z.boolean()]))
      .nullish()
      .describe(
        "Agent spawns: per-run agent parameters keyed like the provider catalog (claudeModel, claudeEffort, claudePermissionMode, copilotModel, copilotEffort, codexPermissionMode); null = the machine's own",
      ),
  })
  .describe("Local automation (blueprint) definition");

/**
 * A directory to add / remove, as the person typed it: absolute or under `~`
 * (the daemon resolves it on the machine). No NULs, no newlines.
 */
const HostDirPath = z
  .string()
  .trim()
  .min(1)
  .max(1000)
  .regex(/^[/~][^\0\n\r]*$/, "Give an absolute path, or one under ~")
  .describe("Directory on the machine: absolute, or under ~");

const HostResponse = z.object({ host: LocalHostSchema });
const HostsResponse = z.object({ hosts: z.array(LocalHostSchema) });
const TerminalResponse = z.object({ terminal: LocalTerminalSchema });
const TerminalsResponse = z.object({ terminals: z.array(LocalTerminalSchema) });
const ResumeResponse = z.object({
  terminal: LocalTerminalSchema,
  reused: z
    .boolean()
    .describe("An unfinished resume of this session, returned instead of a new one"),
});
const ClaimableSessionSchema = z
  .object({
    agent: z.enum(["claude-code", "codex"]),
    sessionId: z.string(),
    dir: z
      .string()
      .optional()
      .describe("The allowlisted directory the session ran in (where the claim opens it)"),
    cwd: z.string().describe("The working directory the session's transcript recorded"),
    lastActivityAt: z.string().optional(),
    live: z
      .string()
      .optional()
      .describe("Why the session looks open in another terminal on the machine"),
  })
  .describe("A session started outside Optio, as its machine found it");
const ClaimResponse = z.object({
  terminal: LocalTerminalSchema,
  reused: z
    .boolean()
    .describe("The session was already open in Optio: that terminal, not a new one"),
  session: ClaimableSessionSchema.optional(),
});
const MachineSessionsResponse = z
  .object({
    sessions: z.array(
      z.object({
        agent: z.enum(["claude-code", "codex"]),
        sessionId: z.string(),
        dir: z.string().describe("The shared directory it last worked in"),
        branch: z.string().optional(),
        title: z
          .string()
          .optional()
          .describe("The agent CLI's own title; absent when it has none or the machine hides them"),
        lastActivityAt: z.string(),
        open: z.boolean().describe("A process on the machine has it open now"),
        live: z.string().optional().describe("Why it can't be resumed yet"),
        openUnknown: z
          .boolean()
          .optional()
          .describe(
            "The machine couldn't check whether it is open; it can't be resumed until it can",
          ),
        scripted: z.boolean().optional().describe("A scripted run (`claude -p`, `codex exec`)"),
        work: z
          .object({
            id: z.string().describe("The Local terminal that ran it (`/work/:id`)"),
            title: z.string(),
            state: z.enum(["pending", "launching", "running", "exited", "error"]),
          })
          .nullable()
          .describe("Set when the session is already in Optio: open this instead of resuming"),
      }),
    ),
    nextCursor: z
      .string()
      .nullable()
      .describe("The next page's `cursor`. A page may be short, or empty, and still have one"),
    hiddenCount: z
      .number()
      .int()
      .nullable()
      .describe(
        "Sessions in folders the machine doesn't share, of those looked at so far. The counts " +
          "are null when the machine keeps them (it is paired with another deployment too, or " +
          "one id was searched for)",
      ),
    missingCount: z
      .number()
      .int()
      .nullable()
      .describe("Sessions in folders that are gone from the machine"),
    unverifiedCount: z
      .number()
      .int()
      .nullable()
      .describe("Sessions whose transcript a claim refuses (damaged or cut off)"),
    titlesHidden: z.boolean().describe("The machine doesn't send titles"),
    titlesCommand: z.string().optional().describe("The command that makes the machine send them"),
  })
  .describe("The Claude Code and Codex sessions on a machine, newest first");
const ClaimErrorResponse = ErrorResponseSchema.extend({
  session: ClaimableSessionSchema.optional().describe(
    "What the machine found, when it found the session but can't open it (outside the allowlist, still open elsewhere)",
  ),
});
const MoveErrorResponse = ErrorResponseSchema.extend({
  repos: z.array(z.string()).optional().describe("With `no_repo`: the repos to pick from"),
});
const MovePreviewResponse = z.object({ move: SessionMovePreviewSchema });
const MoveResponse = z.object({
  session: InteractiveSessionSchema,
  reused: z.boolean().describe("The session was already moved: this is that pod session"),
});
const BlueprintResponse = z.object({ blueprint: LocalBlueprintSchema });
const BlueprintsResponse = z.object({ blueprints: z.array(LocalBlueprintSchema) });
const TriggerResponse = z.object({ trigger: LocalTriggerSchema });
const TriggersResponse = z.object({ triggers: z.array(LocalTriggerSchema) });

/**
 * Cross-field checks the Zod body can't express: a prompt must come from
 * somewhere, a linked saved prompt must exist, and a pinned host must be the
 * caller's own machine (a member could otherwise run commands on a
 * teammate's laptop by guessing its host id).
 */
/**
 * A host row plus what its connected daemon can do right now (all false
 * while it is offline), wherever the daemon is connected — read off the row
 * as `listHosts` / `getHost` loaded it (lease-derived state, stored
 * capabilities): no query per host.
 */
function withLiveCapabilities<T extends hostService.LocalHostRow>(host: T) {
  const caps = relay.capabilitiesOf(host);
  return {
    ...host,
    claudeCredentials: caps?.claudeCredentials === true,
    manageDirs: caps?.manageDirs === true,
    modelProviders: caps?.modelProviders === true,
    refreshLimits: caps?.refreshLimits === true,
    claimSessions: caps?.claimSessions === true,
    listSessions: caps?.listSessions === true,
    exportSessions: caps?.exportSessions === true,
  };
}

export async function localRoutes(rawApp: FastifyInstance) {
  const app = rawApp.withTypeProvider<ZodTypeProvider>();
  const member = { preHandler: [requireRole("member")] };

  app.get(
    "/api/local/identity",
    {
      schema: {
        operationId: "getLocalIdentity",
        summary: "Prove deployment identity before a Local daemon sends credentials",
        tags: ["Local"],
        querystring: z.object({ challenge: z.string().regex(localChallenge) }),
        response: {
          200: z.object({
            publicKey: z.string(),
            signature: z.string(),
            authDisabled: z.boolean(),
          }),
        },
      },
    },
    async (req) => {
      const authDisabled = isAuthDisabled();
      return { ...(await localProof(req.query.challenge, [authDisabled])), authDisabled };
    },
  );

  // ── Hosts ────────────────────────────────────────────────────────────────

  app.get(
    "/api/local/hosts",
    {
      schema: {
        operationId: "listLocalHosts",
        summary: "List the caller's paired local hosts",
        tags: ["Local"],
        response: { 200: HostsResponse },
      },
    },
    async (req, reply) => {
      const hosts = await hostService.listHosts(req.user?.id ?? null);
      reply.send({ hosts: hosts.map(withLiveCapabilities) });
    },
  );

  app.get(
    "/api/local/hosts/:id/session-owners",
    {
      ...member,
      schema: {
        operationId: "listLocalSessionOwners",
        summary: "Page through this machine's session identifiers for Local migration",
        tags: ["Local"],
        params: z.object({ id: z.string().uuid() }),
        querystring: z.object({ after: z.string().uuid().optional() }),
        response: {
          200: z.object({
            hostId: z.string().uuid(),
            userId: z.string().uuid().nullable(),
            workspaceId: z.string().uuid().nullable(),
            sessions: z.array(
              z.object({ terminalId: z.string().uuid(), agentSessionId: z.string().uuid() }),
            ),
            nextCursor: z.string().uuid().nullable(),
          }),
          404: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const host = await hostService.getHost(req.params.id);
      if (
        !host ||
        !hostService.canAccessHost(host, req.user?.id) ||
        host.userId !== (req.user?.id ?? null) ||
        host.workspaceId !== (req.user?.workspaceId ?? null)
      ) {
        return reply.status(404).send({ error: "Host not found" });
      }
      return reply.send(await terminalService.sessionOwners(host, req.query.after));
    },
  );

  app.post(
    "/api/local/hosts/register",
    {
      ...member,
      schema: {
        operationId: "registerLocalHost",
        summary: "Register (or refresh) a local host",
        description:
          "Called by the `optio local` daemon on every connect. Matches the " +
          "host the daemon was given last time (`hostId`, so a hostname " +
          "change keeps the machine), else upserts by (user, hostname), and " +
          "replaces the advertised directory allowlist.",
        tags: ["Local"],
        body: registerHostSchema,
        response: { 200: HostResponse },
      },
    },
    async (req, reply) => {
      const host = await hostService.registerHost({
        userId: req.user?.id ?? null,
        workspaceId: req.user?.workspaceId ?? null,
        ...req.body,
      });
      reply.send({ host });
    },
  );

  app.patch(
    "/api/local/hosts/:id",
    {
      ...member,
      schema: {
        operationId: "updateLocalHost",
        summary: "Change a machine's settings",
        description:
          "`maxConcurrentAgents`: how many agent terminals the machine runs at " +
          "once. Agents that automations, Jobs and Tasks start past it wait in " +
          "`pending` / `capacity` and start as others finish; a session you open " +
          "by hand always starts. Raising it starts waiting terminals at once.",
        tags: ["Local"],
        params: z.object({ id: z.string().uuid() }),
        body: z
          .object({
            name: z.string().min(1).max(100).optional(),
            maxConcurrentAgents: z
              .number()
              .int()
              .min(1)
              .max(LOCAL_MAX_CONCURRENT_AGENTS_CAP)
              .optional(),
          })
          .strict(),
        response: { 200: HostResponse, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const host = await hostService.getHost(req.params.id);
      if (!host || !hostService.canAccessHost(host, req.user?.id)) {
        return reply.status(404).send({ error: "Host not found" });
      }
      const updated = await hostService.updateHost(host.id, req.body);
      if (!updated) return reply.status(404).send({ error: "Host not found" });
      // A higher limit has room for terminals waiting on the old one.
      if (req.body.maxConcurrentAgents && req.body.maxConcurrentAgents > host.maxConcurrentAgents) {
        await terminalService.flushCapacityTerminals(host.id);
      }
      reply.send({ host: withLiveCapabilities(updated) });
    },
  );

  app.delete(
    "/api/local/hosts/:id",
    {
      ...member,
      schema: {
        operationId: "deleteLocalHost",
        summary: "Unpair a local host (and delete its terminals)",
        tags: ["Local"],
        params: z.object({ id: z.string().uuid() }),
        response: { 200: EmptyResponseSchema, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const host = await hostService.getHost(req.params.id);
      if (!host || !hostService.canAccessHost(host, req.user?.id)) {
        return reply.status(404).send({ error: "Host not found" });
      }
      await hostService.deleteHost(host.id);
      reply.send({});
    },
  );

  app.post(
    "/api/local/hosts/:id/merge",
    {
      ...member,
      schema: {
        operationId: "mergeLocalHost",
        summary: "Merge a machine into another (one computer registered twice)",
        description:
          "For a computer that shows up twice because its hostname changed: moves " +
          "this offline machine's terminals, automations, and Task / Job run " +
          "locations to `intoHostId`, then removes it. Terminals waiting for this " +
          "machine start on the other one.",
        tags: ["Local"],
        params: z.object({ id: z.string().uuid() }),
        body: z.object({ intoHostId: z.string().uuid() }),
        response: {
          200: z.object({
            host: LocalHostSchema,
            moved: z.object({
              terminals: z.number().int(),
              automations: z.number().int(),
              runLocations: z.number().int(),
            }),
          }),
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const source = await hostService.getHost(req.params.id);
      if (!source || !hostService.canAccessHost(source, req.user?.id)) {
        return reply.status(404).send({ error: "Host not found" });
      }
      const target = await hostService.getHost(req.body.intoHostId);
      if (!target || !hostService.canAccessHost(target, req.user?.id)) {
        return reply.status(404).send({ error: "Host to merge into not found" });
      }
      if (source.id === target.id) {
        return reply.status(400).send({ error: "Pick another machine to merge into" });
      }
      if (await relay.isHostOnline(source.id)) {
        return reply.status(409).send({
          error: `${source.name} is connected — only an offline machine can be merged into another`,
        });
      }
      const moved = await hostService.mergeHosts(source.id, target.id);
      await terminalService.flushParkedTerminals(target.id);
      const host = (await hostService.getHost(target.id))!;
      reply.send({ host: withLiveCapabilities(host), moved });
    },
  );

  // A directory added or removed here goes through the machine's daemon,
  // which owns the allowlist (see services/local-dirs-service.ts).
  const HostDirResponse = z.object({
    host: LocalHostSchema,
    path: z
      .string()
      .describe("The directory as the machine resolved it (~ expanded, symlinks followed)"),
  });

  app.post(
    "/api/local/hosts/:id/limits/refresh",
    {
      ...member,
      schema: {
        operationId: "refreshLocalHostLimits",
        summary: "Refresh a machine's agent usage limits",
        description:
          "Asks the machine's daemon for its agents' current usage limits now (Codex's, from " +
          "its app server) instead of waiting for the next Codex turn. 409 while the machine " +
          "is offline or its daemon is too old; 502 with Codex's reason (e.g. not signed in).",
        tags: ["Local"],
        params: z.object({ id: z.string().uuid() }),
        response: {
          200: z.object({ limits: z.unknown() }),
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
          502: ErrorResponseSchema,
          504: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const host = await hostService.getHost(req.params.id);
      if (!host || !hostService.canAccessHost(host, req.user?.id)) {
        return reply.status(404).send({ error: "Host not found" });
      }
      try {
        reply.send({ limits: await refreshHostLimits(host) });
      } catch (err) {
        if (err instanceof LimitsRefreshError)
          return reply.status(err.status).send({ error: err.message });
        throw err;
      }
    },
  );

  app.post(
    "/api/local/hosts/:id/dirs",
    {
      ...member,
      schema: {
        operationId: "addLocalHostDir",
        summary: "Add a directory to a machine's allowlist",
        description:
          "Asks the machine's daemon to add the directory — what `optio local add <dir>` " +
          "does there. The daemon checks it exists and detects its git remote; the host's " +
          "`dirs` follow its answer. 409 while the machine is offline or its daemon can't " +
          "take the request (`--no-remote-dirs`, or an older CLI); 400 with the daemon's " +
          "reason when it refuses.",
        tags: ["Local"],
        params: z.object({ id: z.string().uuid() }),
        body: z.object({ path: HostDirPath }),
        response: {
          200: HostDirResponse,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
          504: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const host = await hostService.getHost(req.params.id);
      if (!host || !hostService.canAccessHost(host, req.user?.id)) {
        return reply.status(404).send({ error: "Host not found" });
      }
      try {
        const changed = await changeHostDir(host, "add", req.body.path);
        reply.send({ host: withLiveCapabilities(changed.host), path: changed.path });
      } catch (err) {
        if (err instanceof HostDirError)
          return reply.status(err.status).send({ error: err.message });
        throw err;
      }
    },
  );

  app.delete(
    "/api/local/hosts/:id/dirs",
    {
      ...member,
      schema: {
        operationId: "removeLocalHostDir",
        summary: "Remove a directory from a machine's allowlist",
        description:
          "Asks the machine's daemon to drop the directory — what `optio local remove <dir>` " +
          "does there. Running terminals keep going; new work can't start in it. Same " +
          "errors as adding.",
        tags: ["Local"],
        params: z.object({ id: z.string().uuid() }),
        querystring: z.object({ path: HostDirPath }),
        response: {
          200: HostDirResponse,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
          504: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const host = await hostService.getHost(req.params.id);
      if (!host || !hostService.canAccessHost(host, req.user?.id)) {
        return reply.status(404).send({ error: "Host not found" });
      }
      try {
        const changed = await changeHostDir(host, "remove", req.query.path);
        reply.send({ host: withLiveCapabilities(changed.host), path: changed.path });
      } catch (err) {
        if (err instanceof HostDirError)
          return reply.status(err.status).send({ error: err.message });
        throw err;
      }
    },
  );

  app.get(
    "/api/local/hosts/:id/sessions",
    {
      ...member,
      schema: {
        operationId: "listMachineSessions",
        summary: "List the Claude Code and Codex sessions on a machine",
        description:
          "Asks the machine's daemon for the sessions in the agents' own files there, " +
          "including ones started outside Optio, newest first. Only sessions that ran " +
          "entirely in directories the machine shares with Optio are listed; the others are " +
          "counted. Resume one with `POST /api/local/hosts/:id/claim`; one already in Optio " +
          "names its `work`. 409 `offline` / `unsupported` when the machine can't be asked.",
        tags: ["Local"],
        params: z.object({ id: z.string().uuid() }),
        querystring: z.object({
          search: z
            .string()
            .trim()
            .max(200)
            .optional()
            .describe("Words that must all appear in the title, folder, branch, agent or id"),
          agent: z.enum(["claude-code", "codex"]).optional(),
          includeScripted: z
            .enum(["true", "false"])
            .optional()
            .describe("Also list scripted runs (`claude -p`, `codex exec`)"),
          cursor: z
            .string()
            .regex(/^\d{1,16}:[0-9a-f-]{36}$/)
            .optional(),
          limit: z.coerce.number().int().min(1).max(50).optional(),
        }),
        response: {
          200: MachineSessionsResponse,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
          502: ErrorResponseSchema,
          504: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const host = await hostService.getHost(req.params.id);
      if (!host || !hostService.canAccessHost(host, req.user?.id)) {
        return reply.status(404).send({ error: "Host not found" });
      }
      const { includeScripted, ...query } = req.query;
      try {
        return reply.send(
          await listMachineSessions(host, req.user?.id ?? null, {
            ...query,
            includeScripted: includeScripted === "true",
          }),
        );
      } catch (err) {
        if (err instanceof SessionListError) {
          return reply
            .status(err.status)
            .send({ error: err.message, ...(err.details ? { details: err.details } : {}) });
        }
        throw err;
      }
    },
  );

  const moveParams = z.object({ id: z.string().uuid(), sessionId: z.string().uuid() });
  const moveErrors = {
    400: MoveErrorResponse,
    404: MoveErrorResponse,
    409: MoveErrorResponse,
    502: MoveErrorResponse,
    504: MoveErrorResponse,
  };
  const moveInput = async (req: {
    params: z.infer<typeof moveParams>;
    user?: FastifyRequest["user"];
  }) => {
    const host = await hostService.getHost(req.params.id);
    if (!host || !hostService.canAccessHost(host, req.user?.id))
      throw new MoveError("Host not found", 404);
    return {
      host,
      userId: req.user?.id ?? null,
      workspaceId: req.user?.workspaceId ?? null,
      sessionId: req.params.sessionId.toLowerCase(),
    };
  };
  const sendMoveError = (reply: FastifyReply, err: unknown) => {
    if (!(err instanceof MoveError)) throw err;
    return reply.status(err.status).send({
      error: errorMessage(err),
      ...(err.details ? { details: err.details } : {}),
      ...(err.repos ? { repos: err.repos } : {}),
    });
  };

  app.get(
    "/api/local/hosts/:id/sessions/:sessionId/move",
    {
      ...member,
      schema: {
        operationId: "previewSessionMove",
        summary: "What moving a machine's session to a pod would do",
        description:
          "The repo and branch the pod would check out, and whether the session's folder has " +
          "uncommitted changes or unpushed commits, which don't move. Nothing of the " +
          "conversation is read.",
        tags: ["Local"],
        params: moveParams,
        querystring: z.object({ agent: z.enum(["claude-code", "codex"]).optional() }),
        response: { 200: MovePreviewResponse, ...moveErrors },
      },
    },
    async (req, reply) => {
      try {
        const input = await moveInput(req);
        return reply.send({ move: await previewMove({ ...input, agent: req.query.agent }) });
      } catch (err) {
        return sendMoveError(reply, err);
      }
    },
  );

  app.post(
    "/api/local/hosts/:id/sessions/:sessionId/move",
    {
      ...member,
      schema: {
        operationId: "moveSessionToPod",
        summary: "Continue a machine's session in a pod",
        description:
          "Copies a closed Claude Code or Codex conversation from the machine into a new " +
          "private pod session, which resumes it when its owner sends a message. The pod gets " +
          "a fresh checkout of the folder's repo; uncommitted changes and unpushed commits " +
          "stay on the machine, and so does the original session. Answers once the pod " +
          "session exists: its `movedFrom.state` goes from `copying` to `ready` or `failed`. " +
          "409 `no_repo` with `repos` when the workspace doesn't have the folder's repo and " +
          "`repoUrl` doesn't say what to use (null for none); 409 `session_live` while it is " +
          "open on the machine, `offline` / `unsupported` when the machine can't be asked. A " +
          "session already moved and still open is returned with 200 and `reused`, unless its " +
          "pod lost the conversation (`lost`): then it is copied into that same session again.",
        tags: ["Local"],
        params: moveParams,
        body: z.object({
          agent: z.enum(["claude-code", "codex"]).optional(),
          repoUrl: z
            .string()
            .max(1000)
            .nullable()
            .optional()
            .describe("One of the workspace's repos, or null for none"),
        }),
        response: { 200: MoveResponse, 201: MoveResponse, ...moveErrors },
      },
    },
    async (req, reply) => {
      try {
        const input = await moveInput(req);
        const { session, reused } = await moveSession({ ...input, ...req.body });
        if (!reused)
          logAction({
            workspaceId: input.workspaceId,
            userId: req.user?.id,
            action: "session.create",
            params: {
              movedFromHost: input.host.id,
              repoUrl: session.repoUrl,
              ...(session.movedFrom?.again ? { again: true } : {}),
            },
            result: { id: session.id },
            success: true,
          }).catch(() => {});
        return reply.status(reused ? 200 : 201).send({ session, reused });
      } catch (err) {
        return sendMoveError(reply, err);
      }
    },
  );

  app.post(
    "/api/local/hosts/:id/claim",
    {
      ...member,
      schema: {
        operationId: "claimLocalSession",
        summary: "Claim a Claude Code or Codex session started outside Optio",
        description:
          "Opens a session someone started in their own terminal on the machine as an Optio " +
          "Local agent terminal: `claude --resume <id>` or `codex resume <id>`, in the " +
          "directory the session ran in. `key` is the session id, or text holding it (the " +
          "resume command, the transcript's path). The machine's daemon finds the session in " +
          "the agent's own transcripts. Optio streams the history after launch. 404 `not_found` when the machine " +
          "has no such session; 400 `outside_allowlist` / `dir_missing` when it ran in a " +
          "directory the machine doesn't share with Optio or that is gone (`session.cwd` says " +
          "which); 409 `session_live` when it still looks open in another terminal, " +
          "`offline` / `unsupported` when the machine can't be " +
          "asked. A session already open in Optio there is returned with 200 and `reused`.",
        tags: ["Local"],
        params: z.object({ id: z.string().uuid() }),
        body: z.object({
          key: z
            .string()
            .trim()
            .min(1)
            .max(1000)
            .describe(
              "The session id (`claude --resume <id>`, `codex resume <id>`), or text holding it",
            ),
          agent: z
            .enum(["claude-code", "codex"])
            .optional()
            .describe("Look only for this agent's session; otherwise read from `key` or found"),
          title: z.string().trim().max(200).optional(),
          permissionMode: z
            .enum(["auto", "bypassPermissions", "default"])
            .optional()
            .describe("Permission checks for the resumed agent; the machine's default when unset"),
        }),
        response: {
          200: ClaimResponse,
          201: ClaimResponse,
          400: ClaimErrorResponse,
          404: ClaimErrorResponse,
          409: ClaimErrorResponse,
          504: ClaimErrorResponse,
        },
      },
    },
    async (req, reply) => {
      const host = await hostService.getHost(req.params.id);
      if (!host || !hostService.canAccessHost(host, req.user?.id)) {
        return reply.status(404).send({ error: "Host not found" });
      }
      const parsed = parseSessionKey(req.body.key);
      if (!parsed) {
        return reply.status(400).send({
          error:
            "Paste a Claude Code or Codex session id (the id in `claude --resume <id>` or `codex resume <id>`)",
          details: "invalid_id",
        });
      }
      const agent = req.body.agent ?? parsed.agent;
      if (agent) {
        const unavailable = runtimeRefusal(agent);
        if (unavailable) return reply.status(400).send({ error: unavailable });
      }
      try {
        const claimed = await claimSession({
          host,
          userId: req.user?.id ?? null,
          workspaceId: req.user?.workspaceId ?? null,
          sessionId: parsed.sessionId,
          agent,
          title: req.body.title,
          permissionMode: req.body.permissionMode,
        });
        reply.status(claimed.reused ? 200 : 201).send(claimed);
      } catch (err) {
        if (err instanceof ClaimError) {
          return reply.status(err.status).send({
            error: err.message,
            ...(err.details ? { details: err.details } : {}),
            ...(err.session ? { session: err.session } : {}),
          });
        }
        // createTerminal's refusals (budget, provider, allowlist) are the caller's to read.
        return reply.status(400).send({ error: errorMessage(err) });
      }
    },
  );

  // ── Terminals ────────────────────────────────────────────────────────────

  app.get(
    "/api/local/terminals",
    {
      schema: {
        operationId: "listLocalTerminals",
        summary: "List the caller's local terminals",
        tags: ["Local"],
        querystring: z.object({
          hostId: z.string().uuid().optional(),
          state: z.enum(["pending", "launching", "running", "exited", "error"]).optional(),
        }),
        response: { 200: TerminalsResponse },
      },
    },
    async (req, reply) => {
      const terminals = await terminalService.listTerminals(req.user?.id ?? null, req.query);
      reply.send({ terminals: await terminalService.presentTerminals(terminals) });
    },
  );

  app.post(
    "/api/local/terminals",
    {
      ...member,
      schema: {
        operationId: "createLocalTerminal",
        summary: "Spawn a terminal on a local host",
        description:
          "Spawns a shell, raw command, or agent CLI in an allowlisted " +
          "directory. With `ticket`, the prompt is seeded from the issue " +
          "(body + comments), the terminal is linked to it, and a " +
          "'working on this' comment is posted.",
        tags: ["Local"],
        body: createTerminalSchema,
        response: {
          201: TerminalResponse,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
          503: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const body = req.body;
      const host = await hostService.getHost(body.hostId);
      if (!host || !hostService.canAccessHost(host, req.user?.id)) {
        return reply.status(404).send({ error: "Host not found" });
      }

      let spec: LocalTerminalSpec = body.spec ?? { kind: "shell" };
      let dir = body.dir ?? null;
      let title = body.title;
      let ticketMeta: { source: string; externalId: string; url?: string } | undefined;
      let announceTicket: (() => Promise<void>) | null = null;

      if (body.ticket) {
        const t = body.ticket;
        const [repo] = await db.select().from(repos).where(eq(repos.id, t.repoId));
        if (!repo) return reply.status(404).send({ error: "Repo not found" });
        const wsId = req.user?.workspaceId;
        if (wsId && repo.workspaceId !== wsId) {
          return reply.status(404).send({ error: "Repo not found" });
        }
        const ri = parseRepoUrl(repo.repoUrl);
        if (!ri) return reply.status(400).send({ error: "Cannot parse repo URL" });

        dir = dir ?? hostService.findHostDirForRepo(host, repo.repoUrl);
        if (!dir) {
          return reply.status(400).send({
            error: `No directory on host "${host.name}" has a git remote matching ${repo.repoUrl}. Run \`optio local add <dir>\` on that machine.`,
          });
        }

        const { platform } = await getGitPlatformForRepo(repo.repoUrl, {
          userId: req.user?.id,
          server: !req.user,
          workspaceId: repo.workspaceId ?? null,
        }).catch(() => ({ platform: null }));

        let comments: Array<{ author: string; createdAt: string; body: string }> = [];
        if (platform) {
          comments = await platform
            .getIssueComments(ri, t.issueNumber)
            .catch(() => [] as typeof comments);
        }
        const prompt = buildTicketPrompt({ title: t.title, body: t.body, comments });
        const agent = normalizeLocalAgent(t.agentType ?? repo.defaultAgentType);
        spec = { kind: "agent", agent, prompt };

        const ticketSource = ri.platform === "gitlab" ? "gitlab" : "github";
        const issueUrl =
          ri.platform === "gitlab"
            ? `https://${ri.host}/${ri.owner}/${ri.repo}/-/issues/${t.issueNumber}`
            : `https://${ri.host}/${ri.owner}/${ri.repo}/issues/${t.issueNumber}`;
        ticketMeta = { source: ticketSource, externalId: String(t.issueNumber), url: issueUrl };
        title = title ?? `#${t.issueNumber} ${t.title}`.slice(0, 200);

        if (platform) {
          const p = platform;
          announceTicket = async () => {
            await p.createIssueComment(
              ri,
              t.issueNumber,
              `**Optio Local**: a terminal session was started for this issue on \`${host.name}\`.`,
            );
          };
        }
      }

      if (!dir) return reply.status(400).send({ error: "dir is required" });
      const unavailable = spec.kind === "agent" ? runtimeRefusal(spec.agent) : null;
      if (unavailable) return reply.status(400).send({ error: unavailable });

      let terminal;
      try {
        terminal = await terminalService.createTerminal({
          host,
          userId: req.user?.id ?? null,
          workspaceId: req.user?.workspaceId ?? null,
          dir,
          spec,
          title,
          spawnedBy: body.ticket ? "ticket" : "manual",
          ticket: ticketMeta,
          modelProviderId: modelProviderIdFrom(body.agentOptions),
        });
      } catch (err) {
        return reply.status(400).send({ error: errorMessage(err) });
      }

      if (announceTicket) {
        announceTicket().catch((err) => logger.warn({ err }, "local: failed to comment on ticket"));
      }
      reply.status(201).send({ terminal });
    },
  );

  app.get(
    "/api/local/terminals/:id",
    {
      schema: {
        operationId: "getLocalTerminal",
        summary: "Get a local terminal",
        tags: ["Local"],
        params: z.object({ id: z.string().uuid() }),
        response: { 200: TerminalResponse, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const terminal = await terminalService.getTerminal(req.params.id);
      if (!terminal || !(await canJoinSession("local", terminal, req.user))) {
        return reply.status(404).send({ error: "Terminal not found" });
      }
      const [withType] = await terminalService.presentTerminals([terminal]);
      reply.send({ terminal: withType });
    },
  );

  app.get(
    "/api/local/terminals/:id/subagents",
    {
      schema: {
        operationId: "listLocalSessionSubagents",
        summary: "List subagents for a Local session",
        tags: ["Local"],
        params: z.object({ id: z.string().uuid() }),
        response: {
          200: z.object({ agents: z.array(subagentSchema), backfilling: z.boolean() }),
          404: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const terminal = await terminalService.getTerminal(req.params.id);
      if (!terminal || !(await canJoinSession("local", terminal, req.user)))
        return reply.status(404).send({ error: "Terminal not found" });
      const agents = await listSubagents(terminal.id);
      const backfilling =
        agents.length === 0 &&
        (await terminalService.requestTranscriptBackfill(terminal, Date.now(), true));
      return { agents, backfilling };
    },
  );

  app.get(
    "/api/local/terminals/:id/subagents/:agentId",
    {
      schema: {
        operationId: "getLocalSubagentHistory",
        summary: "Read a Local subagent transcript",
        tags: ["Local"],
        params: subagentHistoryParams,
        querystring: subagentHistoryQuery,
        response: {
          200: z.object({ entries: z.array(LocalTranscriptEntrySchema) }),
          404: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const terminal = await terminalService.getTerminal(req.params.id);
      if (!terminal || !(await canJoinSession("local", terminal, req.user)))
        return reply.status(404).send({ error: "Terminal not found" });
      return {
        entries: await subagentHistory(
          terminal.id,
          req.params.agentId,
          req.query.after,
          req.query.limit,
        ),
      };
    },
  );

  app.get(
    "/api/local/terminals/:id/transcript",
    {
      schema: {
        operationId: "getLocalTerminalTranscript",
        summary: "The conversation of an agent session (prompts, replies, tool calls)",
        description:
          "Distilled by the daemon from the agent CLI's own transcript, so it covers the whole session — not just the last screen — and reads on any device. Grows while the session runs; `after` fetches only entries past a seq. `before` instead returns the last `limit` entries before a seq (pass one past the highest seq for the latest page), with `hasEarlier` saying whether more precede them — how a phone opens a long session without downloading every tool output.",
        tags: ["Local"],
        params: z.object({ id: z.string().uuid() }),
        querystring: z.object({
          after: z.coerce.number().int().min(0).default(0),
          before: z.coerce.number().int().min(1).optional(),
          limit: z.coerce.number().int().min(1).max(5000).default(2000),
        }),
        response: {
          200: z.object({
            entries: z.array(LocalTranscriptEntrySchema),
            hasEarlier: z
              .boolean()
              .optional()
              .describe("With `before`: entries precede the first one returned"),
            /** True when fewer than `limit` entries came back, i.e. the caller has everything stored. */
            complete: z.boolean(),
            backfilling: z
              .boolean()
              .describe(
                "True while the session's machine is reading its conversation off disk (a finished session whose transcript was never streamed); read again shortly",
              ),
          }),
          404: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const terminal = await terminalService.getTerminal(req.params.id);
      if (!terminal || !(await canJoinSession("local", terminal, req.user))) {
        return reply.status(404).send({ error: "Terminal not found" });
      }
      const { after, before, limit } = req.query;
      const page =
        before !== undefined
          ? await terminalService.getTranscriptBefore(terminal.id, before, limit)
          : {
              entries: await terminalService.getTranscript(terminal.id, after, limit),
              hasEarlier: undefined,
            };
      const { entries } = page;
      // Nothing stored at all: a finished session's machine can still read
      // it off disk.
      const backfilling =
        (before !== undefined ? !page.hasEarlier : after === 0) &&
        entries.length === 0 &&
        (await terminalService.requestTranscriptBackfill(terminal));
      reply.send({
        entries,
        complete: entries.length < limit,
        backfilling,
        ...(page.hasEarlier !== undefined && { hasEarlier: page.hasEarlier }),
      });
    },
  );

  app.patch(
    "/api/local/terminals/:id",
    {
      ...member,
      schema: {
        operationId: "updateLocalTerminal",
        summary: "Rename a terminal",
        tags: ["Local"],
        params: z.object({ id: z.string().uuid() }),
        body: z.object({ title: z.string().min(1).max(200) }),
        response: { 200: TerminalResponse, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const terminal = await terminalService.getTerminal(req.params.id);
      if (!terminal || !terminalService.canAccessTerminal(terminal, req.user?.id)) {
        return reply.status(404).send({ error: "Terminal not found" });
      }
      reply.send({ terminal: await terminalService.renameTerminal(terminal, req.body.title) });
    },
  );

  app.post(
    "/api/local/terminals/:id/start",
    {
      ...member,
      schema: {
        operationId: "startLocalTerminal",
        summary: "Start a pending (held or parked) terminal",
        description:
          "A terminal queued for an agent slot on its machine 409s unless `now` is set, " +
          "which starts it right away, past the machine's limit.",
        tags: ["Local"],
        params: z.object({ id: z.string().uuid() }),
        body: z
          .object({
            now: z
              .boolean()
              .optional()
              .describe("Start a queued agent terminal now, past the machine's agent limit"),
          })
          .optional(),
        response: { 200: TerminalResponse, 404: ErrorResponseSchema, 409: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const terminal = await terminalService.getTerminal(req.params.id);
      if (!terminal || !terminalService.canAccessTerminal(terminal, req.user?.id)) {
        return reply.status(404).send({ error: "Terminal not found" });
      }
      try {
        const updated = await terminalService.startTerminal(terminal, { now: !!req.body?.now });
        reply.send({ terminal: updated });
      } catch (err) {
        reply.status(409).send({ error: errorMessage(err) });
      }
    },
  );

  app.post(
    "/api/local/terminals/:id/front",
    {
      ...member,
      schema: {
        operationId: "moveLocalTerminalToFront",
        summary: "Move a queued terminal to the front of its machine's queue",
        description:
          "The terminal becomes the next to start when the machine has a free agent slot " +
          "(and starts at once if it has one now). Only for a terminal queued for a slot.",
        tags: ["Local"],
        params: z.object({ id: z.string().uuid() }),
        response: { 200: TerminalResponse, 404: ErrorResponseSchema, 409: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const terminal = await terminalService.getTerminal(req.params.id);
      if (!terminal || !terminalService.canAccessTerminal(terminal, req.user?.id)) {
        return reply.status(404).send({ error: "Terminal not found" });
      }
      try {
        const moved = await terminalService.moveToFront(terminal);
        const [shown] = await terminalService.presentTerminals([moved]);
        reply.send({ terminal: shown });
      } catch (err) {
        reply.status(409).send({ error: errorMessage(err) });
      }
    },
  );

  app.post(
    "/api/local/terminals/:id/kill",
    {
      ...member,
      schema: {
        operationId: "killLocalTerminal",
        summary: "Kill a running terminal",
        tags: ["Local"],
        params: z.object({ id: z.string().uuid() }),
        // nullish: a bodiless POST reaches the validator as null, not undefined,
        // so .default({}) alone would 400 every curl/CLI kill without a body.
        body: z
          .object({ signal: z.enum(["SIGTERM", "SIGINT", "SIGKILL", "SIGHUP"]).optional() })
          .nullish(),
        response: { 200: EmptyResponseSchema, 404: ErrorResponseSchema, 409: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const terminal = await terminalService.getTerminal(req.params.id);
      if (!terminal || !terminalService.canAccessTerminal(terminal, req.user?.id)) {
        return reply.status(404).send({ error: "Terminal not found" });
      }
      try {
        const runs = [terminal.taskId, terminal.workflowRunId].filter((id) => id !== null);
        await cancelAsPerson(runs, () => terminalService.killTerminal(terminal, req.body?.signal));
        reply.send({});
      } catch (err) {
        reply.status(409).send({ error: errorMessage(err) });
      }
    },
  );

  app.post(
    "/api/local/terminals/:id/resume",
    {
      ...member,
      schema: {
        operationId: "resumeLocalTerminal",
        summary: "Resume an agent session as a new interactive terminal",
        description:
          "Opens a fresh interactive terminal in the same directory that resumes the " +
          "agent's own session (`claude --resume <id>`). Works for headless runs that " +
          "already exited and for sessions still open. The agent must have reported a " +
          "session id (Claude Code / Codex). A resume of the session that hasn't ended " +
          "(waiting for its machine, starting, or open) is returned instead, with 200 " +
          "and `reused: true`.",
        tags: ["Local"],
        params: z.object({ id: z.string().uuid() }),
        // nullish: a bodiless POST reaches the validator as null (see kill).
        body: z.object({}).nullish(),
        response: {
          200: ResumeResponse,
          201: ResumeResponse,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const terminal = await terminalService.getTerminal(req.params.id);
      if (!terminal || !terminalService.canAccessTerminal(terminal, req.user?.id)) {
        return reply.status(404).send({ error: "Terminal not found" });
      }
      try {
        const { terminal: resumed, reused } = await terminalService.resumeTerminal(terminal);
        reply.status(reused ? 200 : 201).send({ terminal: resumed, reused });
      } catch (err) {
        reply.status(409).send({ error: errorMessage(err) });
      }
    },
  );

  app.post(
    "/api/local/terminals/:id/snooze",
    {
      ...member,
      schema: {
        operationId: "snoozeLocalTerminal",
        summary: 'Snooze a terminal ("Later"): drop it from the needs-you queue for a while',
        tags: ["Local"],
        params: z.object({ id: z.string().uuid() }),
        body: z
          .object({ minutes: z.number().int().min(1).max(1440).optional() })
          .nullish()
          .describe("Snooze length in minutes (1–1440, default 15)"),
        response: { 200: TerminalResponse, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const terminal = await terminalService.getTerminal(req.params.id);
      if (!terminal || !terminalService.canAccessTerminal(terminal, req.user?.id)) {
        return reply.status(404).send({ error: "Terminal not found" });
      }
      const updated = await terminalService.snoozeTerminal(terminal, req.body?.minutes ?? 15);
      reply.send({ terminal: updated });
    },
  );

  app.delete(
    "/api/local/terminals/:id/snooze",
    {
      ...member,
      schema: {
        operationId: "unsnoozeLocalTerminal",
        summary: "Clear a terminal's snooze so it re-enters the needs-you queue",
        tags: ["Local"],
        params: z.object({ id: z.string().uuid() }),
        response: { 200: TerminalResponse, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const terminal = await terminalService.getTerminal(req.params.id);
      if (!terminal || !terminalService.canAccessTerminal(terminal, req.user?.id)) {
        return reply.status(404).send({ error: "Terminal not found" });
      }
      const updated = await terminalService.unsnoozeTerminal(terminal);
      reply.send({ terminal: updated });
    },
  );

  app.post(
    "/api/local/terminals/:id/pin",
    {
      ...member,
      schema: {
        operationId: "pinLocalTerminal",
        summary: "Pin a terminal to the top of every session list until it is unpinned",
        tags: ["Local"],
        params: z.object({ id: z.string().uuid() }),
        response: { 200: TerminalResponse, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const terminal = await terminalService.getTerminal(req.params.id);
      if (!terminal || !terminalService.canAccessTerminal(terminal, req.user?.id)) {
        return reply.status(404).send({ error: "Terminal not found" });
      }
      reply.send({ terminal: await terminalService.pinTerminal(terminal) });
    },
  );

  app.delete(
    "/api/local/terminals/:id/pin",
    {
      ...member,
      schema: {
        operationId: "unpinLocalTerminal",
        summary: "Unpin a terminal: it goes back to its place in the session lists",
        tags: ["Local"],
        params: z.object({ id: z.string().uuid() }),
        response: { 200: TerminalResponse, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const terminal = await terminalService.getTerminal(req.params.id);
      if (!terminal || !terminalService.canAccessTerminal(terminal, req.user?.id)) {
        return reply.status(404).send({ error: "Terminal not found" });
      }
      reply.send({ terminal: await terminalService.unpinTerminal(terminal) });
    },
  );

  app.post(
    "/api/local/terminals/:id/input",
    {
      ...member,
      schema: {
        operationId: "sendLocalTerminalInput",
        summary: "Write to a terminal's stdin (REST fallback; prefer the stream WS)",
        tags: ["Local"],
        params: z.object({ id: z.string().uuid() }),
        body: z.object({ data: z.string().max(65536) }),
        response: { 200: EmptyResponseSchema, 404: ErrorResponseSchema, 409: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const terminal = await terminalService.getTerminal(req.params.id);
      if (!terminal || !(await canJoinSession("local", terminal, req.user))) {
        return reply.status(404).send({ error: "Terminal not found" });
      }
      const { sendLocalTerminalInput } = await import("../services/local-terminal-input.js");
      const result = await sendLocalTerminalInput(terminal, req.body.data);
      if (result) return reply.status(409).send(result);
      reply.send({});
    },
  );

  app.delete(
    "/api/local/terminals/:id",
    {
      ...member,
      schema: {
        operationId: "deleteLocalTerminal",
        summary: "Delete a non-running terminal record",
        tags: ["Local"],
        params: z.object({ id: z.string().uuid() }),
        response: { 200: EmptyResponseSchema, 404: ErrorResponseSchema, 409: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const terminal = await terminalService.getTerminal(req.params.id);
      if (!terminal || !terminalService.canAccessTerminal(terminal, req.user?.id)) {
        return reply.status(404).send({ error: "Terminal not found" });
      }
      try {
        await terminalService.deleteTerminal(terminal);
        reply.send({});
      } catch (err) {
        reply.status(409).send({ error: errorMessage(err) });
      }
    },
  );

  // ── Blueprints ───────────────────────────────────────────────────────────

  app.get(
    "/api/local/blueprints",
    {
      schema: {
        operationId: "listLocalBlueprints",
        summary: "List the caller's local blueprints",
        tags: ["Local"],
        response: { 200: BlueprintsResponse },
      },
    },
    async (req, reply) => {
      const blueprints = await blueprintService.listBlueprints(req.user?.id ?? null);
      reply.send({ blueprints });
    },
  );

  app.post(
    "/api/local/blueprints",
    {
      ...member,
      schema: {
        operationId: "createLocalBlueprint",
        summary: "Create a local blueprint",
        tags: ["Local"],
        body: blueprintBodySchema,
        response: { 201: BlueprintResponse, 400: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const unavailable = runtimeRefusal(req.body.agent);
      if (unavailable) return reply.status(400).send({ error: unavailable });
      const problem = await blueprintService.checkBlueprint(req.body, {
        userId: req.user?.id,
        workspaceId: req.user?.workspaceId ?? null,
      });
      if (problem) return reply.status(400).send({ error: problem });
      try {
        const blueprint = await blueprintService.createBlueprint({
          userId: req.user?.id ?? null,
          workspaceId: req.user?.workspaceId ?? null,
          ...req.body,
        });
        reply.status(201).send({ blueprint });
      } catch (err) {
        reply.status(400).send({ error: errorMessage(err) });
      }
    },
  );

  app.get(
    "/api/local/blueprints/:id",
    {
      schema: {
        operationId: "getLocalBlueprint",
        summary: "Get a local blueprint",
        tags: ["Local"],
        params: z.object({ id: z.string().uuid() }),
        response: { 200: BlueprintResponse, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const blueprint = await blueprintService.getBlueprint(req.params.id);
      if (!blueprint || !blueprintService.canAccessBlueprint(blueprint, req.user?.id)) {
        return reply.status(404).send({ error: "Blueprint not found" });
      }
      reply.send({ blueprint });
    },
  );

  app.patch(
    "/api/local/blueprints/:id",
    {
      ...member,
      schema: {
        operationId: "updateLocalBlueprint",
        summary: "Update a local blueprint",
        tags: ["Local"],
        params: z.object({ id: z.string().uuid() }),
        body: blueprintBodySchema.partial().extend({
          enabled: z.boolean().optional(),
          description: z.string().max(2000).nullable().optional(),
          hostId: z.string().uuid().nullable().optional(),
          dir: z.string().max(1000).nullable().optional(),
          repoUrl: z.string().max(500).nullable().optional(),
        }),
        response: { 200: BlueprintResponse, 400: ErrorResponseSchema, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const blueprint = await blueprintService.getBlueprint(req.params.id);
      if (!blueprint || !blueprintService.canAccessBlueprint(blueprint, req.user?.id)) {
        return reply.status(404).send({ error: "Blueprint not found" });
      }
      const unavailable = runtimeRefusal(req.body.agent);
      if (unavailable) return reply.status(400).send({ error: unavailable });
      const problem = await blueprintService.checkBlueprint(
        {
          commandTemplate: req.body.commandTemplate ?? blueprint.commandTemplate,
          promptTemplateId:
            req.body.promptTemplateId === undefined
              ? blueprint.promptTemplateId
              : req.body.promptTemplateId,
          hostId: req.body.hostId === undefined ? blueprint.hostId : req.body.hostId,
          agent: req.body.agent !== undefined ? req.body.agent : blueprint.agent,
          agentOptions:
            req.body.agentOptions !== undefined ? req.body.agentOptions : blueprint.agentOptions,
        },
        { userId: blueprint.userId, workspaceId: blueprint.workspaceId },
        {
          // The command is checked when it (or the saved prompt) changes or the
          // automation becomes a command; a stored one keeps running
          // (command-template-check.ts).
          checkCommand:
            (req.body.commandTemplate !== undefined &&
              req.body.commandTemplate !== blueprint.commandTemplate) ||
            (req.body.promptTemplateId !== undefined &&
              req.body.promptTemplateId !== blueprint.promptTemplateId) ||
            (req.body.agent !== undefined && !req.body.agent && !!blueprint.agent),
        },
      );
      if (problem) return reply.status(400).send({ error: problem });
      const updated = await editAsPerson(blueprint.id, req.body.enabled === true, () =>
        blueprintService.updateBlueprint(blueprint.id, req.body),
      );
      reply.send({ blueprint: updated! });
    },
  );

  app.delete(
    "/api/local/blueprints/:id",
    {
      ...member,
      schema: {
        operationId: "deleteLocalBlueprint",
        summary: "Delete a local blueprint and its triggers",
        tags: ["Local"],
        params: z.object({ id: z.string().uuid() }),
        response: { 200: EmptyResponseSchema, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const blueprint = await blueprintService.getBlueprint(req.params.id);
      if (!blueprint || !blueprintService.canAccessBlueprint(blueprint, req.user?.id)) {
        return reply.status(404).send({ error: "Blueprint not found" });
      }
      await blueprintService.deleteBlueprint(blueprint.id);
      reply.send({});
    },
  );

  app.post(
    "/api/local/blueprints/:id/spawn",
    {
      ...member,
      schema: {
        operationId: "spawnLocalBlueprint",
        summary: "Spawn a terminal from a blueprint",
        tags: ["Local"],
        params: z.object({ id: z.string().uuid() }),
        body: z.object({ params: z.record(z.unknown()).optional() }).nullish(),
        response: { 201: TerminalResponse, 404: ErrorResponseSchema, 409: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const blueprint = await blueprintService.getBlueprint(req.params.id);
      if (!blueprint || !blueprintService.canAccessBlueprint(blueprint, req.user?.id)) {
        return reply.status(404).send({ error: "Blueprint not found" });
      }
      try {
        const terminal = await runAsPerson([blueprint.id], () =>
          blueprintService.spawnFromBlueprint(blueprint, {
            params: req.body?.params,
            spawnedBy: "blueprint",
          }),
        );
        reply.status(201).send({ terminal });
      } catch (err) {
        reply.status(409).send({ error: errorMessage(err) });
      }
    },
  );

  // ── Blueprint triggers ───────────────────────────────────────────────────

  app.get(
    "/api/local/blueprints/:id/triggers",
    {
      schema: {
        operationId: "listLocalBlueprintTriggers",
        summary: "List a blueprint's triggers",
        tags: ["Local"],
        params: z.object({ id: z.string().uuid() }),
        response: { 200: TriggersResponse, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const blueprint = await blueprintService.getBlueprint(req.params.id);
      if (!blueprint || !blueprintService.canAccessBlueprint(blueprint, req.user?.id)) {
        return reply.status(404).send({ error: "Blueprint not found" });
      }
      const triggers = triggerService.publicTriggers(
        await triggerService.listTriggers("local_blueprint", blueprint.id),
      );
      reply.send({ triggers });
    },
  );

  app.post(
    "/api/local/blueprints/:id/triggers",
    {
      ...member,
      schema: {
        operationId: "createLocalBlueprintTrigger",
        summary: "Attach a trigger to a blueprint",
        description:
          "A `pylon` / `alertmanager` / `datadog` / `jenkins` trigger's shared secret (minted here when none is given) and a `webhook` trigger's, " +
          "when set, are returned in full in this response only; every later read says `hasSecret: true` instead.",
        tags: ["Local"],
        params: z.object({ id: z.string().uuid() }),
        body: CreateTriggerBodySchema,
        response: {
          201: TriggerResponse,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const blueprint = await blueprintService.getBlueprint(req.params.id);
      if (!blueprint || !blueprintService.canAccessBlueprint(blueprint, req.user?.id)) {
        return reply.status(404).send({ error: "Blueprint not found" });
      }
      const configError = triggerService.validateTriggerConfig(req.body.type, req.body.config);
      if (configError) return reply.status(400).send({ error: configError });
      try {
        const trigger = await editAsPerson(blueprint.id, req.body.enabled !== false, () =>
          triggerService.createTrigger({
            targetType: "local_blueprint",
            targetId: blueprint.id,
            ...req.body,
          }),
        );
        reply.status(201).send({ trigger });
      } catch (err) {
        if (replyTriggerError(reply, err, req.body)) return;
        throw err;
      }
    },
  );

  app.patch(
    "/api/local/blueprints/:id/triggers/:triggerId",
    {
      ...member,
      schema: {
        operationId: "updateLocalBlueprintTrigger",
        summary: "Update a blueprint trigger",
        tags: ["Local"],
        params: z.object({ id: z.string().uuid(), triggerId: z.string().uuid() }),
        body: UpdateTriggerBodySchema,
        response: {
          200: TriggerResponse,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const blueprint = await blueprintService.getBlueprint(req.params.id);
      if (!blueprint || !blueprintService.canAccessBlueprint(blueprint, req.user?.id)) {
        return reply.status(404).send({ error: "Blueprint not found" });
      }
      const existing = await triggerService.getTriggerFor(
        "local_blueprint",
        blueprint.id,
        req.params.triggerId,
      );
      if (!existing) {
        return reply.status(404).send({ error: "Trigger not found" });
      }
      if (req.body.config !== undefined) {
        const problem = triggerService.validateTriggerConfig(existing.type, req.body.config);
        if (problem) return reply.status(400).send({ error: problem });
      }
      try {
        const updated = await editAsPerson(blueprint.id, req.body.enabled === true, () =>
          triggerService.updateTrigger(req.params.triggerId, req.body),
        );
        if (!updated) return reply.status(404).send({ error: "Trigger not found" });
        reply.send({ trigger: triggerService.publicTrigger(updated) });
      } catch (err) {
        if (replyTriggerError(reply, err, req.body)) return;
        throw err;
      }
    },
  );

  app.delete(
    "/api/local/blueprints/:id/triggers/:triggerId",
    {
      ...member,
      schema: {
        operationId: "deleteLocalBlueprintTrigger",
        summary: "Delete a blueprint trigger",
        tags: ["Local"],
        params: z.object({ id: z.string().uuid(), triggerId: z.string().uuid() }),
        response: { 200: EmptyResponseSchema, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const blueprint = await blueprintService.getBlueprint(req.params.id);
      if (!blueprint || !blueprintService.canAccessBlueprint(blueprint, req.user?.id)) {
        return reply.status(404).send({ error: "Blueprint not found" });
      }
      const existing = await triggerService.getTriggerFor(
        "local_blueprint",
        blueprint.id,
        req.params.triggerId,
      );
      if (!existing) {
        return reply.status(404).send({ error: "Trigger not found" });
      }
      await editAsPerson(blueprint.id, false, () =>
        triggerService.deleteTrigger(req.params.triggerId),
      );
      reply.send({});
    },
  );
}

/** Map repo defaultAgentType values onto agents the daemon can launch. */
function normalizeLocalAgent(
  agentType: string | null | undefined,
): "claude-code" | "codex" | "cursor" | "gemini" | "opencode" {
  switch (agentType) {
    case "codex":
      return "codex";
    case "cursor":
      return "cursor";
    case "gemini":
      return "gemini";
    case "opencode":
      return "opencode";
    default:
      return "claude-code";
  }
}
