ALTER TABLE "interactive_sessions" ADD COLUMN IF NOT EXISTS "moved_from" jsonb;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "interactive_sessions_moved_from_key"
  ON "interactive_sessions" (("moved_from"->>'hostId'), ("moved_from"->>'sessionId'))
  WHERE "moved_from" IS NOT NULL AND "state" = 'active';
--> statement-breakpoint
ALTER TABLE "interactive_sessions" ADD COLUMN IF NOT EXISTS "conversation_usage" jsonb;
--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "conversation_usage" jsonb;
--> statement-breakpoint
ALTER TABLE "pr_review_runs" ADD COLUMN IF NOT EXISTS "conversation_usage" jsonb;
