/** Agent teams for people: the tree, and Stop (services/agent-teams.ts). */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client.js";
import { agentTeams } from "../db/schema.js";
import { requireRole } from "../plugins/auth.js";
import { ErrorResponseSchema } from "../schemas/common.js";
import { TeamStopResponseSchema, TeamsResponseSchema } from "../schemas/team.js";
import { logAction } from "../services/optio-action-service.js";
import { actorOf, canUse } from "../services/ownership.js";
import { canSeeTeam, teamsAbout } from "../services/agent-team-view.js";
import { stopTeam } from "../services/agent-teams.js";

const Id = z.object({ id: z.string().uuid() });
const MemberId = Id.extend({ memberId: z.string().uuid() });

export async function teamRoutes(rawApp: FastifyInstance) {
  const app = rawApp.withTypeProvider<ZodTypeProvider>();
  const member = { preHandler: [requireRole("member")] };

  app.get(
    "/api/teams/about/:id",
    {
      schema: {
        operationId: "getAgentTeams",
        summary: "Agent teams of a piece of work",
        description:
          "The teams a conversation, agent or run started (newest first), or the one it is a " +
          "member of. Empty for work no agent started and that started none.",
        tags: ["Work"],
        params: Id,
        response: { 200: TeamsResponseSchema },
      },
    },
    async (req, reply) => {
      reply.send({ teams: await teamsAbout(req.params.id, actorOf(req)) });
    },
  );

  async function stop(req: FastifyRequest, reply: FastifyReply, id: string, memberId?: string) {
    const actor = actorOf(req);
    const [team] = await db.select().from(agentTeams).where(eq(agentTeams.id, id));
    if (!team || !canSeeTeam(team, actor))
      return reply.status(404).send({ error: "Team not found" });
    if (!canUse(team.ownerUserId, actor.userId))
      return reply.status(403).send({ error: "Only its owner can stop a private team" });
    const result = await stopTeam(id, { memberId, byPerson: true });
    await logAction({
      workspaceId: actor.workspaceId,
      userId: actor.userId ?? undefined,
      action: memberId ? "team.stop_member" : "team.stop",
      success: true,
      params: { teamId: id, ...(memberId ? { memberId } : {}), stopped: result.stopping.length },
    });
    return reply.send(result);
  }
  const responses = {
    200: TeamStopResponseSchema,
    403: ErrorResponseSchema,
    404: ErrorResponseSchema,
  };
  app.post(
    "/api/teams/:id/stop",
    {
      ...member,
      schema: {
        operationId: "stopAgentTeam",
        summary: "Stop an agent team",
        description:
          "Ends every member, deepest first, including one being created right now. Nothing is " +
          "deleted; each member's last report says where code is that wasn't pushed.",
        tags: ["Work"],
        params: Id,
        response: responses,
      },
    },
    (req, reply) => stop(req, reply, req.params.id),
  );
  app.post(
    "/api/teams/:id/members/:memberId/stop",
    {
      ...member,
      schema: {
        operationId: "stopAgentTeamMember",
        summary: "Stop one member of an agent team and everything it started",
        tags: ["Work"],
        params: MemberId,
        response: responses,
      },
    },
    (req, reply) => stop(req, reply, req.params.id, req.params.memberId),
  );
}
