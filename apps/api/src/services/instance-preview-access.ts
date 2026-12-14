import { isAuthDisabled } from "./oauth/index.js";
import { loginSessionLive } from "./session-service.js";

export interface PreviewOrigin {
  loginSessionId: string | null;
  localPreview: boolean;
}

/** Both the turn and each private card recipient need a current login.
 * A PAT, delegated message or legacy row carries neither kind of proof. */
export async function mayPreviewInstance(
  origin: PreviewOrigin,
  owner: string | null,
  workspace: string | null,
  role: string | null,
): Promise<boolean> {
  if (isAuthDisabled())
    return origin.localPreview && !origin.loginSessionId && !owner && !workspace;
  if (origin.localPreview || !origin.loginSessionId || !owner || !workspace || role !== "admin")
    return false;
  const { isDeploymentAdmin } = await import("./sign-in-config-service.js");
  return (
    (await isDeploymentAdmin({ id: owner })) &&
    (await loginSessionLive(origin.loginSessionId, owner))
  );
}
