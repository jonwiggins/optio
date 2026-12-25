/**
 * Agent teams: work that agents started, as the tree people see
 * (`GET /api/teams`). The server records it from the run credential of the
 * agent that asked (apps/api services/agent-teams.ts, docs/agent-teams.md).
 */
import type { WorkKind } from "./spec.js";

/** What a member is: a kind of work, a review, or one run of an existing definition. */
export type TeamChildKind = WorkKind | "pr-review" | "run";

/**
 * How a member ends. `finite`: with its run. `persistent`: when it reports
 * done, expires, or its root ends. `scheduled`: a definition an agent saved,
 * paused when it expires, or a person's own that an agent changed, put back
 * then. `kept`: work the person asked for in the conversation (a session, a
 * schedule, a task that follows its PR); it leaves the team at its expiry
 * instead of being stopped.
 */
export type TeamMemberLifetime = "finite" | "persistent" | "scheduled" | "kept";

export type TeamMemberStatus =
  "creating" | "active" | "stopping" | "done" | "failed" | "stopped" | "expired" | "released";

/** Why a member is being ended. */
export type TeamEndReason = "done" | "stopped" | "expired" | "root_ended";

export type TeamReportKind =
  "done" | "failed" | "expired" | "stopped" | "question" | "blocked" | "progress";

export interface TeamLimitSettings {
  teamMaxMembers: number;
  teamMaxDepth: number;
  teamMaxSpendUsd: number;
  teamDefaultExpiryHours: number;
}

export const TEAM_LIMIT_DEFAULTS: TeamLimitSettings = {
  teamMaxMembers: 10,
  teamMaxDepth: 2,
  teamMaxSpendUsd: 25,
  teamDefaultExpiryHours: 24,
};

/** No member lasts longer than this, whatever the plan or the workspace says. */
export const TEAM_MAX_EXPIRY_HOURS = 7 * 24;

/** The conversation, agent or run that started something. */
export interface TeamStarter {
  kind: "session" | "agent" | "run";
  id: string;
  name: string;
  href: string;
}

export interface AgentTeamMember {
  id: string;
  /** The member that started it; null = the team's root did. */
  parentMemberId: string | null;
  startedBy: TeamStarter;
  kind: TeamChildKind;
  /** The work itself, and the page about it. */
  workId: string;
  href: string;
  name: string;
  role: string | null;
  goal: string;
  acceptance: string | null;
  runtime: string | null;
  /** Runs on a person's machine: it can't report or be messaged, only leave its final answer. */
  onMachine: boolean;
  depth: number;
  lifetime: TeamMemberLifetime;
  status: TeamMemberStatus;
  /** The work's own state, in words ("running", "PR open", "waiting to start"). */
  state: string;
  /** What it can't get past by itself, when something holds it. */
  blockedOn: string | null;
  /** Its latest result or message. */
  result: string | null;
  /** Recorded spend; null when nothing has been priced yet. */
  spendUsd: string | null;
  /** Usage records whose price isn't known, so the spend is a minimum. */
  unpricedUsage: number;
  createdAt: string;
  expiresAt: string;
  endedAt: string | null;
}

export interface AgentTeam {
  id: string;
  root: TeamStarter;
  createdAt: string;
  /** Null while anything in it is still working. */
  closedAt: string | null;
  limits: TeamLimitSettings;
  activeMembers: number;
  spendUsd: string;
  unpricedUsage: number;
  /** Reports not handed to the coordinator yet, and why when they wait for a person. */
  pendingReports: number;
  reportsHeld: string | null;
  /** Whether the viewer may stop it. */
  canStop: boolean;
  members: AgentTeamMember[];
}

/** Who started a piece of work, on the rows and pages about it. */
export interface WorkStartedBy {
  name: string;
  href: string;
  role: string | null;
  /**
   * It is a person's own: this agent only changed it, without being asked to.
   * Its team's limits and Stop hold for it until a person saves it; else it
   * goes back to how it was when the agent's part ends, at this time at the latest.
   */
  changedUntil?: string;
}

/** A team as the person sees it before approving it (`optio_start_team`). */
export interface TeamPlan {
  summary: string;
  members: {
    name: string;
    role: string;
    goal: string;
    acceptance: string;
    runtime: string;
    agentOptions?: Record<string, string | boolean>;
    lifetime: "finite" | "persistent";
    expiresInHours: number;
    controllerAccess: "off" | "read" | "manage";
    whereText: string;
    connectionNames: string[];
    podSecrets?: string[];
  }[];
  limits: {
    members: number;
    /** Working in the team already. */
    active: number;
    depth: number;
    spendUsd: number;
    /** What the team has spent so far, in words. */
    spent: string;
  };
}
