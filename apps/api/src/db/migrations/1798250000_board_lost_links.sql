-- What led from one piece of work to another, kept when the row or column that
-- said so is deleted, cleared or given another value (services/board-exposure.ts):
-- board text that came along it is still there. Triggers, so that cascades, SET
-- NULL and every service that deletes are covered alike.
CREATE TABLE "board_lost_links" (
  "to_id" uuid NOT NULL,
  "from_id" uuid NOT NULL,
  -- What `from_id` took in after this never reached `to_id`.
  "lost_at" timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY ("to_id", "from_id")
);
--> statement-breakpoint
-- One end of a link: a column, a field in a JSON column (`column.field`), or a
-- pull request's URL as an id (`pr:column`; the expression is src/db/pr-url-key.ts).
CREATE FUNCTION "board_link_end"(r jsonb, name text) RETURNS text LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE url text;
BEGIN
  IF name LIKE 'pr:%' THEN
    url := r->>substr(name, 4);
    RETURN md5(left(regexp_replace(replace(coalesce(substring(lower(url) FROM '^.*?/(?:pull|pulls|merge_requests|pull-requests)/[0-9]+(?![0-9])'), lower(rtrim(url, '/'))), '/-/', '/'), '^(https?://)?(www[.])?', ''), 600))::uuid::text;
  END IF;
  RETURN lower(r #>> string_to_array(name, '.'));
END $$;
--> statement-breakpoint
-- Arguments: 'to from', or 'to from unless' for a link that doesn't count while
-- the boolean column `unless` is true.
CREATE FUNCTION "keep_board_links"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  id_form constant text := '^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$';
  was jsonb;
  now_is jsonb;
  link text;
  part text[];
  to_end text;
  from_end text;
BEGIN
  -- Nothing has read a board yet, so nothing came along this link.
  IF NOT EXISTS (SELECT 1 FROM "board_exposed_work") THEN RETURN NULL; END IF;
  was := to_jsonb(OLD);
  IF TG_OP = 'UPDATE' THEN now_is := to_jsonb(NEW); END IF;
  FOREACH link IN ARRAY TG_ARGV LOOP
    part := string_to_array(link, ' ');
    CONTINUE WHEN part[3] IS NOT NULL AND (was->>part[3])::boolean;
    to_end := board_link_end(was, part[1]);
    from_end := board_link_end(was, part[2]);
    CONTINUE WHEN to_end IS NULL OR from_end IS NULL OR to_end !~ id_form OR from_end !~ id_form;
    CONTINUE WHEN TG_OP = 'UPDATE'
      AND to_end IS NOT DISTINCT FROM board_link_end(now_is, part[1])
      AND from_end IS NOT DISTINCT FROM board_link_end(now_is, part[2])
      AND (part[3] IS NULL OR NOT (now_is->>part[3])::boolean);
    INSERT INTO "board_lost_links" ("to_id", "from_id") VALUES (to_end::uuid, from_end::uuid)
      ON CONFLICT ("to_id", "from_id") DO UPDATE SET "lost_at" = excluded."lost_at";
  END LOOP;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER "keep_board_links" AFTER DELETE OR UPDATE OF "session_id" ON "session_chat_turns"
  FOR EACH ROW EXECUTE FUNCTION "keep_board_links"('id session_id');
--> statement-breakpoint
CREATE TRIGGER "keep_board_links" AFTER DELETE OR UPDATE OF "moved_from" ON "interactive_sessions"
  FOR EACH ROW EXECUTE FUNCTION "keep_board_links"('id moved_from.sessionId');
--> statement-breakpoint
CREATE TRIGGER "keep_board_links" AFTER DELETE OR UPDATE OF "prompt_template_id" ON "persistent_agents"
  FOR EACH ROW EXECUTE FUNCTION "keep_board_links"('id prompt_template_id');
--> statement-breakpoint
CREATE TRIGGER "keep_board_links" AFTER DELETE OR UPDATE OF "agent_id" ON "persistent_agent_turns"
  FOR EACH ROW EXECUTE FUNCTION "keep_board_links"('id agent_id');
--> statement-breakpoint
CREATE TRIGGER "keep_board_links" AFTER DELETE OR UPDATE OF "work_id", "parent_task_id", "local_terminal_id", "workflow_run_id", "pr_url" ON "tasks"
  FOR EACH ROW EXECUTE FUNCTION "keep_board_links"('id work_id', 'id parent_task_id', 'id local_terminal_id', 'id workflow_run_id', 'pr:pr_url id');
--> statement-breakpoint
CREATE TRIGGER "keep_board_links" AFTER DELETE OR UPDATE OF "prompt_template_id" ON "work_definitions"
  FOR EACH ROW EXECUTE FUNCTION "keep_board_links"('id prompt_template_id');
--> statement-breakpoint
CREATE TRIGGER "keep_board_links" AFTER DELETE OR UPDATE OF "resumed_from_terminal_id", "resumed_by_terminal_id", "blueprint_id", "task_id", "workflow_run_id", "agent_session_id", "spec" ON "local_terminals"
  FOR EACH ROW EXECUTE FUNCTION "keep_board_links"('id resumed_from_terminal_id', 'id resumed_by_terminal_id', 'id blueprint_id', 'id task_id', 'id workflow_run_id', 'id agent_session_id', 'agent_session_id id', 'id spec.resumeSessionId', 'spec.resumeSessionId id');
--> statement-breakpoint
CREATE TRIGGER "keep_board_links" AFTER DELETE OR UPDATE OF "pr_review_id" ON "pr_review_runs"
  FOR EACH ROW EXECUTE FUNCTION "keep_board_links"('id pr_review_id');
--> statement-breakpoint
CREATE TRIGGER "keep_board_links" AFTER DELETE OR UPDATE OF "task_id", "depends_on_task_id" ON "task_dependencies"
  FOR EACH ROW EXECUTE FUNCTION "keep_board_links"('task_id depends_on_task_id');
--> statement-breakpoint
CREATE TRIGGER "keep_board_links" AFTER DELETE OR UPDATE OF "child_id", "run_id", "parent_id", "taken_on" ON "agent_team_members"
  FOR EACH ROW EXECUTE FUNCTION "keep_board_links"('child_id parent_id taken_on', 'run_id parent_id taken_on', 'id child_id', 'id run_id');
--> statement-breakpoint
CREATE TRIGGER "keep_board_links" AFTER DELETE OR UPDATE OF "task_id", "url" ON "task_prs"
  FOR EACH ROW EXECUTE FUNCTION "keep_board_links"('pr:url task_id');
--> statement-breakpoint
CREATE TRIGGER "keep_board_links" AFTER DELETE OR UPDATE OF "session_id", "pr_url" ON "session_prs"
  FOR EACH ROW EXECUTE FUNCTION "keep_board_links"('pr:pr_url session_id');
