ALTER TABLE "pr_reviews" ADD COLUMN IF NOT EXISTS "submit_claim_token" text;
ALTER TABLE "pr_reviews" ADD COLUMN IF NOT EXISTS "submit_claim_expires_at" timestamp with time zone;
ALTER TABLE "pr_reviews" ADD COLUMN IF NOT EXISTS "submit_claim_from_state" text;
