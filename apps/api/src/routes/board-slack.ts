import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireRole } from "../plugins/auth.js";
import { workActor } from "../services/work-ownership.js";
import { motePostCatalog } from "../services/motepost.js";
import { listBoardAgents } from "../services/board-delivery.js";
import {
  connectSlack,
  disconnectSlack,
  slackChannels,
  slackMessages,
  grantSlack,
  SlackReadError,
} from "../services/board-slack.js";

const session = z.string().regex(/^[a-f0-9]{64}$/);
const channel = z.string().regex(/^[CG][A-Z0-9]{1,32}$/);
const cursor = z.string().max(2048).optional();
const bodies = {
  connect: z.object({ token: z.string().max(512) }).strict(),
  disconnect: z.object({ session }).strict(),
  channels: z.object({ session, cursor }).strict(),
  history: z.object({ session, channel, cursor }).strict(),
  replies: z
    .object({ session, channel, cursor, ts: z.string().regex(/^\d{1,15}\.\d{1,10}$/) })
    .strict(),
  grants: z
    .object({ session, channel, channelId: session, agentIds: z.array(z.string().uuid()).max(24) })
    .strict(),
};

// Validate inside the handler to keep rejected credentials out of schema
// diagnostics. No API key is stored in the account's generic connections.
export function registerSlackBoard(app: FastifyInstance) {
  for (const action of Object.keys(bodies) as (keyof typeof bodies)[]) {
    app.post(
      "/api/work/motepost/slack/" + action,
      { preHandler: [requireRole("member")], bodyLimit: 8192, schema: { hide: true } },
      async (req, reply) => {
        reply.header("Cache-Control", "private, no-store");
        const actor = workActor(req);
        if (!bodies[action].safeParse(req.body).success)
          return reply.code(400).send({ error: "Invalid Slack request." });
        try {
          switch (action) {
            case "connect": {
              if (!(await motePostCatalog(actor)).length)
                throw new SlackReadError(403, "Select an available board first.");
              return await connectSlack(actor, bodies.connect.parse(req.body).token);
            }
            case "disconnect":
              return disconnectSlack(actor, bodies.disconnect.parse(req.body).session);
            case "channels": {
              const { session, cursor } = bodies.channels.parse(req.body);
              return await slackChannels(actor, session, cursor);
            }
            case "history":
            case "replies": {
              const b = bodies[action].parse(req.body);
              return await slackMessages(
                actor,
                b.session,
                b.channel,
                "ts" in b && typeof b.ts === "string" ? b.ts : undefined,
                b.cursor,
              );
            }
            case "grants": {
              const b = bodies.grants.parse(req.body);
              if (!b.agentIds.length)
                return grantSlack(actor, b.session, b.channel, b.channelId, "", [], []);
              const dest = (await motePostCatalog(actor)).find((c) => c.id === b.channelId);
              if (!dest?.personalPost) throw new SlackReadError(403, "Board access unavailable.");
              const { agents } = await listBoardAgents(actor);
              return grantSlack(
                actor,
                b.session,
                b.channel,
                b.channelId,
                dest.group,
                b.agentIds,
                agents,
              );
            }
          }
        } catch (err) {
          if (err instanceof SlackReadError)
            return reply.code(err.status).send({ error: err.message });
          return reply.code(502).send({ error: "Slack could not complete this read." });
        }
      },
    );
  }
}
