-- The owner can differ from the actor (e.g. an admin deleting a connection).
-- No FK: deleting the resource or the owner must never widen the audience.
-- The temporary default keeps unrelated existing rows visible without a
-- full-table rewrite. A null audience means unresolved and is hidden.
ALTER TABLE optio_actions
  ADD COLUMN audience text DEFAULT 'shared',
  ADD COLUMN subject_id uuid;
--> statement-breakpoint
ALTER TABLE optio_actions ALTER COLUMN audience DROP DEFAULT;
--> statement-breakpoint
-- Use one resolver for the backfill and every writer. On the way in an
-- edit or deletion can also carry the original owner from before the change.
CREATE FUNCTION optio_action_audience() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  family text := split_part(NEW.action, '.', 1);
  target uuid;
  owner_id uuid;
  prior_owner uuid;
  run_owner uuid;
  subject uuid;
  tenant uuid;
BEGIN
  IF TG_OP = 'INSERT' AND NEW.audience IS NOT NULL THEN
    IF NEW.action IN ('workflow.delete','connection.delete','connection_assignment.delete','mcp.delete_work') THEN
      IF NEW.workspace_id IS NULL AND NEW.user_id IS NULL AND NEW.audience = 'shared' THEN
        NEW.audience := 'local-only';
      ELSIF NEW.action = 'mcp.delete_work' AND NEW.params ? 'runId' AND NEW.user_id IS NOT NULL THEN
        NEW.audience := NEW.user_id::text;
      END IF;
      RETURN NEW;
    END IF;
    prior_owner := NEW.audience::uuid;
  END IF;
  NEW.audience := NULL;

  -- Older create_work records had neither a target nor its kind. The
  -- caller alone cannot tell us whether this created a private Job.
  IF NEW.action = 'mcp.create_work' AND NEW.params->>'kind' IS NULL THEN RETURN NEW; END IF;

  IF family = 'connection' THEN
    target := COALESCE(NEW.params->>'connectionId', NEW.params->>'id', NEW.result->>'id')::uuid;
    SELECT id, owner_user_id, workspace_id INTO subject, owner_id, tenant
      FROM connections WHERE id = target;
  ELSIF family = 'connection_assignment' THEN
    target := COALESCE(NEW.params->>'assignmentId', NEW.result->>'id')::uuid;
    SELECT c.id, c.owner_user_id, c.workspace_id INTO subject, owner_id, tenant
      FROM connection_assignments ca JOIN connections c ON c.id = ca.connection_id
      WHERE ca.id = target;
  ELSIF family = 'workflow_run' OR (NEW.action = 'task.run' AND NEW.params->>'type' = 'standalone')
     OR NEW.action = 'mcp.control_run' THEN
    target := COALESCE(NEW.params->>'workflowRunId', NEW.result->>'runId', NEW.result->>'id', NEW.params->>'id')::uuid;
    SELECT t.work_id, t.owner_user_id, d.owner_user_id, t.workspace_id
      INTO subject, run_owner, owner_id, tenant
      FROM tasks t LEFT JOIN work_definitions d ON d.id = t.work_id AND d.workspace_id IS NOT DISTINCT FROM t.workspace_id
      WHERE t.id = target AND (t.kind = 'standalone' OR NEW.action = 'mcp.control_run')
        AND (t.kind = 'repo' OR d.id IS NOT NULL);
    IF run_owner IS NOT NULL AND owner_id IS NOT NULL AND run_owner <> owner_id THEN RETURN NEW; END IF;
    owner_id := COALESCE(run_owner, owner_id);
  ELSIF family IN ('workflow', 'workflow_trigger')
     OR (NEW.action IN ('work.create','mcp.create_work') AND NEW.params->>'kind' = 'standalone')
     OR (NEW.action = 'task.create' AND NEW.params->>'type' = 'standalone')
     OR NEW.action IN ('mcp.update_work','mcp.run_work','mcp.set_work_enabled','mcp.delete_work',
                       'mcp.set_schedule','mcp.delete_schedule','mcp.create_trigger','mcp.update_trigger','mcp.delete_trigger') THEN
    target := COALESCE(NEW.params->>'workflowId', NEW.params->>'id', NEW.result->>'id')::uuid;
    SELECT id, owner_user_id, workspace_id INTO subject, owner_id, tenant
      FROM work_definitions WHERE id = target;
    IF NOT FOUND AND family = 'mcp' THEN
      SELECT id, owner_user_id, workspace_id INTO subject, owner_id, tenant
        FROM persistent_agents WHERE id = target;
    END IF;
  ELSE
    NEW.audience := 'shared';
    IF family = 'mcp' AND NEW.params ? 'runId' AND NEW.user_id IS NOT NULL THEN
      NEW.audience := NEW.user_id::text;
    END IF;
    RETURN NEW;
  END IF;

  -- Older Job and connection actions sometimes lacked a workspace. Repair
  -- only those whose target still proves it. Never move a conflicting row.
  IF TG_OP = 'UPDATE' AND NEW.workspace_id IS NULL THEN NEW.workspace_id := tenant; END IF;
  IF tenant IS DISTINCT FROM NEW.workspace_id THEN RETURN NEW; END IF;
  -- Auth-disabled Jobs and connections have neither a tenant nor a user.
  -- Distinguish a verified local target from a missing one. This audience
  -- must never match a signed-in reader, including a deployment admin.
  IF tenant IS NULL THEN
    IF subject IS NOT NULL AND NEW.user_id IS NULL AND owner_id IS NULL AND prior_owner IS NULL THEN
      NEW.subject_id := subject;
      NEW.audience := 'local-only';
    END IF;
    RETURN NEW;
  END IF;
  IF prior_owner IS NOT NULL AND owner_id IS NOT NULL AND prior_owner <> owner_id THEN RETURN NEW; END IF;
  NEW.subject_id := subject;
  NEW.audience := COALESCE(prior_owner::text, owner_id::text, 'shared');
  -- Controller calls also identify their originating run. Its authenticated
  -- principal is its owner. A failed call can name someone else's target.
  IF family = 'mcp' AND NEW.params ? 'runId' AND NEW.user_id IS NOT NULL THEN
    NEW.audience := CASE WHEN NEW.audience IN ('shared', NEW.user_id::text) THEN NEW.user_id::text END;
  END IF;
  RETURN NEW;
EXCEPTION WHEN invalid_text_representation THEN
  NEW.audience := NULL;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER backfill_action_audience BEFORE UPDATE OF action ON optio_actions
  FOR EACH ROW EXECUTE FUNCTION optio_action_audience();
--> statement-breakpoint
UPDATE optio_actions SET action = action
 WHERE split_part(action, '.', 1) IN ('workflow','workflow_run','workflow_trigger','connection','connection_assignment','mcp')
    OR action IN ('task.create','task.run','work.create');
--> statement-breakpoint
DROP TRIGGER backfill_action_audience ON optio_actions;
--> statement-breakpoint
CREATE TRIGGER capture_action_audience BEFORE INSERT ON optio_actions
  FOR EACH ROW EXECUTE FUNCTION optio_action_audience();
