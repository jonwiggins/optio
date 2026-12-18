ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "provisioning_retry_count" integer DEFAULT 0 NOT NULL;
ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "provisioning_retry_after" timestamptz;
