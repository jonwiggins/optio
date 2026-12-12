-- A missing transcript may be fetched from the machine. A deliberately
-- pruned one must stay gone, even after a restart or a late daemon reply.
ALTER TABLE "local_terminals" ADD COLUMN IF NOT EXISTS "content_pruned_at" timestamptz;
