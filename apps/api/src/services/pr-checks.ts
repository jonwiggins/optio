import { prCheckLink, type PrCheckDetails, type RepoIdentifier } from "@optio/shared";

/** Both registered repositories and verified session links expose only these fields. */
export function publicPrChecks(ri: RepoIdentifier, headSha: string, details: PrCheckDetails) {
  return {
    headSha,
    partial: details.partial,
    workflowsOnly: details.workflowsOnly,
    checks: details.checks.map(({ name, status, url, optional }) => ({
      name,
      status,
      optional,
      url: prCheckLink(ri, url),
    })),
  };
}
