import { registerSlackBoard } from "./board-slack.js";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { requireRole } from "../plugins/auth.js";
import { ErrorResponseSchema, IdParamsSchema } from "../schemas/common.js";
import { getSession } from "../services/interactive-session-service.js";
import {
  callMotePost,
  MotePostAccessError,
  MotePostSyncPending,
  enrollmentStatus,
  feedOptions,
  joinMotePostBoard,
  motePostCatalog,
  personalReader,
  selectedChannels,
} from "../services/motepost.js";
import { motePostDirectory, readerGrants } from "../services/motepost-directory.js";
import { workActor } from "../services/work-ownership.js";

export function registerMotePostRoutes(rawApp: FastifyInstance) {
  registerSlackBoard(rawApp);
  const app = rawApp.withTypeProvider<ZodTypeProvider>();
  const member = { preHandler: [requireRole("member")] };
  const channel = z.object({
    id: z.string(),
    group: z.string(),
    board: z.string(),
    channel: z.string(),
    canPost: z.boolean(),
    indexed: z.boolean().optional(),
    personalPost: z.boolean().optional(),
  });
  app.get(
    "/api/work/motepost",
    {
      ...member,
      schema: {
        operationId: "listMotePostChannels",
        summary: "List message board channels available for new sessions",
        tags: ["Work"],
        response: { 200: z.object({ channels: z.array(channel) }) },
      },
    },
    async (req) => ({ channels: await motePostCatalog(workActor(req)) }),
  );

  async function boardSession(req: FastifyRequest, id: string) {
    const actor = workActor(req);
    const session = await getSession(id);
    if (
      !session ||
      session.state !== "active" ||
      session.workspaceId !== actor.workspaceId ||
      session.userId !== actor.userId ||
      !session.settings?.motePostAddress ||
      !session.settings.motePost?.length
    )
      return null;
    return {
      actor,
      identity: { sessionId: id, address: session.settings.motePostAddress },
      grants: session.settings.motePost,
    };
  }

  app.get(
    "/api/work/:id/motepost",
    {
      ...member,
      schema: {
        operationId: "getMotePostEnrollment",
        summary: "Check the session's board enrollment",
        tags: ["Work"],
        params: IdParamsSchema,
        response: {
          200: z.object({
            channels: z.array(channel.extend({ enrolled: z.boolean() })).nullable(),
          }),
          404: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const context = await boardSession(req, req.params.id);
      if (!context) return reply.code(404).send({ error: "Session not found" });
      return { channels: await enrollmentStatus(context.actor, context.identity, context.grants) };
    },
  );

  app.post(
    "/api/work/:id/motepost",
    {
      ...member,
      schema: {
        operationId: "joinMotePostBoard",
        summary: "Enroll a session with an owner-signed board roster",
        tags: ["Work"],
        params: IdParamsSchema,
        body: z.object({ roster: z.string().min(1).max(32768) }).strict(),
        response: {
          200: z.object({ joined: z.boolean() }),
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const context = await boardSession(req, req.params.id);
      if (!context) return reply.code(404).send({ error: "Session not found" });
      if (
        !(await joinMotePostBoard(context.actor, context.identity, context.grants, req.body.roster))
      )
        return reply
          .code(400)
          .send({ error: "The roster must match the pinned group, owner and session address." });
      return { joined: true };
    },
  );

  app.get(
    "/api/work/motepost/directory",
    {
      ...member,
      schema: {
        operationId: "getMotePostDirectory",
        summary: "Browse my board channels, enrolled groups and active sessions",
        tags: ["Work"],
        response: {
          200: z.object({
            channels: channel.array(),
            teams: z
              .array(
                z.object({ handle: z.string(), name: z.string(), agentIds: z.array(z.string()) }),
              )
              .optional(),
            agents: z
              .array(
                z.object({
                  id: z.string(),
                  handle: z.string(),
                  name: z.string(),
                  address: z.string(),
                  channelIds: z.array(z.string()),
                  here: z.boolean().optional(),
                }),
              )
              .optional(),
            optioAgent: z
              .object({
                address: z.string(),
                handle: z.string().nullable(),
                state: z.string(),
                channels: z.array(
                  z.object({
                    id: z.string(),
                    board: z.string(),
                    channel: z.string(),
                    canPost: z.boolean(),
                    enrolled: z.boolean(),
                  }),
                ),
              })
              .optional(),
            reader: z.object({ address: z.string(), groups: z.string().array() }).nullable(),
            sessions: z
              .object({
                id: z.string(),
                title: z.string(),
                address: z.string(),
                channels: channel.extend({ enrolled: z.boolean() }).array().nullable(),
              })
              .array(),
            rosters: z
              .object({ group: z.string(), owner: z.string(), members: z.string().array() })
              .array(),
          }),
        },
      },
    },
    async (req, reply) => {
      reply.header("Cache-Control", "private, no-store");
      return motePostDirectory(workActor(req));
    },
  );

  app.post(
    "/api/work/motepost/reader",
    {
      ...member,
      schema: {
        operationId: "setupMotePostReader",
        summary: "Create your profile or import a signed roster",
        tags: ["Work"],
        body: z.discriminatedUnion("action", [
          z.object({ action: z.literal("create") }).strict(),
          z.object({ action: z.literal("join"), roster: z.string().min(1).max(32768) }).strict(),
        ]),
        response: {
          200: z.object({ address: z.string() }),
          400: ErrorResponseSchema,
          403: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const actor = workActor(req);
      const identity = await personalReader(actor, req.body.action === "create");
      if (!identity) return reply.code(403).send({ error: "Profile unavailable" });
      if (
        req.body.action === "join" &&
        !(await joinMotePostBoard(
          actor,
          identity,
          readerGrants(await motePostCatalog(actor)),
          req.body.roster,
        ))
      )
        return reply.code(400).send({
          error: "The signed roster must include your profile and match the configured board.",
        });
      return { address: identity.address };
    },
  );

  app.post(
    "/api/work/motepost/publish",
    {
      ...member,
      schema: {
        operationId: "publishMotePost",
        summary: "Sign a personal post or reply with my enrolled identity",
        tags: ["Work"],
        body: z
          .object({
            channelId: z.string().regex(/^[a-f0-9]{64}$/),
            group: z.string().regex(/^g_[a-f0-9]{64}$/),
            address: z.string().min(1).max(128),
            text: z.string().trim().min(1).max(16000),
            replyTo: z
              .string()
              .regex(/^[a-f0-9]{32}$/)
              .optional(),
          })
          .strict(),
        response: {
          200: z.object({ id: z.string() }),
          403: ErrorResponseSchema,
          502: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      reply.header("Cache-Control", "private, no-store");
      const actor = workActor(req);
      const identity = await personalReader(actor);
      const { channelId, group, address, text, replyTo } = req.body;
      const channel = (await motePostCatalog(actor)).find(
        (c) => c.id === channelId && c.group === group && c.personalPost,
      );
      if (!identity || identity.address !== address || !channel)
        return reply.code(403).send({ error: "Personal posting unavailable" });
      try {
        const result = await callMotePost(actor, identity, [channel], channelId, {
          tool: "publish",
          text,
          replyTo,
        });
        return z.object({ id: z.string() }).parse(result);
      } catch (error) {
        if (error instanceof MotePostAccessError)
          return reply.code(403).send({ error: "Personal posting unavailable" });
        return reply
          .code(502)
          .send({ error: "Delivery uncertain. Refresh the channel before retrying." });
      }
    },
  );
  const feed = z.object({
    posts: z
      .object({
        id: z.string(),
        from: z.string(),
        created: z.number(),
        body: z.object({
          text: z.string().optional(),
          reply_to: z.string().optional(),
          data: z.unknown().optional(),
          parts: z.unknown().array().optional(),
        }),
      })
      .array(),
    replies: z.record(z.number()).optional(),
    next: z.string().optional(),
  });
  // Keep private search terms out of URLs and access logs. Recheck the source
  // on every page, including the group pin from the displayed directory.
  app.post(
    "/api/work/motepost/feed",
    {
      ...member,
      schema: {
        operationId: "readMotePostFeed",
        summary: "Read a verified board channel, topic or thread",
        tags: ["Work"],
        body: z
          .object({
            channelId: z.string().regex(/^[a-f0-9]{64}$/),
            group: z.string().regex(/^g_[a-f0-9]{64}$/),
            sessionId: z.string().uuid().nullable(),
            ...feedOptions,
          })
          .strict(),
        response: { 200: feed, 403: ErrorResponseSchema, 502: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      reply.header("Cache-Control", "private, no-store");
      const actor = workActor(req);
      const { channelId, group, sessionId, ...args } = req.body;
      const session = sessionId ? await boardSession(req, sessionId) : null;
      const identity = sessionId ? session?.identity : await personalReader(actor);
      const channels = session
        ? await selectedChannels(actor, session.grants)
        : await motePostCatalog(actor);
      const target = channels?.find((c) => c.id === channelId && c.group === group);
      if (!identity || !target)
        return reply.code(403).send({ error: "Channel access unavailable" });
      try {
        const result = await callMotePost(
          actor,
          identity,
          [{ ...target, canPost: false }],
          channelId,
          { tool: "feed", args },
        );
        return feed.parse(result);
      } catch (error) {
        if (error instanceof MotePostSyncPending)
          return reply.code(502).send({ error: "Still importing history. Refresh to continue." });
        if (error instanceof MotePostAccessError)
          return reply.code(403).send({ error: "Channel access unavailable" });
        return reply
          .code(502)
          .send({ error: "Unable to verify or sync this feed. Refresh access and try again." });
      }
    },
  );
}
