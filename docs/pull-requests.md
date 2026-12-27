# Pull requests

The **Pull requests** page (`/reviews`) lists every open pull request (GitLab:
merge request) in the workspace's repositories, and for each one answers a
single question: _whose move is it, and what is it?_

The page has three layers, top to bottom:

1. **Lenses**: which PRs, by your relation to them. **Needs me** (your moves,
   plus every PR of yours, including those waiting for review or CI, listed
   under Waiting; its count is your moves only), **Review
   requested** (you're asked, or nobody has picked up an outside
   contribution), **My PRs** (you opened it, or an Optio agent you started
   did), **Reviewed by me**, and **All on my repos**.
2. **Headline numbers**, counted within the lens: **Ready to merge**
   (approved, green, mergeable, not a draft), **CI failing**, **Needs rebase**
   (conflicts, or behind a base that branch rules require it to be on), **Open
   comments** (unresolved threads, or a reply you owe), **Needs review** and
   **Agents working**. Click one to narrow the list to it (`?bucket=`; click
   again to clear). A narrowed list offers **bulk actions** for the PRs they
   apply to, each confirmed with the list of PRs first: merge all, re-run
   failed checks, fix with agents, update branches, resolve conflicts with
   agents, draft reviews with Optio, address comments with agents.
3. **The list**, grouped by whose move it is:

| Section          | Means                                                                            |
| ---------------- | -------------------------------------------------------------------------------- |
| **Your move**    | Something only you can do: fix CI, address a review, reply, review, merge, …     |
| **Agents on it** | An Optio task is working on the PR right now                                     |
| **Waiting**      | Reviewers, CI or the author have the move, or it's a draft still being worked on |

Each row shows its next action, why, and labelled chips for CI (passing /
failing / running / none), reviews (approved / changes requested), merge state
(conflicts / behind / blocked) and open threads. A row's age turns amber when
it has waited too long: a day when it's your move, two when it's someone
else's. A PR you have no part in is labelled by its plain state (CI failing,
Changes requested, Approved, …).

GitHub issues stay in the **Inbox** (`/issues`).

## Inspect individual CI checks

Select the **CI** chip to see the current commit and each check's status.
Failures appear first, followed by work in progress. A linked check opens
the job on GitHub or GitLab in a new tab. The same control appears on task
and review details and next to open PRs in Local and pod sessions. The PR
number still opens the pull request.

While open, the panel polls every 30 seconds after successful reads. Use **Refresh checks** for
an immediate update. Press Escape or click outside to close it. A fresh read
can show a newer commit than the cached row. The panel is informational and
has no effect on merge or retry decisions.

`GET /api/pull-requests/checks?prUrl=…` normally reads repositories registered
in the active workspace. With sign-in off, this lookup is limited to repositories
in the default workspace or with no workspace, even if the inbox shows more.

On a deployment with **sign-in disabled**, a Local or pod session can also
show checks for a private GitHub.com PR whose repository isn't in **Repos**.
The session supplies its ID alongside the PR URL. Optio verifies the link
belongs to that session, confirms its current head with GitHub, and reads
the individual jobs and external statuses using the same access as the badge.
This works for a bare `#123` that GitHub identified as a PR and for a merged
PR tracked in a pod session.

In a coding task’s **Overview**, Optio can also show checks for the primary
PR it detected through a branch or tool call. The task and the PR record
must identify the same repository and PR. For a Local task, the checkout
on the paired machine must still report that repository as its remote.
This also works for a pod task created by API with an unregistered repository.
If detailed reads fail, Optio can show the badge’s results for that same commit. They may summarize entire workflows
or omit external checks. **View checks on GitHub** opens the full list.

For full details across the workspace, add the repository under **Repos**
and give the installation or token read access to pull requests, checks
and commit statuses. If the server lacks the checks endpoint, make
sure the web app and API are running the same release.

Task and review pages say **CI checks** when the watcher lacks a verdict.
External status checks can exist even when the watcher saw no native runs.

GitHub reports check runs and external commit statuses. If the token can read
Actions but lacks Checks access, Optio reads up to 100 workflows for the head
commit and up to 100 jobs each for the first five workflows. A **Workflow**
row shows the overall result when a job list is unavailable, empty or
incomplete. The panel warns that other checks may be missing because Actions
cannot report every third-party check.

GitLab reports pipeline jobs and downstream triggers, including manual jobs
and allowed failures. A warning also appears if a source failed or the
five-page limit on check runs, statuses or GitLab jobs may have omitted
checks. CodeCommit has no native checks.

## Fine-grained GitHub tokens for PR monitoring

Include the repository in the token's access list. To monitor private PRs, grant
**Pull requests** read access for the PR and its reviews, and **Actions** read
access for [workflow runs](https://docs.github.com/en/rest/actions/workflow-runs#list-workflow-runs-for-a-repository)
when GitHub refuses the check-runs request. To see external
[commit statuses](https://docs.github.com/en/rest/commits/statuses#list-commit-statuses-for-a-reference)
in the checks panel, also grant **Commit statuses** read access. These are the
permissions for monitoring. Agents that push changes and open PRs also need
**Contents** and **Pull requests** write access.

When a PR status read defers a task that's monitoring an open PR, look in the
task log for **Could not refresh PR status**. Each warning shows when the
reconciler can retry. A GitHub 403 can mean the token lacks a repository
permission or that the API rate limit was reached. After correcting access,
allow time for the next poll after the indicated deadline.

## Who "you" are

Optio matches PRs to you by your handle on the platform: the GitHub / GitLab
username you signed in with, or the one you link on the page ("Who are you on
GitHub?", `PUT /api/pr-inbox/handles`, stored on `users.git_handles`). People
who sign in with Google, OIDC or LDAP link theirs once. Until a handle is set
only **All on my repos** is available. When the deployment's GitHub token belongs to a
person (a PAT, not an App), the page offers that account as a one-click guess.

## The next action

`derivePrStatus` (`packages/shared/src/pr-inbox/status.ts`) turns the platform's
facts into one action. The first rule that applies wins.

**When you opened it** (or an Optio agent you started did):

1. **Fix CI**: a check failed (named in the row).
2. **Draft**: it's a draft. Listed under Waiting: nobody is waiting on it yet.
3. **Resolve conflicts**: it can't merge until conflicts are resolved.
4. **Address changes**: a reviewer requested changes and nothing was pushed since.
5. **Reply**: an unresolved review thread where someone else spoke last, or a
   conversation comment after your last word. Bots (`[bot]`, dependabot,
   renovate, codecov, …) never need a reply.
6. **Update branch**: branch rules require it to be up to date with its base.
7. **CI running**: checks are still going (someone else's move).
8. **Merge**: approved, green and mergeable. Approved but blocked by branch
   rules, or with mergeability not computed yet, waits instead.
9. **Awaiting review**: reviewers are requested, or you pushed after changes
   were requested. **Request review** when nobody is asked yet.

**When you're a reviewer**:

- **Review**: you're asked and haven't reviewed yet (**Optio review ready**
  when Optio's own review has a draft waiting). While its CI is red it's the
  **Author's move** instead: most teams don't review a red PR.
- **Re-review**: you're asked again, or new commits landed since you requested
  changes and CI is green. While that CI runs it's **CI running**; if it
  failed, the **Author's move**.
- **Reply**: someone answered your thread.
- **Author's move**: you requested changes and nothing new has happened.
- **Merge**: a contributor's fork PR you approved, once it's green (its author
  can't merge it).

**Assigned or mentioned**: **Reply** to a fresh mention, else Watching.

**Nobody's yet**: an outside contribution (a fork PR, not a draft) with no
reviewer and no review four hours after it was opened is **Needs a reviewer**
for everyone in the workspace, so it doesn't get lost.

An **Optio task** on the PR overrides all of this: queued, starting or running
is **Agent working**; stopped and waiting on a person is **Agent needs you**,
for the person who started it only.

## Buttons

- **Fix with agent / Address with agent / Resolve with agent / Update with
  agent** (`POST /api/pr-inbox/agent`): the Optio task that owns the PR resumes
  (when it's waiting on you) or starts a fresh session on its branch (when it's
  idle with its PR open). A PR no task owns gets a new Repo Task that checks out
  the PR's own branch, pushes there and never opens another PR. The PR is
  attached to the task before it queues, so the task follows that PR's
  lifecycle (auto-resume, complete on merge). Not offered for a fork's PR:
  Optio can't push to it.
- **Review** opens the PR's diff on GitHub / GitLab; **Draft with Optio**
  beside it starts an Optio review, and **Optio's draft** opens one.
- **Merge** asks first (target branch, CI, approvers), uses the repository's
  preferred merge method (squash when allowed), and passes the head commit the
  page saw: GitHub refuses the merge if someone pushed since.

Every row also has a **⋯** menu with everything its state allows, whoever's
move it is: open the diff or the Optio task, merge (when ready), **Update
branch** (GitHub "Update branch" / GitLab rebase), **Re-run failed checks**
(GitHub Actions' failed jobs / the GitLab pipeline), the agent actions,
**Approve** (not your own PR, nor one you already approved), Optio's review,
and copy link. Update, re-run and approve go through `POST
/api/pr-inbox/actions` with your own git token where you have one, like
merging.

## Where the data comes from

`GET /api/pr-inbox` (`apps/api/src/services/pr-inbox-service.ts`) reads each
repository with the deployment's token:

- **GitHub**: one GraphQL query per 25 open PRs (checks rollup, merge state,
  latest reviews, review threads, recent comments; `github-pr-facts.ts`).
  GitHub Enterprise uses `https://<host>/api/graphql`.
- **GitLab**: the open MR list, then per MR its detail (`head_pipeline`,
  `detailed_merge_status`), reviewers, discussions and newest commit
  (`gitlab-pr-facts.ts`), at most 40 MRs per project.
- **CodeCommit**: the plain list; no checks, reviews or threads.

Each repository's answer is cached for 60 seconds per API instance. Any GitHub
or GitLab webhook delivery for the repository drops it, and **Refresh** re-reads
anything older than 10 seconds. A repository that can't be read is named on
the page with the reason; the rest still show.

## Submitting a review

A review is posted once, whoever submits it: you, an agent or the repo's automatic
posting. While it is being posted its draft can't be changed, and a second submit
is refused at once. **Stop** still works, but a review already on its way may
arrive.

If GitHub, GitLab or CodeCommit gives no answer, or Optio restarts at that moment,
Optio looks for the review on the pull request and marks it submitted when it is
there. Only a review by the account Optio posted with counts, and on GitLab an approval
counts only when GitLab has both the approval and its text. Otherwise the review stays a draft
with a notice that it couldn't be confirmed.

With one exception, below, Optio doesn't post that draft again by itself. An agent
can't submit it, changed or not. The repo's automatic posting can post a different one: when a new automatic
review run has changed the draft, that review is posted, whether or not the earlier
one arrived.

The exception: GitHub, GitLab or CodeCommit answered the automatic post with a server
error (5xx). At least a minute later Optio looks for
the review again, and posts it if a complete look finds nothing. If that gets no clear
answer either, it waits for you. After a timeout or a lost answer it doesn't try again.

When you submit it again, Optio looks for it first and posts it only if it isn't
there. If it can't tell (it doesn't know which account posted, say, and a review with
the same text is there), it posts nothing: look at the pull request, and change the
draft if you want it sent. A changed draft is a new review and is posted without
looking. If the platform refuses your new try, the review stays
unconfirmed as before. A review found on GitLab or CodeCommit may miss some of its
line comments, because those are posted one by one.

The iOS and Android apps give up on any request after 30 seconds, so a slow submit can
show an error there although Optio is still posting the review. Refresh to see how it
ended.

For operators: `pr_reviews.submission` holds the claim (`services/pr-review-submit.ts`).
A post is given up after two minutes (30 seconds on GitHub), and a claim older than
five minutes counts as abandoned. Each PR watcher poll starts a separate sweep that
settles those, so a platform that is down doesn't hold up the watcher.
