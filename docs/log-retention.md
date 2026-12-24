# Run log retention

By default Optio keeps everything a run leaves behind until someone deletes
the run: its logs, the transcript of an interactive session, the prompt it was
given and the result it produced. A deployment that has to follow a records
policy (for example "logs for 90 days") can set a retention instead, and Optio
deletes that data on its own once the work is old enough.

**The retention is deployment-wide.** It applies to every workspace on the
deployment, and to private work (rows only their owner can see) as much as to
the organization's. There is no per-workspace or per-person setting.

## Turning it on

A deployment admin sets it on **Settings → Access → Run retention**: **Keep
forever** (the default) or **Delete after N days**, a whole number of days from
1 to 36500. Saving a number of days asks for confirmation first, since deleted
data can't be recovered. The API is `PUT /api/deployment-settings` with
`{ "runRetentionDays": 90 }` (or `null` to keep forever); only a deployment
admin may change it, and each change is recorded in the action log
(`deployment_settings.update`, key `retention.runLogDays`).

The deployment's config can set it instead, and then **the config wins**:

```yaml
retention:
  runLogsDays: 90
```

in the Helm chart, or `OPTIO_RUN_LOG_RETENTION_DAYS=90` in the API's
environment without the chart. While it is set, Settings shows the value greyed
out with "Set by OPTIO_RUN_LOG_RETENTION_DAYS in the deployment config", the API
reports `source: "config"` and `configEnv: "OPTIO_RUN_LOG_RETENTION_DAYS"`,
and `PUT` answers 409 without saving anything
in the request. The chart omits the variable by default. Unsetting a previously
configured value clears it, so the app's saved setting applies again.

The config's value is read strictly: whole days from 1 to 36500. `0` means keep
everything; so does any value it can't read (`90d`, `-1`, `1.5`), with a
warning in the API log. Either way the config still owns the setting: unset the
value, not set it to `0`, to choose in the app. A new config value applies once
the API restarts with it; a change in the app applies at the next housekeeping
pass.

## What is deleted

For work that **finished** more than N days ago:

| Kind of work            | Deleted rows                                                                     | Cleared text (the row stays)                                  |
| ----------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| Repo tasks and Job runs | log lines, messages sent to the task                                             | prompt, result summary, error, review comments, Job output    |
| PR review runs          | log lines; the review's chat once the review settled and its PR closed           | prompt, result summary, error                                 |
| Persistent agent turns  | log lines; inbox messages the turn processed                                     | prompt, wake payload, summary, error                          |
| Interactive sessions    | chat events                                                                      | first prompt, each turn's prompt                              |
| Optio Local terminals   | transcript, subagent transcripts and summaries (`local_subagent*`), final screen | output preview, launch prompt, command and its display copies |

"Finished" means a terminal state (completed, failed or cancelled; an ended
session; an exited terminal; a settled review) with its end time older than
the cutoff, and no agent still recorded as running. These are never touched,
however old:

- queued, running and waiting work, active sessions and open reviews;
- a run with any open pull request, including a secondary PR it adopted.
  The watcher updates the primary PR on the task. For other PRs the sweep
  checks the links in `task_prs`;
- a run whose outcome is unknown (`recovery_required`: the instance running it
  went away mid-run). It is kept whole for someone to inspect before deciding
  what to do with it;
- the Optio Local terminal of a Local task or Job run that isn't finished by
  the rules above: a Local task with its PR open, one that needs attention or
  needs recovery keeps its transcript, subagent transcripts, final screen and
  preview however long ago the terminal exited. The same protection applies
  to every chat resumed from that terminal, including later resumes of those
  chats. The terminal data goes once its run qualifies or is deleted;
- a PR review's chat unless the review's own workspace saw the PR close or
  merge. Optio keeps the chat if any task or secondary PR link there still
  shows the PR as open or its state as unknown.

Optio marks a Local terminal as pruned before deleting its transcript. Reading
the session again won't request the conversation or its subagents from the
machine. Replies already in flight cannot restore the deleted data. The policy
affects Optio's database only. The agent CLI's files on the machine are unchanged.

## What stays

- The run rows themselves (title, state, times, the PR it opened), their cost
  and token counts, and the usage numbers. A Local session's total keeps what its
  subagents used after their summaries are gone. They say what ran and what it cost,
  not what it read or printed. A Local terminal title generated from a command
  becomes `Command`. Custom titles stay.
- The state history (`task_events`). Its `message` column can hold the first
  200 characters of a chat message, a resume prompt or an error that moved the
  task; those stay with the history.
- A Job run's `params`, the values its trigger passed in. Retrying a Job run
  renders its prompt from the Job and these params again, so they are kept.
- The audit trail (the action log), which has its own retention.
- Trigger deliveries (`trigger_events`, `trigger_occurrences`), which have
  their own retention whatever this setting says: a delivered payload is
  emptied after a day and the row deleted after 90 days; a failed one keeps its
  payload so it can be retried (see [trigger-delivery.md](trigger-delivery.md)).

## A task whose prompt was removed never runs again

A repo task whose prompt was cleared is marked (`metadata.retention.prunedAt`)
and can't go back to the queue by any path: retry, force-redo, resume,
force-restart, a chat message, bulk retry, the Slack "Retry" button, the
controller MCP and the pull-request panel all answer 409 (or say so in Slack)
with "This run's prompt and logs were removed by the retention policy". That
includes a resume or restart that brings a new prompt: the agent would start
without its task, its earlier context gone too. Create a new task instead. The
refusal is in `transitionTask` and `forceRedoTask`, which every path goes
through, and the task worker fails such a task rather than start an agent on
an empty prompt should one reach the queue anyway.

The sweep and a retry can't cross either: the sweep re-checks that the run is
still finished on the row it clears, so a retry that commits first keeps its
prompt; and a retry that reads the run before the sweep marks it fails its
write once the mark is there. A run's logs and messages are deleted only after
its prompt was cleared and marked. A caller can't set the marker: it is
dropped from the metadata a new task is created with.

Retrying a Job run uses the Job's **current** template and the original run's
params. Editing the template can therefore change the prompt or command on
retry, even when retention is off.

## How it runs

The housekeeping tick (every 30 seconds, on one API replica at a time) runs
the retention step. Each step deletes or clears at most 1000 rows per kind of
data, so locks stay short and a large backlog drains over a few ticks without
slowing the API. Once a pass finds nothing left it rests for an hour; a change
of the setting ends the rest at once. The code is
`apps/api/src/services/run-retention.ts`; the setting is a `DeploymentLimit` with `configWins: true`
in `apps/api/src/services/deployment-settings.ts`.

Deleted rows are gone from the database; backups taken before keep them until
the backups themselves expire (see [backup.md](backup.md)).
