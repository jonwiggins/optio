import { shellQuote } from "@optio/shared";
import type { RepoRecord } from "./repo-service.js";
import { removeRunHome } from "../utils/harness-config.js";

// In the linked worktree's private Git directory. A tracked file from a PR
// must never mark the checkout for removal, and Git removes this with it.
const pendingInstall = "optio-worktree-setup-pending";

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
    `  _optio_fresh_base=1`,
    `fi`,
  ];
  // Git's non-forced worktree removal still deletes ignored files. Refuse
  // to replace any incomplete tree with local changes, even if only the
  // installer touched it. Guard both reset and fresh starts on the volume.
  const checkIncomplete = [
    `if [ -d "${wt}" ]; then`,
    `  _optio_pending=$(git -C ${wt} rev-parse --absolute-git-dir)/${pendingInstall}`,
    `  if [ -f "$_optio_pending" ]; then`,
    // taskSetupLines writes the run token only after install success.
    // Even a spurious marker cannot authorize removing a launched tree.
    `    if [ -e "${wt}/.optio-run-token" ] || [ -L "${wt}/.optio-run-token" ]; then`,
    `      echo "[optio] Worktree already launched at ${wt}. Inspect it before retrying." >&2`,
    `      exit 1`,
    `    fi`,
    `    _optio_head=$(git -C ${wt} rev-parse --verify HEAD)`,
    `    if [ "$(git -C ${wt} symbolic-ref -q HEAD)" != "refs/heads/${taskBranch}" ] || [ "$_optio_head" != "$(cat "$_optio_pending")" ]; then`,
    `      echo "[optio] Incomplete setup checkout changed at ${wt}. Inspect it before retrying." >&2`,
    `      exit 1`,
    `    fi`,
    `    if ! _optio_changes=$(git -C ${wt} status --porcelain --ignored --untracked-files=normal --ignore-submodules=none) || [ -n "$_optio_changes" ]; then`,
    `      echo "[optio] Incomplete checkout retained at ${wt}. Inspect it before retrying. Run git status --ignored there and save or move changes, including partial installs, outside the checkout." >&2`,
    `      exit 1`,
    `    fi`,
    `    echo "[optio] Replacing worktree after incomplete setup..."`,
    `    if ! git worktree remove ${wt}; then`,
    `      echo "[optio] Could not remove incomplete checkout at ${wt}. Inspect it before retrying." >&2`,
    `      exit 1`,
    `    fi`,
    `  fi`,
    `fi`,
  ];
  // Set in the shell because a retry can discover that the previous
  // worktree was released. A reused worktree or restored PR is untrusted.
  const lines = opts.resetWorktree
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
  return ["_optio_fresh_base=0", ...checkIncomplete, ...lines];
}

/** Only repo administrators can set these commands. A review needs its own opt-in. */
export function trustedWorktreeSetup(
  repo: Pick<RepoRecord, "defaultBranch" | "worktreeSetup"> | null,
  review: boolean,
) {
  const setup = repo?.worktreeSetup;
  if (!repo || !setup?.commands || (review && setup.reviews !== true)) return undefined;
  return { defaultBranch: repo.defaultBranch, commands: setup.commands };
}

/**
 * Run before the harness files, token and work-specific setup. Only a
 * freshly materialized default branch can run install hooks. Never source a
 * script from a review's PR or a previous attempt. Keep pod and run secrets
 * out of the child environment. As with pod setup, this is trusted code
 * with filesystem access, not a sandbox for untrusted package scripts.
 */
export function worktreeInstallLines(
  branch: string,
  setup: ReturnType<typeof trustedWorktreeSetup>,
): string[] {
  if (!setup || branch !== setup.defaultBranch) return [];
  return [
    `if [ "$_optio_fresh_base" = 1 ]; then`,
    `  _optio_base=$(git rev-parse --verify ${shellQuote(`refs/remotes/origin/${branch}^{commit}`)})`,
    `  _optio_pending=$(git rev-parse --absolute-git-dir)/${pendingInstall}`,
    `  echo "$_optio_base" > "$_optio_pending"`,
    `  [ "$(git rev-parse --verify HEAD)" = "$_optio_base" ] || { echo "[optio] Unexpected checkout for worktree setup" >&2; exit 1; }`,
    `  echo "[optio] Running worktree setup..."`,
    `  (`,
    `    setup_home=$(/usr/bin/mktemp -d /tmp/optio-setup.XXXXXXXX)`,
    `    trap '/bin/rm -rf -- "$setup_home"' EXIT`,
    `    /usr/bin/env -i HOME="$setup_home" PATH=/usr/local/bin:/usr/bin:/bin /bin/bash -eo pipefail -c ${shellQuote(setup.commands)} </dev/null 7>&- || { echo "[optio] ERROR: worktree setup failed" >&2; exit 1; }`,
    `  )`,
    `  /bin/rm -- "$_optio_pending"`,
    `fi`,
  ];
}
