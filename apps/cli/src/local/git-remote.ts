import { execFile } from "node:child_process";

/**
 * Detect the `origin` remote URL of a directory, or undefined when the dir is
 * not a git repo (or git is unavailable). Never throws.
 */
export function detectRepoUrl(dir: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["-C", dir, "remote", "get-url", "origin"],
      { timeout: 5000 },
      (err, stdout) => {
        if (err) return resolve(undefined);
        const url = stdout.trim();
        if (/^https?:\/\//i.test(url)) {
          try {
            const remote = new URL(url);
            return resolve(remote.origin + remote.pathname);
          } catch {
            return resolve(undefined);
          }
        }
        resolve(url.length > 0 ? url : undefined);
      },
    );
  });
}
