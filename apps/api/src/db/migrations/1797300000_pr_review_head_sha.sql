-- Adds pr_review_head_sha to repo_tasks so the reconciler can detect a new
-- review on a new commit even when the aggregate review status was already
-- "changes_requested" from a prior review on an older commit.
ALTER TABLE repo_tasks ADD COLUMN IF NOT EXISTS pr_review_head_sha text;