import type { InstanceUpdatePlan, UpdateBlocker } from "@optio/shared";
import { CoreV1Api, KubeConfig } from "@kubernetes/client-node";
import { isAuthDisabled } from "./oauth/index.js";
import { getVersionObservation, isReleaseVersion } from "./version-service.js";

type Image = { name: string; image?: string; imagePullPolicy?: string };
type ImageCheck = "local_images" | "image_mismatch" | "unknown" | "matching_tags";

export function inspectImages(current: string, containers: Image[]): ImageCheck {
  const pair = ["api", "web"].map((name) => containers.find((c) => c.name === name));
  if (pair.some((c) => c?.imagePullPolicy === "Never" || /:local[-.]/.test(c?.image ?? "")))
    return "local_images";
  if (pair.some((c) => !c?.image)) return "unknown";
  return pair.every(
    (c) => c && c.image?.split("@")[0] === `ghcr.io/jonwiggins/optio-${c.name}:${current}`,
  )
    ? "matching_tags"
    : "image_mismatch";
}

// Inspect only this API pod. A negative result never establishes compatibility.
// Bound the wait and coalesce requests, including when Kubernetes is unavailable.
let imageObservation: { expires: number; result: Promise<ImageCheck> } | undefined;
async function inspectOwnPod(current: string): Promise<ImageCheck> {
  const name = process.env.OPTIO_INSTANCE_ID;
  const namespace = process.env.OPTIO_NAMESPACE;
  if (!name || !namespace || !process.env.KUBERNETES_SERVICE_HOST) return "unknown";
  if (imageObservation && imageObservation.expires > Date.now()) return imageObservation.result;
  const result = (async (): Promise<ImageCheck> => {
    let timer: NodeJS.Timeout | undefined;
    try {
      const config = new KubeConfig();
      config.loadFromCluster();
      const pod = await Promise.race([
        config.makeApiClient(CoreV1Api).readNamespacedPod({ name, namespace }),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), 2_000);
        }),
      ]);
      return inspectImages(current, pod?.spec?.containers ?? []);
    } catch {
      return "unknown";
    } finally {
      clearTimeout(timer);
    }
  })();
  imageObservation = { expires: Date.now() + 60_000, result };
  return result;
}

/** Public release metadata and coarse readiness only. No pod identities, tags,
 * namespaces, chart values, raw errors or data about the caller or their work. */
export async function getInstanceUpdatePlan(
  inspect: (current: string) => Promise<ImageCheck> = inspectOwnPod,
): Promise<InstanceUpdatePlan> {
  const { version, checkedAt, lastSuccessfulCheckAt } = await getVersionObservation();
  const stable = isReleaseVersion(version.current);
  const localVersion = /^(\d+\.\d+\.\d+)\+local\.[0-9a-f]{7,40}$/i.exec(version.current);
  const current = stable || localVersion ? version.current : "dev";
  const blockers: UpdateBlocker[] = [];
  if (isAuthDisabled()) blockers.push("auth_disabled");
  let status: InstanceUpdatePlan["status"];
  if (!version.updateCheck) {
    status = "disabled";
    blockers.push("managed");
  } else {
    const images = stable ? await inspect(current) : "local_images";
    if (images === "local_images" || images === "image_mismatch") blockers.push(images);
    // Matching tags alone cannot establish Helm ownership or the absence of drift.
    blockers.push("baseline_unknown", "backup_unverified", "updater_unavailable");
    if (version.updateAvailable) blockers.push("release_unverified");
    if (!version.latest) status = "unknown";
    else if (images === "local_images" || images === "image_mismatch") status = "local";
    else if (version.updateAvailable) status = "available";
    else if (version.current !== version.latest) status = "ahead";
    else status = "current";
  }
  return {
    ...version,
    current,
    status,
    checkedAt,
    lastSuccessfulCheckAt,
    blockers,
    canApply: false,
  };
}
