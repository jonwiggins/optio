import { useCurrentUser } from "@/hooks/use-current-user";
import { inputClass } from "@/components/ui/input";

export interface WorktreeSetup {
  commands: string;
  reviews?: boolean;
}

const editor = inputClass({ className: "text-xs font-mono resize-y leading-relaxed" });

/** Shared by the Add repository wizard and the repository's Container image settings. */
export function RepoSetupFields({
  setupCommands,
  setSetupCommands,
  worktreeSetup,
  setWorktreeSetup,
}: {
  setupCommands: string;
  setSetupCommands: (v: string) => void;
  worktreeSetup: WorktreeSetup | null;
  setWorktreeSetup: (v: WorktreeSetup | null) => void;
}) {
  const { isAdmin } = useCurrentUser();
  return (
    <div className="space-y-4">
      <div>
        <label htmlFor="pod-setup" className="block text-xs text-text mb-1">
          Pod setup commands
        </label>
        <p className="text-xs text-text-muted mb-1.5">
          Run once in the shared clone at <code>/workspace/repo</code>. Use this for tools and
          caches. Each task gets its own directory without the clone&apos;s{" "}
          <code>node_modules</code> or <code>.venv</code>.
        </p>
        <textarea
          id="pod-setup"
          value={setupCommands}
          onChange={(e) => setSetupCommands(e.target.value)}
          disabled={!isAdmin}
          rows={2}
          placeholder="mkdir -p ~/.cache/pip"
          className={editor}
        />
      </div>
      <div>
        <label htmlFor="worktree-setup" className="block text-xs text-text mb-1">
          Worktree setup commands
        </label>
        <p className="text-xs text-text-muted mb-1.5">
          Run before the agent in each new task checkout of the default branch. Reused worktrees
          skip setup. Use trusted dependencies only and keep secrets out of these commands.
        </p>
        <textarea
          id="worktree-setup"
          value={worktreeSetup?.commands ?? ""}
          onChange={(e) =>
            setWorktreeSetup(e.target.value ? { ...worktreeSetup, commands: e.target.value } : null)
          }
          disabled={!isAdmin}
          maxLength={20_000}
          rows={3}
          placeholder="npm ci --ignore-scripts"
          className={editor}
        />
        <label className="flex items-center gap-2 text-xs mt-1.5">
          <input
            type="checkbox"
            className="accent-primary"
            checked={!!worktreeSetup?.reviews}
            disabled={!isAdmin || !worktreeSetup?.commands.trim()}
            onChange={(e) =>
              worktreeSetup && setWorktreeSetup({ ...worktreeSetup, reviews: e.target.checked })
            }
          />
          Also prepare new review worktrees
        </label>
        <p className="text-xs text-text-muted mt-1">
          Includes external reviews. Setup runs on the trusted default branch before the reviewer
          inspects the PR.
        </p>
      </div>
    </div>
  );
}
