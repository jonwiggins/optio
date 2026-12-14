# A software factory with Optio

A software factory gives a team a repeatable way to turn a request into a
change and check that the change works. Consider a ticket that asks for one
receipt per order, even when a payment provider delivers the same event twice.
A reviewer needs to know whether anyone tested that second delivery on the
commit they are about to merge.

## What you can do today

1. Put the expected behavior in a [reusable prompt](prompts.md). Start a
   [repo task](tasks.md) from a ticket and have the agent open a draft pull
   request. Keep the prompt, trigger and review settings together in
   [versioned manifests](config-as-code.md).
2. Follow the run on the Work board. In [Pull requests](pull-requests.md),
   expand **CI** to inspect the current commit and individual GitHub or GitLab
   jobs. Open the test report to check whether it covers duplicate delivery.
3. Request a review, limit automatic resumes and decide who merges. Track
   [costs and budgets](usage.md) as the agent works through feedback.

The CI panel shows live results. The [reconciler](../packages/shared/src/reconcile/reconcile-repo.ts)
uses aggregate status for automation. Today the reviewer connects each ticket
requirement to the relevant test and decides whether the evidence is sufficient.

## Proposed first milestone — acceptance checks on a PR

**Pilot an advisory checklist on one GitHub repository.** Start with an
existing CI suite and a team that merges manually. Keep branch protection and
Optio’s merge and retry settings unchanged. Here is what a reviewer could see after
a new push.

| Expected behavior                           | Evidence for commit `7ecaf91`                    | Reviewer action                        |
| ------------------------------------------- | ------------------------------------------------ | -------------------------------------- |
| A paid order sends one receipt              | `receipt-created` passed                         | Inspect the test report                |
| Repeating the event sends no second receipt | `duplicate-delivery` passed on an earlier commit | Wait for the new run                   |
| The receipt is readable on a phone          | Manual check requested                           | Open the preview and record the result |

- **Before work starts**, let the requester choose criteria from a
  maintainer-owned manifest on the base branch. Map each criterion to a
  trusted workflow, job and provider identity, or require a human decision.
  Save the manifest revision with the run so the PR cannot redefine success.
- **On each update**, match results to the repository, PR, full head SHA and
  expected source. Record the attempt, time and link to the report. Mark old
  results stale on a new push. Show missing, partial, skipped or ambiguous
  results as unverified. Flag changes to the verifier for human review.
  A workflow summary cannot prove a specific job ran.
- **At review**, show who confirmed manual items and on which revision.
  Recheck the head before saving a decision. Apply the run’s visibility and
  [retention rules](log-retention.md) to evidence. Keep private notes and
  raw logs out of public PR comments.

[StrongDM’s software factory](https://factory.strongdm.ai/) uses user scenarios
kept separately from implementation. [GitHub’s branch protections](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches)
can invalidate stale approvals and restrict which app supplies a check.
For Optio, the smallest useful experiment is to connect those existing checks
to the request. A new test runner can wait.

## What to add next, in order

1. **Bound automatic fixes.** Group failures into one repair attempt per
   commit, subject to the existing resume cap and budget. Deduplicate
   repeated events across workers. After the cap, show the failing check and
   the last attempt in **Needs you**. Test consecutive failing commits
   ([#812](https://github.com/jonwiggins/optio/issues/812)) and cancellation
   during provisioning ([#856](https://github.com/jonwiggins/optio/issues/856)).
   [Stripe’s Minions](https://stripe.dev/blog/minions-stripes-one-shot-end-to-end-coding-agents-part-2)
   combine deterministic checks with a limited opportunity to repair CI failures.
2. **Verify behavior independently.** Run selected scenarios from a trusted
   revision against a disposable preview with synthetic data. Attach a short
   trace or screenshot to each result, then tear the environment down.
   [OpenAI’s engineering team](https://openai.com/index/harness-engineering/)
   built per-worktree app instances with browser and telemetry access.
   Reserve this cost for changes where ordinary unit tests miss user behavior.
3. **Follow changes into production.** Connect a merged commit to a
   deployment and any rollback or hotfix. Use failures to propose a regression
   scenario for a maintainer to approve. [DORA’s delivery metrics](https://dora.dev/guides/dora-metrics-four-keys/)
   pair delivery speed with stability. Report deployment outcomes only when
   the deployment system supplies that evidence.

## How to judge the pilot

Start with one class of change in one repository. Collect a baseline for 20
consecutive PRs and repeat with the checklist on the next 20. For each group,
measure median time from review request to first decision, the share of
criteria with current evidence and the share of PRs returned for changes.
Divide recorded spend across all attempts by the number of merged changes.
Label estimates and missing costs separately.

Ask reviewers to flag misleading results. Block rollout if a stale or
untrusted result shows as a pass. Expand the trial only if review gets faster
without increasing rework or spend per merged change.
