-- How often a run in a row could not be provisioned (its pod, its secrets, the
-- write that records them). On the row rather than in the queued job, so the
-- cap holds whichever job starts the run next, and across an API restart.
ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "provisioning_retries" integer DEFAULT 0 NOT NULL;
