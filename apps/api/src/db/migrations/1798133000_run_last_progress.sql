-- Stall detection (issue #1014): the last time a run's processes were seen
-- working (CPU time advancing in its process tree) while its output was
-- silent. A commit hook's typecheck prints nothing for minutes; with this the
-- reconciler tells that from a stuck command. Null: never seen, or the
-- attempt has only just started.
ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "last_progress_at" timestamp with time zone;
