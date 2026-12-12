-- A pod health event belongs to its pod's workspace: the activity feed shows
-- it there, and an event whose pod's workspace is unknown only to deployment
-- admins. Older events take their pod's workspace while the pod still exists.
ALTER TABLE "pod_health_events" ADD COLUMN IF NOT EXISTS "workspace_id" uuid;
--> statement-breakpoint
UPDATE "pod_health_events" phe
   SET "workspace_id" = ap."workspace_id"
  FROM "agent_pods" ap
 WHERE ap."id" = phe."repo_pod_id" AND phe."workspace_id" IS NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "pod_health_events_workspace_id_idx" ON "pod_health_events" ("workspace_id");
