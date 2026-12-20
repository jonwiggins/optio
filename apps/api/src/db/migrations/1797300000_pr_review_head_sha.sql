-- Records the commit SHA of the latest open changes-requested review the
-- reconciler acted on, so a review on a different commit is a new edge even
-- while the aggregate review status stays "changes_requested".
ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS pr_review_head_sha text;
