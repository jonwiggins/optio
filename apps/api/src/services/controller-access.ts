import { eq, isNull, type Column } from "drizzle-orm";
import { isAuthDisabled } from "./oauth/index.js";
import { canSee, canUse } from "./ownership.js";
import type { ControllerPrincipal } from "./controller-auth.js";

export class ControllerError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
/** An agent team's limit, or its Stop, says no: final for the run that asked (agent-teams.ts). */
export class TeamRefusal extends ControllerError {
  constructor(message: string) {
    super(409, message);
  }
}
export const tenant = (column: Column, workspaceId: string | null) =>
  workspaceId === null ? isNull(column) : eq(column, workspaceId);

export function requireManage(p: ControllerPrincipal) {
  if (p.access !== "manage")
    throw new ControllerError(403, "This connection has read-only controller access");
}

export const REVIEW_SIGN_IN =
  "To change reviews or merge PRs, enable sign-in and connect as a workspace member or admin.";

// A controller run can act for an organization without impersonating a user.
// Its workspace is verified when the run grant is authenticated. A local
// operator's unscoped access never selects a repository's workspace.
export function hasReviewWorkspace(p: ControllerPrincipal) {
  return !isAuthDisabled() && !!p.actor.workspaceId && !!(p.actor.userId || p.run);
}

export function requireReviewWorkspace(p: ControllerPrincipal) {
  requireManage(p);
  if (!hasReviewWorkspace(p)) throw new ControllerError(403, REVIEW_SIGN_IN);
}

type Scoped = { workspaceId: string | null; ownerUserId?: string | null; runTarget?: string };
export function requireVisible(
  p: ControllerPrincipal,
  row: Scoped | null | undefined,
): asserts row is Scoped {
  if (!row || row.workspaceId !== p.actor.workspaceId || !canSee(row.ownerUserId, p.actor))
    throw new ControllerError(404, "Work not found");
}
export function requireChange(p: ControllerPrincipal, row: Scoped) {
  requireManage(p);
  requireVisible(p, row);
  if (row.runTarget === "local" && (!p.run?.sessionId || row.ownerUserId !== p.actor.userId))
    throw new ControllerError(403, "Controller tools cannot operate work on a machine");
  if (!canUse(row.ownerUserId, p.actor.userId))
    throw new ControllerError(403, "Only its owner can change or run private work");
}
