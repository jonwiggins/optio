-- Find the runs and sessions that opened a pull request (src/db/pr-url-key.ts).
CREATE INDEX "tasks_pr_key_idx" ON "tasks" ((left(regexp_replace(replace(coalesce(substring(lower("pr_url"::text) FROM '^.*?/(?:pull|pulls|merge_requests|pull-requests)/[0-9]+(?![0-9])'), lower(rtrim("pr_url"::text, '/'))), '/-/', '/'), '^(https?://)?(www[.])?', ''), 600))) WHERE "pr_url" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX "task_prs_pr_key_idx" ON "task_prs" ((left(regexp_replace(replace(coalesce(substring(lower("url"::text) FROM '^.*?/(?:pull|pulls|merge_requests|pull-requests)/[0-9]+(?![0-9])'), lower(rtrim("url"::text, '/'))), '/-/', '/'), '^(https?://)?(www[.])?', ''), 600)));
--> statement-breakpoint
CREATE INDEX "session_prs_pr_key_idx" ON "session_prs" ((left(regexp_replace(replace(coalesce(substring(lower("pr_url"::text) FROM '^.*?/(?:pull|pulls|merge_requests|pull-requests)/[0-9]+(?![0-9])'), lower(rtrim("pr_url"::text, '/'))), '/-/', '/'), '^(https?://)?(www[.])?', ''), 600)));
