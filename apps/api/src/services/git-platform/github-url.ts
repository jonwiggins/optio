import type { RepoIdentifier } from "@optio/shared";

/** Derive the destination from deployment settings. Repository data supplies only path segments. */
export function githubRepoApiUrl(
  ri: Pick<RepoIdentifier, "host" | "owner" | "repo">,
  path = "",
): string {
  const host = ri.host.toLowerCase();
  let url: URL;
  if (host === "github.com") {
    url = new URL("https://api.github.com");
  } else {
    const configured = [process.env.GITHUB_HOSTS, process.env.OPTIO_GITHUB_HOSTS]
      .flatMap((value) => value?.split(",") ?? [])
      .map((h) => h.trim().toLowerCase())
      .find((h) => h && h === host);
    if (!configured) throw new Error("GitHub Enterprise host is not configured");
    url = new URL(`https://${configured}/api/v3`);
    if (url.host !== configured || url.username || url.password)
      throw new Error("Invalid GitHub Enterprise host");
  }
  for (const segment of [ri.owner, ri.repo]) {
    if (!/^[A-Za-z0-9_.-]+$/.test(segment) || segment === "." || segment === "..") {
      throw new Error("Invalid GitHub repository name");
    }
  }
  const root =
    (url.pathname === "/" ? "" : url.pathname) +
    "/repos/" +
    encodeURIComponent(ri.owner) +
    "/" +
    encodeURIComponent(ri.repo);
  const query = path.indexOf("?");
  url.pathname = root + (query < 0 ? path : path.slice(0, query));
  if (query >= 0) url.search = path.slice(query);
  if (url.pathname !== root && !url.pathname.startsWith(root + "/"))
    throw new Error("Invalid GitHub repository path");
  return url.href;
}
