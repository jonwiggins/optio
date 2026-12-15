/** A point-in-time observation, never an authorization to install a release. */
export type UpdateBlocker =
  | "managed"
  | "auth_disabled"
  | "local_images"
  | "image_mismatch"
  | "baseline_unknown"
  | "backup_unverified"
  | "release_unverified"
  | "updater_unavailable";

export interface InstanceUpdatePlan {
  current: string;
  latest: string | null;
  updateCheck: boolean;
  updateAvailable: boolean;
  checkedAt: string | null;
  lastSuccessfulCheckAt: string | null;
  status: "disabled" | "unknown" | "local" | "available" | "current" | "ahead";
  blockers: UpdateBlocker[];
  canApply: false;
}

/** The server supplies the same plain-language facts to all chat clients and the web banner. */
export function updatePlanTitle(plan: InstanceUpdatePlan): string {
  switch (plan.status) {
    case "disabled":
      return "Update checks are disabled";
    case "unknown":
      return "Latest Optio release unknown";
    case "local":
      return "Local or unverified Optio build";
    case "available":
      return `Optio v${plan.latest} is available`;
    case "current":
      return "Version number matches the latest release";
    case "ahead":
      return "Running a newer version than the published release";
  }
}

const guidance: Record<UpdateBlocker, string> = {
  managed: "Use the deployment’s existing upgrade process. Release checks are off.",
  auth_disabled: "Sign-in is disabled. This preview grants no administrator access.",
  local_images:
    "Local images detected. Back up first and reconcile the Helm release with published images, preserving the database major version and encryption key.",
  image_mismatch:
    "The running images differ from the expected release. Reconcile the installation before upgrading.",
  baseline_unknown:
    "Enrollment requires a verified Helm installation. Its configuration is unconfirmed.",
  backup_unverified: "Verify a fresh backup before upgrading. No backup has been verified here.",
  release_unverified: "Release artifacts and migration compatibility still need verification.",
  updater_unavailable:
    "Automatic installation is unavailable. Follow the release’s manual upgrade instructions.",
};

export function updatePlanGuidance(plan: InstanceUpdatePlan): string[] {
  return plan.blockers.map((code) => guidance[code]);
}
