ALTER TABLE "agent_pods" ADD COLUMN IF NOT EXISTS "workload_ensured" boolean DEFAULT false NOT NULL;
