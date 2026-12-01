import { shellQuote } from "@optio/shared";
import { removeRunHome } from "../utils/harness-config.js";

/**
 * The shell lines that give a task its worktree in a repo pod, run from
 * `/workspace/repo` under the repo lock once `origin` is fetched
 * (`taskSetupLines` in `repo-pool-service.ts`).
 *
 * `resetWorktree` is the same-pod retry: the worktree the last attempt left
 * is cleaned and reused, and made again when it is gone. Otherwise it is
 * always made again.
 */
export function taskWorktreeSetupLines(
  taskId: string,
  branch: string,
  opts: { resetWorktree?: boolean } = {},
): string[] {
  const wt = `/workspace/tasks/${taskId}`;
  const taskBranch = `optio/task-${taskId}`;
  const base = shellQuote(`origin/${branch}`);
  const dropBranchWorktrees = [
    `for wt_path in $(git worktree list --porcelain | grep -B1 "branch refs/heads/${taskBranch}$" | grep "^worktree " | cut -d" " -f2-); do`,
    `  git worktree remove --force "$wt_path" 2>/dev/null || true`,
    `done`,
    `git worktree prune`,
    `git branch -D ${taskBranch} 2>/dev/null || true`,
  ];
  // A worktree that is not there yet: from the task's pushed PR branch on a
  // force-restart (OPTIO_RESTART_FROM_BRANCH), else from the repo branch.
  const create = [
    `if [ "\${OPTIO_RESTART_FROM_BRANCH:-}" = "true" ] && git rev-parse --verify origin/${taskBranch} >/dev/null 2>&1; then`,
    `  echo "[optio] Force-restart: checking out existing PR branch"`,
    ...dropBranchWorktrees.map((l) => `  ${l}`),
    `  git worktree add ${wt} -b ${taskBranch} origin/${taskBranch}`,
    `else`,
    `  git branch -D ${taskBranch} 2>/dev/null || true`,
    `  if ! git worktree add ${wt} -b ${taskBranch} ${base} 2>/dev/null; then`,
    `    echo "[optio] Cleaning up stale worktree references..."`,
    `    git worktree remove --force ${wt}-wt 2>/dev/null || true`,
    ...dropBranchWorktrees.map((l) => `    ${l}`),
    `    git worktree add ${wt} -b ${taskBranch} ${base}`,
    `  fi`,
    `fi`,
  ];
  return opts.resetWorktree
    ? [
        `if [ -d "${wt}" ]; then`,
        `  echo "[optio] Resetting existing worktree for retry..."`,
        `  cd ${wt}`,
        `  git checkout -- . 2>/dev/null || true`,
        `  git clean -fd 2>/dev/null || true`,
        `  cd /workspace/repo`,
        `  echo "[optio] Worktree reset complete"`,
        `else`,
        // The worktree was released since the last attempt (the worktree
        // sweep, a replaced volume): make it as a first run would, so a
        // restart from the PR branch still starts from that branch.
        `  echo "[optio] No existing worktree found, creating fresh..."`,
        ...create.map((l) => `  ${l}`),
        `fi`,
      ]
    : [
        `git worktree remove --force ${wt} 2>/dev/null || true`,
        `rm -rf ${wt}`,
        removeRunHome(taskId),
        ...create,
      ];
}
