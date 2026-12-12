-- Scope the activity feed to the caller's workspace (deployment admins also
-- see what has no workspace).
--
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
--> statement-breakpoint
-- Job and connection actions were logged without their workspace, and an
-- action with no workspace now goes to deployment admins only. Give the ones
-- whose Job, Job run or connection still exists its workspace back.
UPDATE "optio_actions" oa
   SET "workspace_id" = wd."workspace_id"
  FROM "work_definitions" wd
 WHERE oa."workspace_id" IS NULL
   AND oa."action" LIKE 'workflow.%'
   AND wd."id"::text = COALESCE(oa."params"->>'workflowId', oa."result"->>'id');
--> statement-breakpoint
UPDATE "optio_actions" oa
   SET "workspace_id" = t."workspace_id"
  FROM "tasks" t
 WHERE oa."workspace_id" IS NULL
   AND oa."action" LIKE 'workflow_run.%'
   AND t."id"::text = oa."result"->>'id';
--> statement-breakpoint
UPDATE "optio_actions" oa
   SET "workspace_id" = c."workspace_id"
  FROM "connections" c
 WHERE oa."workspace_id" IS NULL
   AND oa."action" IN ('connection.create', 'connection.update', 'connection.delete', 'connection.assign')
   AND c."id"::text = COALESCE(oa."params"->>'connectionId', oa."result"->>'id');
--> statement-breakpoint
UPDATE "optio_actions" oa
   SET "workspace_id" = c."workspace_id"
  FROM "connection_assignments" ca
  JOIN "connections" c ON c."id" = ca."connection_id"
 WHERE oa."workspace_id" IS NULL
   AND oa."action" LIKE 'connection_assignment.%'
   AND ca."id"::text = COALESCE(oa."params"->>'assignmentId', oa."result"->>'id');
