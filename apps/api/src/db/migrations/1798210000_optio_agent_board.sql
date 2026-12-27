-- The Optio Agent on the message board (services/optio-board.ts).
ALTER TABLE "optio_settings" ADD COLUMN "board_auto_post" jsonb NOT NULL DEFAULT '[]'::jsonb;
--> statement-breakpoint
CREATE TABLE "board_exposed_work" (
  "id" uuid NOT NULL,
  "call_id" uuid NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000',
  "authored" boolean NOT NULL DEFAULT false,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY ("id", "call_id")
);
--> statement-breakpoint
CREATE TABLE "optio_board_posts" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "workspace_id" uuid,
  "user_id" uuid,
  "session_id" uuid REFERENCES "interactive_sessions"("id") ON DELETE SET NULL,
  "turn_id" uuid,
  "address" text NOT NULL,
  "group_id" text NOT NULL,
  "channel_id" text NOT NULL,
  "post_id" text,
  "reply_to" text,
  "text_hash" text NOT NULL,
  "approved" boolean NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE UNIQUE INDEX "optio_board_posts_post_key" ON "optio_board_posts" ("address", "group_id", "post_id");
--> statement-breakpoint
CREATE INDEX "optio_board_posts_created_idx" ON "optio_board_posts" ("address", "created_at");
--> statement-breakpoint
CREATE TABLE "optio_board_deliveries" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "workspace_id" uuid,
  "user_id" uuid,
  "session_id" uuid NOT NULL REFERENCES "interactive_sessions"("id") ON DELETE CASCADE,
  "address" text NOT NULL,
  "group_id" text NOT NULL,
  "channel_id" text NOT NULL,
  "channel_name" text NOT NULL,
  "post_id" text NOT NULL,
  "root_id" text NOT NULL,
  "from_address" text NOT NULL,
  "from_name" text NOT NULL,
  "text" text NOT NULL,
  "starts_turn" boolean NOT NULL,
  "state" text NOT NULL CONSTRAINT "optio_board_deliveries_state_check"
    CHECK ("state" IN ('pending', 'batched', 'delivered', 'shown')),
  "batch_id" uuid,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "batched_at" timestamptz
);
--> statement-breakpoint
CREATE UNIQUE INDEX "optio_board_deliveries_post_key" ON "optio_board_deliveries" ("address", "group_id", "post_id");
--> statement-breakpoint
CREATE INDEX "optio_board_deliveries_state_idx" ON "optio_board_deliveries" ("address", "state");
--> statement-breakpoint
CREATE INDEX "optio_board_deliveries_batch_idx" ON "optio_board_deliveries" ("batch_id");
