ALTER TABLE "mcp_servers" ADD COLUMN IF NOT EXISTS "transport" text;
--> statement-breakpoint
ALTER TABLE "mcp_servers" ADD COLUMN IF NOT EXISTS "url" text;
--> statement-breakpoint
ALTER TABLE "mcp_servers" ADD COLUMN IF NOT EXISTS "headers_json" jsonb;
--> statement-breakpoint
ALTER TABLE "mcp_servers" ALTER COLUMN "command" DROP NOT NULL;
