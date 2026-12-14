-- The server records the initiating login UUID, never the bearer token.
-- Old rows and delegated messages have neither a login nor local access.
-- Check liveness on use. Logout must not rewrite historical turns.
ALTER TABLE ws_upgrade_tokens ADD COLUMN login_session_id uuid;
--> statement-breakpoint
ALTER TABLE session_chat_turns
  ADD COLUMN login_session_id uuid,
  ADD COLUMN local_preview boolean NOT NULL DEFAULT false;
