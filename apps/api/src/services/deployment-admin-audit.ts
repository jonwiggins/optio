/**
 * The workspace's record of deployment admins acting in it through the grant
 * (while deployment admins are admins of every workspace): a
 * `workspace.deployment_admin_access` entry in its activity log the first
 * time each day a deployment admin's request there is allowed by the grant
 * rather than a membership (none, or a lower role) — from the web, the CLI, a
 * token, the controller MCP (`/api/mcp`) or a WebSocket alike, and in the
 * workspace a route names in its path (`/api/workspaces/:id/*`, which need
 * not be the caller's active one): every place that resolves a caller's role
 * in a workspace for a request goes through `accessNotingDeploymentAdmin`
 * (the auth plugin for the active workspace, `controller-auth.ts`,
 * `ws/ws-auth.ts`, `ws/ws-authz.ts`, `routes/workspaces.ts`). Checks that a
 * resource is in the caller's active workspace need nothing more: that
 * workspace was noted when the request was authenticated. One entry per admin, per
 * workspace, per UTC day: a Redis key remembers the day (single-key, so it
 * works in cluster mode too).
 */
import { getRedisClient } from "./event-bus.js";
import { logAction } from "./optio-action-service.js";
import { getWorkspaceAccess, type WorkspaceAccess } from "./workspace-service.js";

export const DEPLOYMENT_ADMIN_ACCESS_ACTION = "workspace.deployment_admin_access";

const DAY_KEY_TTL_SECONDS = 2 * 24 * 60 * 60;

/** The Redis key that remembers a day's entry was written. */
function accessDayKey(workspaceId: string, userId: string, now = new Date()): string {
  return `optio:deployment-admin-access:${workspaceId}:${userId}:${now.toISOString().slice(0, 10)}`;
}

/**
 * Write the day's entry unless it is written already. Returns whether this
 * call wrote it. The auth plugin calls it without waiting; a Redis or
 * database failure loses one entry, never the request.
 */
export async function noteDeploymentAdminAccess(
  workspaceId: string,
  userId: string,
  now = new Date(),
): Promise<boolean> {
  const first = await getRedisClient().set(
    accessDayKey(workspaceId, userId, now),
    "1",
    "EX",
    DAY_KEY_TTL_SECONDS,
    "NX",
  );
  if (first !== "OK") return false;
  await logAction({
    workspaceId,
    userId,
    action: DEPLOYMENT_ADMIN_ACCESS_ACTION,
    params: {},
    result: { workspaceId, role: "admin", via: "deployment_admin" },
    success: true,
  });
  return true;
}

/**
 * `getWorkspaceAccess` for a caller acting in the workspace now (a request,
 * an MCP call, a WebSocket): when the access comes through the grant, the
 * day's entry is written (never waited on; a failure loses the entry, never
 * the request).
 */
export async function accessNotingDeploymentAdmin(
  workspaceId: string,
  userId: string,
): Promise<WorkspaceAccess | null> {
  const access = await getWorkspaceAccess(workspaceId, userId);
  if (access?.viaDeploymentAdmin) {
    noteDeploymentAdminAccess(workspaceId, userId).catch(() => {});
  }
  return access;
}
