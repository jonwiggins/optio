-- A ticket provider belongs to one workspace: its tickets become tasks and
-- fire ticket triggers there and nowhere else (issue #867). Until now a
-- provider had no workspace and the sweep guessed one from whichever
-- workspace had registered the ticket's repo URL.
--
-- Existing providers go to the founding workspace (the oldest, the same
-- order as `foundingWorkspaceId`), which is where the deployment's own
-- things already belong (docs/scope.md). A deployment admin can move one
-- afterwards. A provider whose workspace is deleted keeps its row with no
-- workspace and stops syncing: it is never handed to another workspace.
ALTER TABLE "ticket_providers" ADD COLUMN IF NOT EXISTS "workspace_id" uuid REFERENCES "workspaces"("id") ON DELETE SET NULL;
--> statement-breakpoint
UPDATE "ticket_providers" SET "workspace_id" = (SELECT "id" FROM "workspaces" ORDER BY "created_at" ASC, "id" ASC LIMIT 1) WHERE "workspace_id" IS NULL;
