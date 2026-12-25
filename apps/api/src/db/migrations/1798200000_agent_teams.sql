-- Who started a session's turn (services/turn-origin.ts). Everything queued
-- before this came from the session's chat input. New rows that don't say are
-- not a person, so a writer that forgets the column can only lose authority.
ALTER TABLE "session_chat_turns" ADD COLUMN "origin" text NOT NULL DEFAULT 'person'
  CONSTRAINT "session_chat_turns_origin_check" CHECK ("origin" IN ('person', 'agent', 'team', 'board'));
ALTER TABLE "session_chat_turns" ALTER COLUMN "origin" SET DEFAULT 'agent';
