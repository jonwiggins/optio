-- A ticket provider belongs to one workspace: its tickets become tasks and
-- fire ticket triggers there and nowhere else (issue #867). Until now a
-- provider had no workspace and the sweep guessed one from whichever
-- workspace had registered the ticket's repo URL.
--
-- No existing provider's routing changes here. Which workspace an existing
-- provider "means" cannot be told from the data (the oldest workspace is the
-- memberless `default` one on a sign-in install; with sign-in off the repos
-- may have no workspace at all), so every provider that exists now is marked
-- `deployment_wide`: it keeps the routing it had (by who registered the repo
-- URL) until a deployment admin gives it a workspace. New providers get a
-- workspace when they are created.
--
-- `deployment_wide` is also what tells an unassigned older provider from one
-- whose workspace was deleted (`workspace_id` set to NULL by the foreign
-- key, `deployment_wide` false): the latter syncs nothing and is never
-- handed to another workspace or back to deployment-wide routing.
ALTER TABLE "ticket_providers" ADD COLUMN IF NOT EXISTS "workspace_id" uuid REFERENCES "workspaces"("id") ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE "ticket_providers" ADD COLUMN IF NOT EXISTS "deployment_wide" boolean NOT NULL DEFAULT false;
--> statement-breakpoint
UPDATE "ticket_providers" SET "deployment_wide" = true WHERE "workspace_id" IS NULL;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "ticket_providers" ADD CONSTRAINT "ticket_providers_scope_check" CHECK (NOT ("deployment_wide" AND "workspace_id" IS NOT NULL));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
