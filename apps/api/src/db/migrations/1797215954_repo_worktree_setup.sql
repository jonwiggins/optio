-- A missing setting leaves task and review worktrees unchanged.
ALTER TABLE "repos" ADD COLUMN "worktree_setup" jsonb;
