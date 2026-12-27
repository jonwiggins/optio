# Usage and budgets

**Insights → Usage** (`/usage`; `/costs` redirects here) shows recorded tokens,
reported costs and API-equivalent estimates for the selected workspace. The
leaderboard combines **People** and **Organization work**, with separate filters.
It measures activity, not individual performance.

Private work is attributed to its owner. Organization-owned work is attributed to
the work itself, regardless of who created it. A recurring definition combines
its runs; a persistent agent combines its turns; a parent task includes its
subtasks. Unlinked Local sessions and pod chat turns belong to their user.
Members see aggregate rankings; private run titles and links are visible only to
their owner and workspace admins. Every query remains workspace-scoped, except
the deployment report below, which only deployment admins can read.

Tokens include input (including cache reads/writes) plus output. The cached-input
tile is a subset, not an additional charge. Unknown costs stay unknown. Estimates
are identified separately and are not an invoice, especially for subscription
accounts. Counts represent distinct runs observed in the period, so a run that
spans days can appear in more than one period. A completion is counted in the
period when the terminal outcome was recorded.

## Accounting

`usage_ledger` records positive deltas in the same Postgres transaction as each
source's counters. Database triggers cover Repo Tasks, Job runs, PR-review runs,
persistent-agent turns, Local terminals and pod chat turns. Linked Local
terminals are counted through their Task or Job run, not twice. Local runs sum
all their terminal attempts; repeated, older and regressing daemon snapshots
cannot lower stored totals. Pod attempts add exact numeric costs in SQL. A CLI that resumes a
conversation reports the total for all of it, so the run records the increase over the total
Optio last recorded for that conversation (`conversation_usage` on the run or session, written
in the same transaction as the spend; `packages/agent-adapters/src/conversation-usage.ts`).
When none was recorded, as after a move from a machine or for a run from before this was kept,
the start is the total in the CLI's own transcript (`apps/api/src/utils/prior-usage.ts`).

A run stopped midway reports no cost. What it spent is recorded with the next run that
resumes the conversation, under that run's model price for Codex. It is not recorded if none
does, or if the CLI was killed before it wrote its total to the transcript (it then doesn't
know it either). When a CLI starts counting again from zero, its count is taken as the run's
own; nothing is ever recorded twice.

The ledger retains attribution, model and work names when the source disappears.
Deleting a run does not erase recorded usage. Historical totals are backfilled
once, dated by completion or last update and marked **historical**. Their original
daily timing and any previously unrecorded tokens cannot be reconstructed. Model
attribution follows the model reported when a delta is observed; this is not a
per-request model trace.

`GET /api/analytics/usage` supports period, kind, rank metric, search, model,
repository and subject filters. Leaderboards are paginated in groups of 25;
subject activity shows the latest 50 visible runs. The legacy
`GET /api/analytics/costs` contract remains available for native clients.

## Deployment report and CSV export

Deployment admins see an **All workspaces** panel at the bottom of Usage: totals
across every workspace for a range of whole UTC days (this month by default, at
most 366 days), grouped by workspace, person, repository, model, agent or
calendar month, with a **Download CSV** button. Nobody else sees the panel, and
the API refuses them (403). The deployment admin role is enough: the role in the
selected workspace doesn't matter, since the report spans every workspace.

- `GET /api/admin/usage/report?from=YYYY-MM-DD&to=YYYY-MM-DD&groupBy=workspace|person|repo|model|agent|month`
  returns the totals and one row per group as JSON. `from` and `to` are
  inclusive UTC days; `workspaceId` narrows the report to one workspace.
- `GET /api/admin/usage/report.csv` takes the same parameters and returns the
  rows as CSV: the group's key and name, runs, completed runs, tokens (total,
  input, output, cached input) and cost (total, reported, estimated), plus the
  runs without a price.
  Each download is written to the action log (`usage.export`, with the range,
  grouping and row count) before the file is sent. The entry has no workspace,
  so only deployment admins see it in the action log. Text cells that a
  spreadsheet would treat as a formula get a leading apostrophe.

The report reads the same `usage_ledger` totals as the rest of this page, so the
same rules apply: costs are reported or estimated, never an invoice, and unknown
costs stay unknown. **Person** is the owner of private work; organization-owned
work is one **Organization work** row. **Agent** is the runtime that ran the
work. A run active in several months counts as a run in each month, so per-month
run counts can add up to more than the total; tokens and costs do not. At most
5,000 rows are returned, and the response says when more were cut off.

## Budgets

Managing monthly budgets requires sign-in. If sign-in is disabled, Usage still
shows activity, and both saving and deleting budgets return HTTP 403. A budget
applies only to its workspace. A limit in the default workspace cannot pause
work that has no workspace. [Enable sign-in](sign-in.md), sign in as a
workspace admin and open **Usage** in the workspace you want to manage.

Workspace admins can set one monthly budget per organization, person or shared
work. Select a leaderboard row to set its budget. Either a token or dollar limit
can be used, or both. Limits reset at midnight UTC on the first of the month.

- **Show an alert in Usage**: highlights the budget in the dashboard; does not
  send email or push notifications.
- **Pause new work**: holds queued Task and Job attempts, persistent-agent turns
  and PR-review runs before execution. Queued pod work rechecks each minute and
  continues after the budget is raised, removed or reset. New pod chat turns are
  refused with the budget reason. A Local session that reaches admission while
  blocked reports an error and can be restarted after the budget is raised.

Admission uses recorded usage, including estimates. Work already executing is
allowed to finish, and several concurrent runs may report after the limit has
been reached. Unknown prices count toward token limits only. These are admission
controls, not guaranteed provider billing ceilings. Existing Job per-run budgets
also prevent a subsequent attempt once its recorded cost reaches the limit.
Shells and agents running independently of Optio are outside these controls.

To hold all new work in every workspace at once (an incident, an upgrade), a
deployment admin pauses agent work instead: [Pausing all agent work](pausing-agent-work.md).
