ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "trigger_ticket" text;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "tasks_work_trigger_ticket_unfinished" ON "tasks" ("work_id", "trigger_ticket")
  WHERE "trigger_ticket" IS NOT NULL AND "work_id" IS NOT NULL
    AND "state" NOT IN ('completed', 'failed', 'cancelled');
--> statement-breakpoint
CREATE OR REPLACE FUNCTION optio_release_retried_trigger_ticket() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.trigger_ticket IS NOT NULL AND NEW.work_id IS NOT NULL
    AND OLD.state IN ('completed', 'failed', 'cancelled')
    AND NEW.state NOT IN ('completed', 'failed', 'cancelled')
    AND EXISTS (
      SELECT 1 FROM tasks t
      WHERE t.work_id = NEW.work_id AND t.trigger_ticket = NEW.trigger_ticket AND t.id <> NEW.id
        AND t.state NOT IN ('completed', 'failed', 'cancelled'))
  THEN
    NEW.trigger_ticket := NULL;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS release_retried_trigger_ticket ON "tasks";
--> statement-breakpoint
CREATE TRIGGER release_retried_trigger_ticket BEFORE UPDATE OF "state" ON "tasks"
  FOR EACH ROW EXECUTE FUNCTION optio_release_retried_trigger_ticket();
