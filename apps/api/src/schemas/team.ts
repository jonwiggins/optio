import { z } from "zod";

const StarterSchema = z.object({
  kind: z.enum(["session", "agent", "run"]),
  id: z.string(),
  name: z.string(),
  href: z.string(),
});
const MemberSchema = z.object({
  id: z.string(),
  parentMemberId: z.string().nullable().describe("The member that started it; null = the root did"),
  startedBy: StarterSchema,
  kind: z.string().describe("The kind of work, `pr-review`, or `run` (of an existing definition)"),
  workId: z.string(),
  href: z.string(),
  name: z.string(),
  role: z.string().nullable(),
  goal: z.string(),
  acceptance: z.string().nullable(),
  runtime: z.string().nullable(),
  onMachine: z.boolean().describe("On a person's machine: no reports or messages, only a result"),
  depth: z.number().int(),
  lifetime: z.enum(["finite", "persistent", "scheduled", "kept"]),
  status: z.enum([
    "creating",
    "active",
    "stopping",
    "done",
    "failed",
    "stopped",
    "expired",
    "released",
  ]),
  state: z.string(),
  blockedOn: z.string().nullable(),
  result: z.string().nullable().describe("Its latest report or result; written by an agent"),
  switchedOff: z
    .boolean()
    .describe("Switched off as its part ended, for lack of a person's approval to go on"),
  spendUsd: z.string().nullable(),
  unpricedUsage: z.number().int().describe("Usage with no known price: the spend is a minimum"),
  createdAt: z.string(),
  expiresAt: z.string(),
  endedAt: z.string().nullable(),
});
const TeamSchema = z
  .object({
    id: z.string(),
    root: StarterSchema,
    createdAt: z.string(),
    closedAt: z.string().nullable(),
    limits: z.object({
      teamMaxMembers: z.number(),
      teamMaxDepth: z.number(),
      teamMaxSpendUsd: z.number(),
      teamDefaultExpiryHours: z.number(),
    }),
    activeMembers: z.number().int(),
    spendUsd: z.string(),
    unpricedUsage: z.number().int(),
    pendingReports: z.number().int(),
    reportsHeld: z.string().nullable(),
    canStop: z.boolean(),
    members: z.array(MemberSchema),
  })
  .describe("Agents started by an agent, with who started each");
export const TeamsResponseSchema = z.object({ teams: z.array(TeamSchema) });
export const TeamStopResponseSchema = z.object({
  stopping: z.array(z.string()).describe("Member ids; each is ended deepest-first"),
});
