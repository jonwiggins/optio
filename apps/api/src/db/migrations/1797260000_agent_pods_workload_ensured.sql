ALTER TABLE "agent_pods" ADD COLUMN IF NOT EXISTS "workload_ensured" boolean DEFAULT false NOT NULL;--> statement-breakpoint
UPDATE "agent_pods" SET "workload_ensured" = true WHERE "managed_by" = 'statefulset';
