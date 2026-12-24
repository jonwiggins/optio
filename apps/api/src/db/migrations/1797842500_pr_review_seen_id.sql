-- Records the provider id of the latest open changes-requested review the
-- reconciler acted on, so a newer review is a new edge (and a dismissal that
-- exposes an older one is not) even while the aggregate status stays
-- "changes_requested".
ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS pr_review_seen_id text;
