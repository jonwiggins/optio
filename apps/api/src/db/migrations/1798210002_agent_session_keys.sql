-- Find the terminals that held an agent CLI's conversation, by the CLI's own id
-- for it (services/board-exposure.ts).
CREATE INDEX "local_terminals_agent_session_idx" ON "local_terminals" (lower("agent_session_id")) WHERE "agent_session_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX "local_terminals_resume_session_idx" ON "local_terminals" (lower("spec"->>'resumeSessionId')) WHERE "spec"->>'resumeSessionId' IS NOT NULL;
