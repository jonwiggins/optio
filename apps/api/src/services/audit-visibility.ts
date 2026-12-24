/**
 * Who reads which action-log rows outside the Audit page (docs/audit.md):
 * the Activity feed's actions (`routes/activity.ts`) and upstream's
 * `GET /api/optio/actions` (`routes/optio.ts`).
 *
 * - A member reads their workspace's rows, without the admin-only actions
 *   (`ADMIN_ONLY_ACTION_PREFIXES`: sign-ins, keys, tokens, merges, the
 *   audit's own).
 * - A workspace admin reads their workspace's rows, including admin-only actions.
 * - A deployment admin can also read deployment entries without a workspace. With auth disabled (local dev) the
 *   caller reads everything.
 *
 * A separate file so audit.ts (imported by the sign-in routes) needn't
 * import the sign-in configuration.
 */
import type { FastifyRequest } from "fastify";
import { sql, type SQL } from "drizzle-orm";
import { isAuthDisabled } from "./oauth/index.js";
import { isDeploymentAdmin } from "./sign-in-config-service.js";
import { notAdminOnlyAction, notDeploymentWideAction } from "./audit.js";

/** Whether the caller reads the deployment-wide entries (a deployment admin, or auth disabled). */
async function readsDeploymentWideActions(req: FastifyRequest): Promise<boolean> {
  if (isAuthDisabled()) return true;
  if (!req.user) return false;
  return isDeploymentAdmin(req.user).catch(() => false);
}

/**
 * The extra condition on action rows a workspace admin who isn't a
 * deployment admin gets (undefined for everyone else). Members are already
 * held to their own workspace, which has no deployment-wide entries.
 */
export async function deploymentWideActionFilter(
  req: FastifyRequest,
  cols: { workspace: SQL; action: SQL },
): Promise<SQL | undefined> {
  if (await readsDeploymentWideActions(req)) return undefined;
  return notDeploymentWideAction(cols.workspace, cols.action);
}

/** Additional audit restrictions. listActions always applies ActionScope first. */
export async function actionsVisibleTo(
  req: FastifyRequest,
  cols: { workspace: SQL; action: SQL },
): Promise<SQL | undefined> {
  if (isAuthDisabled()) return undefined;
  if (!req.user) return sql`false`;
  if (req.user.workspaceRole !== "admin") {
    // ActionScope includes deployment rows for a deployment admin even if
    // they are an ordinary member here. Match the Activity feed's filter.
    return notAdminOnlyAction(cols.action);
  }
  return deploymentWideActionFilter(req, cols);
}
