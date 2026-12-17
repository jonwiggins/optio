import { stripTrailingSlashes } from "./strip-trailing-slashes.js";

/**
 * Normalizes a git repository URL to a canonical HTTPS form.
 *
 * Handles common permutations:
 *   - https://github.com/foo/bar.git
 *   - https://github.com/foo/bar
 *   - https://github.com/foo/bar/
 *   - git@github.com:foo/bar.git
 *   - ssh://git@github.com/foo/bar
 *   - ssh://git@github.com:22/foo/bar.git
 *   - github.com/foo/bar
 *   - http://github.com/foo/bar
 *   - HTTPS://GitHub.com/Foo/Bar
 *
 * Canonical form: https://github.com/foo/bar (lowercase host, no trailing slash, no .git)
 */
export function normalizeRepoUrl(url: string): string {
  let u = url.trim();

  // SSH shorthand: git@host:owner/repo.git → https://host/owner/repo
  const sshShorthand = u.match(/^[\w-]+@([^:]+):(.+)$/);
  if (sshShorthand) {
    u = `https://${sshShorthand[1]}/${sshShorthand[2]}`;
  }

  // ssh://git@host(:port)/owner/repo → https://host/owner/repo
  const sshProto = u.match(/^ssh:\/\/[^@]+@([^:/]+)(?::\d+)?\/(.+)$/);
  if (sshProto) {
    u = `https://${sshProto[1]}/${sshProto[2]}`;
  }

  // http:// or HTTPS:// → https://
  u = u.replace(/^https?:\/\//i, "https://");

  // Add https:// if missing (e.g. "github.com/foo/bar")
  if (!u.startsWith("https://")) {
    u = `https://${u}`;
  }

  // Normalize both "repo.git///" and "repo/.git/" before case folding.
  u = stripTrailingSlashes(u).replace(/\.git$/, "");
  return stripTrailingSlashes(u).toLowerCase();
}
