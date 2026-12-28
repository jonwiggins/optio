-- A repo pod released while its tasks wait on their PRs (OPTIO_WAITING_REPO_POD_RELEASE_MS):
-- its StatefulSet is deleted, its row and volume claims are kept, and the next pick makes it
-- again under the same row.
ALTER TYPE "agent_pod_state" ADD VALUE IF NOT EXISTS 'released';
