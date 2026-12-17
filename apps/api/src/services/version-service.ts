/** A published release can lag behind individual image tags. Only a full release
 * is a candidate. This service never downloads or executes a release artifact. */
const PUBLISHED_RELEASE = "https://api.github.com/repos/jonwiggins/optio/releases/latest";
const CACHE_TTL_MS = 15 * 60 * 1000;
const RETRY_AFTER_MS = 60 * 1000;
const FETCH_TIMEOUT_MS = 5_000;
const STABLE = /^(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})$/;

export interface VersionInfo {
  current: string;
  latest: string | null;
  updateAvailable: boolean;
  updateCheck: boolean;
}

interface Observation {
  latest: string | null;
  checkedAt: number;
  lastSuccess: number | null;
}

let cached: Observation | undefined;
let pending: Promise<Observation> | undefined;

/** On unless OPTIO_UPDATE_CHECK says false. An offline install never fetches. */
export function isUpdateCheckEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env.OPTIO_UPDATE_CHECK ?? "").trim().toLowerCase();
  return !["false", "0", "no", "off"].includes(raw);
}

export function isReleaseVersion(version: string): boolean {
  return STABLE.test(version);
}

async function fetchLatestRelease(): Promise<string | null> {
  try {
    const response = await fetch(PUBLISHED_RELEASE, {
      headers: { Accept: "application/vnd.github+json" },
      redirect: "error",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const release = await response.json();
    if (
      release?.draft !== false ||
      release.prerelease !== false ||
      typeof release.published_at !== "string" ||
      !Number.isFinite(Date.parse(release.published_at)) ||
      typeof release.tag_name !== "string" ||
      !release.tag_name.startsWith("v")
    )
      return null;
    const version = release.tag_name.slice(1);
    return isReleaseVersion(version) ? version : null;
  } catch {
    return null;
  }
}

export function resetVersionCache(): void {
  cached = undefined;
  pending = undefined;
}

async function observe(): Promise<Observation | null> {
  if (!isUpdateCheckEnabled()) return null;
  if (cached && Date.now() - cached.checkedAt < (cached.latest ? CACHE_TTL_MS : RETRY_AFTER_MS))
    return cached;
  // Do not let concurrent clients stampede the public release endpoint.
  pending ??= fetchLatestRelease().then((latest) => {
    const checkedAt = Date.now();
    cached = { latest, checkedAt, lastSuccess: latest ? checkedAt : (cached?.lastSuccess ?? null) };
    pending = undefined;
    return cached;
  });
  return pending;
}

export async function getLatestVersion(): Promise<string | null> {
  return (await observe())?.latest ?? null;
}

function newer(latest: string, current: string): boolean {
  const a = latest.split(".").map(Number);
  const b = current.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return false;
}

export async function getVersionObservation() {
  const current = process.env.OPTIO_VERSION ?? "dev";
  const observation = await observe();
  const latest = observation?.latest ?? null;
  return {
    version: {
      current,
      latest,
      updateAvailable: !!latest && isReleaseVersion(current) && newer(latest, current),
      updateCheck: observation !== null,
    },
    checkedAt: observation ? new Date(observation.checkedAt).toISOString() : null,
    lastSuccessfulCheckAt:
      observation?.lastSuccess != null ? new Date(observation.lastSuccess).toISOString() : null,
  };
}

/** Preserve the existing response consumed by the web and native Insights screens. */
export async function getVersionInfo(): Promise<VersionInfo> {
  return (await getVersionObservation()).version;
}
