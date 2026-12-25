-- How often a run in a row could not be provisioned (its pod, its secrets, the
-- write that records them), when it is tried again, and why it failed. On the
-- row rather than in the queued job, so the wait and the cap hold whichever
-- job starts the run next, and across an API restart.
ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "provisioning_retries" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "provisioning_retry_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "provisioning_error" text;
